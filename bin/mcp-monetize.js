#!/usr/bin/env node

/**
 * mcp-monetize CLI
 * Command line utility to run capability demos, check readiness, issue/verify PASETO tokens, and configure billing
 */

const { McpCapabilityTokenManager, PasetoCapabilityManager } = require('../dist/capability.js');
const { generatePaywallResponse } = require('../dist/paywall.js');
const { version: pkgVersion } = require('../package.json');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const command = args[0] || '--help';

if (command === '--version' || command === '-v') {
  console.log(pkgVersion);
  process.exit(0);
}

if (command === '--help' || command === '-h') {
  console.log(`
mcp-monetize CLI v${pkgVersion} - Monetization & Capability Token Engine for MCP Servers

USAGE:
  mcp-monetize <command> [options]

COMMANDS:
  demo [--json|--markdown] Run a zero-config PASETO v4 token roundtrip & paywall demo
  doctor [--json]          Check Node runtime (>=20), PASETO crypto, and env readiness
  init                     Initialize a local .env file with generated PASETO v4 secret key
  token issue <user-id>    Issue an offline PASETO v4 capability token
  token verify <token>     Verify and inspect a PASETO capability token in < 0.2ms
  keygen                   Generate a random 32-byte hex secret key for PASETO v4.local

OPTIONS:
  --json                   Output structured JSON (supported by demo, doctor)
  --markdown               Output shareable Markdown report (supported by demo)
  --scope <tools>          Comma-separated tool names (e.g. --scope "search,exec,query")
  --balance <credits>      Pre-funded credit balance (default: 100)
  --ttl <hours>            Token validity in hours (default: 24)
  --secret <key>           HMAC / PASETO secret key (defaults to env MCP_MONETIZE_SECRET)
  --help, -h               Show this help message
  --version, -v            Show version
`);
  process.exit(0);
}

if (command === 'demo') {
  const demoFlags = args.slice(1);
  const isJson = demoFlags.includes('--json');
  const isMarkdown = demoFlags.includes('--markdown');

  if (isJson && isMarkdown) {
    console.error('Error: --json and --markdown cannot be used together.');
    process.exit(1);
  }

  const unknownFlags = demoFlags.filter((flag) => flag !== '--json' && flag !== '--markdown');
  if (unknownFlags.length > 0) {
    console.error(`Error: Unknown demo option(s): ${unknownFlags.join(', ')}`);
    process.exit(1);
  }

  const ephemeralSecret = crypto.randomBytes(32).toString('hex');
  const demoManager = new (McpCapabilityTokenManager || PasetoCapabilityManager)(ephemeralSecret, { inMemory: true });
  const demoExpiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();

  // Warm up V8/crypto path so measured roundtrip reflects steady-state verification speed
  const warmupToken = demoManager.issueToken({
    subject: 'usr_warmup',
    scopes: ['tool:query_stock_valuation'],
    creditsRemaining: 1,
    expiresAt: demoExpiresAt,
  });
  demoManager.verifyToken(warmupToken, 'tool:query_stock_valuation');

  const tIssueStart = process.hrtime.bigint();
  const demoToken = demoManager.issueToken({
    subject: 'usr_demo_91',
    scopes: ['tool:query_stock_valuation', 'tool:exec'],
    creditsRemaining: 100,
    expiresAt: demoExpiresAt,
  });
  const tIssueEnd = process.hrtime.bigint();

  const tVerifyStart = process.hrtime.bigint();
  const verification = demoManager.verifyToken(demoToken, 'tool:query_stock_valuation');
  const tVerifyEnd = process.hrtime.bigint();

  const issueMs = Number(tIssueEnd - tIssueStart) / 1e6;
  const verifyMs = Number(tVerifyEnd - tVerifyStart) / 1e6;
  const roundtripMs = issueMs + verifyMs;

  const paywall = generatePaywallResponse({
    userId: 'usr_demo_91',
    checkoutUrl: 'https://checkout.dodopayments.com/buy/pdt_0NpjONGugY5QkrFDUaPva',
    priceLabel: '$5 for 1,000 queries',
    toolName: 'query_stock_valuation',
  });
  const paywallSnippet = paywall.content[0]?.text || '';
  const nextStepCta = 'npx -y @ritualdev-lab/mcp-monetize init';

  if (isJson) {
    console.log(
      JSON.stringify(
        {
          ok: verification.valid,
          mode: 'demo',
          ephemeralSecret: true,
          token: demoToken,
          verification: {
            valid: verification.valid,
            subject: verification.payload?.subject,
            scopes: verification.payload?.scopes,
            creditsRemaining: verification.payload?.creditsRemaining,
            expiresAt: verification.payload?.expiresAt,
          },
          timing: {
            issueMs: Number(issueMs.toFixed(4)),
            verifyMs: Number(verifyMs.toFixed(4)),
            roundtripMs: Number(roundtripMs.toFixed(4)),
          },
          paywallSnippet,
          nextStep: nextStepCta,
        },
        null,
        2
      )
    );
    process.exit(verification.valid ? 0 : 1);
  }

  if (isMarkdown) {
    console.log(
      [
        `# mcp-monetize PASETO v4 Capability Demo`,
        ``,
        `- **Secret:** Ephemeral 32-byte key (generated in memory, never persisted)`,
        `- **Token:** \`${demoToken}\``,
        `- **Verified Subject:** \`${verification.payload?.subject}\` | **Scopes:** \`${verification.payload?.scopes?.join(', ')}\` | **Balance:** \`${verification.payload?.creditsRemaining}\` credits`,
        `- **Measured Timing:** issue \`${issueMs.toFixed(3)}ms\` + verify \`${verifyMs.toFixed(3)}ms\` = **\`${roundtripMs.toFixed(3)}ms\`**`,
        ``,
        `## Shareable Markdown Paywall Snippet`,
        ``,
        paywallSnippet,
        ``,
        `## Next Step`,
        ``,
        `\`\`\`bash`,
        nextStepCta,
        `\`\`\``,
      ].join('\n')
    );
    process.exit(verification.valid ? 0 : 1);
  }

  console.log(`\nmcp-monetize v${pkgVersion} — Zero-Config PASETO v4 Demo`);
  console.log(`Ephemeral 32-byte secret generated in memory (zero config, never persisted).\n`);
  console.log(`Issued Token : ${demoToken}`);
  console.log(
    `Verification : ${verification.valid ? 'VALID' : 'INVALID'} | Subject: ${verification.payload?.subject} | Scopes: [${verification.payload?.scopes?.join(', ')}] | Balance: ${verification.payload?.creditsRemaining} credits`
  );
  console.log(
    `Timing       : issue ${issueMs.toFixed(3)}ms + verify ${verifyMs.toFixed(3)}ms = ${roundtripMs.toFixed(3)}ms\n`
  );
  console.log(`--- Shareable Markdown Paywall Snippet ---`);
  console.log(paywallSnippet);
  console.log(`------------------------------------------\n`);
  console.log(`Next step: Initialize a local .env and 32-byte secret key:`);
  console.log(`  ${nextStepCta}\n`);
  process.exit(verification.valid ? 0 : 1);
}

if (command === 'doctor') {
  const doctorFlags = args.slice(1);
  const isJson = doctorFlags.includes('--json');
  const unknownFlags = doctorFlags.filter((flag) => flag !== '--json');
  if (unknownFlags.length > 0) {
    console.error(`Error: Unknown doctor option(s): ${unknownFlags.join(', ')}`);
    process.exit(1);
  }

  const nodeVersion = process.versions.node;
  const nodeMajor = Number.parseInt(nodeVersion.split('.')[0], 10);
  const nodeOk = Number.isFinite(nodeMajor) && nodeMajor >= 20;

  let pasetoOk = false;
  let pasetoDetail = '';
  try {
    const probeSecret = crypto.randomBytes(32).toString('hex');
    const probeManager = new (McpCapabilityTokenManager || PasetoCapabilityManager)(probeSecret, { inMemory: true });
    const probeToken = probeManager.issueToken({
      subject: 'doctor_probe',
      scopes: ['tool:doctor'],
      creditsRemaining: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const probeResult = probeManager.verifyToken(probeToken, 'tool:doctor');
    pasetoOk = Boolean(probeResult.valid && probeResult.payload?.subject === 'doctor_probe');
    pasetoDetail = pasetoOk
      ? 'HMAC-SHA256, timingSafeEqual, and PASETO v4.local roundtrip verified'
      : `PASETO roundtrip failed: ${probeResult.error || 'unknown error'}`;
  } catch (err) {
    pasetoOk = false;
    pasetoDetail = err instanceof Error ? err.message : String(err);
  }

  let sqliteAvailable = false;
  try {
    require('node:sqlite');
    sqliteAvailable = true;
  } catch {
    sqliteAvailable = false;
  }

  const envFileExists = fs.existsSync(path.join(process.cwd(), '.env'));
  const configuredSecret = process.env.MCP_MONETIZE_SECRET || '';
  const secretValid = configuredSecret.length >= 16;
  const dodoConfigured = Boolean(
    process.env.DODO_API_KEY ||
      process.env.DODO_WEBHOOK_SECRET ||
      process.env.DODO_PAYMENTS_WEBHOOK_KEY
  );
  const stripeConfigured = Boolean(
    process.env.STRIPE_SECRET_KEY || process.env.STRIPE_WEBHOOK_SECRET
  );

  const coreOk = nodeOk && pasetoOk;
  const envReady = secretValid;

  const report = {
    ok: coreOk,
    ready: coreOk && envReady,
    version: pkgVersion,
    checks: {
      nodeRuntime: {
        status: nodeOk ? 'pass' : 'fail',
        version: nodeVersion,
        required: '>=20.0.0',
      },
      pasetoCrypto: {
        status: pasetoOk ? 'pass' : 'fail',
        detail: pasetoDetail,
      },
      sqliteBuiltIn: {
        status: sqliteAvailable ? 'pass' : 'warn',
        detail: sqliteAvailable
          ? 'node:sqlite available for SqliteTokenStore'
          : 'node:sqlite unavailable (use Node >=22 or MemoryTokenStore / JsonFileTokenStore)',
      },
      envReadiness: {
        status: secretValid ? 'pass' : 'warn',
        envFileExists,
        mcpMonetizeSecretConfigured: secretValid,
        mcpMonetizeSecretLength: configuredSecret.length,
        dodoConfigured,
        stripeConfigured,
        detail: secretValid
          ? 'MCP_MONETIZE_SECRET configured'
          : configuredSecret.length > 0
            ? 'MCP_MONETIZE_SECRET must be at least 16 characters'
            : 'MCP_MONETIZE_SECRET not set (run "npx -y @ritualdev-lab/mcp-monetize init")',
      },
    },
  };

  if (isJson) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(coreOk ? 0 : 1);
  }

  const tag = (status) => {
    if (status === 'pass') return '[PASS]';
    if (status === 'warn') return '[WARN]';
    return '[FAIL]';
  };

  console.log(`\nmcp-monetize doctor (v${pkgVersion})\n`);
  console.log(
    `${tag(report.checks.nodeRuntime.status)} Node.js runtime: v${nodeVersion} (requires >=20.0.0)`
  );
  console.log(`${tag(report.checks.pasetoCrypto.status)} PASETO crypto capability: ${pasetoDetail}`);
  console.log(
    `${tag(report.checks.sqliteBuiltIn.status)} SQLite storage: ${report.checks.sqliteBuiltIn.detail}`
  );
  console.log(
    `${tag(report.checks.envReadiness.status)} Env readiness: ${report.checks.envReadiness.detail} (.env ${envFileExists ? 'found' : 'missing'}, Dodo: ${dodoConfigured ? 'set' : 'unset'}, Stripe: ${stripeConfigured ? 'set' : 'unset'})`
  );

  if (!coreOk) {
    console.error('\nDoctor found blocking runtime/crypto issues.');
    process.exit(1);
  }

  if (!envReady) {
    console.log('\nNext step: Run "npx -y @ritualdev-lab/mcp-monetize init" to create a .env with a secure secret.');
  } else {
    console.log('\nAll runtime, crypto, and env checks are ready.');
  }
  console.log('');
  process.exit(0);
}

if (command === 'keygen') {
  const key = crypto.randomBytes(32).toString('hex');
  console.log(`Generated PASETO v4 32-byte Secret Key:\n${key}`);
  process.exit(0);
}

if (command === 'init') {
  const envPath = path.join(process.cwd(), '.env');
  const key = crypto.randomBytes(32).toString('hex');
  const variables = [
    `# mcp-monetize configuration`,
    `MCP_MONETIZE_SECRET=${key}`,
    `MCP_MONETIZE_STORE=sqlite`,
    `MCP_MONETIZE_SQLITE_PATH=./mcp-monetize.db`,
    `# Dodo Payments`,
    `DODO_API_KEY=`,
    `DODO_WEBHOOK_SECRET=`,
    `# Stripe`,
    `STRIPE_SECRET_KEY=`,
    `STRIPE_WEBHOOK_SECRET=`
  ];

  if (fs.existsSync(envPath)) {
    const existingContent = fs.readFileSync(envPath, 'utf8');
    const missing = variables.filter(line => {
      if (line.startsWith('#') || !line.includes('=')) return false;
      const keyName = line.split('=')[0];
      return !existingContent.includes(`${keyName}=`);
    });

    if (missing.length > 0) {
      console.log('.env already exists. Appending missing mcp-monetize variables without duplicates.');
      fs.appendFileSync(envPath, '\n# Added by mcp-monetize init\n' + missing.join('\n') + '\n');
    } else {
      console.log('.env already contains all mcp-monetize configuration variables. No duplicates added.');
    }
    try { fs.chmodSync(envPath, 0o600); } catch (_) {}
  } else {
    fs.writeFileSync(envPath, variables.join('\n') + '\n', { mode: 0o600 });
    console.log('Created .env with secure permissions (0600) and new PASETO secret key.');
  }
  process.exit(0);
}

if (command === 'token') {
  const subCommand = args[1];
  const secretIdx = args.indexOf('--secret');
  const secret = secretIdx !== -1 ? args[secretIdx + 1] : process.env.MCP_MONETIZE_SECRET;

  if (!secret || secret.length < 16) {
    console.error('Error: MCP_MONETIZE_SECRET environment variable or --secret flag is required (min 16 bytes). Default hardcoded secrets are strictly prohibited.');
    process.exit(1);
  }

  const manager = new (McpCapabilityTokenManager || PasetoCapabilityManager)(secret);

  if (subCommand === 'issue') {
    const userId = args[2] || 'usr_anonymous';
    const scopeIdx = args.indexOf('--scope');
    const scopeStr = scopeIdx !== -1 ? args[scopeIdx + 1] : '*';
    const scopes = scopeStr.split(',').map(s => s.trim());

    const balanceIdx = args.indexOf('--balance');
    const balance = balanceIdx !== -1 ? parseInt(args[balanceIdx + 1], 10) : 100;

    const ttlIdx = args.indexOf('--ttl');
    const ttlHours = ttlIdx !== -1 ? parseInt(args[ttlIdx + 1], 10) : 24;

    const token = manager.issueToken({
      subject: userId,
      scopes,
      creditsRemaining: balance,
      expiresAt: new Date(Date.now() + ttlHours * 3600 * 1000).toISOString(),
    });

    console.log(`\nIssued PASETO v4 Capability Token for ${userId}:`);
    console.log(token);
    console.log(`\nScopes: [${scopes.join(', ')}] | Balance: ${balance} credits | TTL: ${ttlHours} hours\n`);
    process.exit(0);
  }

  if (subCommand === 'verify') {
    const token = args[2];
    if (!token) {
      console.error('Error: Token argument is required.');
      process.exit(1);
    }

    const t0 = performance.now();
    const result = manager.verifyToken(token);
    const duration = (performance.now() - t0).toFixed(3);

    if (result.valid) {
      console.log(`\n✅ Valid Token verified in ${duration}ms:`);
      console.log(JSON.stringify(result.payload, null, 2));
    } else {
      console.error(`\n❌ Token Invalid (${duration}ms): ${result.error}`);
      process.exit(1);
    }
    process.exit(0);
  }
}

console.error(`Unknown command: ${command}. Run "mcp-monetize --help" for available commands.`);
process.exit(1);
