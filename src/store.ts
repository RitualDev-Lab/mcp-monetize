import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CapabilityLedgerStore, CapabilitySpendResult, TokenStore, UserCredits } from "./types.js";

/**
 * Atomically writes a JSON-serializable object to disk with restrictive 0600 permissions.
 * Throws on I/O failure so callers can fail closed when persistence is required.
 */
export function writeJsonFileAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export function resolveDefaultLedgerPath(): string {
  const envPath = process.env.MCP_MONETIZE_LEDGER_PATH;
  if (envPath && envPath.trim().length > 0) {
    return envPath.trim();
  }
  return path.join(os.homedir(), ".mcp-monetize", "capability-ledger.json");
}

export function isCapabilityLedgerStore(obj: unknown): obj is CapabilityLedgerStore {
  return (
    typeof obj === "object" &&
    obj !== null &&
    typeof (obj as CapabilityLedgerStore).getTokenBalance === "function" &&
    typeof (obj as CapabilityLedgerStore).setTokenBalance === "function" &&
    typeof (obj as CapabilityLedgerStore).spendTokenCredits === "function" &&
    typeof (obj as CapabilityLedgerStore).isVoucherRedeemed === "function" &&
    typeof (obj as CapabilityLedgerStore).redeemVoucher === "function"
  );
}

/**
 * Explicit in-memory capability and voucher ledger (for ephemeral demos/tests only).
 */
export class MemoryCapabilityLedgerStore implements CapabilityLedgerStore {
  private tokenBalances: Map<string, number> = new Map();
  private redeemedVouchers: Set<string> = new Set();

  getTokenBalance(tokenId: string): number | undefined {
    return this.tokenBalances.get(tokenId);
  }

  setTokenBalance(tokenId: string, remaining: number): void {
    this.tokenBalances.set(tokenId, remaining);
  }

  spendTokenCredits(tokenId: string, initialCredits: number, amount: number): CapabilitySpendResult {
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(initialCredits) || initialCredits < 0) {
      return { allowed: false, remaining: 0 };
    }
    const hasEntry = this.tokenBalances.has(tokenId);
    const current = hasEntry ? this.tokenBalances.get(tokenId)! : initialCredits;
    if (current < amount) {
      if (!hasEntry) {
        this.tokenBalances.set(tokenId, current);
      }
      return { allowed: false, remaining: current };
    }
    const updated = current - amount;
    this.tokenBalances.set(tokenId, updated);
    return { allowed: true, remaining: updated };
  }

  isVoucherRedeemed(voucherId: string): boolean {
    return this.redeemedVouchers.has(voucherId);
  }

  redeemVoucher(voucherId: string): boolean {
    if (this.redeemedVouchers.has(voucherId)) {
      return false;
    }
    this.redeemedVouchers.add(voucherId);
    return true;
  }
}

interface CapabilityLedgerFileData {
  version: 1;
  tokens: Record<string, number>;
  vouchers: Record<string, number>;
}

/**
 * Durable atomic JSON file ledger for capability token balances and redeemed vouchers.
 * Fails closed on corrupted JSON or I/O errors and reloads from disk on mutations so
 * restarts and concurrent instances sharing the file cannot double-spend or replay.
 */
export class JsonFileCapabilityLedgerStore implements CapabilityLedgerStore {
  private readonly filePath: string;
  private cachedData?: CapabilityLedgerFileData;
  private cachedMtimeNs?: bigint;
  private cachedSize?: bigint;

  constructor(filePath?: string) {
    this.filePath = filePath || resolveDefaultLedgerPath();
  }

  public getFilePath(): string {
    return this.filePath;
  }

  private readState(forceReload: boolean = false): CapabilityLedgerFileData {
    let stat: fs.BigIntStats;
    try {
      stat = fs.statSync(this.filePath, { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.cachedData = undefined;
        this.cachedMtimeNs = undefined;
        this.cachedSize = undefined;
        return { version: 1, tokens: Object.create(null), vouchers: Object.create(null) };
      }
      throw err;
    }

    if (
      !forceReload &&
      this.cachedData !== undefined &&
      this.cachedMtimeNs === stat.mtimeNs &&
      this.cachedSize === stat.size
    ) {
      return this.cachedData;
    }

    const raw = fs.readFileSync(this.filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Corrupted capability ledger file: root must be a JSON object");
    }

    const obj = parsed as Record<string, unknown>;
    if (obj.tokens !== undefined && (!obj.tokens || typeof obj.tokens !== "object" || Array.isArray(obj.tokens))) {
      throw new Error("Corrupted capability ledger file: tokens must be an object");
    }
    if (
      obj.vouchers !== undefined &&
      (!obj.vouchers || typeof obj.vouchers !== "object" || Array.isArray(obj.vouchers))
    ) {
      throw new Error("Corrupted capability ledger file: vouchers must be an object");
    }

    const tokens: Record<string, number> = Object.create(null);
    if (obj.tokens) {
      for (const [k, v] of Object.entries(obj.tokens as Record<string, unknown>)) {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          throw new Error(`Corrupted capability ledger file: invalid balance for token ${k}`);
        }
        tokens[k] = v;
      }
    }

    const vouchers: Record<string, number> = Object.create(null);
    if (obj.vouchers) {
      for (const [k, v] of Object.entries(obj.vouchers as Record<string, unknown>)) {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          throw new Error(`Corrupted capability ledger file: invalid timestamp for voucher ${k}`);
        }
        vouchers[k] = v;
      }
    }

    const state: CapabilityLedgerFileData = { version: 1, tokens, vouchers };
    this.cachedData = state;
    this.cachedMtimeNs = stat.mtimeNs;
    this.cachedSize = stat.size;
    return state;
  }

  private writeState(state: CapabilityLedgerFileData): void {
    const serializable = {
      version: 1,
      tokens: { ...state.tokens },
      vouchers: { ...state.vouchers },
    };
    writeJsonFileAtomic(this.filePath, serializable);
    const stat = fs.statSync(this.filePath, { bigint: true });
    this.cachedData = state;
    this.cachedMtimeNs = stat.mtimeNs;
    this.cachedSize = stat.size;
  }

  getTokenBalance(tokenId: string): number | undefined {
    const state = this.readState(false);
    return Object.prototype.hasOwnProperty.call(state.tokens, tokenId) ? state.tokens[tokenId] : undefined;
  }

  setTokenBalance(tokenId: string, remaining: number): void {
    if (!Number.isFinite(remaining) || remaining < 0) {
      throw new Error(`Invalid capability token balance: ${remaining}`);
    }
    const state = this.readState(true);
    state.tokens[tokenId] = remaining;
    this.writeState(state);
  }

  spendTokenCredits(tokenId: string, initialCredits: number, amount: number): CapabilitySpendResult {
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(initialCredits) || initialCredits < 0) {
      return { allowed: false, remaining: 0 };
    }
    const state = this.readState(true);
    const hasEntry = Object.prototype.hasOwnProperty.call(state.tokens, tokenId);
    const current = hasEntry ? state.tokens[tokenId] : initialCredits;
    if (current < amount) {
      if (!hasEntry) {
        state.tokens[tokenId] = current;
        this.writeState(state);
      }
      return { allowed: false, remaining: current };
    }
    const updated = current - amount;
    state.tokens[tokenId] = updated;
    this.writeState(state);
    return { allowed: true, remaining: updated };
  }

  isVoucherRedeemed(voucherId: string): boolean {
    const state = this.readState(false);
    return Object.prototype.hasOwnProperty.call(state.vouchers, voucherId);
  }

  redeemVoucher(voucherId: string): boolean {
    const state = this.readState(true);
    if (Object.prototype.hasOwnProperty.call(state.vouchers, voucherId)) {
      return false;
    }
    state.vouchers[voucherId] = Date.now();
    this.writeState(state);
    return true;
  }
}

export class MemoryTokenStore implements TokenStore {
  private users: Map<string, UserCredits> = new Map();

  constructor(private defaultFreeCalls: number = 5) {}

  getUser(userId: string): UserCredits {
    let user = this.users.get(userId);
    if (!user) {
      user = {
        userId,
        freeCallsRemaining: this.defaultFreeCalls,
        paidCredits: 0,
        totalCallsMade: 0,
        isSubscriber: false,
      };
      this.users.set(userId, user);
    }
    return user;
  }

  saveUser(user: UserCredits): void {
    this.users.set(user.userId, user);
  }

  decrementCredit(userId: string): boolean {
    const user = this.getUser(userId);

    // Active subscriber always allowed
    if (user.isSubscriber) {
      if (user.subscriptionExpiresAt && new Date(user.subscriptionExpiresAt) < new Date()) {
        user.isSubscriber = false;
      } else {
        user.totalCallsMade += 1;
        this.saveUser(user);
        return true;
      }
    }

    // Use free tier first
    if (user.freeCallsRemaining > 0) {
      user.freeCallsRemaining -= 1;
      user.totalCallsMade += 1;
      this.saveUser(user);
      return true;
    }

    // Use paid credits
    if (user.paidCredits > 0) {
      user.paidCredits -= 1;
      user.totalCallsMade += 1;
      this.saveUser(user);
      return true;
    }

    // Credits exhausted
    return false;
  }

  addPaidCredits(userId: string, credits: number): void {
    const user = this.getUser(userId);
    user.paidCredits += credits;
    this.saveUser(user);
  }

  setSubscription(userId: string, isSubscriber: boolean, expiresAt?: string): void {
    const user = this.getUser(userId);
    user.isSubscriber = isSubscriber;
    user.subscriptionExpiresAt = expiresAt;
    this.saveUser(user);
  }
}

export class JsonFileTokenStore extends MemoryTokenStore {
  private filePath: string;
  private ledgerStore: JsonFileCapabilityLedgerStore;

  constructor(filePath?: string, defaultFreeCalls: number = 5) {
    super(defaultFreeCalls);
    this.filePath = filePath || path.join(process.cwd(), "mcp-credits.json");
    this.ledgerStore = new JsonFileCapabilityLedgerStore(`${this.filePath}.ledger.json`);
    this.loadFromFile();
  }

  public getLedgerStore(): CapabilityLedgerStore {
    return this.ledgerStore;
  }

  private loadFromFile(): void {
    if (fs.existsSync(this.filePath)) {
      try {
        const raw = fs.readFileSync(this.filePath, "utf8");
        const parsed = JSON.parse(raw);
        for (const [, val] of Object.entries(parsed)) {
          super.saveUser(val as UserCredits);
        }
      } catch (err) {
        console.warn("[mcp-monetize] Could not read credit file:", err);
      }
    }
  }

  private persistToFile(): void {
    try {
      const data: Record<string, UserCredits> = {};
      const keys = (this as any).users?.keys() || [];
      for (const k of keys) {
        data[k] = (this as any).users.get(k);
      }
      writeJsonFileAtomic(this.filePath, data);
    } catch (err) {
      console.warn("[mcp-monetize] Could not persist credit file:", err);
    }
  }

  override saveUser(user: UserCredits): void {
    super.saveUser(user);
    this.persistToFile();
  }
}
