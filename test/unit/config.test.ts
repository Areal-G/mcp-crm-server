import { describe, expect, it } from 'vitest';
import { roleFromClaims, visibleKinds } from '../../src/auth/principal.js';
import { loadHttpConfig, loadStdioConfig, resourceUrl } from '../../src/config.js';

describe('config', () => {
  const valid = {
    DATABASE_URL: 'postgres://u:p@h/db',
    OIDC_ISSUER: 'http://localhost:8080/realms/acme',
    SIGNING_SECRET: '3f9a1c7e5b2d8f4a6c0e9b1d7f3a5c8e',
  };

  it('applies safe defaults: loopback only, confirmation in the app only, any client', () => {
    const config = loadHttpConfig(valid);
    expect(config.HOST).toBe('127.0.0.1');
    expect(config.CONFIRMATION_MODE).toBe('elicitation_only');
    expect(config.ALLOWED_CLIENT_IDS).toEqual([]);
    expect(config.ALLOWED_ORIGINS).toEqual(['localhost', '127.0.0.1']);
    expect(resourceUrl(config).href).toBe('http://localhost:3000/mcp');
  });

  it('reads comma-separated lists', () => {
    const config = loadHttpConfig({ ...valid, ALLOWED_CLIENT_IDS: ' crm-mcp , crm-dev-cli ,' });
    expect(config.ALLOWED_CLIENT_IDS).toEqual(['crm-mcp', 'crm-dev-cli']);
  });

  it.each([
    ['too short', 'too-short-secret'],
    ['a placeholder', 'change-me-change-me-change-me-change-me'],
    ['one repeated character', 'x'.repeat(40)],
    ['too few distinct characters', 'abababababababababababababababab'],
  ])('refuses a signing secret that is %s, without printing it', (_label, secret) => {
    let message = '';
    try {
      loadHttpConfig({ ...valid, SIGNING_SECRET: secret });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('SIGNING_SECRET');
    expect(message).not.toContain(secret);
  });

  it('stdio needs the user it acts as', () => {
    expect(() => loadStdioConfig(valid)).toThrow(/CRM_STDIO_USER_EMAIL/);
    expect(loadStdioConfig({ ...valid, CRM_STDIO_USER_EMAIL: 'leo@acme.test' }).CRM_STDIO_ROLE).toBe('rep');
  });
});

describe('roles', () => {
  it('picks the highest CRM role and ignores unrelated roles', () => {
    expect(roleFromClaims(['offline_access', 'crm-viewer', 'crm-manager'])).toBe('manager');
    expect(roleFromClaims(['crm-rep'])).toBe('rep');
    expect(roleFromClaims(['admin'])).toBeUndefined();
  });

  it('shows write tools to reps and managers, the audit tool to managers only', () => {
    expect(visibleKinds('viewer')).toEqual({ write: false, audit: false });
    expect(visibleKinds('rep')).toEqual({ write: true, audit: false });
    expect(visibleKinds('manager')).toEqual({ write: true, audit: true });
  });
});
