import { createPool, type Db } from './db/pool.js';
import { createLogger, type Logger } from './logger.js';
import { purgeExpired } from './platform/housekeeping.js';

/** What both entry points (HTTP and stdio) start with: a logger, a database pool and periodic housekeeping. */
export interface Runtime {
  logger: Logger;
  db: Db;
  /** Stops housekeeping and closes the pool. */
  close: () => Promise<void>;
}

const HOUSEKEEPING_INTERVAL_MS = 10 * 60_000;

export function createRuntime(options: { logLevel: string; databaseUrl: string }): Runtime {
  const logger = createLogger(options.logLevel);
  const db = createPool(options.databaseUrl, (error) => {
    logger.error({ err: error }, 'idle database connection failed');
  });
  const housekeeping = setInterval(() => {
    purgeExpired(db).catch((error: unknown) => {
      logger.warn({ err: error }, 'housekeeping failed');
    });
  }, HOUSEKEEPING_INTERVAL_MS);
  housekeeping.unref();
  return {
    logger,
    db,
    async close() {
      clearInterval(housekeeping);
      await db.end();
    },
  };
}

/** Runs an entry point's startup; a failure is printed (to stderr) and ends the process with code 1. */
export function runMain(main: () => Promise<void>): void {
  // A promise nobody awaited, or an error thrown outside any request: the process state is unknown, so report it
  // and stop. The orchestrator restarts the container.
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled promise rejection:', reason);
    process.exit(1);
  });
  process.on('uncaughtException', (error) => {
    console.error('Uncaught exception:', error);
    process.exit(1);
  });
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
