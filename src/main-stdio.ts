import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createRuntime, runMain } from './bootstrap.js';
import { loadStdioConfig } from './config.js';
import { stdioDeps } from './mcp/deps.js';
import { buildServer } from './mcp/server.js';

/**
 * Local mode for Claude Desktop / Claude Code: the client starts this process and talks over stdin/stdout. There
 * is no token; the process acts as the CRM user named in CRM_STDIO_USER_EMAIL. Logs go to stderr only.
 */
runMain(async () => {
  const config = loadStdioConfig();
  const runtime = createRuntime({ logLevel: config.LOG_LEVEL, databaseUrl: config.DATABASE_URL });
  const deps = stdioDeps({
    db: runtime.db,
    logger: runtime.logger,
    signingSecret: config.SIGNING_SECRET,
    readsPerMinute: config.RATE_LIMIT_READS_PER_MINUTE,
    writesPerMinute: config.RATE_LIMIT_WRITES_PER_MINUTE,
    confirmationMode: config.CONFIRMATION_MODE,
    email: config.CRM_STDIO_USER_EMAIL,
    role: config.CRM_STDIO_ROLE,
  });
  // Fail at start, not on the first tool call, when the configured person is not a CRM user.
  await deps.resolvePrincipal({} as Parameters<typeof deps.resolvePrincipal>[0]);

  const handle = serveStdio(() => buildServer(deps, config.CRM_STDIO_ROLE));
  runtime.logger.info({ role: config.CRM_STDIO_ROLE }, 'CRM MCP server on stdio');

  let stopping = false;
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    await handle.close();
    await runtime.close();
  };
  const exit = (code: number) => () => process.exit(code);
  process.stdin.on('end', () => {
    void stop().then(exit(0), exit(1));
  });
  process.on('SIGTERM', () => {
    void stop().then(exit(0), exit(1));
  });
  process.on('SIGINT', () => {
    void stop().then(exit(0), exit(1));
  });
});
