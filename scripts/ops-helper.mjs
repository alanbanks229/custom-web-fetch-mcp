#!/usr/bin/env node
// Helper for scripts/ops.sh. Commands:
//   config               PORT, probe host, and whether search and Context7 are configured, using the
//                        server's own .env rules (dotenv; the process environment wins), as KEY=value lines
//   launch <log> <args>  runs `npm <args>` detached in its own session (Ctrl-C and terminal hang-ups
//                        do not reach it), appending output to <log>; prints the npm process id
//   status               health, MCP tools and search readiness of the running server
//   redact               copies stdin to stdout with every secret replaced by <redacted>; fails closed
// Secrets are read here, in-process, so they never pass through a shell variable, argument or trace.
// `status` talks only to this server on loopback: /health/search and tools/list make no request to
// any search provider or engine, so it never uses credits or engine quota.
import { spawn } from 'node:child_process';
import { existsSync, openSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parse } from 'dotenv';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE = join(REPO_ROOT, '.env');

// Throws if the file exists but cannot be read; returns {} if it does not exist.
function readEnvFile(path) {
  return existsSync(path) ? parse(readFileSync(path)) : {};
}

// What the server sees: `import 'dotenv/config'` never overrides the process environment.
function serverEnv() {
  return { ...readEnvFile(ENV_FILE), ...process.env };
}

// Same defaults and rules as src/config.ts and src/search/config.ts.
function serverSettings() {
  const env = serverEnv();
  const port = /^\d+$/.test(env.PORT?.trim() ?? '') ? env.PORT.trim() : '3000';
  let host = env.HOST?.trim() || '0.0.0.0';
  if (['0.0.0.0', '::', '[::]'].includes(host) || !/^[A-Za-z0-9.:\[\]-]+$/.test(host)) host = '127.0.0.1';
  else if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
  return {
    env,
    port,
    probeHost: host,
    search: env.WEB_SEARCH_ENABLED?.trim() === 'true',
    // scripts/context7.sh reads it from .env only.
    context7: Boolean(readEnvFile(ENV_FILE).CONTEXT7_API_KEY?.trim())
  };
}

function config() {
  const s = serverSettings();
  console.log(`PORT=${s.port}\nPROBE_HOST=${s.probeHost}\nSEARCH=${s.search ? 'yes' : 'no'}\nCONTEXT7=${s.context7 ? 'yes' : 'no'}`);
}

function launch(log, args) {
  const fd = openSync(log, 'a');
  const child = spawn('npm', args, { cwd: REPO_ROOT, detached: true, stdio: ['ignore', fd, fd] });
  child.on('error', (error) => {
    console.error(`could not run npm: ${error.message}`);
    process.exit(1);
  });
  child.unref();
  console.log(child.pid);
}

async function getJson(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const row = (label, text) => console.log(`  ${label.padEnd(14)}${text}`);
const money = (unit, n, suffix = true) => (unit === 'usd' ? `$${Number(n).toFixed(2)}` : `${Math.round(n)}${suffix ? ' credits' : ''}`);
const when = (iso) => (iso ? iso.replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, ' UTC') : '-');

async function status() {
  const { env, port, probeHost } = serverSettings();
  const base = `http://${probeHost}:${port}`;
  const headers = env.API_KEY ? { 'X-API-Key': env.API_KEY } : {};

  try {
    const health = await getJson(`${base}/health`);
    row('Server', `ok (${health.name} ${health.version}) at ${base}`);
  } catch (error) {
    row('Server', `not answering at ${base} (${error.cause?.code ?? error.message})`);
    console.log('\n  Start it with: make start. Spend and quotas without the server: make usage');
    return;
  }

  try {
    const client = new Client({ name: 'make-status', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }));
    const { tools } = await client.listTools();
    await client.close();
    row('Tools', `${tools.length}: ${tools.map((t) => t.name).join(', ')}`);
  } catch (error) {
    const auth = /401|unauthori[sz]ed/i.test(String(error?.message));
    row('Tools', auth ? 'refused: API_KEY in .env does not match the server' : `unavailable (${error?.message ?? error})`);
  }

  let search;
  try {
    search = await getJson(`${base}/health/search`, headers);
  } catch (error) {
    row('Search', `status unavailable (${error.message})`);
    return;
  }
  if (search.enabled === false) {
    row('Search', `off${search.reason ? ` (${search.reason})` : ''}`);
    return;
  }
  const sx = search.provider?.name === 'searxng' ? `, SearXNG ${search.provider.version ?? '?'} with ${search.provider.engines ?? '?'} engines` : '';
  row('Search', `${search.state}${search.reason ? ` (${search.reason})` : ''}${sx}`);

  const providers = (search.providers ?? []).filter((p) => p.enabled);
  if (providers.length === 0) row('Paid', 'none enabled');
  providers.forEach((p, i) => {
    const e = p.estimated ?? {};
    const left = e.remaining === undefined ? '' : `  ${money(p.unit, e.remaining, false)} of ${money(p.unit, p.allowance)} left (31 days)`;
    const today = e.today ? `, today ${money(p.unit, e.today)}` : '';
    row(i === 0 ? 'Paid' : '', `${p.provider.padEnd(7)}${String(p.state).padEnd(9)}${left}${today}`);
  });

  const t = search.tavilyReconciliation;
  if (t?.enabled) {
    row('Tavily check', `${t.lastOutcome ?? 'not due yet'}, last ok ${when(t.lastSuccessAt)}, next ${when(t.nextRunAt)}`);
  }
}

async function redact() {
  let secrets;
  try {
    const sources = [readEnvFile(ENV_FILE), readEnvFile(join(REPO_ROOT, 'deploy/searxng/.env')), process.env];
    secrets = sources
      .flatMap((vars) => Object.entries(vars))
      .filter(([name, value]) => /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(name) && typeof value === 'string')
      .flatMap(([, value]) => [value, value.trim()])
      .filter((value) => value.length >= 6);
    secrets = [...new Set(secrets)].sort((a, b) => b.length - a.length);
  } catch {
    console.log('(output hidden: the .env files could not be read to redact secrets)');
    process.exit(1);
  }
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    let out = line;
    for (const secret of secrets) out = out.split(secret).join('<redacted>');
    process.stdout.write(`${out}\n`);
  }
}

// Output piped into `head` or a closed terminal: stop quietly.
process.stdout.on('error', (error) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

const [command, ...rest] = process.argv.slice(2);
if (command === 'config') config();
else if (command === 'launch' && rest.length >= 2) launch(rest[0], rest.slice(1));
else if (command === 'status') await status();
else if (command === 'redact') await redact();
else {
  console.error('usage: node scripts/ops-helper.mjs <config|launch <log> <npm args...>|status|redact>');
  process.exitCode = 2;
}
