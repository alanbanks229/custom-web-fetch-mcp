import 'dotenv/config';
import { createServer } from 'node:http';

import { createApp, createAppResourceStore } from './app.js';
import { loadConfig } from './config.js';
import { createSearchServices } from './search/web-search.js';
import { createLogger } from './utils/logger.js';

const SHUTDOWN_GRACE_MS = 10_000;

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const resourceStore = createAppResourceStore(config);

  try {
    const removed = await resourceStore.sweep();
    logger.info('Resource store ready', { directory: config.resourceStoreDir, removed });
  } catch (error) {
    logger.warn('Resource store startup sweep failed', {
      directory: config.resourceStoreDir,
      message: error instanceof Error ? error.message : String(error)
    });
  }

  const search = createSearchServices(config, logger);
  const app = createApp(config, { logger, resourceStore, search });
  const server = createServer(app);

  server.listen(config.port, config.host, () => {
    logger.info('web-fetch-mcp listening', {
      host: config.host,
      port: config.port,
      version: config.serverVersion
    });

    // One log line about web search. Startup never waits for or fails on the probe.
    if (!search.enabled) {
      if (search.disabledReason) {
        logger.error('Web search disabled', { reason: search.disabledReason });
      } else {
        logger.info('Web search disabled');
      }
    } else if (search.readiness) {
      void search.readiness
        .refreshIfStale()
        .then((state) => {
          if (state.kind === 'ready') {
            logger.info('Web search ready', { provider: 'searxng' });
          } else {
            logger.warn('Web search not ready', { state: state.kind, reason: 'reason' in state ? state.reason : undefined });
          }
        })
        .catch(() => undefined);

      // Metered providers: one local, network-free line. (The only provider call a server makes on its
      // own is the Tavily billing reconciliation, scheduled a few seconds after startup when enabled.)
      if (search.meter) {
        const status = Object.fromEntries(
          search.meter.enabledProviders().map((name) => {
            const usable = search.meter?.usable(name);
            return [name, usable?.usable ? 'usable' : usable?.reason ?? 'unknown'];
          })
        );
        logger.info('Metered search providers', status);
      }
    }
  });

  // Shutdown: stop accepting connections, stop search timers (Tavily reconciliation), close idle
  // keep-alive connections, and exit when in-flight requests finish. A second signal, or 10 s without
  // finishing, exits at once.
  let shuttingDown = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      if (shuttingDown) {
        logger.warn(`Received ${signal} again, exiting now`);
        process.exit(1);
      }
      shuttingDown = true;
      logger.info(`Received ${signal}, shutting down`);
      search.close();
      const force = setTimeout(() => {
        logger.warn('Shutdown took longer than 10 s; closing remaining connections');
        server.closeAllConnections();
        process.exit(process.exitCode ?? 0);
      }, SHUTDOWN_GRACE_MS);
      force.unref();
      server.close((error) => {
        clearTimeout(force);
        if (error) {
          logger.error('Failed to shut down cleanly', {
            message: error.message,
            stack: error.stack
          });
          process.exitCode = 1;
          return;
        }

        process.exitCode = 0;
      });
      server.closeIdleConnections();
    });
  }
}

main().catch((error: unknown) => {
  const logger = createLogger('error');
  logger.error('Fatal startup error', error);
  process.exitCode = 1;
});
