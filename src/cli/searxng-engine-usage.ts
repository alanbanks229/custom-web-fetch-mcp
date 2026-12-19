/**
 * npm run search:engine-usage -- [--seed <engine>=<searches> ...] [--record <engine>=<searches> ...]
 *
 * Per-engine usage of the requests SearXNG makes for this server (src/search/engine-usage.ts):
 * rolling minute and hour, UTC day, UTC month. Local only; makes no network request.
 *   --seed    adds searches made earlier this UTC month, before the store existed (month window only).
 *   --record  adds searches made now outside the server (scripts/search.sh engines).
 * Counts are SearXNG searches that included the engine; PubMed counts two upstream requests each.
 */
import { openEngineUsageStore, type EngineUsageRow } from '../search/engine-usage.js';

interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface EngineUsageCliOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly io: CliIo;
  readonly now?: () => number;
}

class UsageError extends Error {}

const HELP = `Usage: npm run search:engine-usage -- [--seed <engine>=<searches> ...] [--record <engine>=<searches> ...]
Prints per-engine SearXNG usage (minute, hour, UTC day, UTC month) against this server's limits.
  --seed    searches made earlier this UTC month, before usage was recorded (counts toward the month only)
  --record  searches made now outside the server (used by: npm run search:engines)`;

export function runEngineUsage(argv: readonly string[], options: EngineUsageCliOptions): number {
  const { io } = options;
  let store: ReturnType<typeof openEngineUsageStore> | undefined;
  try {
    const args = [...argv];
    if (takeFlag(args, '--help') || takeFlag(args, '-h')) {
      io.out(HELP);
      return 0;
    }

    const dbPath = takeOption(args, '--db');
    if (dbPath && !options.env.NODE_TEST_CONTEXT) {
      throw new UsageError('--db exists for tests only.');
    }

    const seeds = takeAll(args, '--seed').map(parsePair);
    const records = takeAll(args, '--record').map(parsePair);
    if (args.length > 0) {
      throw new UsageError(`Unknown argument: ${args[0]}`);
    }

    store = openEngineUsageStore({ ...(dbPath ? { dbPath } : {}), ...(options.now ? { now: options.now } : {}) });
    const health = store.health();
    if (!health.ok) {
      io.err(`Engine usage store not usable: ${health.detail}`);
      return 1;
    }

    for (const [engine, count] of seeds) {
      store.seed(engine, count);
      io.out(`${engine}: seeded ${count} search(es) for this UTC month.`);
    }
    for (const [engine, count] of records) {
      store.record(engine, count);
    }
    if (records.length > 0) {
      io.out(`Recorded ${records.reduce((sum, [, count]) => sum + count, 0)} search(es) across ${records.length} engine(s).`);
    }
    if (seeds.length > 0 || records.length > 0) {
      return 0;
    }

    printUsage(store.usage(), store.location, io);
    return 0;
  } catch (error) {
    io.err(error instanceof UsageError ? `${error.message}\n${HELP}` : `Error: ${error instanceof Error ? error.message : String(error)}`);
    return error instanceof UsageError ? 2 : 1;
  } finally {
    store?.close();
  }
}

function printUsage(rows: readonly EngineUsageRow[], location: string, io: CliIo): void {
  io.out(`SearXNG engine usage (${location}); used/limit, "-" = no limit in that window`);
  if (rows.length === 0) {
    io.out('No usage recorded.');
    return;
  }

  const header = ['engine', 'minute', 'hour', 'day (UTC)', 'month (UTC)', 'spacing', 'last'];
  const table = rows.map((row) => [
    row.engine,
    cell(row.minute, row.limit.perMinute),
    cell(row.hour, row.limit.perHour),
    cell(row.day, row.limit.perDay),
    cell(row.month, row.limit.perMonth),
    `${(row.limit.minIntervalMs / 1_000).toFixed(1)} s`,
    row.lastAt !== undefined ? new Date(row.lastAt).toISOString() : '-'
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...table.map((r) => (r[i] as string).length)));
  const line = (r: readonly string[]) => r.map((c, i) => c.padEnd(widths[i] as number)).join('  ').trimEnd();
  io.out(line(header));
  for (const r of table) io.out(line(r));
}

function cell(used: number, limit: number | undefined): string {
  return `${used}/${limit ?? '-'}`;
}

function parsePair(value: string): [string, number] {
  const index = value.lastIndexOf('=');
  const engine = index > 0 ? value.slice(0, index).trim() : '';
  const count = index > 0 ? value.slice(index + 1).trim() : '';
  if (!engine || engine.length > 60 || !/^\d{1,6}$/.test(count) || Number(count) <= 0) {
    throw new UsageError(`Expected <engine>=<searches> with a positive whole number, got "${value}".`);
  }

  return [engine, Number(count)];
}

function takeFlag(args: string[], flag: string): boolean {
  const index = args.indexOf(flag);
  if (index === -1) return false;
  args.splice(index, 1);
  return true;
}

function takeOption(args: string[], option: string): string | undefined {
  const index = args.indexOf(option);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new UsageError(`${option} needs a value.`);
  args.splice(index, 2);
  return value;
}

function takeAll(args: string[], option: string): string[] {
  const values: string[] = [];
  for (let value = takeOption(args, option); value !== undefined; value = takeOption(args, option)) values.push(value);
  return values;
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop() ?? '');
if (isMain && process.env.SEARCH_USAGE_NO_MAIN !== '1') {
  process.exitCode = runEngineUsage(process.argv.slice(2), {
    env: process.env,
    io: { out: (line) => console.log(line), err: (line) => console.error(line) }
  });
}
