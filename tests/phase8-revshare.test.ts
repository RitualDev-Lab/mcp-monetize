import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EdgeBillingClearinghouse } from "../src/clearinghouse.js";
import { MemoryTokenStore } from "../src/store.js";
import { PaymentWebhookHandler } from "../src/webhooks.js";

const tmpFile = (name: string) =>
  path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mcpmon-p8-")), name);

test("Phase 8 clearinghouse: configurable fee, persistence, payout reports", async (t) => {
  await t.test("custom fee applies; default stays 3.5% with min-1-credit floor", async () => {
    const ch = new EdgeBillingClearinghouse({ platformFeePercentage: 0.1 });
    assert.equal(ch.getPlatformFeePercentage(), 0.1);
    ch.depositCredits("u1", 1000);
    const r = await ch.processToolCallDebit({
      userId: "u1",
      toolId: "t1",
      creditsCost: 100,
      creatorWallet: "w1",
    });
    assert.equal(r.success, true);
    assert.equal(r.transaction?.platformFeeCredits, 10);
    assert.equal(r.transaction?.creatorPayoutCredits, 90);

    // Out-of-range fees are rejected at construction.
    assert.throws(() => new EdgeBillingClearinghouse({ platformFeePercentage: 1 }));
    assert.throws(() => new EdgeBillingClearinghouse({ platformFeePercentage: -0.5 }));
    assert.throws(() => new EdgeBillingClearinghouse({ platformFeePercentage: Number.NaN }));

    // Min fee is 1 credit even for tiny debits; fee never exceeds the debit.
    const ch2 = new EdgeBillingClearinghouse();
    ch2.depositCredits("u2", 10);
    const tiny = await ch2.processToolCallDebit({
      userId: "u2",
      toolId: "t2",
      creditsCost: 1,
      creatorWallet: "w2",
    });
    assert.equal(tiny.transaction?.platformFeeCredits, 1);
    assert.equal(tiny.transaction?.creatorPayoutCredits, 0);

    // Invalid deposits/debits fail closed.
    assert.throws(() => ch2.depositCredits("u2", 0));
    assert.throws(() => ch2.depositCredits("u2", -5));
    const bad = await ch2.processToolCallDebit({
      userId: "u2",
      toolId: "t2",
      creditsCost: 0,
      creatorWallet: "w2",
    });
    assert.equal(bad.success, false);
  });

  await t.test("file persistence survives restart; payout reports aggregate by creator", async () => {
    const file = tmpFile("clearinghouse.json");
    const ch = new EdgeBillingClearinghouse({ filePath: file });
    ch.depositCredits("alice", 500);
    await ch.processToolCallDebit({ userId: "alice", toolId: "search", creditsCost: 100, creatorWallet: "bob" });
    await ch.processToolCallDebit({ userId: "alice", toolId: "search", creditsCost: 100, creatorWallet: "bob" });
    await ch.processToolCallDebit({ userId: "alice", toolId: "calc", creditsCost: 50, creatorWallet: "carol" });

    // Simulated restart: new instance reads the same file.
    const ch2 = new EdgeBillingClearinghouse({ filePath: file });
    assert.equal(ch2.getBalance("alice"), 250);
    assert.equal(ch2.getCreatorBalance("bob"), 192); // 96 + 96 at 3.5%
    assert.equal(ch2.getCreatorBalance("carol"), 48); // 50 - max(1, round(1.75))=48? round(50*.035)=2 -> 48
    const stats = ch2.getStats();
    assert.equal(stats.totalTransactions, 3);
    assert.equal(stats.totalCreditsDebited, 250);
    assert.equal(stats.totalCreatorPayouts, 240);

    const bob = ch2.getCreatorPayoutReport("bob");
    assert.equal(bob.totalPayoutCredits, 192);
    assert.equal(bob.transactions, 2);
    assert.ok(bob.firstTransactionAt !== undefined && bob.lastTransactionAt !== undefined);
    assert.ok(bob.lastTransactionAt >= bob.firstTransactionAt);

    const payouts = ch2.listCreatorPayouts();
    assert.equal(payouts[0]?.creatorWallet, "bob");
    assert.ok(payouts.some((p) => p.creatorWallet === "carol"));

    // Unknown creator -> zeroed report, no throw.
    const none = ch2.getCreatorPayoutReport("nobody");
    assert.equal(none.totalPayoutCredits, 0);
    assert.equal(none.transactions, 0);
  });

  await t.test("export/import round-trips balances and ledger", async () => {
    const ch = new EdgeBillingClearinghouse({ platformFeePercentage: 0.05 });
    ch.depositCredits("u9", 200);
    await ch.processToolCallDebit({ userId: "u9", toolId: "t", creditsCost: 40, creatorWallet: "w9" });
    const snapshot = ch.exportState();
    const restored = new EdgeBillingClearinghouse({ platformFeePercentage: 0.05 });
    restored.importState(snapshot);
    assert.equal(restored.getBalance("u9"), 160);
    assert.equal(restored.getCreatorBalance("w9"), 38); // 40 - round(40*0.05)=38
    assert.equal(restored.getStats().totalTransactions, 1);
  });
});

test("Phase 8 webhooks: revocation + replay-slot release on missed fulfillment", async (t) => {
  const dodoSecret = "whsec_phase8_dodo_secret_123456";
  const stripeSecret = "whsec_phase8_stripe_secret_123456";
  const signDodo = (payload: unknown): string => {
    const raw = JSON.stringify(payload);
    return crypto.createHmac("sha256", dodoSecret).update(raw).digest("hex");
  };

  await t.test("Dodo subscription.expired/cancelled revokes subscriber; credits remain", async () => {
    const store = new MemoryTokenStore(0);
    const handler = new PaymentWebhookHandler({ store, dodoWebhookSecret: dodoSecret });
    store.addPaidCredits("cust8", 300);
    store.setSubscription("cust8", true, new Date(Date.now() + 86400000).toISOString());

    for (const [i, eventType] of [
      "subscription.expired",
      "subscription.cancelled",
      "payment.failed",
    ].entries()) {
      store.setSubscription("cust8", true, new Date(Date.now() + 86400000).toISOString());
      const payload = {
        id: `evt_p8_revoke_${i}`,
        type: eventType,
        data: { customer: { customer_id: "cust8" }, metadata: {} },
      };
      const res = await handler.handleDodoWebhook(payload, signDodo(payload), JSON.stringify(payload));
      assert.equal(res.success, true);
      const user = store.getUser("cust8");
      assert.equal(user.isSubscriber, false);
      assert.equal(user.paidCredits, 300);
    }
  });

  await t.test("Dodo payment for unknown customer (null getUser store) releases replay slot", async () => {
    // Store double whose getUser returns null for unknown customers and
    // has no addPaidCredits — fulfillment must fail without burning the slot.
    const users = new Map<string, any>();
    const strictStore: any = {
      getUser: (id: string) => users.get(id) ?? null,
      saveUser: (u: any) => users.set(u.userId, u),
    };
    const handler = new PaymentWebhookHandler({ store: strictStore, dodoWebhookSecret: dodoSecret });
    const payload = {
      id: "evt_p8_retry_1",
      type: "payment.succeeded",
      data: { customer: { customer_id: "late_user" }, metadata: { credits: 100 } },
    };
    const sig = signDodo(payload);
    const raw = JSON.stringify(payload);

    const first = await handler.handleDodoWebhook(payload, sig, raw);
    assert.equal(first.success, false);
    assert.match(first.error ?? "", /Unknown customer/);

    // Register the user, then redeliver the identical event: must fulfill.
    users.set("late_user", {
      userId: "late_user",
      freeCallsRemaining: 0,
      paidCredits: 0,
      totalCallsMade: 0,
      isSubscriber: false,
    });
    const second = await handler.handleDodoWebhook(payload, sig, raw);
    assert.equal(second.success, true);
    assert.equal(second.creditsAdded, 100);
    assert.equal(users.get("late_user").paidCredits, 100);

    // True duplicate still rejected after fulfillment.
    const third = await handler.handleDodoWebhook(payload, sig, raw);
    assert.equal(third.success, false);
    assert.match(third.error ?? "", /Duplicate webhook event/);
  });

  await t.test("Stripe customer.subscription.deleted revokes; updated activates", async () => {
    const store = new MemoryTokenStore(0);
    const handler = new PaymentWebhookHandler({ store, stripeWebhookSecret: stripeSecret });
    const signStripe = (payload: unknown): string => {
      const raw = JSON.stringify(payload);
      const ts = Math.floor(Date.now() / 1000).toString();
      const sig = crypto.createHmac("sha256", stripeSecret).update(`${ts}.${raw}`).digest("hex");
      return `t=${ts},v1=${sig}`;
    };

    store.setSubscription("stripe_cust", true);
    const deleted = {
      id: "evt_p8_stripe_del",
      type: "customer.subscription.deleted",
      data: { object: { customer: "stripe_cust" } },
    };
    const r1 = await handler.handleStripeWebhook(deleted, signStripe(deleted), JSON.stringify(deleted));
    assert.equal(r1.success, true);
    assert.equal(store.getUser("stripe_cust").isSubscriber, false);

    const updated = {
      id: "evt_p8_stripe_upd",
      type: "customer.subscription.updated",
      data: { object: { customer: "stripe_cust" } },
    };
    const r2 = await handler.handleStripeWebhook(updated, signStripe(updated), JSON.stringify(updated));
    assert.equal(r2.success, true);
    assert.equal(store.getUser("stripe_cust").isSubscriber, true);
  });
});
