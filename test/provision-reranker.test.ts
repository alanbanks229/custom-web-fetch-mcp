import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO, 'scripts', 'provision-reranker.mjs');
const REAL_MANIFEST = path.join(REPO, 'config', 'reranker-model.json');

const REPO_ID = 'fixture-org/tiny-reranker';
const REVISION = '0123456789abcdef0123456789abcdef01234567';
const MODEL_BYTES = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 31 + 7) % 256));
const CONFIG_BYTES = Buffer.from('{"model_type":"bert","max_position_embeddings":512}\n');
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

interface Seen {
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

/** A local stand-in for the model host. Records every request it receives. */
async function startMockHost(handler: Handler) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

const resolvePath = (p: string) => `/${REPO_ID}/resolve/${REVISION}/${p}`;

/** Serves the fixture files at their resolve URLs; anything else is a 404. */
function serveFiles(files: Record<string, Buffer>): Handler {
  return (req, res) => {
    for (const [p, body] of Object.entries(files)) {
      if (req.url === resolvePath(p)) {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length });
        res.end(body);
        return;
      }
    }
    res.writeHead(404).end();
  };
}

function setup(overrides: Partial<Record<'onnx' | 'json', { bytes: number; sha256: string }>> = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wfm-provision-'));
  const manifest = {
    repo: REPO_ID,
    revision: REVISION,
    license: 'Apache-2.0',
    model: 'onnx/model.onnx',
    maxSequenceLength: 512,
    files: [
      { path: 'onnx/model.onnx', bytes: MODEL_BYTES.length, sha256: sha256(MODEL_BYTES), ...overrides.onnx },
      { path: 'config.json', bytes: CONFIG_BYTES.length, sha256: sha256(CONFIG_BYTES), ...overrides.json }
    ]
  };
  const manifestPath = path.join(dir, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const modelDir = path.join(dir, 'models', 'reranker');
  return { dir, manifest, manifestPath, modelDir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the script as a child process. The environment is minimal unless `env` adds to it. */
function runScript(args: string[], env: NodeJS.ProcessEnv = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, ...args],
      { cwd: REPO, env: { PATH: process.env.PATH ?? '', ...env }, timeout: 30_000 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
        resolve({ code, stdout, stderr });
      }
    );
  });
}

/** Every file under `dir`, relative, sorted. */
function tree(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return (readdirSync(dir, { recursive: true, withFileTypes: true }) as import('node:fs').Dirent[])
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort();
}

test('provision: happy path downloads exactly the manifest files, verifies them, and a second run fetches nothing', async () => {
  const t = setup();
  const host = await startMockHost(serveFiles({ 'onnx/model.onnx': MODEL_BYTES, 'config.json': CONFIG_BYTES }));
  try {
    const first = await runScript(['--manifest', t.manifestPath, '--dir', t.modelDir, '--base-url', host.baseUrl]);
    assert.equal(first.code, 0, first.stderr);
    assert.deepEqual(tree(t.modelDir), ['config.json', 'onnx/model.onnx'], 'no .partial file is left');
    assert.ok(readFileSync(path.join(t.modelDir, 'onnx', 'model.onnx')).equals(MODEL_BYTES));
    assert.ok(readFileSync(path.join(t.modelDir, 'config.json')).equals(CONFIG_BYTES));
    assert.deepEqual(
      host.seen.map((s) => s.url).sort(),
      [resolvePath('config.json'), resolvePath('onnx/model.onnx')],
      'only manifest paths, at the pinned revision'
    );
    assert.match(first.stdout, /Downloaded 2 file\(s\)/);
    assert.match(first.stdout, /Model total: 4\.\d KiB in 2 files/);
    assert.match(first.stdout, /WEB_SEARCH_RERANKER=neural/);
    assert.match(first.stdout, /restart the server/);

    const second = await runScript(['--manifest', t.manifestPath, '--dir', t.modelDir, '--base-url', host.baseUrl]);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(host.seen.length, 2, 'files already verified are not requested again');
    assert.match(second.stdout, /Downloaded 0 file\(s\)/);
    assert.match(second.stdout, /already present/);
  } finally {
    await host.close();
    t.cleanup();
  }
});

test('provision: a wrong hash exits 1, prints expected and actual hash, and leaves no file', async () => {
  const wrong = 'f'.repeat(64);
  const t = setup({ json: { bytes: CONFIG_BYTES.length, sha256: wrong } });
  const host = await startMockHost(serveFiles({ 'onnx/model.onnx': MODEL_BYTES, 'config.json': CONFIG_BYTES }));
  try {
    const r = await runScript(['--manifest', t.manifestPath, '--dir', t.modelDir, '--base-url', host.baseUrl]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, new RegExp(`expected ${wrong}`));
    assert.match(r.stderr, new RegExp(`actual ${sha256(CONFIG_BYTES)}`));
    assert.ok(!existsSync(path.join(t.modelDir, 'config.json')), 'the bad file is not moved into place');
    assert.ok(!existsSync(path.join(t.modelDir, 'config.json.partial')), 'the partial file is deleted');
    assert.deepEqual(tree(t.modelDir), ['onnx/model.onnx'], 'the good file is still provisioned');
    assert.doesNotMatch(r.stdout, /All files verified/);
  } finally {
    await host.close();
    t.cleanup();
  }
});

test('provision: an oversized body is aborted while streaming, with or without a Content-Length', async () => {
  // Streams far more than the manifest allows, without declaring a length up front.
  let sentWithoutLength = 0;
  const host = await startMockHost((req, res) => {
    if (req.url === resolvePath('onnx/model.onnx')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      const chunk = Buffer.alloc(64 * 1024, 1);
      const pump = () => {
        while (sentWithoutLength < 64 * 1024 * 1024) {
          sentWithoutLength += chunk.length;
          if (!res.write(chunk)) {
            res.once('drain', pump);
            return;
          }
        }
        res.end();
      };
      res.on('close', () => res.destroy());
      pump();
      return;
    }
    if (req.url === resolvePath('config.json')) {
      const body = Buffer.concat([CONFIG_BYTES, Buffer.from('extra')]);
      res.writeHead(200, { 'content-length': body.length });
      res.end(body);
      return;
    }
    res.writeHead(404).end();
  });
  const t = setup();
  try {
    const r = await runScript(['--manifest', t.manifestPath, '--dir', t.modelDir, '--base-url', host.baseUrl]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /onnx\/model\.onnx: aborted: more than 4096 bytes received/);
    assert.match(r.stderr, /config\.json: aborted: server declared \d+ bytes, manifest allows \d+/);
    assert.ok(sentWithoutLength < 64 * 1024 * 1024, 'the download stopped before the server finished sending');
    assert.deepEqual(tree(t.modelDir), [], 'no file or partial is left');
  } finally {
    await host.close();
    t.cleanup();
  }
});

test('provision: --check on a good directory exits 0 without any request; on a missing file exits 1 without any request', async () => {
  const t = setup();
  const host = await startMockHost(serveFiles({}));
  try {
    mkdirSync(path.join(t.modelDir, 'onnx'), { recursive: true });
    writeFileSync(path.join(t.modelDir, 'onnx', 'model.onnx'), MODEL_BYTES);
    writeFileSync(path.join(t.modelDir, 'config.json'), CONFIG_BYTES);
    const good = await runScript(['--check', '--manifest', t.manifestPath, '--dir', t.modelDir, '--base-url', host.baseUrl]);
    assert.equal(good.code, 0, good.stderr);
    assert.match(good.stdout, /check only, no network/);
    assert.match(good.stdout, /All files verified/);

    writeFileSync(path.join(t.modelDir, 'config.json'), Buffer.concat([CONFIG_BYTES.subarray(0, -1), Buffer.from('X')]));
    const corrupt = await runScript(['--check', '--manifest', t.manifestPath, '--dir', t.modelDir, '--base-url', host.baseUrl]);
    assert.equal(corrupt.code, 1);
    assert.match(corrupt.stderr, /config\.json: sha256 mismatch: expected [0-9a-f]{64}, actual [0-9a-f]{64}/);

    rmSync(path.join(t.modelDir, 'onnx', 'model.onnx'));
    const missing = await runScript(['--check', '--manifest', t.manifestPath, '--dir', t.modelDir, '--base-url', host.baseUrl]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /onnx\/model\.onnx: missing/);
    assert.equal(host.seen.length, 0, '--check never contacts the host');
  } finally {
    await host.close();
    t.cleanup();
  }
});

test('provision: HF_TOKEN in the environment is never forwarded, also across a redirect', async () => {
  const t = setup();
  const host = await startMockHost((req, res) => {
    // The model host redirects large files to a CDN path; follow it like the real one.
    if (req.url === resolvePath('onnx/model.onnx')) {
      res.writeHead(302, { location: '/cdn/blob-1' }).end();
      return;
    }
    if (req.url === '/cdn/blob-1') {
      res.writeHead(200, { 'content-length': MODEL_BYTES.length }).end(MODEL_BYTES);
      return;
    }
    serveFiles({ 'config.json': CONFIG_BYTES })(req, res);
  });
  try {
    const r = await runScript(['--manifest', t.manifestPath, '--dir', t.modelDir, '--base-url', host.baseUrl], {
      HF_TOKEN: 'secret',
      HUGGING_FACE_HUB_TOKEN: 'secret'
    });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(host.seen.length, 3);
    for (const s of host.seen) {
      assert.equal(s.headers.authorization, undefined, `no authorization header on ${s.url}`);
      assert.equal(s.headers.cookie, undefined);
      assert.ok(!JSON.stringify(s.headers).includes('secret'), `no credential in any header on ${s.url}`);
      assert.equal(s.headers['user-agent'], 'reranker-provision/1.0');
    }
  } finally {
    await host.close();
    t.cleanup();
  }
});

test('provision: only manifest paths are requested; unknown files are left alone and reported', async () => {
  const t = setup();
  const host = await startMockHost(serveFiles({ 'onnx/model.onnx': MODEL_BYTES, 'config.json': CONFIG_BYTES }));
  try {
    mkdirSync(t.modelDir, { recursive: true });
    writeFileSync(path.join(t.modelDir, 'pytorch_model.bin'), 'operator file');
    writeFileSync(path.join(t.modelDir, 'notes.txt'), 'keep me');
    const r = await runScript(['--manifest', t.manifestPath, '--dir', t.modelDir, '--base-url', host.baseUrl]);
    assert.equal(r.code, 0, r.stderr);
    const manifestUrls = new Set(t.manifest.files.map((f) => resolvePath(f.path)));
    for (const s of host.seen) assert.ok(manifestUrls.has(s.url), `unexpected request ${s.url}`);
    assert.equal(host.seen.length, 2);
    assert.match(r.stdout, /Unknown files \(left alone\): notes\.txt, pytorch_model\.bin/);
    assert.equal(readFileSync(path.join(t.modelDir, 'notes.txt'), 'utf8'), 'keep me');
    assert.equal(readFileSync(path.join(t.modelDir, 'pytorch_model.bin'), 'utf8'), 'operator file');
  } finally {
    await host.close();
    t.cleanup();
  }
});

test('provision: a file that fails on the host makes the run exit 1 and leaves the others provisioned', async () => {
  const t = setup();
  const host = await startMockHost(serveFiles({ 'config.json': CONFIG_BYTES }));
  try {
    const r = await runScript(['--manifest', t.manifestPath, '--dir', t.modelDir, '--base-url', host.baseUrl]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /onnx\/model\.onnx: HTTP 404/);
    assert.deepEqual(tree(t.modelDir), ['config.json']);
  } finally {
    await host.close();
    t.cleanup();
  }
});

test('provision: unsafe manifests and base URLs are refused before any request', async () => {
  const host = await startMockHost(serveFiles({}));
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wfm-provision-'));
  const good = { path: 'config.json', bytes: 10, sha256: 'a'.repeat(64) };
  const base = { repo: REPO_ID, revision: REVISION, model: 'onnx/model.onnx', files: [{ ...good, path: 'onnx/model.onnx' }, good] };
  const cases: [string, unknown, RegExp][] = [
    ['pickle', { ...base, files: [...base.files, { ...good, path: 'pytorch_model.bin' }] }, /only \.onnx and \.json files are allowed/],
    ['traversal', { ...base, files: [...base.files, { ...good, path: '../escape.json' }] }, /plain relative path/],
    ['absolute', { ...base, files: [...base.files, { ...good, path: '/etc/x.json' }] }, /plain relative path/],
    ['branch revision', { ...base, revision: 'main' }, /full 40-character commit hash/],
    ['short hash', { ...base, files: [{ ...good, path: 'onnx/model.onnx', sha256: 'abc' }, good] }, /sha256 must be 64/],
    ['model not listed', { ...base, files: [good] }, /model must be one of the listed files/]
  ];
  try {
    for (const [name, manifest, message] of cases) {
      const manifestPath = path.join(dir, `${name.replace(/\W/g, '-')}.json`);
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const r = await runScript(['--manifest', manifestPath, '--dir', path.join(dir, 'm'), '--base-url', host.baseUrl]);
      assert.equal(r.code, 1, name);
      assert.match(r.stderr, message, name);
    }
    const plainHttp = await runScript(['--manifest', REAL_MANIFEST, '--dir', path.join(dir, 'm'), '--base-url', 'http://example.com']);
    assert.equal(plainHttp.code, 1);
    assert.match(plainHttp.stderr, /must be https/);
    const withCreds = await runScript(['--manifest', REAL_MANIFEST, '--dir', path.join(dir, 'm'), '--base-url', 'https://user:pw@example.com']);
    assert.equal(withCreds.code, 1);
    assert.match(withCreds.stderr, /must not carry credentials/);
    assert.equal(host.seen.length, 0);
    assert.ok(!existsSync(path.join(dir, 'm')), 'nothing is created');
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('config/reranker-model.json pins the MiniLM-L6 arm64 int8 ONNX file by revision and hash', async () => {
  const m = JSON.parse(readFileSync(REAL_MANIFEST, 'utf8'));
  assert.equal(m.repo, 'cross-encoder/ms-marco-MiniLM-L6-v2');
  assert.equal(m.revision, '233902d25c440f23af6f7d6e94d2946bac0bee0a');
  assert.equal(m.license, 'Apache-2.0');
  assert.equal(m.model, 'onnx/model_qint8_arm64.onnx');
  assert.equal(m.maxSequenceLength, 512);
  assert.deepEqual(
    m.files.map((f: { path: string }) => f.path),
    ['onnx/model_qint8_arm64.onnx', 'tokenizer.json', 'config.json', 'tokenizer_config.json']
  );
  for (const f of m.files) {
    assert.match(f.sha256, /^[0-9a-f]{64}$/);
    assert.ok(Number.isSafeInteger(f.bytes) && f.bytes > 0);
  }
  // The real manifest passes the script's own validation; --check on an empty directory fails
  // without contacting anything (the base URL points at a closed loopback port).
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wfm-provision-'));
  try {
    const r = await runScript(['--check', '--dir', dir, '--base-url', 'http://127.0.0.1:9']);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /cross-encoder\/ms-marco-MiniLM-L6-v2 @ 233902d25c440f23af6f7d6e94d2946bac0bee0a/);
    assert.equal(r.stderr.match(/: missing/g)?.length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
