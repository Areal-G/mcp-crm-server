/**
 * Gets an access token from the local Keycloak with the password grant of the crm-dev-cli client. For demo
 * scripts and tests on this machine only: real MCP hosts sign people in with authorization code + PKCE.
 */
export const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? 'http://localhost:8080';
export const MCP_URL = process.env.MCP_URL ?? 'http://localhost:3000/mcp';

export async function passwordToken(username: string, scope: string): Promise<string> {
  const password = process.env.CRM_DEMO_PASSWORD;
  if (!password) throw new Error('CRM_DEMO_PASSWORD is not set. Run scripts/init-env.sh and load .env.');
  const response = await fetch(`${KEYCLOAK_URL}/realms/acme/protocol/openid-connect/token`, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'password', client_id: 'crm-dev-cli', username, password, scope }),
  });
  if (!response.ok) throw new Error(`Keycloak refused the sign-in (${response.status}): ${await response.text()}`);
  return ((await response.json()) as { access_token: string }).access_token;
}
