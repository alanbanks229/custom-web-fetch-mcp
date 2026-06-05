import 'dotenv/config';
import { createServer } from 'node:http';

import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './utils/logger.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const app = createApp(config, { logger });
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
