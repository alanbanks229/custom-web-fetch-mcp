#!/usr/bin/env node
// Provision the optional neural reranker model (M5-T1).
//
// Downloads exactly the files listed in config/reranker-model.json, from the pinned revision,
// and verifies each one's byte count and SHA-256 before moving it into place. Plain Node, no
// dependencies. The server never runs this script and never downloads anything itself.
//
//   node scripts/provision-reranker.mjs [--dir <path>] [--check] [--manifest <path>] [--base-url <url>]
//
//   --dir       model directory (default ./models/reranker, like WEB_SEARCH_RERANKER_MODEL_DIR)
//   --check     verify the files already present; no network
//   --manifest  manifest to use (default config/reranker-model.json in this repository)
//   --base-url  host to download from (default https://huggingface.co)
//
// Supply-chain rules: fixed revision, per-file hash, only manifest files are ever requested,
// ONNX and JSON files only (never pytorch_model.bin or other pickle formats). No credential is
// read from the environment and no Authorization header is ever sent.
//
// Exit 0 only when every manifest file is present and verified.

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_MANIFEST = path.join(REPO_ROOT, 'config', 'reranker-model.json');
const DEFAULT_DIR = './models/reranker';
const DEFAULT_BASE_URL = 'https://huggingface.co';
// Generic product token only; no contact details or project name go to the model host.
const USER_AGENT = 'reranker-provision/1.0';
// Per-file limit on the whole download, so a stalled connection cannot hang the command.
const FILE_TIMEOUT_MS = 10 * 60 * 1000;
const ALLOWED_EXTENSIONS = ['.onnx', '.json'];

const out = (line = '') => process.stdout.write(`${line}\n`);
const err = (line) => process.stderr.write(`${line}\n`);

class ProvisionError extends Error {}

function parseCli(argv) {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      options: {
        dir: { type: 'string' },
        check: { type: 'boolean', default: false },
        manifest: { type: 'string' },
        'base-url': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false }
      },
      allowPositionals: true,
      strict: true
    });
    if (positionals.length > 0) throw new Error(`unexpected argument: ${positionals[0]}`);
    return values;
  } catch (error) {
    throw new ProvisionError(error instanceof Error ? error.message : String(error));
  }
}

function usage() {
  out('Usage: node scripts/provision-reranker.mjs [--dir <path>] [--check] [--manifest <path>] [--base-url <url>]');
}

/** A relative POSIX path inside the model directory: no absolute paths, `..`, `.` or empty segments. */
function isSafeRelativePath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 200) return false;
  if (p.includes('\\') || p.includes('\0') || p.startsWith('/')) return false;
  return p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..' && /^[A-Za-z0-9._-]+$/.test(seg));
}

function validateManifest(raw) {
  const problems = [];
  const m = raw && typeof raw === 'object' ? raw : {};
  if (typeof m.repo !== 'string' || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(m.repo)) problems.push('repo must be "<owner>/<name>"');
  if (typeof m.revision !== 'string' || !/^[0-9a-f]{40}$/.test(m.revision)) problems.push('revision must be a full 40-character commit hash');
  if (typeof m.model !== 'string' || !m.model.endsWith('.onnx')) problems.push('model must name an .onnx file');
  if (!Array.isArray(m.files) || m.files.length === 0) problems.push('files must be a non-empty list');
  const seen = new Set();
  for (const [i, f] of (Array.isArray(m.files) ? m.files : []).entries()) {
    const where = `files[${i}]`;
    if (!f || typeof f !== 'object') {
      problems.push(`${where} must be an object`);
      continue;
    }
    if (!isSafeRelativePath(f.path)) problems.push(`${where}.path must be a plain relative path`);
    else if (!ALLOWED_EXTENSIONS.some((ext) => f.path.endsWith(ext))) problems.push(`${where}.path ${f.path}: only ${ALLOWED_EXTENSIONS.join(' and ')} files are allowed`);
    if (seen.has(f.path)) problems.push(`${where}.path ${f.path} is listed twice`);
    seen.add(f.path);
    if (!Number.isSafeInteger(f.bytes) || f.bytes <= 0) problems.push(`${where}.bytes must be a positive integer`);
    if (typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256)) problems.push(`${where}.sha256 must be 64 lowercase hex characters`);
  }
  if (typeof m.model === 'string' && !seen.has(m.model)) problems.push('model must be one of the listed files');
  if (problems.length > 0) throw new ProvisionError(`invalid manifest: ${problems.join('; ')}`);
  return m;
}

function parseBaseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ProvisionError(`--base-url is not a URL: ${value}`);
  }
  if (url.username || url.password) throw new ProvisionError('--base-url must not carry credentials');
  if (url.search || url.hash) throw new ProvisionError('--base-url must not have a query or fragment');
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new ProvisionError('--base-url must be https (plain http is allowed for loopback test hosts only)');
  }
  return url.href.replace(/\/+$/, '');
}

function fileUrl(base, manifest, filePath) {
  const encoded = filePath.split('/').map(encodeURIComponent).join('/');
  return `${base}/${manifest.repo}/resolve/${manifest.revision}/${encoded}`;
}

function formatBytes(n) {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} B`;
}

/** { state: 'missing' } | { state: 'ok' } | { state: 'bad', reason } for a file already on disk. */
async function inspectExisting(target, entry) {
  let st;
  try {
    st = await lstat(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { state: 'missing' };
    throw error;
  }
  if (!st.isFile()) return { state: 'bad', reason: 'not a regular file (symbolic links are not followed)' };
  if (st.size !== entry.bytes) return { state: 'bad', reason: `size ${st.size}, expected ${entry.bytes}` };
  const actual = await hashFile(target);
  if (actual !== entry.sha256) return { state: 'bad', reason: `sha256 mismatch: expected ${entry.sha256}, actual ${actual}` };
  return { state: 'ok' };
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** End the write stream and wait until its file descriptor is closed (also after an error). */
async function closeStream(stream) {
  if (stream.closed) return;
  await new Promise((resolve) => {
    stream.once('close', resolve);
    if (!stream.destroyed) stream.end();
  });
}

/** Download one manifest file to `<target>.partial`, verify it and rename it into place. */
async function download(url, target, entry) {
  const partial = `${target}.partial`;
  await mkdir(path.dirname(target), { recursive: true });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('download timed out')), FILE_TIMEOUT_MS);
  let sink;
  try {
    // Only a User-Agent is set. fetch follows redirects (the model host redirects large files
    // to its CDN) and adds no credentials of its own.
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, redirect: 'follow', signal: controller.signal });
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new ProvisionError(`HTTP ${res.status} for ${url}`);
    }
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > entry.bytes && res.headers.get('content-encoding') === null) {
      controller.abort();
      throw new ProvisionError(`aborted: server declared ${declared} bytes, manifest allows ${entry.bytes}`);
    }
    sink = createWriteStream(partial, { flags: 'w', mode: 0o644 });
    const sinkError = new Promise((_, reject) => sink.once('error', reject));
    sinkError.catch(() => {});
    const hash = createHash('sha256');
    let received = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), sinkError]);
      if (done) break;
      received += value.byteLength;
      if (received > entry.bytes) {
        controller.abort();
        await reader.cancel().catch(() => {});
        throw new ProvisionError(`aborted: more than ${entry.bytes} bytes received`);
      }
      hash.update(value);
      if (!sink.write(value)) await Promise.race([new Promise((resolve) => sink.once('drain', resolve)), sinkError]);
    }
    await closeStream(sink);
    if (sink.errored) throw new ProvisionError(`cannot write ${partial}: ${sink.errored.message}`);
    sink = undefined;
    if (received !== entry.bytes) throw new ProvisionError(`size mismatch: expected ${entry.bytes} bytes, received ${received}`);
    const actual = hash.digest('hex');
    if (actual !== entry.sha256) throw new ProvisionError(`sha256 mismatch: expected ${entry.sha256}, actual ${actual}`);
    await rename(partial, target);
    return received;
  } catch (error) {
    const timedOut = controller.signal.aborted && controller.signal.reason instanceof Error ? controller.signal.reason.message : undefined;
    controller.abort();
    if (sink) await closeStream(sink);
    await rm(partial, { force: true });
    if (error instanceof ProvisionError) throw error;
    throw new ProvisionError(`download failed: ${timedOut ?? (error instanceof Error ? error.message : String(error))}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Every regular file under `dir`, as POSIX paths relative to it. */
async function listFiles(dir, prefix = '') {
  let entries;
  try {
    entries = await readdir(path.join(dir, prefix), { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  const found = [];
  for (const e of entries) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) found.push(...(await listFiles(dir, rel)));
    else found.push(rel);
  }
  return found;
}

async function main(argv) {
  const opts = parseCli(argv);
  if (opts.help) {
    usage();
    return 0;
  }
  const manifestPath = opts.manifest ? path.resolve(opts.manifest) : DEFAULT_MANIFEST;
  const dir = path.resolve(opts.dir ?? DEFAULT_DIR);
  const base = parseBaseUrl(opts['base-url'] ?? DEFAULT_BASE_URL);

  let raw;
  try {
    raw = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    throw new ProvisionError(`cannot read manifest ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const manifest = validateManifest(raw);

  out(`Reranker model: ${manifest.repo} @ ${manifest.revision}${manifest.license ? ` (${manifest.license})` : ''}`);
  out(`Directory: ${dir}${opts.check ? ' (check only, no network)' : ''}`);

  let failures = 0;
  let downloaded = 0;
  let downloadedBytes = 0;
  let totalBytes = 0;
  for (const entry of manifest.files) {
    const target = path.join(dir, ...entry.path.split('/'));
    totalBytes += entry.bytes;
    const existing = await inspectExisting(target, entry);
    if (existing.state === 'ok') {
      out(`  ok        ${entry.path} (${formatBytes(entry.bytes)}, already present)`);
      continue;
    }
    if (opts.check) {
      failures += 1;
      err(`  FAILED    ${entry.path}: ${existing.state === 'missing' ? 'missing' : existing.reason}`);
      continue;
    }
    if (existing.state === 'bad') out(`  replacing ${entry.path}: ${existing.reason}`);
    try {
      const n = await download(fileUrl(base, manifest, entry.path), target, entry);
      downloaded += 1;
      downloadedBytes += n;
      out(`  fetched   ${entry.path} (${formatBytes(n)}, sha256 verified)`);
    } catch (error) {
      failures += 1;
      err(`  FAILED    ${entry.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const known = new Set(manifest.files.map((f) => f.path));
  const unknown = (await listFiles(dir)).filter((p) => !known.has(p)).sort();
  if (unknown.length > 0) out(`Unknown files (left alone): ${unknown.join(', ')}`);

  out(`Downloaded ${downloaded} file(s), ${formatBytes(downloadedBytes)}. Model total: ${formatBytes(totalBytes)} in ${manifest.files.length} files.`);
  if (failures > 0) {
    err(`${failures} file(s) not verified; the reranker stays lexical.`);
    return 1;
  }
  const dirNote = path.resolve(DEFAULT_DIR) === dir ? '' : ` and WEB_SEARCH_RERANKER_MODEL_DIR=${dir}`;
  out(`All files verified. To use it, set WEB_SEARCH_RERANKER=neural${dirNote} and restart the server.`);
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof ProvisionError) err(`provision-reranker: ${error.message}`);
  else err(`provision-reranker: unexpected error: ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
}
