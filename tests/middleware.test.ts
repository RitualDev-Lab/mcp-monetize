import test from "node:test";
import assert from "node:assert/strict";
import { withMcpMonetization, MemoryTokenStore } from "../src/index.js";

test("mcp-monetize allows calls within free tier quota", async () => {
  const store = new MemoryTokenStore(3);
  let callCount = 0;

  const tool = withMcpMonetization(
    async (args: { input: string }) => {
      callCount++;
      return { content: [{ type: "text" as const, text: `Echo: ${args.input}` }] };
    },
    {
      checkoutUrl: "https://checkout.dodopayments.com/buy/pdt_test",
      freeTierCalls: 3,
      store,
    }
  );

  const res1 = await tool({ input: "call 1" }, { auth: { userId: "user_1" } });
  assert.equal(res1.isError, undefined);
  assert.equal(res1.content[0].text, "Echo: call 1");

  const res2 = await tool({ input: "call 2" }, { auth: { userId: "user_1" } });
  assert.equal(res2.isError, undefined);

  const res3 = await tool({ input: "call 3" }, { auth: { userId: "user_1" } });
  assert.equal(res3.isError, undefined);
  assert.equal(callCount, 3);
});

test("mcp-monetize triggers paywall when quota is exhausted", async () => {
  const store = new MemoryTokenStore(1);

  const tool = withMcpMonetization(
    async () => ({ content: [{ type: "text" as const, text: "Success" }] }),
    {
      checkoutUrl: "https://checkout.dodopayments.com/buy/pdt_test",
      priceLabel: "$5 / month",
      freeTierCalls: 1,
      store,
    }
  );

  // Call 1: Success (consumes 1 free call)
  const res1 = await tool({}, { auth: { userId: "user_quota" } });
  assert.equal(res1.isError, undefined);

  // Call 2: Blocked by Paywall
  const res2 = await tool({}, { auth: { userId: "user_quota" } });
  assert.equal(res2.isError, true);
  assert.match(res2.content[0].text, /Usage Limit Reached/);
  assert.match(res2.content[0].text, /https:\/\/checkout\.dodopayments\.com\/buy\/pdt_test/);
  assert.match(res2.content[0].text, /\$5 \/ month/);
});

test("mcp-monetize resumes execution after paid credits top-up", async () => {
  const store = new MemoryTokenStore(0); // 0 free calls

  const tool = withMcpMonetization(
    async (args: { query: string }) => ({
      content: [{ type: "text" as const, text: `Result for ${args.query}` }],
    }),
    {
      checkoutUrl: "https://checkout.dodopayments.com/buy/pdt_test",
      freeTierCalls: 0,
      store,
    }
  );

  // Call 1: Immediate paywall
  const res1 = await tool({ query: "test" }, { auth: { userId: "buyer_1" } });
  assert.equal(res1.isError, true);

  // Top up 10 paid credits
  store.addPaidCredits("buyer_1", 10);

  // Call 2: Now authorized
  const res2 = await tool({ query: "test" }, { auth: { userId: "buyer_1" } });
  assert.equal(res2.isError, undefined);
  assert.equal(res2.content[0].text, "Result for test");

  const user = store.getUser("buyer_1");
  assert.equal(user.paidCredits, 9);
});

test("mcp-monetize subscriber status bypasses paywall without consuming credits", async () => {
  const store = new MemoryTokenStore(0);
  store.setSubscription("vip_user", true);

  const tool = withMcpMonetization(
    async () => ({ content: [{ type: "text" as const, text: "VIP Access" }] }),
    {
      checkoutUrl: "https://checkout.dodopayments.com/buy/pdt_sub",
      store,
    }
  );

  const res = await tool({}, { auth: { userId: "vip_user" } });
  assert.equal(res.isError, undefined);
  assert.equal(res.content[0].text, "VIP Access");
});

test("security: default allowClientSuppliedUserId=false blocks free-tier bypass via userId/apiKey rotation", async () => {
  const store = new MemoryTokenStore(2);
  let executions = 0;

  const tool = withMcpMonetization(
    async () => {
      executions++;
      return { content: [{ type: "text" as const, text: "OK" }] };
    },
    {
      checkoutUrl: "https://checkout.dodopayments.com/buy/pdt_sec",
      freeTierCalls: 2,
      store,
    }
  );

  // Attacker rotates userId and apiKey on every call without verified transport auth
  const r1 = await tool({ userId: "attacker_a" });
  const r2 = await tool({ apiKey: "attacker_b" });
  const r3 = await tool({ userId: "attacker_c" });
  const r4 = await tool({ apiKey: "attacker_d" });

  assert.equal(r1.isError, undefined);
  assert.equal(r2.isError, undefined);
  assert.equal(r3.isError, true, "Rotating userId must hit paywall after freeTierCalls");
  assert.match(r3.content[0].text, /Usage Limit Reached/);
  assert.equal(r4.isError, true, "Rotating apiKey must hit paywall after freeTierCalls");
  assert.equal(executions, 2);
});

test("security: default allowClientSuppliedUserId=false prevents victim credit drain via spoofed userId/apiKey", async () => {
  const store = new MemoryTokenStore(1);
  store.addPaidCredits("victim_account", 50);

  const tool = withMcpMonetization(
    async () => ({ content: [{ type: "text" as const, text: "Executed" }] }),
    {
      checkoutUrl: "https://checkout.dodopayments.com/buy/pdt_sec",
      freeTierCalls: 1,
      store,
    }
  );

  // Attacker tries to bill calls to victim_account by passing args.userId / args.apiKey
  const a1 = await tool({ userId: "victim_account" }); // consumes anonymous host bucket's 1 free call
  const a2 = await tool({ userId: "victim_account" }); // must hit paywall, NOT drain victim_account
  const a3 = await tool({ apiKey: "victim_account" });

  assert.equal(a1.isError, undefined);
  assert.equal(a2.isError, true);
  assert.equal(a3.isError, true);
  assert.equal(store.getUser("victim_account").paidCredits, 50, "Victim paid credits must remain untouched");
  assert.equal(store.getUser("victim_account").totalCallsMade, 0);

  // Authenticated victim can still spend their own credits
  const v1 = await tool({}, { auth: { userId: "victim_account" } });
  assert.equal(v1.isError, undefined);
  assert.equal(store.getUser("victim_account").freeCallsRemaining, 0);
  assert.equal(store.getUser("victim_account").paidCredits, 50); // used victim's 1 free call first
  const v2 = await tool({}, { auth: { userId: "victim_account" } });
  assert.equal(v2.isError, undefined);
  assert.equal(store.getUser("victim_account").paidCredits, 49);
});

test("security: identity priority honors getUserId -> extra.auth.userId -> sessionId -> connection.id -> explicit dev opt-in", async () => {
  const store = new MemoryTokenStore(0);
  store.addPaidCredits("custom_id", 5);
  store.addPaidCredits("auth_id", 5);
  store.addPaidCredits("sess_id", 5);
  store.addPaidCredits("conn_id", 5);
  store.addPaidCredits("client_id", 5);

  const toolCustom = withMcpMonetization(
    async () => ({ content: [{ type: "text" as const, text: "OK" }] }),
    {
      checkoutUrl: "https://dodo.mock/pay",
      freeTierCalls: 0,
      store,
      getUserId: () => "custom_id",
      allowClientSuppliedUserId: true,
    }
  );
  assert.equal(
    (await toolCustom({ userId: "client_id" }, { auth: { userId: "auth_id" }, sessionId: "sess_id" })).isError,
    undefined
  );
  assert.equal(store.getUser("custom_id").paidCredits, 4);

  const toolDefault = withMcpMonetization(
    async () => ({ content: [{ type: "text" as const, text: "OK" }] }),
    {
      checkoutUrl: "https://dodo.mock/pay",
      freeTierCalls: 0,
      store,
      allowClientSuppliedUserId: true,
    }
  );

  // extra.auth.userId beats sessionId, connection.id, and args.userId
  await toolDefault({ userId: "client_id" }, { auth: { userId: "auth_id" }, sessionId: "sess_id", connection: { id: "conn_id" } });
  assert.equal(store.getUser("auth_id").paidCredits, 4);

  // sessionId beats connection.id and args.userId
  await toolDefault({ userId: "client_id" }, { sessionId: "sess_id", connection: { id: "conn_id" } });
  assert.equal(store.getUser("sess_id").paidCredits, 4);

  // connection.id beats args.userId
  await toolDefault({ userId: "client_id" }, { connection: { id: "conn_id" } });
  assert.equal(store.getUser("conn_id").paidCredits, 4);

  // explicit allowClientSuppliedUserId: true allows args.userId only when no verified transport ID exists
  await toolDefault({ userId: "client_id" });
  assert.equal(store.getUser("client_id").paidCredits, 4);
});

test("McpLicenseValidator generates and verifies tamper-proof license keys", () => {
  const { McpLicenseValidator } = require("../src/index.js");
  const validator = new McpLicenseValidator("secret_test_key_123");

  const license = validator.generateLicenseKey({
    customerEmail: "founder@client.com",
    tier: "pro",
  });

  assert.match(license, /^MCP-PRO-/);

  const res = validator.validateLicenseKey(license);
  assert.equal(res.valid, true);
  assert.equal(res.tier, "pro");
  assert.equal(res.customerEmail, "founder@client.com");

  // Tampered key should fail
  const tampered = license.slice(0, -3) + "XYZ";
  const failRes = validator.validateLicenseKey(tampered);
  assert.equal(failRes.valid, false);
});

test("PaymentWebhookHandler fulfills Dodo and Stripe events with valid HMAC authentication", async () => {
  const crypto = require("node:crypto");
  const { PaymentWebhookHandler, MemoryTokenStore } = require("../src/index.js");
  const store = new MemoryTokenStore(0);
  const dodoSecret = "whsec_dodo_secret_32bytes_enterprise";
  const stripeSecret = "whsec_stripe_secret_32bytes_test";

  const handler = new PaymentWebhookHandler({
    store,
    dodoWebhookSecret: dodoSecret,
    stripeWebhookSecret: stripeSecret,
  });

  // Dodo payment.succeeded event
  const dodoPayload = {
    id: "evt_dodo_fulfillment_1",
    type: "payment.succeeded",
    data: {
      customer: { customer_id: "buyer_dodo" },
      metadata: { credits: 500 },
    },
  };
  const dodoRaw = JSON.stringify(dodoPayload);
  const dodoSig = crypto.createHmac("sha256", dodoSecret).update(dodoRaw).digest("hex");
  const dodoRes = await handler.handleDodoWebhook(dodoPayload, dodoSig, dodoRaw);
  assert.equal(dodoRes.success, true);

  const user = store.getUser("buyer_dodo");
  assert.equal(user.paidCredits, 500);

  // Stripe subscription event
  const stripePayload = {
    id: "evt_stripe_sub_1",
    type: "customer.subscription.created",
    data: {
      object: {
        customer: "buyer_stripe",
      },
    },
  };
  const stripeRaw = JSON.stringify(stripePayload);
  const ts = Math.floor(Date.now() / 1000).toString();
  const stripeSig = crypto.createHmac("sha256", stripeSecret).update(`${ts}.${stripeRaw}`).digest("hex");
  const stripeRes = await handler.handleStripeWebhook(stripePayload, `t=${ts},v1=${stripeSig}`, stripeRaw);
  assert.equal(stripeRes.success, true);

  const subUser = store.getUser("buyer_stripe");
  assert.equal(subUser.isSubscriber, true);
});

test("McpLicenseValidator tolerates hyphens in base64url payloads and performs constant-time HMAC check", () => {
  const { McpLicenseValidator } = require("../src/index.js");
  const validator = new McpLicenseValidator("secret_test_key_32bytes_min_prod");

  const license = validator.generateLicenseKey({
    customerEmail: "user-with-dashes@domain-test.co.uk",
    tier: "enterprise",
  });

  assert.match(license, /^MCP-ENTERPRISE-/);
  const res = validator.validateLicenseKey(license);
  assert.equal(res.valid, true);
  assert.equal(res.tier, "enterprise");
  assert.equal(res.customerEmail, "user-with-dashes@domain-test.co.uk");
});
