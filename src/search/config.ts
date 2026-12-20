import net from 'node:net';
import path from 'node:path';

/**
 * Search configuration. `loadSearchConfig` never throws: a mistake in an optional
 * feature must not stop the server or the three existing tools.
 *
 * - A problem with a core search variable disables search as a whole, with a reason.
 * - A problem with one metered provider's variables disables only that provider, with a reason.
 *
 * Specification: docs/web-search/02-architecture.md#configuration and 10-metered-providers.md.
 */

export type MeteredProviderName = 'brave' | 'exa' | 'tavily';
export type GeneralProviderName = MeteredProviderName | 'searxng';

export const METERED_PROVIDERS: readonly MeteredProviderName[] = ['brave', 'exa', 'tavily'];

/** Billing unit of each metered provider. Amounts are always integers in this unit. */
export const PROVIDER_UNIT: Readonly<Record<MeteredProviderName, 'usd_micros' | 'credits'>> = {
  brave: 'usd_micros',
  exa: 'usd_micros',
  tavily: 'credits'
};

/**
 * Highest local allowance per rolling 31-day window: 90% of each provider's verified recurring
 * free allowance (Brave $5, Exa $10, Tavily 1,000 credits; verified 2026-12-16).
 * Operators may lower these, never raise them.
 */
export const MAX_ALLOWANCE: Readonly<Record<MeteredProviderName, number>> = {
  brave: 4_500_000,
  exa: 9_000_000,
  tavily: 900
};

export const DEFAULT_GENERAL_PROVIDERS: readonly GeneralProviderName[] = ['brave', 'exa', 'tavily', 'searxng'];

export interface MeteredProviderConfig {
  readonly name: MeteredProviderName;
  /** True only when the flag is `true`, the key is valid and the allowance is valid. */
  readonly enabled: boolean;
  /** Set when the flag is `true` but something is invalid. Never contains a secret. */
  readonly disabledReason?: string;
  /** Present only when `enabled`. */
  readonly apiKey?: string;
  /** Local allowance per rolling 31-day window, in the provider's unit. */
  readonly allowance: number;
}

export interface EnabledSearchConfig {
  readonly enabled: true;
  readonly baseUrl: URL;
  readonly maxTokenBudget: number;
  readonly deadlineMs: number;
  readonly reranker: 'lexical' | 'neural';
  readonly rerankerModelDir: string;
  readonly rateLimitMax: number;
  readonly logQueries: boolean;
  readonly generalProviders: readonly GeneralProviderName[];
  /**
   * `auto` (default, or WEB_SEARCH_GENERAL_PROVIDERS=auto): the `general` order follows the query's
   * intent (router.ts). `explicit`: WEB_SEARCH_GENERAL_PROVIDERS lists the order, always used as given.
   */
  readonly generalRouting: 'auto' | 'explicit';
  /** it/science: one metered request when SearXNG's results look weak (WEB_SEARCH_SPECIALISED_ESCALATION, default true). */
  readonly specialisedEscalation: boolean;
  readonly meteredDailyFraction: number;
  readonly metered: Readonly<Record<MeteredProviderName, MeteredProviderConfig>>;
  /** Optional, `usage:read` only. Used by `search:usage --reconcile`, never by the server. */
  readonly braveAdminApiKey?: string;
  /** Every provider key value present in the environment, enabled or not: the privacy guard refuses them in queries. */
  readonly outboundSecrets: readonly string[];
}

export type SearchConfig = { readonly enabled: false; readonly reason?: string } | EnabledSearchConfig;

export const API_KEY_REQUIRED_REASON = 'WEB_SEARCH_ENABLED requires API_KEY when HOST is not loopback';

class SearchConfigError extends Error {}

export function loadSearchConfig(env: NodeJS.ProcessEnv): SearchConfig {
  if (env.WEB_SEARCH_ENABLED?.trim() !== 'true') {
    return { enabled: false };
  }

  const host = env.HOST?.trim() || '0.0.0.0';
  if (!env.API_KEY?.trim() && !isLoopback(host)) {
    return { enabled: false, reason: API_KEY_REQUIRED_REASON };
  }

  try {
    const metered = {
      brave: parseMetered('brave', env, 'WEB_SEARCH_BRAVE_ENABLED', 'BRAVE_SEARCH_API_KEY', 'WEB_SEARCH_BRAVE_MONTHLY_USD'),
      exa: parseMetered('exa', env, 'WEB_SEARCH_EXA_ENABLED', 'EXA_API_KEY', 'WEB_SEARCH_EXA_MONTHLY_USD'),
      tavily: parseMetered(
        'tavily',
        env,
        'WEB_SEARCH_TAVILY_ENABLED',
        'TAVILY_API_KEY',
        'WEB_SEARCH_TAVILY_MONTHLY_CREDITS'
      )
    };

    const adminKey = env.BRAVE_ADMIN_API_KEY?.trim();
    const braveAdminApiKey = adminKey && validKeyReason(adminKey) === undefined ? adminKey : undefined;

    return {
      enabled: true,
      baseUrl: parseBaseUrl(env.SEARXNG_BASE_URL),
      maxTokenBudget: parseInteger(env.WEB_SEARCH_MAX_TOKEN_BUDGET, 12_000, 600, 50_000, 'WEB_SEARCH_MAX_TOKEN_BUDGET'),
      deadlineMs: parseInteger(env.WEB_SEARCH_DEADLINE_MS, 20_000, 3_000, 45_000, 'WEB_SEARCH_DEADLINE_MS'),
      reranker: parseEnum(env.WEB_SEARCH_RERANKER, 'lexical', ['lexical', 'neural'] as const, 'WEB_SEARCH_RERANKER'),
      rerankerModelDir: path.resolve(env.WEB_SEARCH_RERANKER_MODEL_DIR?.trim() || './models/reranker'),
      rateLimitMax: parseInteger(env.WEB_SEARCH_RATE_LIMIT_MAX, 20, 1, 1_000, 'WEB_SEARCH_RATE_LIMIT_MAX'),
      logQueries: parseBoolean(env.WEB_SEARCH_LOG_QUERIES, false, 'WEB_SEARCH_LOG_QUERIES'),
      generalProviders: parseGeneralProviders(env.WEB_SEARCH_GENERAL_PROVIDERS),
      generalRouting: generalRouting(env.WEB_SEARCH_GENERAL_PROVIDERS),
      specialisedEscalation: parseBoolean(env.WEB_SEARCH_SPECIALISED_ESCALATION, true, 'WEB_SEARCH_SPECIALISED_ESCALATION'),
      meteredDailyFraction: parseFraction(env.WEB_SEARCH_METERED_DAILY_FRACTION, 0.1, 'WEB_SEARCH_METERED_DAILY_FRACTION'),
      metered,
      ...(braveAdminApiKey ? { braveAdminApiKey } : {}),
      outboundSecrets: ['BRAVE_SEARCH_API_KEY', 'EXA_API_KEY', 'TAVILY_API_KEY', 'BRAVE_ADMIN_API_KEY']
        .map((name) => env[name]?.trim() ?? '')
        .filter((value) => value.length >= 8)
    };
  } catch (error) {
    if (error instanceof SearchConfigError) {
      return { enabled: false, reason: error.message };
    }

    return { enabled: false, reason: 'search configuration could not be read' };
  }
}

/** True when this config is enabled and at least one metered provider is enabled. */
export function anyMeteredEnabled(config: SearchConfig | undefined): boolean {
  return config?.enabled === true && METERED_PROVIDERS.some((name) => config.metered[name].enabled);
}

function parseMetered(
  name: MeteredProviderName,
  env: NodeJS.ProcessEnv,
  flagVar: string,
  keyVar: string,
  allowanceVar: string
): MeteredProviderConfig {
  const flag = env[flagVar]?.trim();
  const allowanceParse = parseAllowance(name, env[allowanceVar], allowanceVar);

  if (flag === undefined || flag === '' || flag === 'false') {
    return { name, enabled: false, allowance: allowanceParse.value ?? MAX_ALLOWANCE[name] };
  }

  if (flag !== 'true') {
    return disabled(name, `${flagVar}: must be true or false`, allowanceParse.value);
  }

  const key = env[keyVar]?.trim() ?? '';
  const keyProblem = validKeyReason(key);
  if (keyProblem) {
    return disabled(name, `${keyVar}: ${keyProblem}`, allowanceParse.value);
  }

  if (allowanceParse.error) {
    return disabled(name, allowanceParse.error, undefined);
  }

  const allowance = allowanceParse.value ?? MAX_ALLOWANCE[name];
  if (allowance === 0) {
    return disabled(name, `${allowanceVar}: allowance is 0`, 0);
  }

  return { name, enabled: true, apiKey: key, allowance };
}

function disabled(name: MeteredProviderName, reason: string, allowance: number | undefined): MeteredProviderConfig {
  return { name, enabled: false, disabledReason: reason, allowance: allowance ?? MAX_ALLOWANCE[name] };
}

/**
 * Formats are not documented for all providers, so there is no length rule beyond a sanity cap.
 * The reason never includes the value.
 */
function validKeyReason(key: string): string | undefined {
  if (!key) {
    return 'is not set';
  }

  if (key.length > 512) {
    return 'is longer than 512 characters';
  }

  if (!/^[\x21-\x7e]+$/.test(key)) {
    return 'must be printable ASCII without spaces';
  }

  return undefined;
}

function parseAllowance(
  name: MeteredProviderName,
  raw: string | undefined,
  variable: string
): { value?: number; error?: string } {
  const value = raw?.trim();
  if (!value) {
    return {};
  }

  let parsed: number | undefined;
  if (name === 'tavily') {
    parsed = /^\d{1,7}$/.test(value) ? Number.parseInt(value, 10) : undefined;
  } else {
    parsed = parseUsdToMicros(value);
  }

  if (parsed === undefined) {
    return {
      error:
        name === 'tavily'
          ? `${variable}: must be a whole number of credits`
          : `${variable}: must be a dollar amount such as 4.50`
    };
  }

  if (parsed > MAX_ALLOWANCE[name]) {
    const ceiling = name === 'tavily' ? `${MAX_ALLOWANCE[name]} credits` : `$${(MAX_ALLOWANCE[name] / 1_000_000).toFixed(2)}`;
    return { error: `${variable}: may not exceed ${ceiling} (90% of the free allowance)` };
  }

  return { value: parsed };
}

/** Exact decimal → integer micro-dollars, without floating point. */
export function parseUsdToMicros(value: string): number | undefined {
  const match = /^(\d{1,4})(?:\.(\d{1,6}))?$/.exec(value);
  if (!match) {
    return undefined;
  }

  const whole = Number.parseInt(match[1], 10);
  const fraction = Number.parseInt((match[2] ?? '').padEnd(6, '0'), 10);
  return whole * 1_000_000 + fraction;
}

function generalRouting(raw: string | undefined): 'auto' | 'explicit' {
  const value = raw?.trim().toLowerCase();
  return !value || value === 'auto' ? 'auto' : 'explicit';
}

function parseGeneralProviders(raw: string | undefined): readonly GeneralProviderName[] {
  const value = raw?.trim();
  if (!value || value.toLowerCase() === 'auto') {
    return DEFAULT_GENERAL_PROVIDERS;
  }

  const allowed = new Set<string>(DEFAULT_GENERAL_PROVIDERS);
  const names = value.split(',').map((entry) => entry.trim().toLowerCase());
  const seen = new Set<string>();
  for (const entry of names) {
    if (!allowed.has(entry)) {
      throw new SearchConfigError(
        `WEB_SEARCH_GENERAL_PROVIDERS: unknown provider (allowed: ${DEFAULT_GENERAL_PROVIDERS.join(', ')})`
      );
    }

    if (seen.has(entry)) {
      throw new SearchConfigError('WEB_SEARCH_GENERAL_PROVIDERS: a provider is listed twice');
    }

    seen.add(entry);
  }

  return names as GeneralProviderName[];
}

function parseBaseUrl(raw: string | undefined): URL {
  const value = raw?.trim() || 'http://127.0.0.1:3003';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SearchConfigError('SEARXNG_BASE_URL: not a valid URL');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SearchConfigError('SEARXNG_BASE_URL: must use http or https');
  }

  if (url.username || url.password) {
    throw new SearchConfigError('SEARXNG_BASE_URL: must not contain credentials');
  }

  if (url.pathname !== '/' && url.pathname !== '') {
    throw new SearchConfigError('SEARXNG_BASE_URL: must not contain a path');
  }

  if (url.search || url.hash) {
    throw new SearchConfigError('SEARXNG_BASE_URL: must not contain a query or fragment');
  }

  if (!isLoopback(url.hostname)) {
    throw new SearchConfigError('SEARXNG_BASE_URL: host must be localhost, 127.0.0.0/8 or [::1]');
  }

  return url;
}

function isLoopback(host: string): boolean {
  const value = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (value === 'localhost') {
    return true;
  }

  if (net.isIPv4(value)) {
    return value.startsWith('127.');
  }

  return value === '::1' || value === '0:0:0:0:0:0:0:1';
}

function parseInteger(raw: string | undefined, fallback: number, min: number, max: number, name: string): number {
  const value = raw?.trim();
  if (!value) {
    return fallback;
  }

  if (!/^\d+$/.test(value)) {
    throw new SearchConfigError(`${name}: must be a whole number between ${min} and ${max}`);
  }

  const parsed = Number.parseInt(value, 10);
  if (parsed < min || parsed > max) {
    throw new SearchConfigError(`${name}: must be between ${min} and ${max}`);
  }

  return parsed;
}

function parseFraction(raw: string | undefined, fallback: number, name: string): number {
  const value = raw?.trim();
  if (!value) {
    return fallback;
  }

  if (!/^(0(\.\d{1,4})?|1(\.0{1,4})?)$/.test(value)) {
    throw new SearchConfigError(`${name}: must be a number between 0.01 and 1`);
  }

  const parsed = Number.parseFloat(value);
  if (parsed < 0.01 || parsed > 1) {
    throw new SearchConfigError(`${name}: must be between 0.01 and 1`);
  }

  return parsed;
}

function parseBoolean(raw: string | undefined, fallback: boolean, name: string): boolean {
  const value = raw?.trim();
  if (!value) {
    return fallback;
  }

  if (value === 'true') {
    return true;
  }

  if (value === 'false') {
    return false;
  }

  throw new SearchConfigError(`${name}: must be true or false`);
}

function parseEnum<T extends string>(raw: string | undefined, fallback: T, values: readonly T[], name: string): T {
  const value = raw?.trim();
  if (!value) {
    return fallback;
  }

  if ((values as readonly string[]).includes(value)) {
    return value as T;
  }

  throw new SearchConfigError(`${name}: must be one of ${values.join(', ')}`);
}
