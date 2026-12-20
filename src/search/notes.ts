/**
 * The only server-written prose in a web_search result. Fixed templates; arguments are numbers or
 * fixed identifiers produced by this server, never text from the web or from a provider.
 */
export const NOTES = {
  budgetClampedToServerMax: (max: number) => `tokenBudget was reduced to the server maximum of ${max}.`,
  budgetClampedToContextWindow: () => 'tokenBudget was reduced to 25% of contextWindow.',
  envelopeShortened: () => 'Echoed request fields were shortened to fit the budget.',
  noPassageMatched: () => 'No passage matched the query terms; showing the opening of each page.',
  noPageRead: () => 'No page could be read. Evidence is search-engine snippets only, which are short and may be out of date.',
  robotsSkipped: () =>
    "Some pages were not read because the site's robots.txt disallows automated fetching; their search-engine snippets are kept.",
  retrievalCutShort: () => 'The deadline cut page reading short; some pages were not read.',
  fewResults: () => 'Few results. Consider alternateQueries with different wording.',
  noResultsGenuine: () => 'No results from any search engine for this query.',
  noResultsEnginesFailed: (count: number) =>
    `No results. ${count} search engine${count === 1 ? '' : 's'} did not respond, so this may not mean nothing exists. Try alternateQueries or retry later.`,
  alternateFailed: () => 'An alternate query failed; results come from the other queries.',
  primaryFailed: () => 'The primary query failed; results come from the alternate queries.',
  freshnessNotFiltered: () => 'Freshness was applied to dated results only; undated results were kept.',
  dateConflict: (count: number) =>
    `${count} source${count === 1 ? "'s" : "s'"} page date and search-engine date differ by more than two days; the page date is shown.`,
  weakResultsNotEscalated: () =>
    'The free search engines returned little that matches this query, and no credit-metered provider was available to supplement them. Consider category "general" or alternateQueries.',
  alternatesNotSentToMetered: () => 'Alternate queries are not sent to credit-metered providers; only the primary query was used.',
  enginesSkipped: (entries: readonly string[]) =>
    `Some search engines were left out to stay within their rate limits: ${entries.join(', ')}.`,
  meteredFallback: () => 'The preferred search provider was unavailable or returned too little; another provider was used.'
} as const;
