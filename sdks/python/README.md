# mcp-monetize Python SDK

> **Paywall, usage metering & PASETO capability-token middleware for Python FastMCP servers (`py.typed`).**

[![PyPI version](https://img.shields.io/pypi/v/mcp-monetize.svg?style=flat-square&color=3775A9)](https://pypi.org/project/mcp-monetize/)
[![Typed](https://img.shields.io/badge/Typing-py.typed-blue?style=flat-square)](https://typing.python.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square)](https://github.com/RitualDev-Lab/mcp-monetize/blob/main/LICENSE)

<p align="center">
  <img src="https://raw.githubusercontent.com/RitualDev-Lab/mcp-monetize/main/assets/demo.gif" alt="mcp-monetize Agent Paywall & Billing Demo" width="820" />
</p>

## Quickstart with FastMCP

```bash
# Project library install:
pip install mcp-monetize
# Or zero-install Node CLI token management:
npx -y @ritualdev-lab/mcp-monetize token issue usr_91 --scope "deep_analysis"
```

```python
from mcp_monetize import require_capability, PasetoCapabilityManager

# Initialize token manager with secret key
manager = PasetoCapabilityManager("your-32-byte-secret-key")

# Protect a FastMCP tool
@require_capability(scopes=["deep_analysis"], cost=5)
def deep_analysis(repo_url: str):
    return {"status": "analyzed", "repo": repo_url}
```

## Features

- **PASETO Capability Tokens**: Offline, stateless token validation with scope checks (`@require_capability`).
- **402 Payment-Required Flow**: Returns structured upgrade/checkout instructions directly inside MCP tool responses for Stripe & Dodo Payments.
- **Typed FastMCP Middleware (`py.typed`)**: Ships PEP 561 type hints (`mcp_monetize/py.typed`).

## Configuration

Set billing webhooks and token secrets via environment variables or pass directly to `PasetoCapabilityManager`:

```bash
export MCP_MONETIZE_SECRET="your-32-byte-secret-key"
export DODO_PAYMENTS_WEBHOOK_SECRET="whsec_..."
```

## Comparison with Alternatives

| Capability | `mcp-monetize` | Custom FastAPI Billing Glue | Unauthenticated Open Tools |
| :--- | :---: | :---: | :---: |
| **MCP-native agent checkout prompts** | ✅ Returns actionable checkout URL | ❌ Breaks LLM tool calls | ❌ No monetization |
| **Stateless PASETO scopes & credit limits** | ✅ Built-in decorator | ❌ Custom DB polling | ❌ None |
| **Dodo Payments + Stripe webhooks** | ✅ Turnkey | ❌ Manual | ❌ None |

## Official Links

- **GitHub Repository:** [https://github.com/RitualDev-Lab/mcp-monetize](https://github.com/RitualDev-Lab/mcp-monetize)
- **Issues:** [https://github.com/RitualDev-Lab/mcp-monetize/issues](https://github.com/RitualDev-Lab/mcp-monetize/issues)
