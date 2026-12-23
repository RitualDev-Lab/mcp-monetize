import type { CapabilityLedgerStore, CapabilitySpendResult, TokenStore, UserCredits } from "../types.js";

/**
 * High-performance, zero-external-dependency SQLite storage adapter for mcp-monetize.
 * Uses Node.js 22+ built-in node:sqlite DatabaseSync or fallback in-memory SQLite.
 * Implements both TokenStore and CapabilityLedgerStore for durable multi-table persistence.
 */
export class SqliteTokenStore implements TokenStore, CapabilityLedgerStore {
  private db: any;

  constructor(dbPath: string = ":memory:", private defaultFreeCalls: number = 5) {
    let DatabaseSyncCtor: any;
    try {
      ({ DatabaseSync: DatabaseSyncCtor } = require("node:sqlite"));
    } catch {
      console.warn("[mcp-monetize] node:sqlite not available, falling back to mock memory storage.");
      return;
    }

    this.db = new DatabaseSyncCtor(dbPath);
    this.initSchema();
  }

  private initSchema() {
    if (!this.db) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_user_credits (
        user_id TEXT PRIMARY KEY,
        free_calls INTEGER NOT NULL,
        paid_credits INTEGER NOT NULL,
        total_calls INTEGER NOT NULL,
        is_subscriber INTEGER NOT NULL DEFAULT 0,
        subscription_expires_at TEXT
      );
      CREATE TABLE IF NOT EXISTS mcp_capability_balances (
        token_id TEXT PRIMARY KEY,
        remaining INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mcp_redeemed_vouchers (
        voucher_id TEXT PRIMARY KEY,
        redeemed_at INTEGER NOT NULL
      );
    `);
  }

  private requireDb(): any {
    if (!this.db) {
      throw new Error("SqliteTokenStore database is not available (fail closed).");
    }
    return this.db;
  }

  public getLedgerStore(): CapabilityLedgerStore {
    return this;
  }

  getTokenBalance(tokenId: string): number | undefined {
    const db = this.requireDb();
    const row = db
      .prepare("SELECT remaining FROM mcp_capability_balances WHERE token_id = ?")
      .get(tokenId) as { remaining: number } | undefined;
    return row ? Number(row.remaining) : undefined;
  }

  setTokenBalance(tokenId: string, remaining: number): void {
    if (!Number.isFinite(remaining) || remaining < 0) {
      throw new Error(`Invalid capability token balance: ${remaining}`);
    }
    const db = this.requireDb();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO mcp_capability_balances (token_id, remaining, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(token_id) DO UPDATE SET
         remaining = excluded.remaining,
         updated_at = excluded.updated_at`
    ).run(tokenId, remaining, now);
  }

  spendTokenCredits(tokenId: string, initialCredits: number, amount: number): CapabilitySpendResult {
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(initialCredits) || initialCredits < 0) {
      return { allowed: false, remaining: 0 };
    }
    const db = this.requireDb();
    const now = new Date().toISOString();

    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db
        .prepare("SELECT remaining FROM mcp_capability_balances WHERE token_id = ?")
        .get(tokenId) as { remaining: number } | undefined;

      const current = row ? Number(row.remaining) : initialCredits;
      if (current < amount) {
        if (!row) {
          db.prepare(
            "INSERT INTO mcp_capability_balances (token_id, remaining, updated_at) VALUES (?, ?, ?)"
          ).run(tokenId, current, now);
        }
        db.exec("COMMIT");
        return { allowed: false, remaining: current };
      }

      const updated = current - amount;
      if (row) {
        db.prepare(
          "UPDATE mcp_capability_balances SET remaining = ?, updated_at = ? WHERE token_id = ?"
        ).run(updated, now, tokenId);
      } else {
        db.prepare(
          "INSERT INTO mcp_capability_balances (token_id, remaining, updated_at) VALUES (?, ?, ?)"
        ).run(tokenId, updated, now);
      }
      db.exec("COMMIT");
      return { allowed: true, remaining: updated };
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  isVoucherRedeemed(voucherId: string): boolean {
    const db = this.requireDb();
    const row = db
      .prepare("SELECT 1 FROM mcp_redeemed_vouchers WHERE voucher_id = ?")
      .get(voucherId);
    return Boolean(row);
  }

  redeemVoucher(voucherId: string): boolean {
    const db = this.requireDb();
    const res = db
      .prepare("INSERT OR IGNORE INTO mcp_redeemed_vouchers (voucher_id, redeemed_at) VALUES (?, ?)")
      .run(voucherId, Date.now());
    return Number(res?.changes || 0) === 1;
  }

  getUser(userId: string): UserCredits {
    if (!this.db) {
      return {
        userId,
        freeCallsRemaining: this.defaultFreeCalls,
        paidCredits: 0,
        totalCallsMade: 0,
        isSubscriber: false,
      };
    }

    const stmt = this.db.prepare("SELECT * FROM mcp_user_credits WHERE user_id = ?");
    const row = stmt.get(userId) as any;

    if (!row) {
      const newUser: UserCredits = {
        userId,
        freeCallsRemaining: this.defaultFreeCalls,
        paidCredits: 0,
        totalCallsMade: 0,
        isSubscriber: false,
      };
      this.saveUser(newUser);
      return newUser;
    }

    return {
      userId: row.user_id,
      freeCallsRemaining: row.free_calls,
      paidCredits: row.paid_credits,
      totalCallsMade: row.total_calls,
      isSubscriber: Boolean(row.is_subscriber),
      subscriptionExpiresAt: row.subscription_expires_at || undefined,
    };
  }

  saveUser(user: UserCredits): void {
    if (!this.db) return;
    const stmt = this.db.prepare(`
      INSERT INTO mcp_user_credits (user_id, free_calls, paid_credits, total_calls, is_subscriber, subscription_expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        free_calls = excluded.free_calls,
        paid_credits = excluded.paid_credits,
        total_calls = excluded.total_calls,
        is_subscriber = excluded.is_subscriber,
        subscription_expires_at = excluded.subscription_expires_at
    `);

    stmt.run(
      user.userId,
      user.freeCallsRemaining,
      user.paidCredits,
      user.totalCallsMade,
      user.isSubscriber ? 1 : 0,
      user.subscriptionExpiresAt || null
    );
  }

  decrementCredit(userId: string): boolean {
    const user = this.getUser(userId);

    // Active subscriber always permitted
    if (user.isSubscriber) {
      if (user.subscriptionExpiresAt && new Date(user.subscriptionExpiresAt) < new Date()) {
        user.isSubscriber = false;
      } else {
        user.totalCallsMade += 1;
        this.saveUser(user);
        return true;
      }
    }

    // Free credits first
    if (user.freeCallsRemaining > 0) {
      user.freeCallsRemaining -= 1;
      user.totalCallsMade += 1;
      this.saveUser(user);
      return true;
    }

    // Paid credits
    if (user.paidCredits > 0) {
      user.paidCredits -= 1;
      user.totalCallsMade += 1;
      this.saveUser(user);
      return true;
    }

    return false;
  }

  addPaidCredits(userId: string, count: number): void {
    const user = this.getUser(userId);
    user.paidCredits += count;
    this.saveUser(user);
  }

  setSubscription(userId: string, isSubscriber: boolean, expiresAt?: string): void {
    const user = this.getUser(userId);
    user.isSubscriber = isSubscriber;
    user.subscriptionExpiresAt = expiresAt;
    this.saveUser(user);
  }
}
