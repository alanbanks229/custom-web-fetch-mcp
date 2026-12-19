import { tokenizeMarkdownBlocks } from '../services/web-fetch.js';
import { PASSAGES_PER_DOCUMENT } from './limits.js';

/**
 * Chunker (docs/web-search/05-retrieval-and-ranking.md#chunking): splits a cleaned Markdown
 * document into self-contained passages that carry their heading path. Pure and deterministic.
 *
 * The block tokenizer (`tokenizeMarkdownBlocks`) ends a block at a blank line outside a fence
 * and starts one before an ATX heading, but it does not separate a heading from the lines after
 * it, and it does not end a block where a fence starts or ends. So this module peels heading
 * lines off the start of each block and tracks fence state itself, with the same fence rule as
 * the tokenizer (a trimmed line starting with three backticks toggles the fence).
 */

export const CHUNK_TARGET_CHARS = 900;
export const CHUNK_MAX_CHARS = 1_200;
export const CHUNK_MIN_CHARS = 80;
export const CHUNK_PASSAGE_LIMIT = PASSAGES_PER_DOCUMENT;

export type ChunkKind = 'prose' | 'code' | 'table' | 'provider_excerpt';

export interface Chunk {
  readonly sourceIndex: number; // index into the fetched documents of this search
  readonly index: number; // document order, 0-based
  readonly headingPath: readonly string[]; // e.g. ["fs", "fs.readFile"]
  readonly text: string; // passage body, without the heading path
  readonly kind: ChunkKind;
  /**
   * true when this passage does not continue the previous one (`index - 1`) contiguously in the
   * source: something other than whitespace lies between them (a heading line, which goes to the
   * heading path and not into a passage) or the seam is text the chunker made up (a split fence is
   * re-wrapped in its fence lines, a split table repeats its header). Evidence selection never
   * merges a detached passage into its predecessor, because the joined text would not be a
   * verbatim span of the page. Absent or false: contiguous (only whitespace between).
   *
   * Known limitation (chunk text, not merging): a piece of a split fence or table is itself not a
   * verbatim span of the page. Each fence piece carries both fence lines (the first piece gains a
   * closing fence, later ones an opening fence), each later table piece repeats the header and
   * separator rows, a short last piece can be joined to the previous one by the short-passage
   * merge in `emit`, and an unclosed fence at the end of the document gains a closing fence. The
   * pieces stay self-contained on purpose (they are ranked and shown alone); merging adds no
   * violation of its own (test/search-evidence.test.ts).
   */
  readonly detached?: boolean;
}

export interface ScoredChunk {
  readonly chunk: Chunk;
  readonly score: number;
}

export interface ChunkOptions {
  /**
   * Provider excerpts (Exa highlights, Tavily content; amendment 2026-12-16) are chunked like
   * page text, but every passage gets `kind: 'provider_excerpt'`. Join several excerpts of one
   * candidate with a blank line before chunking.
   */
  readonly kind?: 'provider_excerpt';
}

interface Passage {
  readonly path: readonly string[];
  text: string;
  readonly detached: boolean;
}

interface Piece {
  readonly text: string;
  /** The seam before this piece is synthetic (repeated table header, re-wrapped fence). */
  readonly detached: boolean;
}

export function chunkDocument(
  markdown: string,
  sourceIndex: number,
  options: ChunkOptions = {}
): { chunks: Chunk[]; truncated: boolean } {
  const passages: Passage[] = [];
  let truncated = false;

  // Adds a passage, merging a passage shorter than MIN into its neighbour under the same heading
  // path when the result stays within MAX. Paths are compared by reference: a new heading always
  // creates a new array, so two sections with the same title are never merged. Returns false once
  // the passage limit is reached.
  //
  // `gap` records that source text other than whitespace (a heading line) was consumed since the
  // last passage, so the next new passage is detached from it (see Chunk.detached).
  let gap = false;
  const emit = (path: readonly string[], raw: string, syntheticSeam = false): boolean => {
    const text = raw.trim();
    if (!text) return true;
    const detached = gap || syntheticSeam;
    gap = false;
    const last = passages.at(-1);
    if (
      last &&
      last.path === path &&
      (last.text.length < CHUNK_MIN_CHARS || text.length < CHUNK_MIN_CHARS) &&
      last.text.length + 2 + text.length <= CHUNK_MAX_CHARS
    ) {
      last.text = `${last.text}\n\n${text}`;
      return true;
    }

    if (passages.length >= CHUNK_PASSAGE_LIMIT) {
      truncated = true;
      return false;
    }

    passages.push({ path, text, detached });
    return true;
  };

  let stack: readonly HeadingEntry[] = [];
  let path: readonly string[] = [];
  let current: string[] = [];
  let currentLength = 0;
  const flush = (): boolean => {
    if (current.length === 0) return true;
    const text = current.join('\n\n');
    current = [];
    currentLength = 0;
    return emit(path, text);
  };

  outer: for (const block of tokenizeMarkdownBlocks(markdown)) {
    const lines = block.split('\n');
    let start = 0;
    while (start < lines.length && isAtxHeading(lines[start])) {
      if (!flush()) break outer; // flush first, so the passage keeps the previous path
      gap = true; // the heading line lies between the previous passage and the next one
      stack = nextStack(stack, lines[start]);
      path = stack.map((entry) => entry.text);
      start += 1;
    }

    const body = closeOpenFence((start === 0 ? block : lines.slice(start).join('\n')).trim());
    if (!body) continue; // a heading alone is never a passage

    if (body.length > CHUNK_MAX_CHARS) {
      if (!flush()) break;
      for (const piece of splitBlock(body)) {
        if (!emit(path, piece.text, piece.detached)) break outer;
      }
      continue;
    }

    if (current.length > 0 && currentLength + 2 + body.length > CHUNK_TARGET_CHARS) {
      if (!flush()) break;
    }

    currentLength += (current.length > 0 ? 2 : 0) + body.length;
    current.push(body);
  }

  if (!truncated) flush();

  const chunks = passages.map(
    (passage, index): Chunk => ({
      sourceIndex,
      index,
      headingPath: passage.path,
      text: passage.text,
      kind: options.kind ?? kindOf(passage.text),
      detached: passage.detached
    })
  );
  return { chunks, truncated };
}

// ── Line classification ───────────────────────────────────────────────────────────────────────

const HEADING_LINE = /^#{1,6}\s/; // same test as tokenizeMarkdownBlocks, on the trimmed line
const LIST_ITEM = /^(?:[-*+]|\d{1,9}[.)])\s/;

function isAtxHeading(line: string): boolean {
  return HEADING_LINE.test(line.trim());
}

function isFenceLine(line: string): boolean {
  return line.trim().startsWith('```');
}

function isListItem(line: string): boolean {
  return LIST_ITEM.test(line.trimStart());
}

function isWhitespace(char: string | undefined): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f' || char === '\v' || char === ' ' || char === '　';
}

function isSeparatorRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  for (const char of trimmed) {
    if (char !== '|' && char !== '-' && char !== ':' && char !== ' ' && char !== '\t') return false;
  }

  return true;
}

/** A table is a block whose first two lines are a header row and a `|---|` separator row. */
function isTableStart(lines: readonly string[]): boolean {
  return lines.length >= 2 && lines[0].includes('|') && isSeparatorRow(lines[1]);
}

/** Heading text without the `#` marks and without a closing `#` sequence; inline Markdown kept. */
export function headingText(line: string): { level: number; text: string } {
  const trimmed = line.trim();
  let level = 0;
  while (level < trimmed.length && trimmed[level] === '#') level += 1;
  let text = trimmed.slice(level).trim();
  let end = text.length;
  while (end > 0 && text[end - 1] === '#') end -= 1;
  // A closing sequence must be preceded by whitespace (CommonMark), so "C#" keeps its "#".
  if (end < text.length && (end === 0 || isWhitespace(text[end - 1]))) text = text.slice(0, end).trim();
  return { level, text };
}

interface HeadingEntry {
  readonly level: number;
  readonly text: string;
}

/**
 * Heading stack by level: a heading of level L replaces every entry of level ≥ L. This equals
 * 05's `path[0 : L-1] + [text]` when no level is skipped, and stays correct when one is
 * (`## A` then `## B` gives ["B"], not ["A", "B"]). An empty heading only closes deeper sections.
 */
function nextStack(stack: readonly HeadingEntry[], line: string): readonly HeadingEntry[] {
  const { level, text } = headingText(line);
  let keep = stack.length;
  while (keep > 0 && stack[keep - 1].level >= level) keep -= 1;
  const kept = stack.slice(0, keep);
  return text ? [...kept, { level, text }] : kept;
}

/** A block that ends inside a fence (an unclosed fence at the end of the document) is closed. */
function closeOpenFence(text: string): string {
  if (!text.includes('```')) return text;
  let inside = false;
  for (const line of text.split('\n')) {
    if (isFenceLine(line)) inside = !inside;
  }

  return inside ? `${text}\n\`\`\`` : text;
}

function kindOf(text: string): 'prose' | 'code' | 'table' {
  const lines = text.split('\n');
  if (isFenceLine(lines[0])) {
    let inside = false;
    let allCode = true;
    for (const line of lines) {
      if (isFenceLine(line)) {
        inside = !inside;
        continue;
      }

      if (!inside && line.trim()) {
        allCode = false;
        break;
      }
    }

    if (allCode) return 'code';
  }

  if (isTableStart(lines) && lines.every((line) => !line.trim() || line.includes('|'))) return 'table';
  return 'prose';
}

// ── Splitting an oversized block (first rule that applies) ─────────────────────────────────────

/** Pieces of a fence or table split: every seam between them is synthetic. */
function rewrapped(pieces: readonly string[]): Piece[] {
  return pieces.map((text, i) => ({ text, detached: i > 0 }));
}

/** Pieces cut from the original text at whitespace: every seam is verbatim. */
function cut(pieces: readonly string[]): Piece[] {
  return pieces.map((text) => ({ text, detached: false }));
}

function splitBlock(text: string): Piece[] {
  const lines = text.split('\n');
  if (isSingleFence(lines)) return rewrapped(splitFence(lines));
  if (isTableStart(lines)) return rewrapped(splitTable(lines));
  if (lines.length > 1) return splitLines(lines);
  return cut(splitLongLine(text));
}

function isSingleFence(lines: readonly string[]): boolean {
  if (lines.length < 2 || !isFenceLine(lines[0]) || !isFenceLine(lines[lines.length - 1])) return false;
  for (let i = 1; i < lines.length - 1; i += 1) {
    if (isFenceLine(lines[i])) return false;
  }

  return true;
}

/** Greedy grouping of lines into pieces whose newline-joined length stays within `budget`. */
function groupLines(lines: readonly string[], budget: number): string[][] {
  const groups: string[][] = [];
  let group: string[] = [];
  let length = 0;
  for (const line of lines) {
    if (group.length > 0 && length + 1 + line.length > budget) {
      groups.push(group);
      group = [];
      length = 0;
    }

    length += (group.length > 0 ? 1 : 0) + line.length;
    group.push(line);
  }

  if (group.length > 0) groups.push(group);
  return groups;
}

/** Entirely one fence: split on line boundaries, each piece re-wrapped in the original fence. */
function splitFence(lines: readonly string[]): string[] {
  const open = lines[0];
  const close = lines[lines.length - 1];
  const body = lines.slice(1, -1);
  if (body.length === 0) return [lines.join('\n')];
  const budget = Math.max(1, CHUNK_TARGET_CHARS - open.length - close.length - 2);
  return groupLines(body, budget).map((group) => `${open}\n${group.join('\n')}\n${close}`);
}

/** Table: split by rows, each piece repeating the header row and separator. */
function splitTable(lines: readonly string[]): string[] {
  const [header, separator] = lines;
  const rows = lines.slice(2);
  if (rows.length === 0) return [lines.join('\n')];
  const budget = Math.max(1, CHUNK_TARGET_CHARS - header.length - separator.length - 2);
  return groupLines(rows, budget).map((group) => `${header}\n${separator}\n${group.join('\n')}`);
}

interface Unit {
  readonly lines: string[];
  readonly fence: boolean;
  readonly item: boolean;
}

/**
 * Several lines: split at line boundaries, never inside a fence. A list item keeps its
 * continuation lines, so a list is split between items. A fence longer than the target is split
 * by the fence rule, a line longer than the target by the long-line rule.
 */
function splitLines(lines: readonly string[]): Piece[] {
  const units: Unit[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (isFenceLine(line)) {
      const fenced = [line];
      while (i + 1 < lines.length) {
        i += 1;
        fenced.push(lines[i]);
        if (isFenceLine(lines[i])) break;
      }

      units.push({ lines: fenced, fence: true, item: false });
      continue;
    }

    const previous = units.at(-1);
    if (isListItem(line)) units.push({ lines: [line], fence: false, item: true });
    else if (previous?.item) previous.lines.push(line);
    else units.push({ lines: [line], fence: false, item: false });
  }

  const pieces: Piece[] = [];
  let group: string[] = [];
  let length = 0;
  const flushGroup = () => {
    if (group.length > 0) pieces.push({ text: group.join('\n'), detached: false });
    group = [];
    length = 0;
  };
  const add = (text: string) => {
    if (group.length > 0 && length + 1 + text.length > CHUNK_TARGET_CHARS) flushGroup();
    length += (group.length > 0 ? 1 : 0) + text.length;
    group.push(text);
  };

  for (const unit of units) {
    const text = unit.lines.join('\n');
    if (text.length <= CHUNK_TARGET_CHARS) {
      add(text);
      continue;
    }

    if (unit.fence) {
      flushGroup();
      pieces.push(...(isSingleFence(unit.lines) ? rewrapped(splitFence(unit.lines)) : cut([text])));
      continue;
    }

    for (const line of unit.lines) {
      if (line.length <= CHUNK_TARGET_CHARS) {
        add(line);
        continue;
      }

      flushGroup();
      pieces.push(...cut(splitLongLine(line)));
    }
  }

  flushGroup();
  return pieces;
}

const SENTENCE_END_ANY = new Set(['。', '！', '？']); // CJK sentence ends need no following space

/** One long line of prose: split at sentence ends, then at whitespace as a last resort. */
function splitLongLine(line: string): string[] {
  const sentences: [number, number][] = [];
  let start = skipWhitespace(line, 0);
  for (let i = start; i < line.length; i += 1) {
    const char = line[i];
    const ends =
      ((char === '.' || char === '!' || char === '?') && isWhitespace(line[i + 1])) || SENTENCE_END_ANY.has(char);
    if (ends) {
      sentences.push([start, i + 1]);
      start = skipWhitespace(line, i + 1);
      i = start - 1;
    }
  }

  if (start < line.length) sentences.push([start, trimmedEnd(line, line.length)]);

  const pieces: string[] = [];
  const pushWord = (from: number, to: number) => {
    pieces.push(line.slice(from, to)); // a single word longer than the target stays whole
  };
  const splitSentence = (from: number, to: number) => {
    packRanges(line, wordRanges(line, from, to), pushWord, pieces); // last resort: whitespace
  };
  packRanges(line, sentences, splitSentence, pieces);
  return pieces;
}

/**
 * Greedily packs consecutive [start, end) ranges of `text` into pieces of at most the target
 * length (a piece is the original slice from its first range's start to its last range's end).
 * A range that alone exceeds the target goes to `oversize`.
 */
function packRanges(
  text: string,
  ranges: readonly [number, number][],
  oversize: (from: number, to: number) => void,
  out: string[]
): void {
  let groupStart = -1;
  let groupEnd = -1;
  const flushGroup = () => {
    if (groupStart >= 0) out.push(text.slice(groupStart, groupEnd));
    groupStart = -1;
  };

  for (const [from, to] of ranges) {
    if (to - from > CHUNK_TARGET_CHARS) {
      flushGroup();
      oversize(from, to);
      continue;
    }

    if (groupStart >= 0 && to - groupStart > CHUNK_TARGET_CHARS) flushGroup();
    if (groupStart < 0) groupStart = from;
    groupEnd = to;
  }

  flushGroup();
}

function wordRanges(text: string, from: number, to: number): [number, number][] {
  const ranges: [number, number][] = [];
  let i = from;
  while (i < to) {
    while (i < to && isWhitespace(text[i])) i += 1;
    const start = i;
    while (i < to && !isWhitespace(text[i])) i += 1;
    if (i > start) ranges.push([start, i]);
  }

  return ranges;
}

function skipWhitespace(text: string, index: number): number {
  let i = index;
  while (i < text.length && isWhitespace(text[i])) i += 1;
  return i;
}

function trimmedEnd(text: string, end: number): number {
  let i = end;
  while (i > 0 && isWhitespace(text[i - 1])) i -= 1;
  return i;
}
