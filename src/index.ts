import 'dotenv/config';
import { createServer } from 'node:http';

import { createApp, createAppResourceStore } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './utils/logger.js';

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

  const app = createApp(config, { logger, resourceStore });
  const server = createServer(app);

  server.listen(config.port, config.host, () => {
    logger.info('web-fetch-mcp listening', {
      host: config.host,
      port: config.port,
      version: config.serverVersion
    });
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      logger.info(`Received ${signal}, shutting down`);
      server.close((error) => {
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
    });
  }
}

main().catch((error: unknown) => {
  const logger = createLogger('error');
  logger.error('Fatal startup error', error);
  process.exitCode = 1;
});
