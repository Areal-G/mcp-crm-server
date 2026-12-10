/**
 * Prints an access token for a demo user, for curl or the MCP Inspector:
 *   npm run token -- leo "openid crm:write"
 * Users: maya (manager), leo and ava (reps), nina (viewer), eve (no CRM role).
 */
import { passwordToken } from './keycloak.js';

const [username = 'leo', scope = 'openid crm:write'] = process.argv.slice(2);
process.stdout.write(`${await passwordToken(username, scope)}\n`);
