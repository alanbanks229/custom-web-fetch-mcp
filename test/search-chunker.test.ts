import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CHUNK_MAX_CHARS,
  CHUNK_MIN_CHARS,
  CHUNK_PASSAGE_LIMIT,
  chunkDocument,
  type Chunk
} from '../src/search/chunker.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures', 'search');
const fixture = (name: string) => readFileSync(path.join(fixtures, name), 'utf8');

const normalise = (text: string) => text.replace(/\s+/g, ' ').trim();
const hasWhitespace = (text: string) => /\s/.test(text);

/** Every passage is within MAX, except one that is a single unbreakable line (or wraps one in a fence). */
function assertSizes(chunks: readonly Chunk[]): void {
  for (const chunk of chunks) {
    if (chunk.text.length <= CHUNK_MAX_CHARS) continue;
    const lines = chunk.text.split('\n');
    const body = lines[0].startsWith('```') ? lines.slice(1, -1) : lines;
    assert.equal(body.length, 1, `oversized passage ${chunk.index} has ${body.length} lines`);
  }
}

function sentences(count: number, prefix = 'Sentence'): string {
  return Array.from({ length: count }, (_, i) => `${prefix} ${i} explains one more detail of the system in plain words.`).join(' ');
}

test('chunker: heading path across levels, heading + paragraph block, paragraph + fence block', () => {
  const { chunks, truncated } = chunkDocument(fixture('chunk-headings.md'), 3);
  assert.equal(truncated, false);
  assert.deepEqual(
    chunks.map((c) => c.headingPath),
    [['Alpha'], ['Alpha', 'Alpha deep'], ['Alpha', 'Beta `code` and C#'], ['Gamma']]
  );
  assert.deepEqual(chunks.map((c) => c.index), [0, 1, 2, 3]);
  assert.ok(chunks.every((c) => c.sourceIndex === 3));

  // "### Alpha deep ###" followed directly by text: heading to the path, paragraph to the passage.
  assert.ok(chunks[1].text.startsWith('Deep paragraph directly under'));
  assert.ok(!chunks.some((c) => c.text.includes('###') || /^#/m.test(c.text)), 'no heading line inside a passage');

  // Paragraph followed directly by a fence: the fence stays intact in one passage.
  assert.ok(chunks[2].text.includes("```js\nconst beta = require('beta');\nbeta.run();\n```"));
  assert.ok(chunks[2].text.startsWith('Beta paragraph'));
  assert.ok(chunks[2].text.endsWith('without merging into a neighbour.'));
  assert.equal(chunks[2].kind, 'prose');
});

test('chunker: sibling headings replace each other when the document has no level-1 heading', () => {
  const para = (name: string) => `Paragraph for ${name}, long enough to stand alone as a passage of more than eighty characters.`;
  const markdown = ['## A', para('A'), '#### A1', para('A1'), '## B', para('B'), '### B1', para('B1'), '# C', para('C')].join('\n\n');
  assert.deepEqual(
    chunkDocument(markdown, 0).chunks.map((c) => c.headingPath),
    [['A'], ['A', 'A1'], ['B'], ['B', 'B1'], ['C']]
  );
});

test('chunker: the passage before a heading keeps the previous heading path', () => {
  const markdown = [
    '# One',
    '',
    'Text that belongs to section one and is long enough to be a passage of its own, more than eighty characters.',
    '## Two',
    'Text that belongs to section two and is long enough to be a passage of its own, more than eighty characters.'
  ].join('\n');
  const { chunks } = chunkDocument(markdown, 0);
  assert.equal(chunks.length, 2);
  assert.deepEqual(chunks[0].headingPath, ['One']);
  assert.ok(chunks[0].text.includes('section one'));
  assert.deepEqual(chunks[1].headingPath, ['One', 'Two']);
  assert.ok(chunks[1].text.includes('section two'));
});

test('chunker: a 5,000-character code block becomes several fenced passages with lines intact', () => {
  const codeLines = Array.from({ length: 150 }, (_, i) => `  const value${String(i).padStart(3, '0')} = compute(${i}, "x");`);
  const code = ['```typescript title="demo.ts"', ...codeLines, '```'].join('\n');
  assert.ok(code.length >= 5_000);
  const { chunks } = chunkDocument(`# Code\n\nIntro paragraph for the code sample, long enough to stay on its own as a passage here.\n\n${code}`, 0);

  const codeChunks = chunks.filter((c) => c.kind === 'code');
  assert.ok(codeChunks.length >= 5, `expected several code passages, got ${codeChunks.length}`);
  const seen: string[] = [];
  for (const chunk of codeChunks) {
    const lines = chunk.text.split('\n');
    assert.equal(lines[0], '```typescript title="demo.ts"');
    assert.equal(lines.at(-1), '```');
    seen.push(...lines.slice(1, -1));
    assert.ok(chunk.text.length <= CHUNK_MAX_CHARS);
  }

  assert.deepEqual(seen, codeLines, 'every code line appears once, intact and in order');
  assertSizes(chunks);
});

test('chunker: a 60-row table is split into pieces that each start with header and separator', () => {
  const header = '| Name | Type | Description |';
  const separator = '|:-----|------|------------:|';
  const rows = Array.from({ length: 60 }, (_, i) => `| field${i} | string | The value of field number ${i} in the record |`);
  const { chunks } = chunkDocument([header, separator, ...rows].join('\n'), 0);

  assert.ok(chunks.length >= 3);
  const seen: string[] = [];
  for (const chunk of chunks) {
    const lines = chunk.text.split('\n');
    assert.equal(lines[0], header);
    assert.equal(lines[1], separator);
    assert.equal(chunk.kind, 'table');
    seen.push(...lines.slice(2));
  }

  assert.deepEqual(seen, rows);
  assertSizes(chunks);
});

test('chunker: a 3,000-character bullet list is split between items, never mid-item', () => {
  const items = Array.from({ length: 50 }, (_, i) =>
    i % 3 === 0
      ? `- Item ${i} has a first line of text that runs on\n  and a continuation line that belongs to item ${i}`
      : `- Item ${i} is a single line of text describing an option.`
  );
  const markdown = items.join('\n');
  assert.ok(markdown.length >= 3_000);
  const { chunks } = chunkDocument(markdown, 0);

  assert.ok(chunks.length >= 3);
  const rebuilt: string[] = [];
  for (const chunk of chunks) {
    assert.ok(chunk.text.startsWith('- Item '), 'every piece starts at an item');
    rebuilt.push(chunk.text);
  }

  assert.equal(rebuilt.join('\n'), markdown, 'items are whole and in order');
  assertSizes(chunks);
});

test('chunker: a long single-line paragraph is split at sentence ends', () => {
  const line = sentences(40);
  assert.ok(line.length > CHUNK_MAX_CHARS);
  const { chunks } = chunkDocument(line, 0);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.text.startsWith('Sentence '), chunk.text.slice(0, 20));
    assert.ok(chunk.text.endsWith('plain words.'));
  }

  // A tail shorter than MIN is merged into the previous piece (joined by a blank line).
  assert.equal(normalise(chunks.map((c) => c.text).join(' ')), line);
  assertSizes(chunks);
});

test('chunker: a sentence longer than the limit is split at whitespace; one unbreakable word stays whole', () => {
  const longSentence = Array.from({ length: 300 }, (_, i) => `word${i}`).join(' ');
  const word = 'x'.repeat(2_000);
  const { chunks } = chunkDocument(`${longSentence}\n\n${word}`, 0);
  assert.ok(chunks.length >= 3);
  assert.equal(chunks.at(-1)?.text, word);
  assert.ok(!hasWhitespace(word));
  assertSizes(chunks);
  assert.equal(normalise(chunks.map((c) => c.text).join(' ')), normalise(`${longSentence} ${word}`));
});

test('chunker: a trailing 30-character paragraph is merged into its neighbour', () => {
  const big = sentences(14); // ~850 characters, under the 900 target
  const tail = 'A trailing note of thirty ch.';
  assert.ok(tail.length < CHUNK_MIN_CHARS);
  const { chunks } = chunkDocument(`${big}\n\n${tail}`, 0);
  assert.equal(chunks.length, 1);
  assert.ok(chunks[0].text.endsWith(`\n\n${tail}`));
});

test('chunker: a tiny passage is not merged across a heading', () => {
  const { chunks } = chunkDocument('# A\n\nShort.\n\n# B\n\nAlso short.', 0);
  assert.deepEqual(
    chunks.map((c) => [c.headingPath, c.text]),
    [
      [['A'], 'Short.'],
      [['B'], 'Also short.']
    ]
  );
});

test('chunker: document with no headings; empty document; heading-only document', () => {
  const { chunks } = chunkDocument(sentences(30), 0);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => c.headingPath.length === 0));

  assert.deepEqual(chunkDocument('', 0), { chunks: [], truncated: false });
  assert.deepEqual(chunkDocument('   \n\n\t\n', 0), { chunks: [], truncated: false });
  assert.deepEqual(chunkDocument('# Only\n\n## Headings', 0), { chunks: [], truncated: false });
});

test('chunker: a # line inside a fence is code, not a heading; an unclosed fence is closed', () => {
  const markdown = '# Top\n\nSee below.\n\n```sh\n# install it\nnpm install x\n\n# run it\nnpx x\n```\n\nAfter.';
  const { chunks } = chunkDocument(markdown, 0);
  assert.ok(chunks.every((c) => c.headingPath.length === 1 && c.headingPath[0] === 'Top'));
  assert.ok(chunks.some((c) => c.text.includes('# install it\nnpm install x\n\n# run it')));

  const unclosed = chunkDocument('Text before the code.\n\n```py\nprint("hi")\n# comment', 0).chunks;
  assert.equal(unclosed.length, 1);
  assert.ok(unclosed[0].text.endsWith('```py\nprint("hi")\n# comment\n```'));
});

test('chunker: kind is code, table or prose; provider excerpts get provider_excerpt', () => {
  const code = '```\n' + 'line of code\n'.repeat(10) + '```';
  const table = '| a | b |\n|---|---|\n| 1 | 2 |';
  const doc = `# Code\n\n${code}\n\n# Table\n\n${table}\n\n# Prose\n\nSome words here.`;
  assert.deepEqual(chunkDocument(doc, 0).chunks.map((c) => c.kind), ['code', 'table', 'prose']);
  assert.deepEqual(
    chunkDocument(doc, 2, { kind: 'provider_excerpt' }).chunks.map((c) => [c.kind, c.sourceIndex]),
    [
      ['provider_excerpt', 2],
      ['provider_excerpt', 2],
      ['provider_excerpt', 2]
    ]
  );
});

test('chunker: 5 MB of repetition hits the 800-passage cap and sets truncated', () => {
  const section = `## Repeated\n\n${sentences(10)}\n\n`;
  const markdown = section.repeat(Math.ceil(5_000_000 / section.length));
  assert.ok(markdown.length >= 5_000_000);
  const { chunks, truncated } = chunkDocument(markdown, 0);
  assert.equal(truncated, true);
  assert.equal(chunks.length, CHUNK_PASSAGE_LIMIT);
  assert.equal(chunks.at(-1)?.index, CHUNK_PASSAGE_LIMIT - 1);

  // Exactly at the limit is not truncated.
  const exact = `## Repeated\n\n${sentences(10)}\n\n`.repeat(CHUNK_PASSAGE_LIMIT);
  const atLimit = chunkDocument(exact, 0);
  assert.equal(atLimit.chunks.length, CHUNK_PASSAGE_LIMIT);
  assert.equal(atLimit.truncated, false);
});

test('chunker: deterministic, and concatenating all passages loses no non-heading text', () => {
  for (const name of ['chunk-headings.md', 'chunk-mixed.md']) {
    const markdown = fixture(name);
    const first = chunkDocument(markdown, 1);
    assert.deepEqual(chunkDocument(markdown, 1), first);

    const withoutHeadings = markdown
      .split('\n')
      .filter((line) => !/^#{1,6}\s/.test(line.trim()))
      .join('\n');
    assert.equal(normalise(first.chunks.map((c) => c.text).join('\n')), normalise(withoutHeadings), name);
    assertSizes(first.chunks);
  }

  // The mixed fixture's long line is split, the list, code and table stay whole.
  const mixed = chunkDocument(fixture('chunk-mixed.md'), 1).chunks;
  assert.deepEqual([...new Set(mixed.map((c) => c.headingPath.join(' > ')))], ['', 'Install', 'Usage']);
  const usage = mixed.filter((c) => c.headingPath[0] === 'Usage');
  assert.ok(usage.length >= 2);
  assert.ok(usage.at(-1)?.text.endsWith('\n\nFinal short note.'));
  const install = mixed.filter((c) => c.headingPath[0] === 'Install');
  assert.equal(install.length, 1);
  assert.ok(install[0].text.includes('- second item explains the second option\n  and continues on an indented line'));
  assert.ok(install[0].text.includes('```sh\nnpm install example\nexample --init\n```'));
});

test('chunker: chunking the largest golden Markdown fixture takes under 20 ms', () => {
  const golden = path.join(fixtures, 'golden');
  const [largest] = readdirSync(golden)
    .filter((name) => name.endsWith('.md'))
    .map((name) => ({ name, size: statSync(path.join(golden, name)).size }))
    .sort((a, b) => b.size - a.size);
  const markdown = readFileSync(path.join(golden, largest.name), 'utf8');

  chunkDocument(markdown, 0); // warm-up (module JIT)
  const started = performance.now();
  const { chunks } = chunkDocument(markdown, 0);
  const elapsed = performance.now() - started;
  assert.ok(chunks.length > 0);
  assert.ok(elapsed < 20, `${largest.name}: ${elapsed.toFixed(2)} ms`);
});

/** Two consecutive passages joined the way evidence selection merges them (a blank line). */
const joined = (a: Chunk, b: Chunk) => `${a.text}\n\n${b.text}`;

test('chunker: detached marks a passage that follows a heading line, not one that only follows whitespace', () => {
  const para = (name: string) => `Paragraph for ${name}, long enough to stand alone as a passage of more than eighty characters.`;
  const long = sentences(14); // ~850 characters: two of them never fit one 900-character passage
  const markdown = ['# One', long, long.replace(/Sentence/g, 'Clause'), '## Two', para('two'), '# #', para('closed')].join('\n\n');
  const { chunks } = chunkDocument(markdown, 0);
  assert.deepEqual(
    chunks.map((c) => [c.headingPath, c.detached]),
    [
      [['One'], true], // the document's first heading lies before it
      [['One'], false], // only a blank line between it and the previous passage
      [['One', 'Two'], true], // "## Two"
      [[], true] // an empty heading closes the sections; its line still lies between
    ]
  );

  // Contiguous neighbours join into a verbatim span of the page; detached ones would not.
  const page = normalise(markdown);
  for (let i = 1; i < chunks.length; i += 1) {
    assert.equal(page.includes(normalise(joined(chunks[i - 1], chunks[i]))), !chunks[i].detached, `passages ${i - 1} and ${i}`);
  }
});

test('chunker: detached marks the synthetic seams of split fences and tables, not of split lines or sentences', () => {
  const codeLines = Array.from({ length: 150 }, (_, i) => `  const value${String(i).padStart(3, '0')} = compute(${i}, "x");`);
  const code = ['```ts', ...codeLines, '```'].join('\n');
  const fence = chunkDocument(`Intro paragraph for the code sample, long enough to stay on its own as a passage here.\n\n${code}\n\nClosing paragraph after the code sample, long enough to stay on its own as a passage too.`, 0).chunks;
  assert.ok(fence.length >= 4);
  // Intro → first fence piece: verbatim seam; between fence pieces: re-wrapped; last piece → closing: verbatim.
  assert.deepEqual(
    fence.map((c) => c.detached),
    fence.map((c, i) => c.kind === 'code' && fence[i - 1]?.kind === 'code')
  );

  const header = '| Name | Type | Description |';
  const separator = '|:-----|------|------------:|';
  const rows = Array.from({ length: 60 }, (_, i) => `| field${i} | string | The value of field number ${i} in the record |`);
  const table = chunkDocument([header, separator, ...rows].join('\n'), 0).chunks;
  assert.ok(table.length >= 3);
  assert.deepEqual(table.map((c) => c.detached), table.map((_, i) => i > 0), 'each later piece repeats the header');

  const items = Array.from({ length: 50 }, (_, i) => `- Item ${i} is a single line of text describing an option.`).join('\n');
  const list = chunkDocument(items, 0).chunks;
  assert.ok(list.length >= 3);
  assert.ok(list.every((c) => c.detached === false), 'a list split between items is contiguous');
  for (let i = 1; i < list.length; i += 1) assert.ok(normalise(items).includes(normalise(joined(list[i - 1], list[i]))));

  const line = sentences(40);
  const prose = chunkDocument(line, 0).chunks;
  assert.ok(prose.length >= 2);
  assert.ok(prose.every((c) => c.detached === false), 'a line split at sentence ends is contiguous');
  for (let i = 1; i < prose.length; i += 1) assert.ok(line.includes(normalise(joined(prose[i - 1], prose[i]))));
});

test('chunker: in the fixtures every non-detached passage joins its predecessor into a verbatim span of the page', () => {
  for (const name of ['chunk-headings.md', 'chunk-mixed.md']) {
    const markdown = fixture(name);
    const page = normalise(markdown);
    const { chunks } = chunkDocument(markdown, 0);
    for (let i = 1; i < chunks.length; i += 1) {
      if (chunks[i].detached) continue;
      assert.ok(page.includes(normalise(joined(chunks[i - 1], chunks[i]))), `${name}: passages ${i - 1} and ${i}`);
    }

    // Every heading-path change is a detached passage (a heading line lies between).
    for (let i = 1; i < chunks.length; i += 1) {
      if (chunks[i].headingPath !== chunks[i - 1].headingPath) assert.equal(chunks[i].detached, true, `${name}: passage ${i}`);
    }
  }
});
