/**
 * Child process for the ledger race and crash tests. Does nothing unless LEDGER_WORKER=1, so the test
 * runner's discovery of files under test/ cannot trigger it.
 *
 *   race  <dbPath> <attempts> <limit>   → prints the number of admitted reservations
 *   crash <dbPath> <amount>             → reserves, then exits abruptly before any dispatch
 */
import { writeSync } from 'node:fs';

import { openLedger } from '../../src/search/ledger.js';

if (process.env.LEDGER_WORKER === '1') {
  const [mode, dbPath, a, b] = process.argv.slice(2);
  const ledger = openLedger({ dbPath });
  if (ledger.health().state !== 'healthy') {
    console.log('unhealthy');
    process.exit(2);
  }

  const request = (amount: number, limit: number) => ({
    provider: 'tavily' as const,
    amount,
    toolCallId: `worker-${process.pid}`,
    clientKey: 'race',
    windowLimit: limit,
    dailyLimit: limit,
    clientDailyLimit: limit,
    accountLimit: limit,
    reportLagMs: 0
  });

  if (mode === 'race') {
    const attempts = Number(a);
    const limit = Number(b);
    let admitted = 0;
    const tasks = Array.from({ length: attempts }, async () => {
      await new Promise((resolve) => setImmediate(resolve));
      if (ledger.reserve(request(1, limit)).ok) admitted += 1;
    });
    await Promise.all(tasks);
    console.log(String(admitted));
    ledger.close();
  } else if (mode === 'crash') {
    const result = ledger.reserve(request(Number(a), 100_000));
    writeSync(1, result.ok ? 'reserved\n' : 'refused\n'); // synchronous: the kill below must not lose it
    process.kill(process.pid, 'SIGKILL');
  }
}
