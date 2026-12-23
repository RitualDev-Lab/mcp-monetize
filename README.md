# 💳 mcp-monetize

> **Drop-in billing, credit tracking, and paywall middleware for Model Context Protocol (MCP) servers.**  
> Monetize your AI agent tools in 3 lines of code with [Dodo Payments](https://dodopayments.com) & Stripe.

[![npm version](https://img.shields.io/badge/npm-v0.1.5-blue.svg)](https://www.npmjs.com/package/@ritualdev-lab/mcp-monetize)
[![PyPI version](https://img.shields.io/badge/PyPI-v0.1.3-blue.svg)](https://pypi.org/project/mcp-monetize/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![MCP Compatible](https://img.shields.io/badge/MCP-1.0%2B-purple.svg)](https://modelcontextprotocol.io)
[![Launch on MCPShelf](https://img.shields.io/badge/Promote-MCPShelf_Boost-f59e0b.svg)](https://mcp.ritualdev.in/boost.html)

### Zero-Config 5-Second Demo (PASETO v4 Roundtrip & Paywall Snippet)

Try it immediately with zero config, no `.env`, and no static secrets:

```bash
npx -y @ritualdev-lab/mcp-monetize demo
```

**Expected output:**

```text
mcp-monetize v0.1.5 — Zero-Config PASETO v4 Demo
Ephemeral 32-byte secret generated in memory (zero config, never persisted).

Issued Token : v4.local.<base64url-payload>.<hmac-sha256>
Verification : VALID | Subject: usr_demo_91 | Scopes: [tool:query_stock_valuation, tool:exec] | Balance: 100 credits
Timing       : issue ~0.07ms + verify ~0.08ms = ~0.15ms

--- Shareable Markdown Paywall Snippet ---
🔒 **Usage Limit Reached for `query_stock_valuation`**
...
Next step: Initialize a local .env and 32-byte secret key:
  npx -y @ritualdev-lab/mcp-monetize init
```

- **Machine-readable / shareable formats:** `npx -y @ritualdev-lab/mcp-monetize demo --json` or `demo --markdown`
- **Runtime & env diagnostics:** `npx -y @ritualdev-lab/mcp-monetize doctor`
- **Install & Run Options (`Node.js >= 20.0.0`, `Python >= 3.10` on Linux, macOS, Windows):**
  - **Try without installing (`npx`):** `npx -y @ritualdev-lab/mcp-monetize demo` (or `doctor`, `init`, `token issue`)
  - **Global CLI (`npm install -g`):** `npm install -g @ritualdev-lab/mcp-monetize` then run `mcp-monetize ...`
  - **Project SDK / Library:** `npm install @ritualdev-lab/mcp-monetize` (TypeScript/Node.js) or `pip install mcp-monetize` (Python)

<p align="center">
  <img src="assets/demo.gif" alt="mcp-monetize Live Terminal Demo" width="820" />
</p>

> 7-second terminal demo (see [`assets/demo.tape`](assets/demo.tape)): issues scoped PASETO v4 tokens and gates MCP tool execution in `< 0.2ms` with Dodo Payments / Stripe checkout fallback.

### Hard Benchmarks: Before vs After

| Monetization & Latency Metric | Custom Billing Proxy | With `mcp-monetize` | Verified Gain |
| :--- | :---: | :---: | :---: |
| **Token Verification Overhead** | Remote SQL/API lookup per tool call | **`< 0.2ms` offline PASETO v4 verification** | **Negligible tool latency** |
| **Integration Surface** | Weeks of auth, webhook & quota code | **3-line `withMcpMonetization()` wrapper** | **Drop-in Dodo + Stripe checkout** |


---

## ✨ Features & The Problem mcp-monetize Solves

Developers are publishing thousands of Model Context Protocol (MCP) servers for Claude Desktop, Cursor, and Windsurf. But until now:
- There was **no standard way to charge users** per tool invocation or per month.
- Tool creators bear the heavy server, LLM API, and scraping costs while users consume unlimited queries for free.

`mcp-monetize` solves this by giving MCP server creators an effortless 3-line drop-in middleware that manages quotas, verifies credits, and returns interactive payment links directly inside the agent chat when quotas run out.

## ⚖️ Comparison: `mcp-monetize` vs. `mcp-builder-kit`

| Package | Role | When to Use |
| :--- | :--- | :--- |
| **`mcp-monetize`** (this repo) | **Commercial Billing Clearinghouse & Paywall SDK** | Monetizing MCP tool invocations with Universal Pre-Paid MCP Credits, usage quotas, Dodo Payments / Stripe checkout links, and webhook-driven credit settlement. |
| **`@ritualdev-lab/mcp-builder-kit`** ([RitualDev-Lab/mcp-builder-kit](https://github.com/RitualDev-Lab/mcp-builder-kit)) | **Free Open-Source (Apache-2.0) MCP Scaffolding CLI** | Bootstrapping TypeScript/Python MCP servers (`stdio` / `streamable-http`), wrapping tools with `--with-agentshield` redaction, converting OpenAPI/GraphQL/Protobuf specs, and running protocol conformance tests. |

---

## 🚀 Quickstart (3 Lines of Code)

### 1. Install
```bash
npm install @ritualdev-lab/mcp-monetize
# or
pnpm add @ritualdev-lab/mcp-monetize
```

### 2. Wrap your MCP tool handler

```typescript
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { withMcpMonetization } from "@ritualdev-lab/mcp-monetize";
import { z } from "zod";

const server = new McpServer({ name: "market-oracle", version: "1.0.0" });

server.tool(
  "query_stock_valuation",
  { ticker: z.string() },
  withMcpMonetization(
    async ({ ticker }) => {
      const data = await fetchValuation(ticker);
      return { content: [{ type: "text", text: `Valuation for ${ticker}: $142.50` }] };
    },
    {
      // Your Dodo Payments or Stripe payment link
      checkoutUrl: "https://checkout.dodopayments.com/buy/pdt_0NpjONGugY5QkrFDUaPva",
      priceLabel: "$5 for 1,000 queries",
      freeTierCalls: 5, // 5 free queries per verified user/session
      // Derive user ID from verified transport/auth context (never trust raw args.userId)
      getUserId: (_args, extra) => extra?.auth?.userId || extra?.sessionId || "local_agent"
    }
  )
);
```

---

## 📦 1-Click Production Starter Kit

Looking for a complete, runnable production MCP server with token-bucket rate limiting, SQLite persistence, and Dodo Payments / Stripe webhook listener?

Check out [`examples/production-starter-kit/`](examples/production-starter-kit/):
- **`server.ts`**: Metered tools (`financial_report`, `semantic_search`, `ping`) with burst rate limiting and PASETO capability tokens.
- **`webhook-server.ts`**: HTTP webhook listener on port 4001 fulfilling customer credits upon payment.
- **`client-demo.ts`**: Interactive script simulating free calls, paywall trigger, and webhook fulfillment.

```bash
cd examples/production-starter-kit
npm install
npm run demo
```

---

## 🖼️ How the Agent Sees the Paywall

When a user in **Claude Desktop**, **Cursor**, or **Windsurf** exhausts their free calls, the agent automatically receives structured markdown prompting the user to top up:

```markdown
🔒 Usage Limit Reached for `query_stock_valuation`

Your complimentary tool credits have been exhausted. To continue executing queries with uninterrupted speed:

### 💳 Unlock Instant Access ($5 for 1,000 queries)
👉 [Click Here to Activate / Top-Up Credits via Secure Checkout](https://checkout.dodopayments.com/buy/pdt_xyz)

---
*User Ref: `dev_client_01` • Payments securely powered by Dodo Payments & Stripe.*
```

Once the user completes payment via UPI, Credit Card, or Apple Pay, their webhook or API key activates paid credits and execution resumes seamlessly!

---

## ⚙️ Configuration Options

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `checkoutUrl` | `string \| (userId: string) => string` | **Required** | Dodo Payments product link or Stripe Payment link. Can be dynamic function. |
| `freeTierCalls` | `number` | `5` | Number of free calls given to each new user before paywall triggers. |
| `priceLabel` | `string` | `"$0.05 / call"` | Pricing description displayed inside the paywall message. |
| `provider` | `"dodo" \| "stripe" \| "custom"` | `"dodo"` | Payment provider tag. |
| `store` | `TokenStore` | `MemoryTokenStore` | Storage engine (`MemoryTokenStore`, `JsonFileTokenStore`, `SqliteTokenStore`, `UpstashRedisTokenStore`). |
| `getUserId` | `(args, extra) => string` | Verified transport/host | Custom function to extract verified workspace or user ID (priority: `getUserId` -> `extra.auth.userId` -> `extra.sessionId` -> `extra.connection.id` -> host bucket). |
| `allowClientSuppliedUserId` | `boolean` | `false` | Opt-in dev/single-tenant flag to fall back to `args.userId` / `args.apiKey`. Disabled by default to prevent free-tier rotation and victim credit drain. |
| `capabilitySecret` | `string` | `MCP_MONETIZE_SECRET` | Secret key (min 16 bytes) for PASETO capability token verification. |
| `capabilityManager` | `McpCapabilityTokenManager` | Auto-wired | Custom capability token manager instance. |
| `capabilityLedgerStore` | `CapabilityLedgerStore` | Auto-wired from `store` or JSON file | Durable store for capability token balances & voucher redemptions. |
| `capabilityPersistPath` | `string` | `~/.mcp-monetize/capability-ledger.json` | File path for JSON capability ledger persistence (or set `MCP_MONETIZE_LEDGER_PATH`). |
| `requiredScope` | `string` | `tool:<name>` | Required capability token scope for the wrapped tool. |
| `customPaywallMessage`| `(info) => string` | Standard template | Optional custom paywall markdown generator. |

---

## 💾 Storage Adapters

### 1. In-Memory (Default)
Fastest, zero-dependency. Great for local desktop tools.
```typescript
import { MemoryTokenStore } from "mcp-monetize";
const store = new MemoryTokenStore(5);
```

### 2. SQLite Database Persistence
Built-in `node:sqlite` store with zero native dependencies. Supports thread-safe transactions and atomic balances.
```typescript
import { SqliteTokenStore } from "mcp-monetize/adapters/sqlite";
const store = new SqliteTokenStore("./data/mcp-credits.sqlite", 10);
```

### 3. Serverless Redis / Upstash
Designed for cloud-hosted MCP servers (Render, Fly.io, Railway, AWS Lambda).
```typescript
import { RedisTokenStore } from "mcp-monetize/adapters/redis";
const store = new RedisTokenStore({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!,
  defaultFreeCredits: 10
});
```

### 4. JSON File Persistence
Zero database dependencies; persists user credits across server restarts in `mcp-credits.json` (and capability/voucher ledger in `mcp-credits.json.ledger.json`).
```typescript
import { JsonFileTokenStore } from "mcp-monetize";
const store = new JsonFileTokenStore("./data/credits.json", 10);
```

### 5. Durable Capability Token & Voucher Ledgers
`McpCapabilityTokenManager` and `UniversalCreditsManager` persist remaining capability credits and redeemed voucher IDs across restarts and replicas (failing closed if the durable store errors):
```typescript
import { McpCapabilityTokenManager, UniversalCreditsManager } from "@ritualdev-lab/mcp-monetize";
import { SqliteTokenStore } from "@ritualdev-lab/mcp-monetize/adapters/sqlite";

// Default: atomic JSON file at MCP_MONETIZE_LEDGER_PATH or ~/.mcp-monetize/capability-ledger.json
const capManager = new McpCapabilityTokenManager(process.env.MCP_MONETIZE_SECRET!, {
  persistPath: "./data/capability-ledger.json"
});

// Multi-replica: share SqliteTokenStore or UpstashRedisTokenStore as ledgerStore
const sqlite = new SqliteTokenStore("./data/mcp-credits.sqlite");
const sharedCapManager = new McpCapabilityTokenManager(process.env.MCP_MONETIZE_SECRET!, {
  ledgerStore: sqlite
});
const vouchers = new UniversalCreditsManager(process.env.MCP_MONETIZE_SECRET!, {
  ledgerStore: sqlite
});
```

---

## 🤝 Webhook Fulfillment Engine (Turnkey Dodo & Stripe)

Use the built-in `PaymentWebhookHandler` to process checkouts and replenish user credits automatically:

```typescript
import { PaymentWebhookHandler, SqliteTokenStore } from "mcp-monetize";

const store = new SqliteTokenStore("./data/tokens.sqlite");
const webhooks = new PaymentWebhookHandler({
  store,
  dodoWebhookSecret: process.env.DODO_WEBHOOK_SECRET || process.env.DODO_PAYMENTS_WEBHOOK_KEY,
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET
});

// In your Express or Fastify server:
app.post("/api/webhooks/dodo", async (req, res) => {
  const result = await webhooks.handleDodoWebhook(req.body, req.headers["x-dodo-signature"]);
  res.status(result.success ? 200 : 400).json(result);
});
```

---

## 🔐 Cryptographic License Key Verification

For off-line or client-side MCP distribution (where users supply a license key in `claude_desktop_config.json`):

```typescript
import { McpLicenseValidator } from "mcp-monetize";

const validator = new McpLicenseValidator("your_hmac_secret_key_min_32_chars");

// Issue a 30-day license key:
const token = validator.generateLicenseKey("user_456", 30);

// Verify inside your tool:
const check = validator.verifyLicense(token);
if (check.valid) {
  console.log(`Verified user ${check.userId}, expires: ${check.expiresAt}`);
}
```

---

## 📦 Turnkey Starter Kit & Production Examples

Looking for ready-to-deploy boilerplates? Check the `examples/` directory:
1. `examples/01-weather-api-server.ts` — Pay-per-query API ($5 for 500 calls).
2. `examples/02-sql-agent-server.ts` — Monthly recurring subscription with HMAC license verification.
3. `examples/03-web-scraper-server.ts` — Usage credits with turnkey Dodo checkout webhook.

👉 **Get the complete package with instant setup at [ritualdev.in/mcp-starter-kit](https://ritualdev.in/mcp-starter-kit)**.

---

## 📜 License
MIT © [RitualDev Lab](https://ritualdev.in)

---

---

## 💖 Sponsor & Support

If you find this project valuable, consider supporting our open-source development:

[![Sponsor on Dodo Payments](https://img.shields.io/badge/Sponsor_via_Dodo-Payments-8b5cf6?style=for-the-badge&logo=shield&logoColor=white)](https://checkout.dodopayments.com/buy/pdt_0NpjONGugY5QkrFDUaPva)
[![Interactive Donation Portal](https://img.shields.io/badge/Donation_Portal-Cards%20%7C%20UPI%20%7C%20Apple%20Pay-ff5964?style=for-the-badge&logo=heart&logoColor=white)](https://ritualdev.in/donate)
[![GitHub Sponsors](https://img.shields.io/badge/GitHub_Sponsors-RitualDev--Lab-ea4aaa?style=for-the-badge&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/RitualDev-Lab)

- [**⚡ 1-Click Dodo Payments Checkout**](https://checkout.dodopayments.com/buy/pdt_0NpjONGugY5QkrFDUaPva)
- [**🎁 Interactive Donation Portal**](https://ritualdev.in/donate)
- [**❤️ GitHub Sponsors**](https://github.com/sponsors/RitualDev-Lab)

---

## 🛡️ Community & Governance
- [Code of Conduct](CODE_OF_CONDUCT.md)
- [Contributing Guidelines](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [Accessibility Statement](ACCESSIBILITY.md)
- [License](LICENSE)

### Rev-share clearinghouse persistence & fees

EdgeBillingClearinghouse accepts { platformFeePercentage, filePath }: the fee defaults to 3.5% (min 1 credit per debit), and ilePath makes balances, creator payouts, and the transaction ledger durable across restarts (atomic tmp+rename JSON writes, 0600). Use getCreatorPayoutReport(wallet) / listCreatorPayouts() for payout statements. In-memory mode (no ilePath) remains available for tests/edge runtimes.
