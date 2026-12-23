import crypto from "node:crypto";
import type { CapabilityLedgerStore } from "./types.js";
import {
  JsonFileCapabilityLedgerStore,
  MemoryCapabilityLedgerStore,
  resolveDefaultLedgerPath,
} from "./store.js";

export interface UniversalCreditPack {
  id: "STARTER_PACK" | "PRO_PACK" | "ENTERPRISE_PACK";
  name: string;
  priceUsd: number;
  credits: number;
  bonusPercentage: number;
}

export const UNIVERSAL_CREDIT_PACKS: Record<string, UniversalCreditPack> = {
  STARTER_PACK: {
    id: "STARTER_PACK",
    name: "Starter Credits",
    priceUsd: 5.0,
    credits: 500,
    bonusPercentage: 0,
  },
  PRO_PACK: {
    id: "PRO_PACK",
    name: "Pro Developer Credits",
    priceUsd: 20.0,
    credits: 2500, // 25% bonus credits
    bonusPercentage: 25,
  },
  ENTERPRISE_PACK: {
    id: "ENTERPRISE_PACK",
    name: "Enterprise Pool Credits",
    priceUsd: 50.0,
    credits: 7000, // 40% bonus credits
    bonusPercentage: 40,
  },
};

export interface SignedCreditVoucher {
  voucherId: string;
  userId: string;
  packId: string;
  credits: number;
  issuedAt: number;
  expiresAt: number;
  signature: string;
}

export interface UniversalCreditsManagerOptions {
  /** Durable ledger store for redeemed voucher replay protection */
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
 * Universal Pre-Paid MCP Credits Voucher Manager.
 * Features constant-time HMAC verification, durable replay defense, and zero hardcoded fallback secrets.
 */
export class UniversalCreditsManager {
  private signingSecret: string;
  private ledgerStore: CapabilityLedgerStore;

  constructor(signingSecret?: string, options?: UniversalCreditsManagerOptions) {
    const secret = signingSecret || process.env.MCP_MONETIZE_SECRET;
    if (!secret || secret.length < 16) {
      throw new Error(
        "UniversalCreditsManager requires a secure secret of at least 16 bytes (recommended 32+ bytes, configured via constructor or MCP_MONETIZE_SECRET env variable). Default hardcoded secrets are strictly prohibited."
      );
    }
    this.signingSecret = secret;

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

  public mintVoucher(userId: string, packId: "STARTER_PACK" | "PRO_PACK" | "ENTERPRISE_PACK"): SignedCreditVoucher {
    const pack = UNIVERSAL_CREDIT_PACKS[packId];
    if (!pack) throw new Error(`Invalid credit pack ID: ${packId}`);

    const voucherId = `vouch_${crypto.randomUUID()}`;
    const issuedAt = Date.now();
    const expiresAt = issuedAt + 365 * 24 * 60 * 60 * 1000; // 1 year validity

    const payload = `${voucherId}:${userId}:${pack.credits}:${issuedAt}:${expiresAt}`;
    const signature = crypto.createHmac("sha256", this.signingSecret).update(payload).digest("hex");

    return {
      voucherId,
      userId,
      packId,
      credits: pack.credits,
      issuedAt,
      expiresAt,
      signature,
    };
  }

  private verifyVoucherSignatureAndExpiry(voucher: SignedCreditVoucher): boolean {
    if (!voucher || !voucher.voucherId || !voucher.signature) {
      return false;
    }

    if (!Number.isFinite(voucher.expiresAt) || Date.now() > voucher.expiresAt) {
      return false;
    }

    const payload = `${voucher.voucherId}:${voucher.userId}:${voucher.credits}:${voucher.issuedAt}:${voucher.expiresAt}`;
    const expectedSig = crypto.createHmac("sha256", this.signingSecret).update(payload).digest("hex");

    const sigBuf = Buffer.from(voucher.signature);
    const expBuf = Buffer.from(expectedSig);

    // Prevent throwing when buffers are different lengths
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return false;
    }

    return true;
  }

  /**
   * Cryptographically verifies a credit voucher.
   * Performs constant-time comparison, bounds checking, and durable replay verification.
   * Fails closed if the ledger store errors or is async-only.
   */
  public verifyVoucher(voucher: SignedCreditVoucher, options?: { autoRedeem?: boolean }): boolean {
    if (!this.verifyVoucherSignatureAndExpiry(voucher)) {
      return false;
    }

    try {
      if (options?.autoRedeem) {
        const redeemed = this.ledgerStore.redeemVoucher(voucher.voucherId);
        if (isPromiseLike(redeemed)) {
          (redeemed as Promise<unknown>).catch(() => {});
          return false;
        }
        return Boolean(redeemed);
      }

      const alreadyRedeemed = this.ledgerStore.isVoucherRedeemed(voucher.voucherId);
      if (isPromiseLike(alreadyRedeemed)) {
        (alreadyRedeemed as Promise<unknown>).catch(() => {});
        return false;
      }
      return !alreadyRedeemed;
    } catch {
      return false;
    }
  }

  /**
   * Async variant of verifyVoucher supporting both sync and async (e.g. Redis) ledger stores.
   */
  public async verifyVoucherAsync(
    voucher: SignedCreditVoucher,
    options?: { autoRedeem?: boolean }
  ): Promise<boolean> {
    if (!this.verifyVoucherSignatureAndExpiry(voucher)) {
      return false;
    }

    try {
      if (options?.autoRedeem) {
        const redeemed = await Promise.resolve(this.ledgerStore.redeemVoucher(voucher.voucherId));
        return Boolean(redeemed);
      }

      const alreadyRedeemed = await Promise.resolve(this.ledgerStore.isVoucherRedeemed(voucher.voucherId));
      return !alreadyRedeemed;
    } catch {
      return false;
    }
  }

  /**
   * Atomically verifies and redeems a credit voucher.
   * Prevents repeated redemptions of the same voucher across restarts.
   */
  public redeemVoucher(voucher: SignedCreditVoucher): boolean {
    return this.verifyVoucher(voucher, { autoRedeem: true });
  }

  public async redeemVoucherAsync(voucher: SignedCreditVoucher): Promise<boolean> {
    return this.verifyVoucherAsync(voucher, { autoRedeem: true });
  }

  public isRedeemed(voucherId: string): boolean {
    try {
      const res = this.ledgerStore.isVoucherRedeemed(voucherId);
      if (isPromiseLike(res)) {
        (res as Promise<unknown>).catch(() => {});
        return true; // Fail closed
      }
      return Boolean(res);
    } catch {
      return true; // Fail closed
    }
  }

  public async isRedeemedAsync(voucherId: string): Promise<boolean> {
    try {
      return Boolean(await Promise.resolve(this.ledgerStore.isVoucherRedeemed(voucherId)));
    } catch {
      return true; // Fail closed
    }
  }
}
