/**
 * npm run search:usage -- [summary | init | recover | attest <provider> --safeguards --terms --usage <n>
 *                          | record-external <provider> <amount> | --reconcile]
 *
 * Local usage ledger for credit-metered search providers (docs/web-search/10-metered-providers.md).
 * Every subcommand except --reconcile is local and makes no network request. --reconcile is the only
 * path that contacts a provider, and only read-only usage endpoints (never a search).
 * Amounts: dollars for Brave and Exa (e.g. 0.12), whole credits for Tavily. Key values are never printed.
 */
import { config as loadDotenv } from 'dotenv';

import { loadSearchConfig, METERED_PROVIDERS, parseUsdToMicros, PROVIDER_UNIT, type EnabledSearchConfig, type MeteredProviderName } from '../search/config.js';
import { readBodyCapped } from '../search/http.js';
import { initLedger, isMeteredProvider, openLedger, recoverLedger, type UsageLedger } from '../search/ledger.js';
import { createMeter } from '../search/meter.js';
import { loadPricing } from '../search/pricing.js';
import { parseTavilyUsage } from '../search/tavily-provider.js';

const BRAVE_ADMIN_USAGE = 'https://api.search.brave.com/admin/v1/usage';
const TAVILY_USAGE = 'https://api.tavily.com/usage';
const BRAVE_ADMIN_API_VERSION = '2026-12-07';
const RECONCILE_TIMEOUT_MS = 10_000;

interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface CliOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly io: CliIo;
  readonly fetchFn?: typeof fetch;
  readonly now?: () => number;
}

class UsageError extends Error {}

export async function runSearchUsage(argv: readonly string[], options: CliOptions): Promise<number> {
  const { io } = options;
  try {
    const args = [...argv];
    const ledgerPath = takeOption(args, '--ledger');
    const testBaseUrl = takeOption(args, '--test-base-url');
    if ((ledgerPath || testBaseUrl) && !options.env.NODE_TEST_CONTEXT) {
      throw new UsageError('--ledger and --test-base-url exist for tests only.');
    }

    const reconcile = takeFlag(args, '--reconcile');
    const command = args.shift() ?? (reconcile ? 'reconcile' : 'report');
    const now = options.now ?? Date.now;

    switch (command) {
      case 'init': {
        const { paths } = initLedger({ dbPath: ledgerPath, now });
        io.out(`Usage ledger created: ${paths.db}`);
        io.out('Every provider is unverified. After checking each account (docs/web-search/10-metered-providers.md), run:');
        io.out('  npm run search:usage -- attest <brave|exa|tavily> --safeguards --terms --usage <current-period usage>');
        return 0;
      }
      case 'recover': {
        const { paths } = recoverLedger({ dbPath: ledgerPath, now });
        io.out(`Usage ledger recreated: ${paths.db}`);
        io.out('Every provider is unverified again. Check current usage on each provider dashboard, then attest it.');
        return 0;
      }
      case 'attest': {
        const provider = parseProvider(args.shift());
        const safeguards = takeFlag(args, '--safeguards');
        const terms = takeFlag(args, '--terms');
        const usage = takeOption(args, '--usage');
        if (!safeguards || !terms || usage === undefined) {
          throw new UsageError('attest needs --safeguards, --terms and --usage <current-period usage>.');
        }
        const ledger = requireLedger(ledgerPath, now);
        ledger.attest(provider, { safeguards, terms, usageFloor: parseAmount(provider, usage) });
        io.out(`${provider}: attestation recorded (usage floor ${usage} ${unitLabel(provider)}).`);
        ledger.close();
        return 0;
      }
      case 'record-external': {
        const provider = parseProvider(args.shift());
        const amount = args.shift();
        if (amount === undefined) throw new UsageError('record-external needs <provider> <amount>.');
        const note = takeOption(args, '--note');
        const ledger = requireLedger(ledgerPath, now);
        ledger.recordExternal(provider, parseAmount(provider, amount), note ? `external:${note.replace(/[^\w .-]/g, '').slice(0, 40)}` : 'external');
        io.out(`${provider}: recorded ${amount} ${unitLabel(provider)} of external usage.`);
        ledger.close();
        return 0;
      }
      case 'summary':
        return summary(options, ledgerPath, now, true);
      case 'report':
        return summary(options, ledgerPath, now, false);
      case 'reconcile':
        return await reconcileAll(options, ledgerPath, testBaseUrl, now);
      default:
        throw new UsageError(`Unknown subcommand: ${command}`);
    }
  } catch (error) {
    io.err(`search:usage: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function searchConfig(env: NodeJS.ProcessEnv): EnabledSearchConfig {
  // The CLI reads the metered settings whether or not the server has search enabled.
  return loadSearchConfig({ ...env, WEB_SEARCH_ENABLED: 'true', HOST: '127.0.0.1' }) as EnabledSearchConfig;
}

function summary(options: CliOptions, ledgerPath: string | undefined, now: () => number, oneLine: boolean): number {
  const { io } = options;
  const config = searchConfig(options.env);
  const ledger = openLedger({ dbPath: ledgerPath, now });
  const health = ledger.health();
  if (oneLine && health.state === 'ledger_missing') {
    return 0; // search:status prints nothing until the owner creates a ledger
  }

  const keys: Partial<Record<MeteredProviderName, string>> = {};
  if (config.enabled) {
    for (const name of METERED_PROVIDERS) {
      if (config.metered[name].enabled && config.metered[name].apiKey) keys[name] = config.metered[name].apiKey;
    }
  }

  const meter = createMeter({
    ledger,
    pricing: loadPricing(),
    keys,
    allowances: config.enabled
      ? { brave: config.metered.brave.allowance, exa: config.metered.exa.allowance, tavily: config.metered.tavily.allowance }
      : { brave: 0, exa: 0, tavily: 0 },
    dailyFraction: config.enabled ? config.meteredDailyFraction : 0.1,
    logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    fetchFn: () => {
      throw new Error('search:usage summary must not make network requests');
    },
    now
  });

  if (oneLine) {
    const parts = METERED_PROVIDERS.map((name) => {
      const s = meter.summary(name) as { enabled: boolean; state: string; reason?: string; estimated?: { remaining: number } };
      if (!s.enabled) return `${name} off`;
      return s.state === 'usable' ? `${name} ${formatAmount(name, s.estimated?.remaining ?? 0)} left (est.)` : `${name} not usable (${s.reason})`;
    });
    io.out(`Metered search (local ledger): ${health.state === 'healthy' ? parts.join(' | ') : `ledger ${health.state}`}`);
    ledger.close();
    return 0;
  }

  io.out(`Usage ledger: ${health.state}${health.state !== 'healthy' ? ` (${health.detail})` : ''} — ${ledger.paths.db}`);
  const pricing = loadPricing();
  io.out(`Pricing: ${pricing.ok ? `verified ${pricing.pricing.verifiedOn}` : 'INVALID'}; window: rolling 31 days; figures marked (est.) are local estimates, not a provider-side cap.`);
  for (const name of METERED_PROVIDERS) {
    const s = meter.summary(name) as Record<string, any>;
    const configured = config.enabled ? config.metered[name] : undefined;
    io.out('');
    io.out(`${name}: ${s.enabled ? (s.state === 'usable' ? 'usable' : `not usable (${s.reason})`) : `disabled${configured?.disabledReason ? ` (${configured.disabledReason})` : ''}`}`);
    io.out(`  allowance ${formatAmount(name, s.allowance)} per 31 days`);
    if (s.estimated) {
      io.out(
        `  used ${formatAmount(name, s.estimated.used)} (est.), remaining ${formatAmount(name, s.estimated.remaining)} (est.), ` +
          `uncertain ${formatAmount(name, s.estimated.uncertain)}, today ${formatAmount(name, s.estimated.today)}`
      );
    }
    io.out(`  verified: ${s.verifiedAt ?? 'no (run attest)'}`);
    if (s.providerReported) {
      io.out(
        `  provider-reported: ${formatAmount(name, s.providerReported.used)} this period, data as of ${s.providerReported.effectiveAt}, fetched ${s.providerReported.fetchedAt}`
      );
    } else if (name === 'exa') {
      io.out('  provider-reported: not supported (check the Exa dashboard; record differences with record-external)');
    }
  }

  ledger.close();
  return 0;
}

async function reconcileAll(options: CliOptions, ledgerPath: string | undefined, testBaseUrl: string | undefined, now: () => number): Promise<number> {
  const { io } = options;
  const config = searchConfig(options.env);
  const ledger = requireLedger(ledgerPath, now);
  const fetchFn = options.fetchFn ?? fetch;
  let failures = 0;

  // Brave: read-only Admin API, usage:read scope, separate admin key. Reports request counts.
  const adminKey = config.enabled ? config.braveAdminApiKey : undefined;
  if (!adminKey) {
    io.out('brave: skipped (BRAVE_ADMIN_API_KEY not set)');
  } else {
    try {
      const periodStart = monthStart(now());
      const url = new URL(testBaseUrl ? `${testBaseUrl}/admin/v1/usage` : BRAVE_ADMIN_USAGE);
      url.searchParams.set('starting_at', new Date(periodStart).toISOString());
      url.searchParams.set('bucket_width', '1mo');
      const json = await getJson(fetchFn, url, { Authorization: `Bearer ${adminKey}`, 'Api-Version': BRAVE_ADMIN_API_VERSION });
      const requests = sumBraveRequests(json);
      if (requests === undefined) throw new Error('unexpected response shape');
      const refreshed = Date.parse(String((json as { data_refreshed_at?: unknown }).data_refreshed_at ?? ''));
      const pricing = loadPricing();
      const price = pricing.ok ? pricing.pricing.providers.brave.requestPrice : 5_000;
      ledger.recordReport('brave', {
        periodStart,
        periodEnd: nextMonthStart(now()),
        used: requests * price,
        effectiveAt: Number.isFinite(refreshed) ? refreshed : now() - 15 * 60 * 1000,
        source: 'brave_admin_usage'
      });
      io.out(`brave: ${requests} requests this calendar month (provider-reported, all keys on the plan)`);
    } catch (error) {
      failures += 1;
      io.out(`brave: reconciliation failed (${(error as Error).message})`);
    }
  }

  // Tavily: GET /usage with the search key. Pay-as-you-go must be confirmed off before Tavily is usable.
  const tavilyKey = options.env.TAVILY_API_KEY?.trim();
  if (!tavilyKey) {
    io.out('tavily: skipped (TAVILY_API_KEY not set)');
  } else {
    try {
      const json = await getJson(fetchFn, new URL(testBaseUrl ? `${testBaseUrl}/usage` : TAVILY_USAGE), { Authorization: `Bearer ${tavilyKey}` });
      const usage = parseTavilyUsage(json);
      if (usage.planUsage === undefined) throw new Error('unexpected response shape');
      // An explicit null paygo_limit counts only on the free Researcher plan AND only once the owner has
      // attested Tavily's billing settings in this ledger (owner-approved amendment 2026-12-19).
      const nullBasisWithoutAttestation = usage.paygoBasis === 'null_limit_researcher' && !ledger.verification('tavily');
      const confirmedOff = usage.paygoConfirmedOff && !nullBasisWithoutAttestation;
      ledger.recordReport('tavily', {
        periodStart: monthStart(now()),
        periodEnd: nextMonthStart(now()),
        used: usage.planUsage,
        effectiveAt: now(),
        paygoConfirmedOff: confirmedOff,
        ...(usage.planLimit !== undefined ? { planLimit: usage.planLimit } : {}),
        source: confirmedOff && usage.paygoBasis === 'null_limit_researcher' ? 'tavily_usage_null_limit_researcher' : 'tavily_usage'
      });
      const explicitlyOn =
        (usage.paygoLimit !== undefined && usage.paygoLimit > 0) ||
        (usage.paygoUsage !== undefined && usage.paygoUsage > 0) ||
        (usage.planLimit !== undefined && usage.planLimit > 1_000);
      if (explicitlyOn) {
        const pricing = loadPricing();
        ledger.block('tavily', 'paygo_enabled', { ...(pricing.ok ? { pricingVerifiedOn: pricing.pricing.verifiedOn } : {}) });
      }
      io.out(
        `tavily: ${usage.planUsage} of ${usage.planLimit ?? '?'} plan credits used (provider-reported, account-wide); ` +
          `pay-as-you-go ${
            confirmedOff
              ? usage.paygoBasis === 'null_limit_researcher'
                ? 'confirmed off (paygo_limit null on the free Researcher plan, paygo_usage 0, owner attestation on record)'
                : 'confirmed off'
              : explicitlyOn
                ? 'ON — Tavily blocked'
                : nullBasisWithoutAttestation
                  ? 'NOT confirmed off — paygo_limit is null; attest Tavily first (attest tavily --safeguards --terms --usage <n>)'
                  : 'NOT confirmed off — Tavily stays unusable'
          }`
      );
    } catch (error) {
      failures += 1;
      io.out(`tavily: reconciliation failed (${(error as Error).message})`);
    }
  }

  io.out('exa: reconciliation not supported (it needs a team service key); check the Exa dashboard and use record-external');
  ledger.close();
  return failures > 0 ? 1 : 0;
}

async function getJson(fetchFn: typeof fetch, url: URL, headers: Record<string, string>): Promise<unknown> {
  const response = await fetchFn(url, {
    method: 'GET',
    headers: { Accept: 'application/json', ...headers },
    redirect: 'error',
    signal: AbortSignal.timeout(RECONCILE_TIMEOUT_MS)
  });
  const text = await readBodyCapped(response, 1024 * 1024);
  if (response.status !== 200) {
    throw new Error(`HTTP ${response.status}`);
  }
  return JSON.parse(text) as unknown;
}

/** Sums `requests` over every usage bucket row (all keys and plans: conservative). */
function sumBraveRequests(json: unknown): number | undefined {
  const data = (json as { data?: unknown })?.data;
  if (!Array.isArray(data)) return undefined;
  let total = 0;
  for (const bucket of data) {
    const rows = (bucket as { results?: unknown })?.results;
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const requests = (row as { requests?: unknown })?.requests;
      if (typeof requests === 'number' && Number.isFinite(requests) && requests >= 0) total += requests;
    }
  }
  return total;
}

function requireLedger(ledgerPath: string | undefined, now: () => number): UsageLedger {
  const ledger = openLedger({ dbPath: ledgerPath, now });
  const health = ledger.health();
  if (health.state !== 'healthy') {
    throw new UsageError(`usage ledger ${health.state}: ${health.detail}`);
  }
  return ledger;
}

function parseProvider(value: string | undefined): MeteredProviderName {
  if (!value || !isMeteredProvider(value)) throw new UsageError('provider must be brave, exa or tavily.');
  return value;
}

function parseAmount(provider: MeteredProviderName, value: string): number {
  if (PROVIDER_UNIT[provider] === 'credits') {
    if (!/^\d{1,7}$/.test(value)) throw new UsageError('Tavily amounts are whole credits.');
    return Number.parseInt(value, 10);
  }
  const micros = parseUsdToMicros(value);
  if (micros === undefined) throw new UsageError('Brave and Exa amounts are dollars, such as 0.12.');
  return micros;
}

function unitLabel(provider: MeteredProviderName): string {
  return PROVIDER_UNIT[provider] === 'credits' ? 'credits' : 'USD';
}

function formatAmount(provider: MeteredProviderName, value: number): string {
  return PROVIDER_UNIT[provider] === 'credits' ? `${value} credits` : `$${value.toFixed(3)}`;
}

function monthStart(at: number): number {
  const d = new Date(at);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

function nextMonthStart(at: number): number {
  const d = new Date(at);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

function takeFlag(args: string[], flag: string): boolean {
  const index = args.indexOf(flag);
  if (index === -1) return false;
  args.splice(index, 1);
  return true;
}

function takeOption(args: string[], option: string): string | undefined {
  const index = args.indexOf(option);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new UsageError(`${option} needs a value.`);
  args.splice(index, 2);
  return value;
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop() ?? '');
if (isMain && process.env.SEARCH_USAGE_NO_MAIN !== '1') {
  loadDotenv({ quiet: true, ...(process.env.DOTENV_CONFIG_PATH ? { path: process.env.DOTENV_CONFIG_PATH } : {}) });
  const code = await runSearchUsage(process.argv.slice(2), {
    env: process.env,
    io: { out: (line) => console.log(line), err: (line) => console.error(line) }
  });
  process.exitCode = code;
}
