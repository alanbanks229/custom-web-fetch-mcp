import * as cheerio from 'cheerio';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';

import type { ContentKind, FetchResult } from './fetcher.js';
import { WebFetchError } from './errors.js';

export interface ConversionResult {
  readonly markdown: string;
  readonly title?: string;
}

export interface ConversionOptions {
  readonly selector?: string;
  readonly extractMain?: boolean;
  readonly includeLinks?: boolean;
  readonly includeImages?: boolean;
}

interface NormalizedConversionOptions {
  readonly selector?: string;
  readonly extractMain: boolean;
  readonly includeLinks: boolean;
  readonly includeImages: boolean;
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
    title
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
    includeImages: options.includeImages ?? false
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
