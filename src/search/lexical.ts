import type { Chunk, ScoredChunk } from './chunker.js';
import { DEFAULT_TUNING, tuning } from './tuning.js';

/**
 * Lexical ranking (docs/web-search/05-retrieval-and-ranking.md#lexical-ranking): an
 * identifier-aware tokenizer and BM25 with heading and title boosts over all passages of one
 * search. Pure, no dependency; term statistics are computed once per call.
 */

export const BM25_K1 = 1.2;
export const BM25_B = 0.75;
export const HEADING_WEIGHT = DEFAULT_TUNING.headingWeight;
export const TITLE_WEIGHT = DEFAULT_TUNING.titleWeight;
export const PHRASE_BONUS = DEFAULT_TUNING.phraseBonus;
export const NAV_PENALTY = 0.5;
/** Evaluation-gated (M4-T5): switch off here, or per call with `rankLexical(..., { navPenalty })`. */
export const NAV_PENALTY_ENABLED = true;

/** Applied to queries only, and only when something else is left. */
export const QUERY_STOPWORDS: readonly string[] = [
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'can', 'do', 'does', 'for', 'from', 'how', 'i', 'if', 'in',
  'into', 'is', 'it', 'its', 'not', 'of', 'on', 'or', 'so', 'than', 'that', 'the', 'then', 'this', 'to', 'was', 'what',
  'when', 'where', 'which', 'who', 'why', 'will', 'with'
];
const STOPWORDS = new Set(QUERY_STOPWORDS);

// ── Tokenizer ─────────────────────────────────────────────────────────────────────────────────

// Compound: word characters joined by single separators, optional trailing "+" (C++). Each
// repetition must start with a separator, so matching is linear.
const COMPOUND = /[\p{L}\p{N}_]+(?:[.\-:/#+@'][\p{L}\p{N}_]+)*\+*/gu;
const SEPARATORS = /[.\-:/#+@']/;
const CJK = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u;
const ALPHA = /^\p{L}+$/u;
const CAMEL_LOWER_UPPER = /(\p{Ll})(\p{Lu})/gu;
const CAMEL_ACRONYM = /(\p{Lu})(\p{Lu}\p{Ll})/gu;
const HAS_CAMEL = /\p{Ll}\p{Lu}|\p{Lu}\p{Lu}\p{Ll}/u;
// Anything that could produce more than the lower-cased compound itself: a separator, an
// underscore, a camelCase boundary or a CJK character. Most words have none (fast path).
const NEEDS_EXPANSION = /[.\-:/#+@'_]|\p{Ll}\p{Lu}|\p{Lu}\p{Lu}\p{Ll}|[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u;

/**
 * Tokens for BM25 and overlap checks. Steps (05): NFKC; compounds matched on original case;
 * for each compound, lower-cased, the compound, its separator-split parts, and each part's
 * snake_case and camelCase pieces (kept once per compound occurrence); CJK runs as character
 * bigrams; minimal plural stemming; with `query: true`, stopwords are removed unless nothing
 * would be left.
 */
export function tokenize(text: string, options: { query?: boolean } = {}): string[] {
  const raw: string[] = [];
  for (const match of text.normalize('NFKC').matchAll(COMPOUND)) expandCompound(match[0], raw);

  if (options.query) {
    const kept = raw.filter((token) => !STOPWORDS.has(token));
    if (kept.length > 0) return kept.map(stem);
  }

  return raw.map(stem);
}

function expandCompound(compound: string, out: string[]): void {
  if (!NEEDS_EXPANSION.test(compound)) {
    out.push(compound.toLowerCase());
    return;
  }

  if (CJK.test(compound)) {
    expandMixed(compound, out);
    return;
  }

  const tokens = [compound];
  for (const part of compound.split(SEPARATORS)) {
    if (!part) continue;
    if (part !== compound) tokens.push(part);
    const pieces = piecesOf(part);
    if (pieces.length > 1) for (const piece of pieces) tokens.push(piece); // no spread: may be huge
  }

  // Duplicates from one compound are kept once (after stemming, so "files.file" counts "file" once).
  const seen = new Set<string>();
  for (const token of tokens) {
    const lower = token.toLowerCase();
    const key = stem(lower);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(lower);
  }
}

/** snake_case and camelCase / PascalCase pieces of one part (e.g. readFile → read, File). */
function piecesOf(part: string): string[] {
  const pieces: string[] = [];
  for (const segment of part.split('_')) {
    if (!segment) continue;
    if (!HAS_CAMEL.test(segment)) {
      pieces.push(segment);
      continue;
    }

    const marked = segment.replace(CAMEL_LOWER_UPPER, '$1\u0000$2').replace(CAMEL_ACRONYM, '$1\u0000$2');
    for (const piece of marked.split('\u0000')) if (piece) pieces.push(piece);
  }

  return pieces;
}

/** Per-call cache for ranking: compound → its stemmed tokens. Bounded by the distinct compounds of the input. */
type CompoundCache = Map<string, readonly string[]>;

/** Same tokens as `tokenize(text)`, visited one by one with repeated compounds expanded once. Returns the count. */
function forEachToken(text: string, cache: CompoundCache, visit: (token: string) => void): number {
  let count = 0;
  for (const match of text.normalize('NFKC').matchAll(COMPOUND)) {
    const compound = match[0];
    let tokens = cache.get(compound);
    if (!tokens) {
      const raw: string[] = [];
      expandCompound(compound, raw);
      tokens = raw.map(stem);
      cache.set(compound, tokens);
    }

    count += tokens.length;
    for (const token of tokens) visit(token);
  }

  return count;
}

/** A compound containing CJK: CJK runs become character bigrams, the rest is tokenized as usual. */
function expandMixed(compound: string, out: string[]): void {
  let run: string[] = [];
  let other = '';
  const flushRun = () => {
    if (run.length === 1) out.push(run[0]);
    for (let i = 0; i + 1 < run.length; i += 1) out.push(run[i] + run[i + 1]);
    run = [];
  };
  const flushOther = () => {
    if (other) for (const match of other.matchAll(COMPOUND)) expandCompound(match[0], out);
    other = '';
  };

  for (const char of compound) {
    if (CJK.test(char)) {
      flushOther();
      run.push(char);
    } else {
      flushRun();
      other += char;
    }
  }

  flushRun();
  flushOther();
}

/**
 * Minimal plural stemming for purely alphabetic tokens longer than three characters, first rule
 * that applies: -ies → y; -sses → ss; -ches, -shes, -xes, -zes → drop "es"; a final "s" not
 * preceded by s, u or i → drop it.
 */
export function stem(token: string): string {
  if (token.length <= 3 || !token.endsWith('s') || !ALPHA.test(token)) return token;
  if (token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.endsWith('sses')) return token.slice(0, -2);
  if (token.endsWith('ches') || token.endsWith('shes') || token.endsWith('xes') || token.endsWith('zes')) {
    return token.slice(0, -2);
  }

  const before = token[token.length - 2];
  return before === 's' || before === 'u' || before === 'i' ? token : token.slice(0, -1);
}

/** Contents of "double-quoted" spans, trimmed, empty spans dropped. An unpaired quote is ignored. */
export function extractPhrases(query: string): string[] {
  const phrases: string[] = [];
  let open = -1;
  for (let i = 0; i < query.length; i += 1) {
    if (query[i] !== '"') continue;
    if (open < 0) {
      open = i;
      continue;
    }

    const phrase = query.slice(open + 1, i).trim();
    if (phrase) phrases.push(phrase);
    open = -1;
  }

  return phrases;
}

// ── BM25 ──────────────────────────────────────────────────────────────────────────────────────

export interface LexicalDoc {
  readonly chunk: Chunk;
  readonly title: string;
}

export interface LexicalOptions {
  /** Defaults to NAV_PENALTY_ENABLED; the evaluation harness scores both settings. */
  readonly navPenalty?: boolean;
}

/** Distinct query terms of the primary query and the alternates, in first-seen order. */
export function lexicalQueryTerms(queries: readonly string[]): string[] {
  const terms = new Set<string>();
  for (const query of queries) for (const token of tokenize(query, { query: true })) terms.add(token);
  return [...terms];
}

function phraseKey(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Navigation-like: at least 5 non-blank lines, average line under 40 characters, and no sentence
 * punctuation (".", "!" or "?" followed by whitespace or the end of a line). Fenced code and
 * tables are never navigation.
 */
export function isNavigationLike(chunk: Chunk): boolean {
  if (chunk.kind === 'code' || chunk.kind === 'table') return false;
  let newlines = 0;
  for (let i = chunk.text.indexOf('\n'); i >= 0 && newlines < 4; i = chunk.text.indexOf('\n', i + 1)) newlines += 1;
  if (newlines < 4) return false; // fewer than 5 lines
  let lines = 0;
  let characters = 0;
  for (const raw of chunk.text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    lines += 1;
    characters += line.length;
    for (let i = 0; i < line.length; i += 1) {
      const char = line[i];
      if ((char === '.' || char === '!' || char === '?') && (i + 1 === line.length || /\s/.test(line[i + 1]))) return false;
    }
  }

  return lines >= 5 && characters / lines < 40;
}

function compareTie(a: Chunk, b: Chunk): number {
  return a.sourceIndex - b.sourceIndex || a.index - b.index;
}

/**
 * BM25 over all passages of this search:
 *   idf(t) = ln(1 + (N − df(t) + 0.5) / (df(t) + 0.5)), df over passages containing t in any field
 *   tf'(t) = tf_body(t) + 2·tf_heading(t) + 1·tf_title(t)
 *   score  = Σ idf(t) · tf'(t)·(k1 + 1) / (tf'(t) + k1·(1 − b + b·len_body/avg_len_body))
 * then ×1.25 per quoted phrase found in the passage text and ×0.5 for navigation-like passages.
 * Ties: earlier source (selection order), then earlier passage. If every score is zero, the
 * first passage of each source is returned in source order with `allZero: true`.
 */
export function rankLexical(
  queries: readonly string[],
  docs: readonly LexicalDoc[],
  options: LexicalOptions = {}
): { ranked: ScoredChunk[]; allZero: boolean } {
  if (docs.length === 0) return { ranked: [], allZero: false };

  const terms = lexicalQueryTerms(queries);
  const termIndex = new Map(terms.map((term, index) => [term, index] as const));
  const phrases = [...new Set(queries.flatMap(extractPhrases).map(phraseKey))].filter((phrase) => phrase.trim());
  const navPenalty = options.navPenalty ?? NAV_PENALTY_ENABLED;
  const termCount = terms.length;

  // Counts for query terms only. Compounds are expanded once per call; heading and title counts
  // are cached by string.
  const compounds: CompoundCache = new Map();
  const weights = tuning();
  const countTerms = (text: string, into: Float64Array): number =>
    forEachToken(text, compounds, (token) => {
      const index = termIndex.get(token);
      if (index !== undefined) into[index] += 1;
    });
  const fieldCache = new Map<string, Float64Array>();
  const fieldCounts = (key: string, text: string): Float64Array => {
    let counts = fieldCache.get(key);
    if (!counts) {
      counts = new Float64Array(termCount);
      countTerms(text, counts);
      fieldCache.set(key, counts);
    }

    return counts;
  };

  const tf: Float64Array[] = [];
  const lengths = new Float64Array(docs.length);
  const df = new Float64Array(termCount);
  let totalLength = 0;
  docs.forEach((doc, d) => {
    const counts = new Float64Array(termCount);
    if (termCount > 0) {
      const length = countTerms(doc.chunk.text, counts);
      lengths[d] = length;
      totalLength += length;
      const heading = fieldCounts(`h\u0000${doc.chunk.headingPath.join('\u0000')}`, doc.chunk.headingPath.join('\n'));
      const title = fieldCounts(`t\u0000${doc.title}`, doc.title);
      for (let t = 0; t < termCount; t += 1) {
        counts[t] += weights.headingWeight * heading[t] + weights.titleWeight * title[t];
        if (counts[t] > 0) df[t] += 1;
      }
    }

    tf.push(counts);
  });

  const n = docs.length;
  const averageLength = totalLength / n;
  const idf = Array.from(df, (count) => Math.log(1 + (n - count + 0.5) / (count + 0.5)));

  let allZero = true;
  const scored = docs.map((doc, d): ScoredChunk => {
    const counts = tf[d];
    const norm = BM25_K1 * (1 - BM25_B + BM25_B * (averageLength > 0 ? lengths[d] / averageLength : 1));
    let score = 0;
    for (let t = 0; t < termCount; t += 1) {
      const f = counts[t];
      if (f > 0) score += (idf[t] * f * (BM25_K1 + 1)) / (f + norm);
    }

    if (score > 0 && phrases.length > 0) {
      const text = phraseKey(doc.chunk.text);
      for (const phrase of phrases) if (text.includes(phrase)) score *= weights.phraseBonus;
    }

    if (score > 0 && navPenalty && isNavigationLike(doc.chunk)) score *= NAV_PENALTY;
    if (score > 0) allZero = false;
    return { chunk: doc.chunk, score };
  });

  if (allZero) {
    const leads = new Map<number, Chunk>();
    for (const doc of docs) {
      const lead = leads.get(doc.chunk.sourceIndex);
      if (!lead || doc.chunk.index < lead.index) leads.set(doc.chunk.sourceIndex, doc.chunk);
    }

    const ranked = [...leads.values()].sort(compareTie).map((chunk) => ({ chunk, score: 0 }));
    return { ranked, allZero: true };
  }

  scored.sort((a, b) => b.score - a.score || compareTie(a.chunk, b.chunk));
  return { ranked: scored, allZero: false };
}
