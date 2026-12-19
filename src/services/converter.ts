import * as cheerio from 'cheerio';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';

import type { ContentKind, FetchResult } from './fetcher.js';
import { WebFetchError } from './errors.js';

/** Publication metadata stated by the page. Every value is validated; absent when not found. */
export interface PageMetadata {
  readonly publishedAt?: string;
  readonly modifiedAt?: string;
  readonly canonicalUrl?: string;
  /** Which source supplied `publishedAt`. */
  readonly dateSource?: PublishedDateSource;
}

export type PublishedDateSource =
  | 'json-ld'
  | 'meta:article:published_time'
  | 'meta:citation_publication_date'
  | 'meta:citation_date'
  | 'meta:date'
  | 'itemprop:datePublished';

export interface ConversionResult {
  readonly markdown: string;
  readonly title?: string;
  /** Present only when `extractMetadata` is true. */
  readonly metadata?: PageMetadata;
}

export interface ConversionOptions {
  readonly selector?: string;
  readonly extractMain?: boolean;
  readonly includeLinks?: boolean;
  readonly includeImages?: boolean;
  /** Read publication dates and the canonical URL (HTML only). Default false. */
  readonly extractMetadata?: boolean;
  /** Replace tables without any `<th>` by one text line per row. Default false. */
  readonly flattenLayoutTables?: boolean;
}

interface NormalizedConversionOptions {
  readonly selector?: string;
  readonly extractMain: boolean;
  readonly includeLinks: boolean;
  readonly includeImages: boolean;
  readonly extractMetadata: boolean;
  readonly flattenLayoutTables: boolean;
}

const CLUTTER_SELECTOR = [
  'nav',
  'aside',
  'footer',
  '[role="navigation"]',
  '[role="search"]',
  '[role="dialog"]',
  '[role="complementary"]',
  '[role="banner"]',
  '.sidebar',
  '.toc',
  '.table-of-contents',
  '.breadcrumb',
  '.breadcrumbs',
  '.newsletter',
  '.social-share',
  '.share',
  '.cookie-banner',
  '.cookie-consent'
].join(', ');

const CLUTTER_TOKEN_PATTERN =
  /\b(ad|ads|advert|banner|breadcrumb|cookie|consent|footer|header|hero|menu|modal|nav|newsletter|pagination|popup|promo|related|share|sidebar|social|sponsor|subscribe|table-of-contents|toc)\b/i;

export function convertToMarkdown(result: FetchResult, options: ConversionOptions = {}): ConversionResult {
  const normalizedOptions = normalizeConversionOptions(options);

  if (normalizedOptions.selector && result.kind !== 'html') {
    throw new WebFetchError('PARSE_ERROR', 'Selectors are only supported for HTML content');
  }

  const converted = convertByKind(result, normalizedOptions);
  if (normalizedOptions.extractMetadata && !converted.metadata) {
    // Only HTML states metadata; other kinds report an empty object so the key is present iff requested.
    return { ...converted, metadata: {} };
  }

  return converted;
}

function convertByKind(result: FetchResult, normalizedOptions: NormalizedConversionOptions): ConversionResult {
  switch (result.kind) {
    case 'html':
      return convertHtmlToMarkdown(result.body, result.finalUrl, normalizedOptions);
    case 'markdown':
      return { markdown: result.body.trim() };
    case 'plain':
      return {
        markdown: `# ${result.finalUrl}\n\n${result.body.trim()}`
      };
    case 'json':
      return {
        markdown: `# ${result.finalUrl}\n\n\`\`\`json\n${formatJson(result.body)}\n\`\`\``
      };
    case 'xml':
      return {
        markdown: `# ${result.finalUrl}\n\n\`\`\`xml\n${result.body.trim()}\n\`\`\``
      };
    default:
      throw new Error(`Unsupported content kind: ${String(result.kind)}`);
  }
}

function convertHtmlToMarkdown(
  html: string,
  finalUrl: string,
  options: NormalizedConversionOptions
): ConversionResult {
  const $ = cheerio.load(html);
  const title = extractTitle($);
  const baseUrl = resolveBaseUrl($, finalUrl);
  // Before any removal: JSON-LD lives in <script> elements.
  const metadata = options.extractMetadata ? extractPageMetadata($, finalUrl) : undefined;

  $(buildRemoveSelectors(options.includeImages)).remove();

  const root = selectContentRoot($, options);
  if (!options.selector && options.extractMain) {
    pruneClutter($, root);
  }

  if (options.includeLinks) {
    absolutizeLinks($, root, baseUrl);
  }

  if (options.includeImages) {
    absolutizeImageSources($, root, baseUrl);
  }

  if (options.flattenLayoutTables) {
    flattenLayoutTables($, root);
  }

  const fragment = root.html() ?? $.root().html() ?? html;
  const turndown = createTurndownService(options);
  const bodyMarkdown = normalizeMarkdown(turndown.turndown(fragment));
  const firstHeading = extractFirstHeadingText(root);

  const sections: string[] = [];
  if (title && normalizeText(title) !== normalizeText(firstHeading)) {
    sections.push(`# ${title}`);
  }

  if (bodyMarkdown) {
    sections.push(bodyMarkdown);
  } else if (title) {
    sections.push(`# ${title}`);
  } else {
    sections.push(`# ${finalUrl}`);
  }

  return {
    markdown: normalizeMarkdown(sections.join('\n\n')),
    title,
    ...(metadata ? { metadata } : {})
  };
}

function createTurndownService(options: NormalizedConversionOptions): TurndownService {
  const service = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-'
  });

  service.use(gfm);

  service.addRule('fencedCodeBlocks', {
    filter(node) {
      return node.nodeName === 'PRE';
    },
    replacement(_content, node) {
      const element = node as Element;
      const codeElement = element.querySelector('code');
      const className = codeElement?.getAttribute('class') ?? '';
      const language = inferLanguage(className);
      const codeText = (codeElement?.textContent ?? element.textContent ?? '').replace(/\n+$/, '');
      return `\n\n\`\`\`${language}\n${codeText}\n\`\`\`\n\n`;
    }
  });

  service.addRule('normalizedLinks', {
    filter: 'a',
    replacement(content, node) {
      const href = (node as Element).getAttribute('href');
      const text = content.trim();

      if (!options.includeLinks) {
        return text;
      }

      if (!href || href.startsWith('javascript:')) {
        return text;
      }

      return `[${text || href}](${href})`;
    }
  });

  if (options.includeImages) {
    service.addRule('preservedImages', {
      filter: 'img',
      replacement(_content, node) {
        const element = node as Element;
        const alt = normalizeInlineText(element.getAttribute('alt'));
        const src = element.getAttribute('src');

        if (src) {
          return `![${escapeMarkdownLabel(alt || 'image')}](${src})`;
        }

        return alt;
      }
    });
  }

  return service;
}

function inferLanguage(className: string): string {
  const match = className.match(/(?:language|lang)-([a-z0-9_+-]+)/i);
  return match?.[1]?.toLowerCase() ?? '';
}

function resolveBaseUrl($: cheerio.CheerioAPI, finalUrl: string): string {
  const baseHref = $('base[href]').attr('href');
  if (!baseHref) {
    return finalUrl;
  }

  try {
    return new URL(baseHref, finalUrl).toString();
  } catch {
    return finalUrl;
  }
}

function buildRemoveSelectors(includeImages: boolean): string {
  const selectors = [
    'script',
    'style',
    'noscript',
    'iframe',
    'canvas',
    'svg',
    'form',
    'template',
    'button',
    'input',
    'select',
    'textarea',
    'dialog',
    'video',
    'audio',
    'picture',
    'source',
    '[hidden]',
    '[aria-hidden="true"]'
  ];

  if (!includeImages) {
    selectors.push('img');
  }

  return selectors.join(', ');
}

function extractTitle($: cheerio.CheerioAPI): string | undefined {
  const candidates = [
    $('meta[property="og:title"]').attr('content'),
    $('meta[name="twitter:title"]').attr('content'),
    $('title').first().text(),
    $('h1').first().text()
  ];

  for (const candidate of candidates) {
    const normalized = candidate?.trim();
    if (normalized) {
      return normalized;
    }
  }

  return undefined;
}

function selectContentRoot(
  $: cheerio.CheerioAPI,
  options: NormalizedConversionOptions
): cheerio.Cheerio<any> {
  if (options.selector) {
    try {
      const match = $(options.selector).first();
      if (match.length === 0) {
        throw new WebFetchError('SELECTOR_NOT_FOUND', `No content matched selector: ${options.selector}`);
      }

      return match;
    } catch (error) {
      if (error instanceof WebFetchError) {
        throw error;
      }

      throw new WebFetchError('PARSE_ERROR', `Invalid selector: ${options.selector}`, {
        cause: error
      });
    }
  }

  if (!options.extractMain) {
    const body = $('body').first();
    return body.length > 0 ? body : $.root();
  }

  const selectors = ['main', 'article', '[role="main"]', 'body'];
  for (const selector of selectors) {
    const match = $(selector).first();
    if (match.length > 0) {
      return match;
    }
  }

  return $.root();
}

function pruneClutter($: cheerio.CheerioAPI, root: cheerio.Cheerio<any>): void {
  root.find(CLUTTER_SELECTOR).remove();
  root.find('*').each((_, node) => {
    const element = $(node);
    const tokenSource = `${element.attr('id') || ''} ${element.attr('class') || ''}`;
    if (CLUTTER_TOKEN_PATTERN.test(tokenSource)) {
      element.remove();
    }
  });
}

function extractFirstHeadingText(root: cheerio.Cheerio<any>): string | undefined {
  const heading = root.find('h1, h2, h3').first().text().trim();
  return heading || undefined;
}

function absolutizeLinks($: cheerio.CheerioAPI, root: cheerio.Cheerio<any>, baseUrl: string): void {
  root.find('a[href]').each((_, node) => {
    const element = $(node);
    const href = element.attr('href');
    if (!href) {
      return;
    }

    if (href.startsWith('#') || href.startsWith('javascript:')) {
      return;
    }

    try {
      element.attr('href', new URL(href, baseUrl).toString());
    } catch {
      element.removeAttr('href');
    }
  });
}

function absolutizeImageSources($: cheerio.CheerioAPI, root: cheerio.Cheerio<any>, baseUrl: string): void {
  root.find('img[src]').each((_, node) => {
    const element = $(node);
    const src = element.attr('src');
    if (!src) {
      return;
    }

    try {
      element.attr('src', new URL(src, baseUrl).toString());
    } catch {
      element.removeAttr('src');
    }
  });
}

function normalizeMarkdown(markdown: string): string {
  return markdown
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeConversionOptions(options: ConversionOptions): NormalizedConversionOptions {
  return {
    selector: options.selector?.trim() || undefined,
    extractMain: options.extractMain ?? true,
    includeLinks: options.includeLinks ?? true,
    includeImages: options.includeImages ?? false,
    extractMetadata: options.extractMetadata ?? false,
    flattenLayoutTables: options.flattenLayoutTables ?? false
  };
}

function formatJson(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return trimmed;
  }

  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return trimmed;
  }
}

function normalizeInlineText(value: string | null): string {
  return (value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeMarkdownLabel(value: string): string {
  return value.replace(/[[\]\\]/g, '\\$&');
}

function normalizeText(value: string | undefined): string {
  return (value ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// Layout tables (flattenLayoutTables)

/**
 * Replaces every table that has no `<th>` anywhere, innermost first, by its rows as text: one
 * line per `<tr>`, non-empty cell texts joined with " | ", empty rows dropped. A cell that held
 * an already flattened table contributes that table's lines unchanged. A table that contains a
 * table with a header keeps its structure (and Turndown keeps it as before).
 *
 * Each line becomes its own `<p>`, so Turndown escapes the text exactly as it does elsewhere
 * and no special markup is needed (or trusted) to recognise flattened tables.
 */
function flattenLayoutTables($: cheerio.CheerioAPI, root: cheerio.Cheerio<any>): void {
  // Replacement elements created here, with their lines. Recognised by identity, not markup.
  const flattened = new Map<unknown, string[]>();

  // Each pass replaces the current innermost header-less tables; nesting depth bounds the passes.
  while (true) {
    const innermost = root
      .find('table')
      .filter((_, table) => $(table).find('table').length === 0 && $(table).find('th').length === 0);
    if (innermost.length === 0) {
      break;
    }

    innermost.each((_, table) => {
      const lines: string[] = [];
      $(table)
        .find('tr')
        .each((_, row) => {
          const cells = $(row)
            .children('td')
            .toArray()
            .map((cell) => cellLines(cell, flattened).join('\n'))
            .filter((text) => text.length > 0);
          if (cells.length > 0) {
            lines.push(...cells.join(' | ').split('\n'));
          }
        });

      if (lines.length === 0) {
        $(table).remove();
        return;
      }

      const replacement = $('<div></div>');
      for (const line of lines) {
        replacement.append($('<p></p>').text(line));
      }

      flattened.set(replacement.get(0), lines);
      $(table).replaceWith(replacement);
    });
  }
}

/** A cell's text as whitespace-normalised lines; a table flattened inside it adds its own lines. */
function cellLines(cell: unknown, flattened: ReadonlyMap<unknown, string[]>): string[] {
  const lines: string[] = [];
  let current = '';

  const visit = (node: unknown): void => {
    const nested = flattened.get(node);
    if (nested) {
      lines.push(current, ...nested);
      current = '';
      return;
    }

    const { type, data, children } = node as { type?: string; data?: unknown; children?: unknown[] };
    if (type === 'text' && typeof data === 'string') {
      current += data;
      return;
    }

    for (const child of children ?? []) {
      visit(child);
    }
  };

  visit(cell);
  lines.push(current);
  return lines.map((line) => normalizeInlineText(line)).filter((line) => line.length > 0);
}

// ---------------------------------------------------------------------------
// Publication metadata (extractMetadata). Every value is untrusted page content: dates and URLs
// are validated and returned as normalised strings, nothing else is kept.

const JSON_LD_MAX_BYTES = 200_000;
const JSON_LD_MAX_NODES = 1_000;
const JSON_LD_ARTICLE_TYPES = new Set([
  'Article',
  'NewsArticle',
  'BlogPosting',
  'TechArticle',
  'ScholarlyArticle',
  'Report',
  'WebPage'
]);
const MAX_FUTURE_MS = 48 * 60 * 60 * 1000;
const MIN_YEAR = 1990;
const MAX_DATE_LENGTH = 64;

interface JsonLdDates {
  readonly published: string[];
  readonly modified: string[];
}

export function extractPageMetadata($: cheerio.CheerioAPI, pageUrl: string, now: number = Date.now()): PageMetadata {
  const jsonLd = readJsonLdDates($);

  const publishedCandidates: Array<[PublishedDateSource, readonly (string | undefined)[]]> = [
    ['json-ld', jsonLd.published],
    ['meta:article:published_time', metaContents($, 'meta[property="article:published_time"]')],
    ['meta:citation_publication_date', metaContents($, 'meta[name="citation_publication_date"]')],
    ['meta:citation_date', metaContents($, 'meta[name="citation_date"]')],
    ['meta:date', metaContents($, 'meta[name="date"]')],
    [
      'itemprop:datePublished',
      $('[itemprop="datePublished"]')
        .toArray()
        .map((element) => $(element).attr('content') ?? $(element).attr('datetime'))
    ]
  ];

  let publishedAt: string | undefined;
  let dateSource: PublishedDateSource | undefined;
  for (const [source, values] of publishedCandidates) {
    publishedAt = firstValidDate(values, now);
    if (publishedAt) {
      dateSource = source;
      break;
    }
  }

  const modifiedAt =
    firstValidDate(jsonLd.modified, now) ??
    firstValidDate(metaContents($, 'meta[property="article:modified_time"]'), now);
  const canonicalUrl = readCanonicalUrl($, pageUrl);

  return {
    ...(publishedAt ? { publishedAt, dateSource } : {}),
    ...(modifiedAt ? { modifiedAt } : {}),
    ...(canonicalUrl ? { canonicalUrl } : {})
  };
}

function metaContents($: cheerio.CheerioAPI, selector: string): Array<string | undefined> {
  return $(selector)
    .toArray()
    .map((element) => $(element).attr('content'));
}

function readJsonLdDates($: cheerio.CheerioAPI): JsonLdDates {
  const dates: JsonLdDates = { published: [], modified: [] };

  $('script').each((_, script) => {
    const type = ($(script).attr('type') ?? '').split(';', 1)[0]?.trim().toLowerCase();
    if (type !== 'application/ld+json') {
      return;
    }

    const text = $(script).text();
    if (text.length > JSON_LD_MAX_BYTES || Buffer.byteLength(text, 'utf8') > JSON_LD_MAX_BYTES) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }

    collectJsonLdDates(parsed, dates);
  });

  return dates;
}

/** Visits the top level, arrays and `@graph` only (not arbitrary nested properties). */
function collectJsonLdDates(root: unknown, dates: JsonLdDates): void {
  const queue: unknown[] = [root];
  let visited = 0;

  while (queue.length > 0 && visited < JSON_LD_MAX_NODES) {
    const value = queue.shift();
    visited += 1;

    if (Array.isArray(value)) {
      queue.push(...value.slice(0, JSON_LD_MAX_NODES));
      continue;
    }

    if (!value || typeof value !== 'object') {
      continue;
    }

    const node = value as Record<string, unknown>;
    if (isArticleType(node['@type'])) {
      if (typeof node.datePublished === 'string') {
        dates.published.push(node.datePublished);
      }

      if (typeof node.dateModified === 'string') {
        dates.modified.push(node.dateModified);
      }
    }

    if (node['@graph'] !== undefined) {
      queue.push(node['@graph']);
    }
  }
}

function isArticleType(type: unknown): boolean {
  if (typeof type === 'string') {
    return JSON_LD_ARTICLE_TYPES.has(type);
  }

  return Array.isArray(type) && type.some((entry) => typeof entry === 'string' && JSON_LD_ARTICLE_TYPES.has(entry));
}

function firstValidDate(values: readonly (string | undefined)[], now: number): string | undefined {
  for (const value of values) {
    const date = validateDate(value, now);
    if (date) {
      return date;
    }
  }

  return undefined;
}

/**
 * Accepts a stated date only if it parses, contains a four-digit year, falls in 1990 or later
 * and is at most 48 hours in the future. `YYYY-MM-DD` is kept as written (and must be a real
 * calendar day); anything else is returned as `toISOString()`.
 */
export function validateDate(value: string | undefined, now: number = Date.now()): string | undefined {
  const text = value?.trim();
  if (!text || text.length > MAX_DATE_LENGTH || !/\d{4}/.test(text)) {
    return undefined;
  }

  const time = Date.parse(text);
  if (!Number.isFinite(time)) {
    return undefined;
  }

  const date = new Date(time);
  if (date.getUTCFullYear() < MIN_YEAR || time > now + MAX_FUTURE_MS) {
    return undefined;
  }

  const iso = date.toISOString();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    // Date.parse rolls "2026-02-31" over to March; refuse days that do not exist.
    return iso.slice(0, 10) === text ? text : undefined;
  }

  return iso;
}

function readCanonicalUrl($: cheerio.CheerioAPI, pageUrl: string): string | undefined {
  const href = $('link[rel="canonical"][href]').first().attr('href')?.trim();
  if (!href) {
    return undefined;
  }

  try {
    const url = new URL(href, pageUrl);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}
