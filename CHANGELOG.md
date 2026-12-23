# Changelog

All notable changes to **mcp-monetize** (`@ritualdev-lab/mcp-monetize`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.1.6] - 2026-12-23

### Security & Fixed
- **Verified Identity Default (`src/middleware.ts`, `src/types.ts`, `examples/production-starter-kit/`, `#32`)**: Changed `allowClientSuppliedUserId` default to `false` so unauthenticated callers cannot rotate `args.userId`/`args.apiKey` for unlimited free-tier allowances or spend another customer's balance. Updated production starter kit and docs. *(Credited to Rein and coordinated disclosure reporter.)*
- **Durable Capability Token & Voucher Ledgers (`src/capability.ts`, `src/universal-credits.ts`, `src/store.ts`, `src/adapters/`)**: Persisted capability token balances and redeemed vouchers across atomic JSON, SQLite, and Upstash Redis `CapabilityLedgerStore` adapters and failed closed on ledger errors.

### Added
- Added `CHANGELOG.md` following Keep a Changelog format.

## [0.1.3] - 2026-11-24

### Added
- Drop-in MCP paywall, credit metering, and usage quota middleware supporting Stripe and Dodo Payments.
