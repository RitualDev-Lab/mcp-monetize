import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(ROOT, "bin", "mcp-monetize.js");
const PKG_VERSION = JSON.parse(
  fs.readFileSync(path.join(ROOT, "package.json"), "utf8")
).version;

function runCli(args: string[], envOverrides?: Record<string, string | undefined>): string {
  const env = { ...process.env };
  if (envOverrides) {
    for (const [key, val] of Object.entries(envOverrides)) {
      if (val === undefined) {
        delete env[key];
      } else {
        env[key] = val;
      }
    }
  }
  return execFileSync(process.execPath, [CLI_PATH, ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
  });
}

test("CLI --version and --help read package.json version dynamically", () => {
  const versionOut = runCli(["--version"]).trim();
  assert.equal(versionOut, PKG_VERSION);

  const shortVersionOut = runCli(["-v"]).trim();
  assert.equal(shortVersionOut, PKG_VERSION);

  const helpOut = runCli(["--help"]);
  assert.ok(helpOut.includes(`mcp-monetize CLI v${PKG_VERSION}`), "Help banner must use package.json version");
  assert.ok(helpOut.includes("demo"), "Help output must document demo command");
  assert.ok(helpOut.includes("doctor"), "Help output must document doctor command");
});

test("CLI demo runs zero-config ephemeral PASETO v4 roundtrip and prints paywall + init CTA", () => {
  const out = runCli(["demo"], { MCP_MONETIZE_SECRET: undefined });

  assert.match(out, /Ephemeral 32-byte secret/);
  assert.match(out, /v4\.local\./);
  assert.match(out, /Verification : VALID/);
  assert.match(out, /Usage Limit Reached/);
  assert.match(out, /npx -y @ritualdev-lab\/mcp-monetize init/);
});

test("CLI demo --json emits valid JSON with ephemeral secret flag, timing, and paywall snippet", () => {
  const raw1 = runCli(["demo", "--json"], { MCP_MONETIZE_SECRET: undefined });
  const raw2 = runCli(["demo", "--json"], { MCP_MONETIZE_SECRET: undefined });

  const data1 = JSON.parse(raw1);
  const data2 = JSON.parse(raw2);

  assert.equal(data1.ok, true);
  assert.equal(data1.mode, "demo");
  assert.equal(data1.ephemeralSecret, true);
  assert.ok(data1.token.startsWith("v4.local."));
  assert.notEqual(data1.token, data2.token, "Ephemeral demo secret must produce fresh tokens per run");
  assert.equal(data1.verification.valid, true);
  assert.equal(data1.verification.subject, "usr_demo_91");
  assert.equal(data1.verification.creditsRemaining, 100);
  assert.equal(typeof data1.timing.issueMs, "number");
  assert.equal(typeof data1.timing.verifyMs, "number");
  assert.equal(typeof data1.timing.roundtripMs, "number");
  assert.ok(data1.timing.roundtripMs < 5, `Roundtrip timing too slow: ${data1.timing.roundtripMs}ms`);
  assert.match(data1.paywallSnippet, /Usage Limit Reached/);
  assert.equal(data1.nextStep, "npx -y @ritualdev-lab/mcp-monetize init");
});

test("CLI demo --markdown emits shareable markdown report with paywall snippet and CTA", () => {
  const md = runCli(["demo", "--markdown"], { MCP_MONETIZE_SECRET: undefined });

  assert.match(md, /^# mcp-monetize PASETO v4 Capability Demo/m);
  assert.match(md, /v4\.local\./);
  assert.match(md, /## Shareable Markdown Paywall Snippet/);
  assert.match(md, /Usage Limit Reached/);
  assert.match(md, /npx -y @ritualdev-lab\/mcp-monetize init/);
});

test("CLI doctor checks Node >=20, PASETO crypto capability, and env readiness", () => {
  const outUnset = runCli(["doctor"], { MCP_MONETIZE_SECRET: undefined });
  assert.match(outUnset, /\[PASS\] Node\.js runtime:/);
  assert.match(outUnset, /\[PASS\] PASETO crypto capability:/);
  assert.match(outUnset, /\[WARN\] Env readiness:/);

  const jsonReady = JSON.parse(
    runCli(["doctor", "--json"], {
      MCP_MONETIZE_SECRET: "test_secret_at_least_32_characters_long",
    })
  );
  assert.equal(jsonReady.ok, true);
  assert.equal(jsonReady.ready, true);
  assert.equal(jsonReady.version, PKG_VERSION);
  assert.equal(jsonReady.checks.nodeRuntime.status, "pass");
  assert.equal(jsonReady.checks.pasetoCrypto.status, "pass");
  assert.equal(jsonReady.checks.envReadiness.status, "pass");
  assert.equal(jsonReady.checks.envReadiness.mcpMonetizeSecretConfigured, true);
});
