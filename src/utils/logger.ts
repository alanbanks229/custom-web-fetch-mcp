export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_SEVERITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40
};

export interface Logger {
  debug(message: string, meta?: unknown): void;
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
}

export function createLogger(level: LogLevel): Logger {
  return {
    debug: (message, meta) => writeLog(level, 'debug', message, meta),
    info: (message, meta) => writeLog(level, 'info', message, meta),
    warn: (message, meta) => writeLog(level, 'warn', message, meta),
    error: (message, meta) => writeLog(level, 'error', message, meta)
  };
}

function writeLog(configuredLevel: LogLevel, level: LogLevel, message: string, meta?: unknown): void {
  if (LEVEL_SEVERITY[level] < LEVEL_SEVERITY[configuredLevel]) {
    return;
  }

  const prefix = `[${new Date().toISOString()}] ${level.toUpperCase()} ${message}`;
  if (typeof meta === 'undefined') {
    console[level](prefix);
    return;
  }

  console[level](prefix, meta);
}
