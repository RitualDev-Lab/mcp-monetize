import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface ClearinghouseTransaction {
  id: string;
  userId: string;
  toolId: string;
  creditsDebited: number;
  platformFeeCredits: number;
  creatorPayoutCredits: number;
  creatorWallet: string;
  timestamp: number;
  latencyMs: number;
}

export interface ClearinghouseStats {
  totalTransactions: number;
  totalCreditsDebited: number;
  totalPlatformFees: number;
  totalCreatorPayouts: number;
  p99LatencyMs: number;
}

export interface CreatorPayoutReport {
  creatorWallet: string;
  totalPayoutCredits: number;
  transactions: number;
  firstTransactionAt?: number;
  lastTransactionAt?: number;
}

export interface ClearinghouseOptions {
  /** Platform fee fraction (default 0.035). Must be within [0, 1). */
  platformFeePercentage?: number;
  /** JSON file path for durable balances/ledger (Phase 8). Omit = in-memory. */
  filePath?: string;
  /** Latency samples retained for p99 (default 500). */
  maxLatencySamples?: number;
}

interface PersistedClearinghouseState {
  userBalances: Record<string, number>;
  creatorBalances: Record<string, number>;
  transactions: ClearinghouseTransaction[];
  latencies: number[];
  platformFeePercentage: number;
}

export class EdgeBillingClearinghouse {
  private transactions: Map<string, ClearinghouseTransaction> = new Map();
  private userBalances: Map<string, number> = new Map();
  private creatorBalances: Map<string, number> = new Map();
  private latencies: number[] = [];
  public static readonly PLATFORM_FEE_PERCENTAGE = 0.035; // 3.5% default platform cut
  private readonly platformFeePercentage: number;
  private readonly filePath?: string;
  private readonly maxLatencySamples: number;

  constructor(options: ClearinghouseOptions = {}) {
    const fee = options.platformFeePercentage ?? EdgeBillingClearinghouse.PLATFORM_FEE_PERCENTAGE;
    if (!Number.isFinite(fee) || fee < 0 || fee >= 1) {
      throw new Error(
        `EdgeBillingClearinghouse platformFeePercentage must be within [0, 1); got ${fee}`,
      );
    }
    this.platformFeePercentage = fee;
    this.filePath = options.filePath;
    this.maxLatencySamples = options.maxLatencySamples ?? 500;
    if (this.filePath) this.loadFromFile();
  }

  public getPlatformFeePercentage(): number {
    return this.platformFeePercentage;
  }

  /** Durable state snapshot (balances + ledger) as plain JSON-able data. */
  public exportState(): PersistedClearinghouseState {
    return {
      userBalances: Object.fromEntries(this.userBalances),
      creatorBalances: Object.fromEntries(this.creatorBalances),
      transactions: [...this.transactions.values()],
      latencies: [...this.latencies],
      platformFeePercentage: this.platformFeePercentage,
    };
  }

  /** Restore balances/ledger (e.g. after restart with a new instance). */
  public importState(state: PersistedClearinghouseState): void {
    this.userBalances = new Map(Object.entries(state.userBalances ?? {}));
    this.creatorBalances = new Map(Object.entries(state.creatorBalances ?? {}));
    this.transactions = new Map(
      (state.transactions ?? []).map((tx) => [tx.id, tx] as const),
    );
    this.latencies = [...(state.latencies ?? [])].slice(-this.maxLatencySamples);
  }

  private loadFromFile(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      this.importState(JSON.parse(raw) as PersistedClearinghouseState);
    } catch (err) {
      console.warn("[mcp-monetize] Could not read clearinghouse file:", err);
    }
  }

  private persistToFile(): void {
    if (!this.filePath) return;
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tempPath, JSON.stringify(this.exportState(), null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.renameSync(tempPath, this.filePath);
    } catch (err) {
      console.warn("[mcp-monetize] Could not persist clearinghouse file:", err);
    }
  }

  public depositCredits(userId: string, credits: number): number {
    if (!Number.isFinite(credits) || credits <= 0) {
      throw new Error(`depositCredits requires a positive finite credit amount; got ${credits}`);
    }
    const current = this.userBalances.get(userId) || 0;
    const updated = current + credits;
    this.userBalances.set(userId, updated);
    this.persistToFile();
    return updated;
  }

  public getBalance(userId: string): number {
    return this.userBalances.get(userId) || 0;
  }

  public getCreatorBalance(creatorWallet: string): number {
    return this.creatorBalances.get(creatorWallet) || 0;
  }

  /**
   * Atomically debits user credits, deducts the platform cut, and credits
   * the tool creator. Fee = max(1, round(cost * feePercentage)), matching
   * the historical 3.5% default exactly. Benchmarked <15ms P99.
   */
  public async processToolCallDebit(params: {
    userId: string;
    toolId: string;
    creditsCost: number;
    creatorWallet: string;
  }): Promise<{ success: boolean; transaction?: ClearinghouseTransaction; error?: string }> {
    if (!Number.isFinite(params.creditsCost) || params.creditsCost <= 0) {
      return { success: false, error: `Invalid creditsCost: ${params.creditsCost}` };
    }
    const startTime = performance.now();
    const currentBalance = this.userBalances.get(params.userId) || 0;

    if (currentBalance < params.creditsCost) {
      return {
        success: false,
        error: "Insufficient Universal MCP Credits. Please top up your balance at https://ritualdev.in/credits",
      };
    }

    // Deduct user balance
    this.userBalances.set(params.userId, currentBalance - params.creditsCost);

    // Calculate platform fee (min 1 credit, never exceeds the debit)
    const platformFee = Math.min(
      params.creditsCost,
      Math.max(1, Math.round(params.creditsCost * this.platformFeePercentage)),
    );
    const creatorPayout = params.creditsCost - platformFee;

    // Credit creator balance
    const currentCreator = this.creatorBalances.get(params.creatorWallet) || 0;
    this.creatorBalances.set(params.creatorWallet, currentCreator + creatorPayout);

    const endTime = performance.now();
    const latencyMs = Number((endTime - startTime).toFixed(3));
    this.latencies.push(latencyMs);
    if (this.latencies.length > this.maxLatencySamples) this.latencies.shift();

    const transaction: ClearinghouseTransaction = {
      id: `tx_${crypto.randomUUID()}`,
      userId: params.userId,
      toolId: params.toolId,
      creditsDebited: params.creditsCost,
      platformFeeCredits: platformFee,
      creatorPayoutCredits: creatorPayout,
      creatorWallet: params.creatorWallet,
      timestamp: Date.now(),
      latencyMs,
    };

    this.transactions.set(transaction.id, transaction);
    this.persistToFile();

    return {
      success: true,
      transaction,
    };
  }

  /** Per-creator payout totals over the retained ledger (for statements). */
  public getCreatorPayoutReport(creatorWallet: string): CreatorPayoutReport {
    let total = 0;
    let count = 0;
    let first: number | undefined;
    let last: number | undefined;
    for (const tx of this.transactions.values()) {
      if (tx.creatorWallet !== creatorWallet) continue;
      total += tx.creatorPayoutCredits;
      count += 1;
      first = first === undefined ? tx.timestamp : Math.min(first, tx.timestamp);
      last = last === undefined ? tx.timestamp : Math.max(last, tx.timestamp);
    }
    return {
      creatorWallet,
      totalPayoutCredits: total,
      transactions: count,
      firstTransactionAt: first,
      lastTransactionAt: last,
    };
  }

  /** All creator wallets with a non-zero payout balance, sorted for payout runs. */
  public listCreatorPayouts(): CreatorPayoutReport[] {
    return [...this.creatorBalances.keys()]
      .map((wallet) => this.getCreatorPayoutReport(wallet))
      .filter((r) => r.totalPayoutCredits > 0)
      .sort((a, b) => b.totalPayoutCredits - a.totalPayoutCredits);
  }

  public getStats(): ClearinghouseStats {
    let totalCredits = 0;
    let totalFees = 0;
    let totalPayouts = 0;

    for (const tx of this.transactions.values()) {
      totalCredits += tx.creditsDebited;
      totalFees += tx.platformFeeCredits;
      totalPayouts += tx.creatorPayoutCredits;
    }

    const sorted = [...this.latencies].sort((a, b) => a - b);
    const p99 = sorted.length > 0 ? sorted[Math.floor(sorted.length * 0.99)] : 0;

    return {
      totalTransactions: this.transactions.size,
      totalCreditsDebited: totalCredits,
      totalPlatformFees: totalFees,
      totalCreatorPayouts: totalPayouts,
      p99LatencyMs: p99,
    };
  }
}
