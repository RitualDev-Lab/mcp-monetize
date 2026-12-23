import crypto from "node:crypto";
import type { CapabilityLedgerStore, CapabilitySpendResult } from "./types.js";
import {
  JsonFileCapabilityLedgerStore,
  MemoryCapabilityLedgerStore,
  resolveDefaultLedgerPath,
} from "./store.js";

export interface CapabilityTokenPayload {
  tokenId: string;
  issuer: string;
  subject: string;
  audience?: string;
  scopes: string[];
  creditsRemaining?: number;
  expiresAt: string;
  issuedAt: string;
  metadata?: Record<string, any>;
}

export interface CapabilityVerificationResult {
  valid: boolean;
  payload?: CapabilityTokenPayload;
  error?: string;
}

export interface McpCapabilityTokenManagerOptions {
  /** Durable capability ledger store (SQLite, Redis, JSON file, or custom) */
  ledgerStore?: CapabilityLedgerStore;
  /** Path to JSON ledger file when ledgerStore is not explicitly provided */
  persistPath?: string;
  /** Opt into process-local in-memory ledger (for ephemeral demos/tests only) */
  inMemory?: boolean;
}

function isPromiseLike<T>(val: unknown): val is Promise<T> {
  return typeof val === "object" && val !== null && typeof (val as Promise<T>).then === "function";
}

/**
 * High-performance, offline Cryptographic Capability Token Manager.
 * Enables client agents to present self-contained, pre-funded capability tokens
 * verified in < 0.2ms via HMAC-SHA256 authenticated tokens with durable server-side spend enforcement.
 */
export class McpCapabilityTokenManager {
  private secret: string;
  private ledgerStore: CapabilityLedgerStore;

  constructor(secret?: string, options?: McpCapabilityTokenManagerOptions) {
    const configuredSecret = secret || process.env.MCP_MONETIZE_SECRET;
    if (!configuredSecret || configuredSecret.length < 16) {
      throw new Error(
        "McpCapabilityTokenManager requires a secure secret key of at least 16 bytes (recommended 32+ bytes, configured via MCP_MONETIZE_SECRET or constructor options). Default hardcoded secrets are strictly rejected."
      );
    }
    this.secret = configuredSecret;

    if (options?.ledgerStore) {
      this.ledgerStore = options.ledgerStore;
    } else if (options?.inMemory) {
      this.ledgerStore = new MemoryCapabilityLedgerStore();
    } else if (options?.persistPath) {
      this.ledgerStore = new JsonFileCapabilityLedgerStore(options.persistPath);
    } else {
      this.ledgerStore = new JsonFileCapabilityLedgerStore(resolveDefaultLedgerPath());
    }
  }

  public getLedgerStore(): CapabilityLedgerStore {
    return this.ledgerStore;
  }

  private buildAndSignToken(
    payload: Omit<CapabilityTokenPayload, "tokenId" | "issuedAt" | "issuer"> & {
      tokenId?: string;
      issuedAt?: string;
      issuer?: string;
    }
  ): { fullPayload: CapabilityTokenPayload; token: string } {
    const fullPayload: CapabilityTokenPayload = {
      tokenId: payload.tokenId || `cap_${crypto.randomBytes(16).toString("hex")}`,
      issuer: payload.issuer || "ritualdev-mcp-monetize",
      subject: payload.subject,
      audience: payload.audience || "*",
      scopes: payload.scopes || ["tool:all"],
      creditsRemaining: payload.creditsRemaining,
      expiresAt: payload.expiresAt,
      issuedAt: payload.issuedAt || new Date().toISOString(),
      metadata: payload.metadata,
    };

    const serialized = JSON.stringify(fullPayload);
    const encodedPayload = Buffer.from(serialized, "utf8").toString("base64url");
    const signature = crypto
      .createHmac("sha256", this.secret)
      .update(`v4.local.${encodedPayload}`)
      .digest("base64url");

    return { fullPayload, token: `v4.local.${encodedPayload}.${signature}` };
  }

  /**
   * Issues a signed, tamper-proof capability token in PASETO v4.local style format.
   * Format: v4.local.<base64url-payload>.<hmac-sha256>
   */
  issueToken(
    payload: Omit<CapabilityTokenPayload, "tokenId" | "issuedAt" | "issuer"> & {
      tokenId?: string;
      issuedAt?: string;
      issuer?: string;
    }
  ): string {
    const { fullPayload, token } = this.buildAndSignToken(payload);

    if (fullPayload.creditsRemaining !== undefined) {
      const existing = this.ledgerStore.getTokenBalance(fullPayload.tokenId);
      if (isPromiseLike(existing)) {
        (existing as Promise<unknown>).catch(() => {});
        throw new Error("Async CapabilityLedgerStore requires issueTokenAsync()");
      }
      if (existing === undefined) {
        const setRes = this.ledgerStore.setTokenBalance(fullPayload.tokenId, fullPayload.creditsRemaining);
        if (isPromiseLike(setRes)) {
          (setRes as Promise<unknown>).catch(() => {});
          throw new Error("Async CapabilityLedgerStore requires issueTokenAsync()");
        }
      }
    }

    return token;
  }

  /**
   * Async variant of issueToken supporting both sync and async (e.g. Redis) ledger stores.
   */
  async issueTokenAsync(
    payload: Omit<CapabilityTokenPayload, "tokenId" | "issuedAt" | "issuer"> & {
      tokenId?: string;
      issuedAt?: string;
      issuer?: string;
    }
  ): Promise<string> {
    const { fullPayload, token } = this.buildAndSignToken(payload);

    if (fullPayload.creditsRemaining !== undefined) {
      const existing = await Promise.resolve(this.ledgerStore.getTokenBalance(fullPayload.tokenId));
      if (existing === undefined) {
        await Promise.resolve(this.ledgerStore.setTokenBalance(fullPayload.tokenId, fullPayload.creditsRemaining));
      }
    }

    return token;
  }

  /**
   * Atomically debits credits from the durable capability token ledger.
   * Fails closed if the ledger store errors or is async-only.
   */
  spendToken(tokenId: string, initialCredits?: number, amount: number = 1): CapabilitySpendResult {
    if (initialCredits === undefined) {
      // Untracked / unlimited scope (e.g. active subscription)
      return { allowed: true, remaining: -1 };
    }
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(initialCredits) || initialCredits < 0) {
      return { allowed: false, remaining: 0 };
    }

    try {
      const result = this.ledgerStore.spendTokenCredits(tokenId, initialCredits, amount);
      if (isPromiseLike(result)) {
        (result as Promise<unknown>).catch(() => {});
        return { allowed: false, remaining: 0 };
      }
      return result;
    } catch {
      return { allowed: false, remaining: 0 };
    }
  }

  /**
   * Async variant of spendToken supporting both sync and async (e.g. Redis) ledger stores.
   * Fails closed if the ledger store errors.
   */
  async spendTokenAsync(
    tokenId: string,
    initialCredits?: number,
    amount: number = 1
  ): Promise<CapabilitySpendResult> {
    if (initialCredits === undefined) {
      return { allowed: true, remaining: -1 };
    }
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(initialCredits) || initialCredits < 0) {
      return { allowed: false, remaining: 0 };
    }

    try {
      return await Promise.resolve(this.ledgerStore.spendTokenCredits(tokenId, initialCredits, amount));
    } catch {
      return { allowed: false, remaining: 0 };
    }
  }

  private verifyTokenCore(token: string, requiredScope?: string): CapabilityVerificationResult {
    if (!token || typeof token !== "string") {
      return { valid: false, error: "Empty or invalid token type" };
    }

    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "v4" || parts[1] !== "local") {
      return { valid: false, error: "Malformed capability token structure (expected v4.local.<payload>.<sig>)" };
    }

    const [, , encodedPayload, receivedSig] = parts;

    try {
      // 1. Verify cryptographic signature with constant-time comparison
      const expectedSig = crypto
        .createHmac("sha256", this.secret)
        .update(`v4.local.${encodedPayload}`)
        .digest("base64url");

      const sigBuffer = Buffer.from(receivedSig);
      const expectedBuffer = Buffer.from(expectedSig);

      if (sigBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(sigBuffer, expectedBuffer)) {
        return { valid: false, error: "Cryptographic signature mismatch. Token is forged or invalid." };
      }

      // 2. Decode and parse payload
      const jsonStr = Buffer.from(encodedPayload, "base64url").toString("utf8");
      const payload: CapabilityTokenPayload = JSON.parse(jsonStr);

      if (!payload || typeof payload !== "object" || typeof payload.tokenId !== "string" || !payload.tokenId) {
        return { valid: false, error: "Malformed capability token payload" };
      }

      // 3. Expiration validation (fail without echoing payload)
      const expiresMs = new Date(payload.expiresAt).getTime();
      if (!Number.isFinite(expiresMs) || expiresMs < Date.now()) {
        return { valid: false, error: "Capability token has expired" };
      }

      // 4. Scope authorization check
      if (requiredScope) {
        const scopes = Array.isArray(payload.scopes) ? payload.scopes : [];
        const hasScope =
          scopes.includes("*") ||
          scopes.includes("tool:all") ||
          scopes.includes(requiredScope) ||
          scopes.some((s) => typeof s === "string" && s.endsWith(":*") && requiredScope.startsWith(s.slice(0, -1)));

        if (!hasScope) {
          return {
            valid: false,
            error: "Insufficient capability scope for this operation.",
          };
        }
      }

      return { valid: true, payload };
    } catch {
      return { valid: false, error: "Failed to decode capability token payload" };
    }
  }

  /**
   * Verifies capability token integrity, validity, and scope in sub-millisecond execution.
   * Returns generic errors without echoing internal security scopes to clients.
   */
  verifyToken(token: string, requiredScope?: string): CapabilityVerificationResult {
    const core = this.verifyTokenCore(token, requiredScope);
    if (!core.valid || !core.payload) {
      return core;
    }

    if (core.payload.creditsRemaining !== undefined) {
      try {
        const ledgerBalance = this.ledgerStore.getTokenBalance(core.payload.tokenId);
        if (isPromiseLike(ledgerBalance)) {
          (ledgerBalance as Promise<unknown>).catch(() => {});
          return { valid: false, error: "Async capability ledger requires verifyTokenAsync()" };
        }
        if (ledgerBalance !== undefined) {
          core.payload.creditsRemaining = ledgerBalance;
        }
      } catch {
        return { valid: false, error: "Capability ledger unavailable or corrupted" };
      }
    }

    return core;
  }

  /**
   * Async variant of verifyToken supporting both sync and async (e.g. Redis) ledger stores.
   */
  async verifyTokenAsync(token: string, requiredScope?: string): Promise<CapabilityVerificationResult> {
    const core = this.verifyTokenCore(token, requiredScope);
    if (!core.valid || !core.payload) {
      return core;
    }

    if (core.payload.creditsRemaining !== undefined) {
      try {
        const ledgerBalance = await Promise.resolve(this.ledgerStore.getTokenBalance(core.payload.tokenId));
        if (ledgerBalance !== undefined) {
          core.payload.creditsRemaining = ledgerBalance;
        }
      } catch {
        return { valid: false, error: "Capability ledger unavailable or corrupted" };
      }
    }

    return core;
  }
}

// Backwards-compatible export alias
export { McpCapabilityTokenManager as PasetoCapabilityManager };
