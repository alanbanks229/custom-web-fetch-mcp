import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as z from 'zod/v4';

import { MAX_ALLOWANCE, METERED_PROVIDERS, PROVIDER_UNIT, type MeteredProviderName } from './config.js';

/**
 * Trusted pricing (config/search-providers.json). The reservation for a metered request is derived
 * here from validated request parameters and this file only; adapters never supply a cost.
 */

const providerSchema = z.object({
  unit: z.enum(['usd_micros', 'credits']),
  requestPrice: z.number().int().positive(),
  includedResults: z.number().int().positive(),
  extraResultPrice: z.number().int().min(0),
  freeAllowance: z.number().int().positive(),
  highlightsBilling: z.enum(['unverified', 'verified']).optional(),
  worstCaseHighlightPagePrice: z.number().int().min(0).optional(),
  /** The exact request shape the owner verified highlight billing for; anything outside it is charged the worst case. */
  highlightsVerifiedFor: z
    .object({
      type: z.literal('lite'),
      maxNumResults: z.number().int().min(1).max(10),
      maxHighlightCharacters: z.number().int().min(1)
    })
    .strict()
    .optional(),
  highlightsVerification: z
    .object({
      verifiedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      basis: z.string().min(1).max(500)
    })
    .strict()
    .optional(),
  sources: z.array(z.url()).min(1)
});

const pricingSchema = z.object({
  verifiedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  note: z.string().optional(),
  safetyFraction: z.number().gt(0).lte(1),
  providers: z.object({ brave: providerSchema, exa: providerSchema, tavily: providerSchema })
});

export type Pricing = z.output<typeof pricingSchema>;
export type ProviderPricing = Pricing['providers'][MeteredProviderName];

export type PricingLoad = { ok: true; pricing: Pricing } | { ok: false; reason: 'pricing_invalid'; detail: string };

export const DEFAULT_PRICING_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../config/search-providers.json');

export function loadPricing(file: string = DEFAULT_PRICING_PATH): PricingLoad {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { ok: false, reason: 'pricing_invalid', detail: 'pricing file missing or not JSON' };
  }

  return validatePricing(raw);
}

export function validatePricing(raw: unknown): PricingLoad {
  const parsed = pricingSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: 'pricing_invalid', detail: 'pricing file does not match the schema' };
  }

  const pricing = parsed.data;
  for (const name of METERED_PROVIDERS) {
    const entry = pricing.providers[name];
    if (entry.unit !== PROVIDER_UNIT[name]) {
      return { ok: false, reason: 'pricing_invalid', detail: `${name}: unexpected unit` };
    }

    // The configuration ceilings must match 90% of the verified free allowance; drift means review.
    if (Math.floor(entry.freeAllowance * pricing.safetyFraction) !== MAX_ALLOWANCE[name]) {
      return { ok: false, reason: 'pricing_invalid', detail: `${name}: allowance ceiling does not match the pricing file` };
    }
  }

  const exa = pricing.providers.exa;
  // The worst-case highlight price is always required: requests outside the verified shape are charged it.
  if (exa.highlightsBilling === undefined || exa.worstCaseHighlightPagePrice === undefined) {
    return { ok: false, reason: 'pricing_invalid', detail: 'exa: highlights billing must be stated' };
  }

  if (exa.highlightsBilling === 'verified' && (exa.highlightsVerifiedFor === undefined || exa.highlightsVerification === undefined)) {
    return { ok: false, reason: 'pricing_invalid', detail: 'exa: verified highlights need the verified request shape and its basis' };
  }

  return { ok: true, pricing };
}

/** Parameters that affect cost, already validated by the meter. */
export type CostParameters =
  | { readonly provider: 'brave'; readonly count: number }
  | { readonly provider: 'exa'; readonly numResults: number; readonly highlights: boolean; readonly highlightsMaxCharacters: number }
  | { readonly provider: 'tavily'; readonly maxResults: number };

/** Conservative maximum cost of one request, in the provider's unit. */
export function maxCost(pricing: Pricing, params: CostParameters): number {
  const entry = pricing.providers[params.provider];
  switch (params.provider) {
    case 'brave':
    case 'tavily': {
      const results = params.provider === 'brave' ? params.count : params.maxResults;
      return entry.requestPrice + Math.max(0, results - entry.includedResults) * entry.extraResultPrice;
    }
    case 'exa': {
      const extra = Math.max(0, params.numResults - entry.includedResults) * entry.extraResultPrice;
      const highlights =
        params.highlights && !exaHighlightsVerifiedFor(entry, params) ? params.numResults * (entry.worstCaseHighlightPagePrice ?? 0) : 0;
      return entry.requestPrice + extra + highlights;
    }
  }
}

/**
 * True only when the owner marked Exa highlight billing verified AND this request stays inside the verified
 * shape (`lite` is enforced by the meter; result count and highlight length are checked here).
 */
export function exaHighlightsVerifiedFor(
  entry: ProviderPricing,
  params: { readonly numResults: number; readonly highlightsMaxCharacters: number }
): boolean {
  const scope = entry.highlightsVerifiedFor;
  return (
    entry.highlightsBilling === 'verified' &&
    scope !== undefined &&
    entry.highlightsVerification !== undefined &&
    params.numResults <= scope.maxNumResults &&
    params.highlightsMaxCharacters <= scope.maxHighlightCharacters
  );
}

/** Highest usage the account may reach in a provider period: safetyFraction × free allowance. */
export function accountLimit(pricing: Pricing, provider: MeteredProviderName): number {
  return Math.floor(pricing.providers[provider].freeAllowance * pricing.safetyFraction);
}
