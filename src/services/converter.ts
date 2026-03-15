import * as cheerio from 'cheerio';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';

import type { ContentKind, FetchResult } from './fetcher.js';

export interface ConversionResult {
  readonly markdown: string;
  readonly title?: string;
}

const REMOVE_SELECTORS = [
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
  'img',
  '[hidden]',
  '[aria-hidden="true"]'
].join(', ');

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

export function convertToMarkdown(result: FetchResult): ConversionResult {
  switch (result.kind) {
    case 'html':
      return convertHtmlToMarkdown(result.body, result.finalUrl);
    case 'markdown':
      return { markdown: result.body.trim() };
    case 'plain':
      return {
        markdown: `# ${result.finalUrl}\n\n${result.body.trim()}`
      };
    case 'json':
      return {
        markdown: `# ${result.finalUrl}\n\n\`\`\`json\n${result.body.trim()}\n\`\`\``
      };
    case 'xml':
      return {
        markdown: `# ${result.finalUrl}\n\n\`\`\`xml\n${result.body.trim()}\n\`\`\``
      };
    default:
      throw new Error(`Unsupported content kind: ${String(result.kind)}`);
  }
}

function convertHtmlToMarkdown(html: string, finalUrl: string): ConversionResult {
  const $ = cheerio.load(html);
  const title = extractTitle($);
  const baseUrl = resolveBaseUrl($, finalUrl);

  $(REMOVE_SELECTORS).remove();

  const root = selectContentRoot($);
  root.find(CLUTTER_SELECTOR).remove();
  root.find('*').each((_, node) => {
    const element = $(node);
    const tokenSource = `${element.attr('id') || ''} ${element.attr('class') || ''}`;
    if (CLUTTER_TOKEN_PATTERN.test(tokenSource)) {
      element.remove();
    }
  });

  absolutizeLinks($, root, baseUrl);

  const fragment = root.html() ?? $.root().html() ?? html;
  const turndown = createTurndownService();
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

function createTurndownService(): TurndownService {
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
      if (!href || href.startsWith('javascript:')) {
        return content;
      }

      const text = content.trim() || href;
      return `[${text}](${href})`;
    }
  });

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

function selectContentRoot($: cheerio.CheerioAPI): cheerio.Cheerio<any> {
  const selectors = ['main', 'article', '[role="main"]', 'body'];
  for (const selector of selectors) {
    const match = $(selector).first();
    if (match.length > 0) {
      return match;
    }
  }

  return $.root();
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

function normalizeMarkdown(markdown: string): string {
  return markdown
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeText(value: string | undefined): string {
  return (value ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}
