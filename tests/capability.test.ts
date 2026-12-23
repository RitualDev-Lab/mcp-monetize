import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpCapabilityTokenManager } from "../src/capability.js";
import { withMcpMonetization } from "../src/middleware.js";
import { JsonFileTokenStore } from "../src/store.js";
import { SqliteTokenStore } from "../src/adapters/sqlite.js";
import { UpstashRedisTokenStore } from "../src/adapters/redis.js";

const tmpPath = (name: string) =>
  path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mcpmon-cap-")), name);

test("McpCapabilityTokenManager issues and validates PASETO capability tokens in sub-millisecond", () => {
  const manager = new McpCapabilityTokenManager("enterprise_test_secret_32bytes_min", {
    persistPath: tmpPath("ledger.json"),
  });

  const token = manager.issueToken({
    subject: "agent_claude_pro_42",
    scopes: ["tool:deep_research", "tool:file_audit"],
    expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    creditsRemaining: 500,
  });

  assert.ok(token.startsWith("v4.local."), "Token must follow PASETO v4.local format");

  // Warmup run
  manager.verifyToken(token, "tool:deep_research");

  // Measured run
  const t0 = performance.now();
  const result = manager.verifyToken(token, "tool:deep_research");
  const elapsed = performance.now() - t0;

  assert.equal(result.valid, true);
  assert.equal(result.payload?.subject, "agent_claude_pro_42");
  assert.equal(result.payload?.creditsRemaining, 500);
  assert.ok(elapsed < 2, `Verification took ${elapsed}ms (must be < 2ms)`);
});

test("McpCapabilityTokenManager enforces scope restriction and rejects unauthorized tools", () => {
  const manager = new McpCapabilityTokenManager("enterprise_test_secret_32bytes_min", {
    inMemory: true,
  });

  const token = manager.issueToken({
    subject: "agent_restricted_01",
    scopes: ["tool:read_only"],
    expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
  });

  // Allowed scope
  const allowed = manager.verifyToken(token, "tool:read_only");
  assert.equal(allowed.valid, true);

  // Forbidden scope
  const rejected = manager.verifyToken(token, "tool:database_mutation");
  assert.equal(rejected.valid, false);
  assert.match(rejected.error || "", /Insufficient capability scope/);
});

test("McpCapabilityTokenManager rejects expired capability tokens", () => {
  const manager = new McpCapabilityTokenManager("enterprise_test_secret_32bytes_min", {
    inMemory: true,
  });

  const token = manager.issueToken({
    subject: "agent_expired",
    scopes: ["tool:all"],
    expiresAt: new Date(Date.now() - 10000).toISOString(), // Expired in past
  });

  const result = manager.verifyToken(token);
  assert.equal(result.valid, false);
  assert.match(result.error || "", /expired/);
});

test("withMcpMonetization authorizes requests instantly when a valid capability token is presented", async () => {
  const manager = new McpCapabilityTokenManager("shared_secret_key", { inMemory: true });
  const validToken = manager.issueToken({
    subject: "agent_autonomous_99",
    scopes: ["tool:fast_query"],
    expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
  });

  let toolExecuted = false;
  const wrappedTool = withMcpMonetization(
    async (args) => {
      toolExecuted = true;
      return { content: [{ type: "text", text: `Success: ${args.query}` }] };
    },
    {
      checkoutUrl: "https://dodo.mock/checkout",
      freeTierCalls: 0, // Zero free calls: normal path would immediately paywall
      capabilityManager: manager,
      requiredScope: "tool:fast_query",
    }
  );

  // Present capability token
  const res = await wrappedTool({ query: "ping", capabilityToken: validToken });

  assert.equal(toolExecuted, true);
  assert.equal(res.isError, undefined);
  assert.equal(res.content[0].text, "Success: ping");
});

test("withMcpMonetization atomically decrements capability token balance and blocks exhausted tokens", async () => {
  const manager = new McpCapabilityTokenManager("enterprise_test_secret_32bytes_min", {
    persistPath: tmpPath("spend.json"),
  });
  const fundedToken = manager.issueToken({
    subject: "agent_quota_user",
    scopes: ["tool:spend_query"],
    creditsRemaining: 2, // Exactly 2 calls funded
    expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
  });

  let executions = 0;
  const tool = withMcpMonetization(
    async () => {
      executions++;
      return { content: [{ type: "text", text: "OK" }] };
    },
    {
      checkoutUrl: "https://dodo.mock/checkout",
      freeTierCalls: 0,
      capabilityManager: manager,
      requiredScope: "tool:spend_query",
    }
  );

  // Call 1: Allowed (balance: 2 -> 1)
  const r1 = await tool({ capabilityToken: fundedToken });
  assert.equal(r1.isError, undefined);

  // Call 2: Allowed (balance: 1 -> 0)
  const r2 = await tool({ capabilityToken: fundedToken });
  assert.equal(r2.isError, undefined);

  // Call 3: Blocked (balance: 0 -> exhausted)
  const r3 = await tool({ capabilityToken: fundedToken });
  assert.equal(r3.isError, true);
  assert.match(r3.content[0].text, /Insufficient capability token balance/);
  assert.equal(executions, 2);
});

test("security: capability token balance survives simulated server restart and blocks double-spend across instances", async () => {
  const secret = "enterprise_test_secret_32bytes_min";
  const ledgerFile = tmpPath("restart-ledger.json");

  // Instance 1 issues a 2-credit token and spends 1 credit
  const manager1 = new McpCapabilityTokenManager(secret, { persistPath: ledgerFile });
  const token = manager1.issueToken({
    subject: "agent_restart_test",
    scopes: ["tool:search"],
    creditsRemaining: 2,
    expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
  });

  const tool1 = withMcpMonetization(
    async () => ({ content: [{ type: "text", text: "OK-1" }] }),
    {
      checkoutUrl: "https://dodo.mock/checkout",
      freeTierCalls: 0,
      capabilityManager: manager1,
      requiredScope: "tool:search",
    }
  );
  const res1 = await tool1({ capabilityToken: token });
  assert.equal(res1.isError, undefined);

  // Simulate restart: brand-new manager2 pointing at the same ledger file
  const manager2 = new McpCapabilityTokenManager(secret, { persistPath: ledgerFile });
  const verifyAfterRestart = manager2.verifyToken(token, "tool:search");
  assert.equal(verifyAfterRestart.valid, true);
  assert.equal(verifyAfterRestart.payload?.creditsRemaining, 1, "Must reflect remaining 1 credit after restart");

  const tool2 = withMcpMonetization(
    async () => ({ content: [{ type: "text", text: "OK-2" }] }),
    {
      checkoutUrl: "https://dodo.mock/checkout",
      freeTierCalls: 0,
      capabilityManager: manager2,
      requiredScope: "tool:search",
    }
  );
  const res2 = await tool2({ capabilityToken: token });
  assert.equal(res2.isError, undefined);

  // Exhausted: even a third fresh instance must NOT reset credits back to initialCredits (2)
  const manager3 = new McpCapabilityTokenManager(secret, { persistPath: ledgerFile });
  const verifyExhausted = manager3.verifyToken(token, "tool:search");
  assert.equal(verifyExhausted.valid, true);
  assert.equal(verifyExhausted.payload?.creditsRemaining, 0);

  const directSpend = manager3.spendToken(verifyExhausted.payload!.tokenId, 2, 1);
  assert.equal(directSpend.allowed, false, "Direct spendToken with initialCredits=2 must NOT reset balance");
  assert.equal(directSpend.remaining, 0);

  const tool3 = withMcpMonetization(
    async () => ({ content: [{ type: "text", text: "SHOULD_NOT_RUN" }] }),
    {
      checkoutUrl: "https://dodo.mock/checkout",
      freeTierCalls: 0,
      capabilityManager: manager3,
      requiredScope: "tool:search",
    }
  );
  const res3 = await tool3({ capabilityToken: token });
  assert.equal(res3.isError, true);
  assert.match(res3.content[0].text, /Insufficient capability token balance/);
});

test("security: externally issued capability token persists spend across JsonFileTokenStore & SqliteTokenStore restarts", async () => {
  const secret = "enterprise_test_secret_32bytes_min";
  // Issued externally (e.g., offline CLI / issuer without shared ledger)
  const issuer = new McpCapabilityTokenManager(secret, { inMemory: true });
  const externalToken = issuer.issueToken({
    subject: "external_agent",
    scopes: ["tool:query"],
    creditsRemaining: 2,
    expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
  });

  // 1. JsonFileTokenStore auto-wiring
  const jsonCreditsPath = tmpPath("credits.json");
  const jsonTool1 = withMcpMonetization(
    async () => ({ content: [{ type: "text", text: "JSON-OK" }] }),
    {
      checkoutUrl: "https://dodo.mock/checkout",
      freeTierCalls: 0,
      capabilitySecret: secret,
      store: new JsonFileTokenStore(jsonCreditsPath, 0),
      requiredScope: "tool:query",
    }
  );
  assert.equal((await jsonTool1({ capabilityToken: externalToken })).isError, undefined);
  assert.equal((await jsonTool1({ capabilityToken: externalToken })).isError, undefined);

  // Restart with fresh JsonFileTokenStore
  const jsonTool2 = withMcpMonetization(
    async () => ({ content: [{ type: "text", text: "SHOULD_BLOCK" }] }),
    {
      checkoutUrl: "https://dodo.mock/checkout",
      freeTierCalls: 0,
      capabilitySecret: secret,
      store: new JsonFileTokenStore(jsonCreditsPath, 0),
      requiredScope: "tool:query",
    }
  );
  const jsonBlocked = await jsonTool2({ capabilityToken: externalToken });
  assert.equal(jsonBlocked.isError, true);
  assert.match(jsonBlocked.content[0].text, /Insufficient capability token balance/);

  // 2. SqliteTokenStore auto-wiring
  const sqliteToken = issuer.issueToken({
    subject: "sqlite_agent",
    scopes: ["tool:query"],
    creditsRemaining: 1,
    expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
  });
  const sqliteDbPath = tmpPath("credits.sqlite");
  const sqliteTool1 = withMcpMonetization(
    async () => ({ content: [{ type: "text", text: "SQLITE-OK" }] }),
    {
      checkoutUrl: "https://dodo.mock/checkout",
      freeTierCalls: 0,
      capabilitySecret: secret,
      store: new SqliteTokenStore(sqliteDbPath, 0),
      requiredScope: "tool:query",
    }
  );
  assert.equal((await sqliteTool1({ capabilityToken: sqliteToken })).isError, undefined);

  const sqliteTool2 = withMcpMonetization(
    async () => ({ content: [{ type: "text", text: "SHOULD_BLOCK" }] }),
    {
      checkoutUrl: "https://dodo.mock/checkout",
      freeTierCalls: 0,
      capabilitySecret: secret,
      store: new SqliteTokenStore(sqliteDbPath, 0),
      requiredScope: "tool:query",
    }
  );
  const sqliteBlocked = await sqliteTool2({ capabilityToken: sqliteToken });
  assert.equal(sqliteBlocked.isError, true);
  assert.match(sqliteBlocked.content[0].text, /Insufficient capability token balance/);
});

test("security: MCP_MONETIZE_LEDGER_PATH configures default durable ledger across restarts", () => {
  const secret = "enterprise_test_secret_32bytes_min";
  const envLedger = tmpPath("env-ledger.json");
  const prevEnv = process.env.MCP_MONETIZE_LEDGER_PATH;
  process.env.MCP_MONETIZE_LEDGER_PATH = envLedger;
  try {
    const m1 = new McpCapabilityTokenManager(secret);
    const token = m1.issueToken({
      subject: "env_user",
      scopes: ["*"],
      creditsRemaining: 1,
      expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    });
    const payload = m1.verifyToken(token).payload!;
    assert.equal(m1.spendToken(payload.tokenId, payload.creditsRemaining, 1).allowed, true);

    const m2 = new McpCapabilityTokenManager(secret);
    assert.equal(m2.spendToken(payload.tokenId, 1, 1).allowed, false);
  } finally {
    if (prevEnv === undefined) {
      delete process.env.MCP_MONETIZE_LEDGER_PATH;
    } else {
      process.env.MCP_MONETIZE_LEDGER_PATH = prevEnv;
    }
  }
});

test("security: durable ledger fails closed on corrupted JSON file", async () => {
  const secret = "enterprise_test_secret_32bytes_min";
  const corruptedFile = tmpPath("corrupted-ledger.json");
  const healthyManager = new McpCapabilityTokenManager(secret, { inMemory: true });
  const token = healthyManager.issueToken({
    subject: "user_corrupt",
    scopes: ["tool:all"],
    creditsRemaining: 10,
    expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
  });
  const tokenId = healthyManager.verifyToken(token).payload!.tokenId;

  fs.writeFileSync(corruptedFile, "{ not valid json !!!", "utf8");

  const failClosedManager = new McpCapabilityTokenManager(secret, { persistPath: corruptedFile });
  const vRes = failClosedManager.verifyToken(token);
  assert.equal(vRes.valid, false);
  assert.match(vRes.error || "", /ledger/i);

  const sRes = failClosedManager.spendToken(tokenId, 10, 1);
  assert.equal(sRes.allowed, false);
  assert.equal(sRes.remaining, 0);

  let handlerCalled = false;
  const wrapped = withMcpMonetization(
    async () => {
      handlerCalled = true;
      return { content: [{ type: "text", text: "MUST_NOT_EXECUTE" }] };
    },
    {
      checkoutUrl: "https://dodo.mock/checkout",
      freeTierCalls: 0,
      capabilityManager: failClosedManager,
    }
  );

  const toolRes = await wrapped({ capabilityToken: token });
  assert.equal(toolRes.isError, true);
  assert.equal(handlerCalled, false);
});

test("security: UpstashRedisTokenStore multi-replica capability spend & fail-closed on Redis outage", async () => {
  const secret = "enterprise_test_secret_32bytes_min";
  const kv = new Map<string, string>();
  let simulateOutage = false;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init?: any) => {
    if (simulateOutage) {
      return new Response(JSON.stringify({ error: "Redis unavailable" }), { status: 503 });
    }
    const body = JSON.parse(String(init?.body || "[]"));
    const [cmd, ...args] = body;
    if (cmd === "GET") {
      return new Response(JSON.stringify({ result: kv.get(args[0]) ?? null }), { status: 200 });
    }
    if (cmd === "SET") {
      const [key, val, flag] = args;
      if (flag === "NX" && kv.has(key)) {
        return new Response(JSON.stringify({ result: null }), { status: 200 });
      }
      kv.set(key, String(val));
      return new Response(JSON.stringify({ result: "OK" }), { status: 200 });
    }
    if (cmd === "EXISTS") {
      return new Response(JSON.stringify({ result: kv.has(args[0]) ? 1 : 0 }), { status: 200 });
    }
    if (cmd === "EVAL") {
      const [_script, _numKeys, key, initialStr, amountStr] = args;
      const existed = kv.has(key);
      let cur = existed ? Number(kv.get(key)) : Number(initialStr);
      const amt = Number(amountStr);
      if (cur < amt) {
        if (!existed) kv.set(key, String(cur));
        return new Response(JSON.stringify({ result: [0, cur] }), { status: 200 });
      }
      const updated = cur - amt;
      kv.set(key, String(updated));
      return new Response(JSON.stringify({ result: [1, updated] }), { status: 200 });
    }
    throw new Error(`Unsupported mock Redis cmd: ${cmd}`);
  }) as typeof fetch;

  try {
    const replicaAStore = new UpstashRedisTokenStore({ url: "https://redis.mock", token: "tok" });
    const replicaBStore = new UpstashRedisTokenStore({ url: "https://redis.mock", token: "tok" });

    const capA = new McpCapabilityTokenManager(secret, { ledgerStore: replicaAStore });
    const token = await capA.issueTokenAsync({
      subject: "multi_replica_user",
      scopes: ["tool:run"],
      creditsRemaining: 2,
      expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    });

    const toolA = withMcpMonetization(
      async () => ({ content: [{ type: "text", text: "REPLICA_A" }] }),
      { checkoutUrl: "https://dodo.mock/pay", freeTierCalls: 0, store: replicaAStore, capabilitySecret: secret }
    );
    const toolB = withMcpMonetization(
      async () => ({ content: [{ type: "text", text: "REPLICA_B" }] }),
      { checkoutUrl: "https://dodo.mock/pay", freeTierCalls: 0, store: replicaBStore, capabilitySecret: secret }
    );

    assert.equal((await toolA({ capabilityToken: token })).isError, undefined);
    assert.equal((await toolB({ capabilityToken: token })).isError, undefined);

    const exhausted = await toolA({ capabilityToken: token });
    assert.equal(exhausted.isError, true);
    assert.match(exhausted.content[0].text, /Insufficient capability token balance/);

    // Outage fails closed
    simulateOutage = true;
    const outageRes = await toolB({ capabilityToken: token });
    assert.equal(outageRes.isError, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("security: default home ledger (~/.mcp-monetize/capability-ledger.json) persists across restarts when no options or env var set", () => {
  const secret = "enterprise_test_secret_32bytes_min";
  const fakeHome = tmpPath("fake-home");
  fs.mkdirSync(fakeHome, { recursive: true });

  const prevEnv = process.env.MCP_MONETIZE_LEDGER_PATH;
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;

  delete process.env.MCP_MONETIZE_LEDGER_PATH;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;

  try {
    const m1 = new McpCapabilityTokenManager(secret);
    const token = m1.issueToken({
      subject: "default_home_user",
      scopes: ["*"],
      creditsRemaining: 1,
      expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    });
    const tokenId = m1.verifyToken(token).payload!.tokenId;
    assert.equal(m1.spendToken(tokenId, 1, 1).allowed, true);

    const expectedLedgerFile = path.join(fakeHome, ".mcp-monetize", "capability-ledger.json");
    assert.equal(fs.existsSync(expectedLedgerFile), true);

    const m2 = new McpCapabilityTokenManager(secret);
    assert.equal(m2.spendToken(tokenId, 1, 1).allowed, false);
  } finally {
    if (prevEnv === undefined) delete process.env.MCP_MONETIZE_LEDGER_PATH;
    else process.env.MCP_MONETIZE_LEDGER_PATH = prevEnv;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
  }
});
