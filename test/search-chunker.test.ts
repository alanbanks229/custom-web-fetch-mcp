import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CHUNK_MAX_CHARS,
  CHUNK_MIN_CHARS,
  CHUNK_PASSAGE_LIMIT,
  CHUNK_TARGET_CHARS,
  chunkDocument,
  type Chunk
} from '../src/search/chunker.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures', 'search');
const fixture = (name: string) => readFileSync(path.join(fixtures, name), 'utf8');

const normalise = (text: string) => text.replace(/\s+/g, ' ').trim();
const hasWhitespace = (text: string) => /\s/.test(text);

/**
 * Every passage is within MAX, except one that is a single unbreakable line, possibly with the
 * fence's opening and/or closing line around it (a piece of a split fence has only the fence lines
 * that are on the page next to it).
 */
function assertSizes(chunks: readonly Chunk[]): void {
  for (const chunk of chunks) {
    if (chunk.text.length <= CHUNK_MAX_CHARS) continue;
    let body = chunk.text.split('\n');
    if (body.length > 1 && body[0].trim().startsWith('```')) body = body.slice(1);
    if (body.length > 1 && body.at(-1)?.trim().startsWith('```')) body = body.slice(0, -1);
    assert.equal(body.length, 1, `oversized passage ${chunk.index} has ${body.length} lines`);
  }
}

/** Every passage's text is on the page: a whitespace-normalised substring (eval/rubric.ts citation check). */
function assertVerbatim(markdown: string, chunks: readonly Chunk[], label = ''): void {
  const page = normalise(markdown);
  for (const chunk of chunks) {
    assert.ok(page.includes(normalise(chunk.text)), `${label} passage ${chunk.index} is not verbatim: ${JSON.stringify(chunk.text.slice(0, 80))}`);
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

test('chunker: a 5,000-character code block becomes several code passages, verbatim slices with lines intact', () => {
  const open = '```typescript title="demo.ts"';
  const codeLines = Array.from({ length: 150 }, (_, i) => `  const value${String(i).padStart(3, '0')} = compute(${i}, "x");`);
  const code = [open, ...codeLines, '```'].join('\n');
  assert.ok(code.length >= 5_000);
  const markdown = `# Code\n\nIntro paragraph for the code sample, long enough to stay on its own as a passage here.\n\n${code}`;
  const { chunks } = chunkDocument(markdown, 0);

  const codeChunks = chunks.filter((c) => c.kind === 'code');
  assert.ok(codeChunks.length >= 5, `expected several code passages, got ${codeChunks.length}`);
  // No fence line is made up: only the first piece has the opening line, only the last the closing
  // one, and the pieces are consecutive slices of the fence (joined by its own line breaks).
  codeChunks.forEach((chunk, i) => {
    const lines = chunk.text.split('\n');
    assert.equal(lines[0] === open, i === 0, `piece ${i} opening line`);
    assert.equal(lines.at(-1) === '```', i === codeChunks.length - 1, `piece ${i} closing line`);
    assert.equal(lines.filter((line) => line.startsWith('```')).length, i === 0 || i === codeChunks.length - 1 ? 1 : 0);
    assert.ok(code.includes(chunk.text), `piece ${i} is an exact slice of the fence`);
    assert.ok(chunk.text.length <= CHUNK_MAX_CHARS);
  });

  assert.equal(codeChunks.map((c) => c.text).join('\n'), code, 'every line appears once, intact and in order');
  assertVerbatim(markdown, chunks);
  assertSizes(chunks);
});

test('chunker: a 60-row table is split into verbatim pieces; only the first starts with header and separator', () => {
  const header = '| Name | Type | Description |';
  const separator = '|:-----|------|------------:|';
  const rows = Array.from({ length: 60 }, (_, i) => `| field${i} | string | The value of field number ${i} in the record |`);
  const table = [header, separator, ...rows].join('\n');
  const { chunks } = chunkDocument(table, 0);

  assert.ok(chunks.length >= 3);
  const seen: string[] = [];
  chunks.forEach((chunk, i) => {
    const lines = chunk.text.split('\n');
    // The header is on the page once, above the first row: later pieces do not repeat it.
    assert.equal(lines[0] === header && lines[1] === separator, i === 0, `piece ${i} header`);
    assert.equal(chunk.kind, 'table');
    assert.ok(table.includes(chunk.text), `piece ${i} is an exact slice of the table`);
    seen.push(...(i === 0 ? lines.slice(2) : lines));
  });

  assert.deepEqual(seen, rows);
  assert.equal(chunks.map((c) => c.text).join('\n'), table);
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

test('chunker: a # line inside a fence is code, not a heading; an unclosed fence stays unclosed', () => {
  const markdown = '# Top\n\nSee below.\n\n```sh\n# install it\nnpm install x\n\n# run it\nnpx x\n```\n\nAfter.';
  const { chunks } = chunkDocument(markdown, 0);
  assert.ok(chunks.every((c) => c.headingPath.length === 1 && c.headingPath[0] === 'Top'));
  assert.ok(chunks.some((c) => c.text.includes('# install it\nnpm install x\n\n# run it')));

  // No closing fence is added: the passage ends where the page ends.
  const unclosedPage = 'Text before the code.\n\n```py\nprint("hi")\n# comment';
  const unclosed = chunkDocument(unclosedPage, 0).chunks;
  assert.equal(unclosed.length, 1);
  assert.equal(unclosed[0].text, unclosedPage);
  assert.ok(unclosed[0].text.endsWith('```py\nprint("hi")\n# comment'));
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

// ── Verbatim chunk text (web_search contract: evidence text is verbatim from the converted page) ──

test('chunker: split fence pieces are verbatim, also inside a mixed block, unclosed, or with a short tail', () => {
  const line = (i: number) => `    result_${String(i).padStart(3, '0')} = transform(items[${i}], mode="strict")  # step ${i}`;
  const fence = (count: number, open = '```python', close: string | null = '```') =>
    [open, ...Array.from({ length: count }, (_, i) => line(i)), ...(close === null ? [] : [close])].join('\n');
  const intro = 'Intro paragraph that comes before the sample code and is long enough to be its own passage.';
  const cases: Record<string, string> = {
    'closed fence alone': `${intro}\n\n${fence(60)}\n\nClosing paragraph after the sample, long enough to stand alone as a passage.`,
    // A paragraph and the fence in one block (no blank line between): split by the line rule.
    'fence inside a mixed block': `${intro}\n${fence(60)}\nA line right after the fence, still in the same block.`,
    // An unclosed fence at the end of the document: no closing line is added anywhere.
    'unclosed fence at the end': `${intro}\n\n${fence(60, '```python', null)}`,
    // A short tail piece is merged into the previous piece (emit's short-passage rule).
    'short tail piece': fence(78),
    // A code line longer than the target: the opening line stays with it, nothing is wrapped around it.
    'oversized code line': fence(3, '```text', '```').replace(line(1), 'x'.repeat(CHUNK_TARGET_CHARS + 300))
  };

  for (const [name, markdown] of Object.entries(cases)) {
    const { chunks } = chunkDocument(markdown, 0);
    const code = chunks.filter((c) => c.kind === 'code');
    assert.ok(code.length >= 1, `${name}: code passages`);
    assertVerbatim(markdown, chunks, name);
    assertSizes(chunks);
    const fenceLines = chunks.flatMap((c) => c.text.split('\n')).filter((l) => l.trim().startsWith('```'));
    const pageFenceLines = markdown.split('\n').filter((l) => l.trim().startsWith('```'));
    assert.deepEqual(fenceLines, pageFenceLines, `${name}: exactly the page's fence lines, once each`);
    for (const chunk of chunks) assert.ok(!/^```\s*$/.test(chunk.text.trim()), `${name}: no bare fence-line passage`);
  }

  const unclosed = chunkDocument(cases['unclosed fence at the end'], 0).chunks;
  assert.ok(unclosed.filter((c) => c.kind === 'code').length >= 2, 'an oversized unclosed fence is split like a closed one');
  assert.ok(!unclosed.at(-1)?.text.endsWith('```'));
  const tail = chunkDocument(cases['short tail piece'], 0).chunks;
  assert.ok(tail.every((c) => c.kind === 'code'));
  assert.ok(tail.at(-1)?.text.endsWith(`${line(77)}\n\`\`\``));
});

test('chunker: split table pieces are verbatim; a piece with a non-row line is prose', () => {
  const header = '| Option | Default | Meaning |';
  const separator = '|---|---|---|';
  const rows = Array.from({ length: 50 }, (_, i) => `| opt${i} | ${i * 10} | Sets option number ${i} for the parser in strict mode |`);
  const markdown = ['# Options', [header, separator, ...rows].join('\n'), 'Trailing paragraph after the table, long enough to be a passage.'].join('\n\n');
  const { chunks } = chunkDocument(markdown, 0);
  const table = chunks.filter((c) => c.kind === 'table');
  assert.ok(table.length >= 3);
  assertVerbatim(markdown, chunks);
  assert.equal(chunks.flatMap((c) => c.text.split('\n')).filter((l) => l === header).length, 1, 'the header appears once');
  assert.ok(table.every((c) => c.detached), 'the first piece follows the heading, the others continue the table');

  // A table block followed by a non-row line in the same block: the piece with it is classified by its text.
  const mixed = [header, separator, ...rows, 'A note line directly under the table without a blank line.'].join('\n');
  const pieces = chunkDocument(mixed, 0).chunks;
  assertVerbatim(mixed, pieces);
  assert.equal(pieces.at(-1)?.kind, 'prose');
  assert.ok(pieces.slice(0, -1).every((c) => c.kind === 'table'));
});

test('chunker: a long CJK line split at "。" (no space after it) stays verbatim, merged or not', () => {
  // 68 sentences of 26 characters with nothing between them: two pieces of 34 sentences (884
  // characters), then a 20-character tail that does not fit the target and is merged into the
  // second piece by the short-passage rule.
  const sentence = (i: number) => `第${String(i).padStart(2, '0')}句说明系统的一个细节以及它的配置方式和默认值。`;
  const tail = '这是一个很短的结尾说明部分用来测试合并。';
  const line = `${Array.from({ length: 68 }, (_, i) => sentence(i)).join('')}${tail}`;
  assert.ok(line.length > CHUNK_MAX_CHARS && !/\s/.test(line));
  const { chunks } = chunkDocument(line, 0);
  assert.equal(chunks.length, 2);
  assertVerbatim(line, chunks);
  assert.equal(chunks.map((c) => c.text).join(''), line, 'pieces are consecutive slices with nothing added');
  assert.equal(chunks[1].text, `${Array.from({ length: 34 }, (_, i) => sentence(34 + i)).join('')}${tail}`, 'the tail is merged without whitespace');
  // Nothing separates the pieces on the page, so evidence selection must not join them with a blank line.
  assert.equal(chunks[1].detached, true);
});

test('chunker: a CJK sentence end followed by any Unicode space is not glued (the space stays in the merged text)', () => {
  // The short tail is merged into the previous piece. Whatever whitespace follows "。" on the
  // page, including spaces `trim` removes but a narrower whitespace test would miss (U+2003,
  // U+2009, U+202F, U+FEFF), the merge must keep a separator, or the chunk drops page text.
  const separators = ['', ' ', ' ', '　', ' ', ' ', ' ', '﻿'];
  for (const sep of separators) {
    const line = `${'漢'.repeat(400)}。${'本'.repeat(897)}。${sep}字字字。`;
    const { chunks } = chunkDocument(line, 0);
    const name = sep ? `separator U+${(sep.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}` : 'no separator';
    assert.equal(chunks.length, 2, name);
    assertVerbatim(line, chunks, name);
    assertSizes(chunks);
    const end = sep ? '本。\n\n字字字。' : '本本本。字字字。';
    assert.ok(chunks[1].text.endsWith(end), `${name}: ${JSON.stringify(chunks[1].text.slice(-8))}`);
  }
});

/** Small deterministic PRNG (mulberry32), so the generated documents are the same on every run. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateDocument(random: () => number): string {
  const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));
  const pick = <T>(items: readonly T[]) => items[int(0, items.length - 1)];
  const words = ['alpha', 'beta', 'gamma', 'delta', 'config', 'value', 'request', 'timeout', 'stream', 'buffer', 'x'.repeat(40), '数据', 'C#', '|', '-'];
  const sentence = () => `${Array.from({ length: int(3, 18) }, () => pick(words)).join(' ')}${pick(['.', '!', '?', '。', ''])}`;
  const paragraph = () => Array.from({ length: int(1, 30) }, sentence).join(pick([' ', ' ', '\n']));
  const codeLine = () => pick(['', '# comment line', '  indented();', `value = "${sentence()}"`, '| not | a | table |', 'y'.repeat(int(1, 1_300))]);
  const fence = (closed: boolean) =>
    [pick(['```', '```js', '  ```ts title="a.ts"']), ...Array.from({ length: int(0, 120) }, codeLine), ...(closed ? [pick(['```', '  ```'])] : [])].join('\n');
  const table = () => {
    const columns = int(1, 4);
    const row = () => `| ${Array.from({ length: columns }, () => sentence().slice(0, int(1, 120))).join(' | ')} |`;
    return [row(), `|${Array.from({ length: columns }, () => pick(['---', ':--', '--:'])).join('|')}|`, ...Array.from({ length: int(0, 80) }, row)].join('\n');
  };
  const list = () => Array.from({ length: int(1, 40) }, () => `${pick(['-', '*', '1.'])} ${sentence()}${random() < 0.3 ? `\n  ${sentence()}` : ''}`).join('\n');
  const heading = () => `${'#'.repeat(int(1, 6))} ${pick(['Intro', 'Usage', 'API', 'C#', ''])}`;

  const blocks: string[] = [];
  const count = int(1, 25);
  for (let i = 0; i < count; i += 1) {
    const kind = int(0, 9);
    if (kind <= 2) blocks.push(paragraph());
    else if (kind === 3) blocks.push(heading());
    else if (kind === 4) blocks.push(fence(true));
    else if (kind === 5) blocks.push(table());
    else if (kind === 6) blocks.push(list());
    else if (kind === 7) blocks.push(`${paragraph()}\n${fence(true)}\n${paragraph()}`); // one block, mixed
    else if (kind === 8) blocks.push(`${heading()}\n${paragraph()}`);
    else blocks.push(sentence().repeat(int(1, 40)));
  }

  // Sometimes the document ends inside a fence.
  if (random() < 0.25) blocks.push(fence(false));
  return blocks.join(pick(['\n\n', '\n\n', '\n\n\n', '\n  \n']));
}

test('chunker: property: every passage of generated documents is a verbatim span of the page', () => {
  let split = 0;
  for (let seed = 1; seed <= 200; seed += 1) {
    const markdown = generateDocument(prng(seed));
    const { chunks } = chunkDocument(markdown, 0);
    assertVerbatim(markdown, chunks, `seed ${seed}:`);
    assertSizes(chunks);
    const page = normalise(markdown);
    for (let i = 1; i < chunks.length; i += 1) {
      if (chunks[i].detached) continue;
      assert.ok(page.includes(normalise(joined(chunks[i - 1], chunks[i]))), `seed ${seed}: passages ${i - 1} and ${i} join verbatim`);
    }

    split += chunks.filter((c) => c.detached && (c.kind === 'code' || c.kind === 'table')).length;
  }

  assert.ok(split >= 100, `the generated documents exercise split fences and tables (${split} continuation pieces)`);
});
