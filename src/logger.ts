import { AsyncLocalStorage } from 'node:async_hooks';
import { pino, type Logger } from 'pino';

/** Per-request context: every log line written while handling a request carries its id. */
export const requestContext = new AsyncLocalStorage<{ requestId: string }>();

/**
 * JSON logs on stderr. stdout belongs to the stdio transport, so nothing else may write there.
 * Logs name people by CRM user id, not email, and never contain tokens or tool arguments.
 */
export function createLogger(level: string): Logger {
  return pino(
    {
      level,
      base: { service: 'mcp-crm-server' },
      timestamp: pino.stdTimeFunctions.isoTime,
      mixin: () => {
        const store = requestContext.getStore();
        return store ? { requestId: store.requestId } : {};
      },
      redact: {
        paths: ['token', '*.token', 'authorization', '*.authorization', 'headers.authorization', 'args', '*.args'],
        censor: '[redacted]',
      },
    },
    pino.destination(2),
  );
}

export type { Logger };
