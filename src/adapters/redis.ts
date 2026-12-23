import type { CapabilityLedgerStore, CapabilitySpendResult, TokenStore, UserCredits } from "../types.js";

export interface UpstashRedisOptions {
  url: string;
  token: string;
  keyPrefix?: string;
  defaultFreeCalls?: number;
}

const SPEND_TOKEN_LUA = `
local cur = redis.call('GET', KEYS[1])
local existed = 1
if not cur then
  cur = tonumber(ARGV[1])
  existed = 0
else
  cur = tonumber(cur)
end
local amt = tonumber(ARGV[2])
if cur < amt then
  if existed == 0 then
    redis.call('SET', KEYS[1], tostring(cur))
  end
  return {0, cur}
end
local updated = cur - amt
redis.call('SET', KEYS[1], tostring(updated))
return {1, updated}
`;

/**
 * Serverless-compatible Redis Token Store for Upstash or standard HTTP Redis proxies.
 * Implements both TokenStore and CapabilityLedgerStore for multi-replica atomic persistence.
 */
export class UpstashRedisTokenStore implements TokenStore, CapabilityLedgerStore {
  private url: string;
  private token: string;
  private prefix: string;
  private defaultFreeCalls: number;

  constructor(options: UpstashRedisOptions) {
    this.url = options.url.replace(/\/$/, "");
    this.token = options.token;
    this.prefix = options.keyPrefix || "mcp_credits:";
    this.defaultFreeCalls = options.defaultFreeCalls ?? 5;
  }

  public getLedgerStore(): CapabilityLedgerStore {
    return this;
  }

  private async command(cmd: string, ...args: any[]): Promise<any> {
    const res = await fetch(`${this.url}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([cmd, ...args]),
    });
    if (!res.ok) {
      throw new Error(`Upstash Redis HTTP error: ${res.status} ${res.statusText}`);
    }
    const json = (await res.json()) as any;
    if (json?.error) {
      throw new Error(`Upstash Redis command error (${cmd}): ${json.error}`);
    }
    return json.result;
  }

  async getTokenBalance(tokenId: string): Promise<number | undefined> {
    const raw = await this.command("GET", `${this.prefix}cap:${tokenId}`);
    if (raw === null || raw === undefined) return undefined;
    const num = Number(raw);
    if (!Number.isFinite(num)) {
      throw new Error(`Invalid capability balance stored in Redis for token ${tokenId}`);
    }
    return num;
  }

  async setTokenBalance(tokenId: string, remaining: number): Promise<void> {
    if (!Number.isFinite(remaining) || remaining < 0) {
      throw new Error(`Invalid capability token balance: ${remaining}`);
    }
    await this.command("SET", `${this.prefix}cap:${tokenId}`, String(remaining));
  }

  async spendTokenCredits(tokenId: string, initialCredits: number, amount: number): Promise<CapabilitySpendResult> {
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(initialCredits) || initialCredits < 0) {
      return { allowed: false, remaining: 0 };
    }
    const key = `${this.prefix}cap:${tokenId}`;
    const result = await this.command("EVAL", SPEND_TOKEN_LUA, 1, key, String(initialCredits), String(amount));
    if (!Array.isArray(result) || result.length < 2) {
      throw new Error("Unexpected Redis EVAL response during capability token spend");
    }
    return {
      allowed: Number(result[0]) === 1,
      remaining: Number(result[1]),
    };
  }

  async isVoucherRedeemed(voucherId: string): Promise<boolean> {
    const res = await this.command("EXISTS", `${this.prefix}voucher:${voucherId}`);
    return Number(res) === 1;
  }

  async redeemVoucher(voucherId: string): Promise<boolean> {
    const res = await this.command("SET", `${this.prefix}voucher:${voucherId}`, String(Date.now()), "NX");
    return res === "OK";
  }

  async getUser(userId: string): Promise<UserCredits> {
    const key = `${this.prefix}${userId}`;
    const raw = await this.command("GET", key);

    if (!raw) {
      const newUser: UserCredits = {
        userId,
        freeCallsRemaining: this.defaultFreeCalls,
        paidCredits: 0,
        totalCallsMade: 0,
        isSubscriber: false,
      };
      await this.saveUser(newUser);
      return newUser;
    }

    try {
      return typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      return {
        userId,
        freeCallsRemaining: this.defaultFreeCalls,
        paidCredits: 0,
        totalCallsMade: 0,
        isSubscriber: false,
      };
    }
  }

  async saveUser(user: UserCredits): Promise<void> {
    const key = `${this.prefix}${user.userId}`;
    await this.command("SET", key, JSON.stringify(user));
  }

  async decrementCredit(userId: string): Promise<boolean> {
    const user = await this.getUser(userId);

    // Active subscription
    if (user.isSubscriber) {
      if (user.subscriptionExpiresAt && new Date(user.subscriptionExpiresAt) < new Date()) {
        user.isSubscriber = false;
      } else {
        user.totalCallsMade += 1;
        await this.saveUser(user);
        return true;
      }
    }

    // Free tier
    if (user.freeCallsRemaining > 0) {
      user.freeCallsRemaining -= 1;
      user.totalCallsMade += 1;
      await this.saveUser(user);
      return true;
    }

    // Paid credits
    if (user.paidCredits > 0) {
      user.paidCredits -= 1;
      user.totalCallsMade += 1;
      await this.saveUser(user);
      return true;
    }

    return false;
  }

  async addPaidCredits(userId: string, count: number): Promise<void> {
    const user = await this.getUser(userId);
    user.paidCredits += count;
    await this.saveUser(user);
  }
}
