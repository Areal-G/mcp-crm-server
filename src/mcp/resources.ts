import type { McpServer } from '@modelcontextprotocol/server';
import type { ServerDeps } from './deps.js';
import { guarded } from './runner.js';

const STAGES_URI = 'crm://pipeline/stages';

/** Reference data the model can read once instead of guessing what a stage means. */
export function registerResources(server: McpServer, deps: ServerDeps): void {
  server.registerResource(
    'pipeline-stages',
    STAGES_URI,
    {
      title: 'Pipeline stages',
      description: 'The deal stages in order, what each means, and the probability used for the weighted forecast.',
      mimeType: 'application/json',
    },
    (uri, ctx) =>
      guarded(deps, ctx, `resource:${STAGES_URI}`, {}, async () => {
        const { rows } = await deps.db.query(
          `SELECT stage, position, probability::float AS probability, is_closed, description
             FROM deal_stages ORDER BY position`,
        );
        return {
          contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({ stages: rows }) }],
        };
      }),
  );
}
