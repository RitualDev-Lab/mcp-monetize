export type PaymentProvider = "dodo" | "stripe" | "custom";

export interface UserCredits {
  userId: string;
  freeCallsRemaining: number;
  paidCredits: number;
  totalCallsMade: number;
  isSubscriber: boolean;
  subscriptionExpiresAt?: string;
}

export interface TokenStore {
  getUser(userId: string): Promise<UserCredits | null> | UserCredits | null;
  saveUser(user: UserCredits): Promise<void> | void;
  decrementCredit(userId: string): Promise<boolean> | boolean;
}

export interface CapabilitySpendResult {
  allowed: boolean;
  remaining: number;
}

export interface CapabilityLedgerStore {
  getTokenBalance(tokenId: string): Promise<number | undefined> | number | undefined;
  setTokenBalance(tokenId: string, remaining: number): Promise<void> | void;
  spendTokenCredits(
    tokenId: string,
    initialCredits: number,
    amount: number
  ): Promise<CapabilitySpendResult> | CapabilitySpendResult;
  isVoucherRedeemed(voucherId: string): Promise<boolean> | boolean;
  redeemVoucher(voucherId: string): Promise<boolean> | boolean;
}

export interface McpMonetizeOptions {
  /** Payment gateway provider (defaults to 'dodo') */
  provider?: PaymentProvider;
  /** Checkout or top-up payment URL (e.g. Dodo Payments product link or Stripe Payment Link) */
  checkoutUrl: string | ((userId: string) => string);
  /** Number of complimentary calls given to a new user before paywall activates (default: 5) */
  freeTierCalls?: number;
  /** Human-readable price or unit description (e.g. "$0.05 / query" or "$9 / month") */
  priceLabel?: string;
  /** Custom function to derive the user or workspace ID from tool call arguments or headers */
  getUserId?: (args: Record<string, any>, extra?: any) => string;
  /** Storage adapter for persistence. Defaults to in-memory store */
  store?: TokenStore;
  /** Custom paywall markdown generator */
  customPaywallMessage?: (info: { userId: string; checkoutUrl: string; priceLabel: string }) => string;
  /** Cryptographic signing secret for PASETO capability tokens */
  capabilitySecret?: string;
  /** Custom capability token manager instance */
  capabilityManager?: any;
  /** Durable ledger store for capability token balances and redeemed vouchers */
  capabilityLedgerStore?: CapabilityLedgerStore;
  /** File path for JSON capability ledger persistence (when capabilityLedgerStore is not set) */
  capabilityPersistPath?: string;
  /** Required capability scope for this specific tool (e.g. 'tool:search') */
  requiredScope?: string;
  /** Whether to allow client-supplied userId/apiKey in tool arguments (defaults to false; opt-in only for dev/single-tenant) */
  allowClientSuppliedUserId?: boolean;
}

export interface McpToolCallResult {
  content: Array<{
    type: "text";
    text: string;
  }>;
  isError?: boolean;
}
