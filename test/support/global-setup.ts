import { createPool } from '../../src/db/pool.js';

/** Password the integration tests give the runtime role (local test databases only). */
export const TEST_APP_PASSWORD = 'crm-app-test-password';

/**
 * Runs once before the integration tests. The runtime role belongs to the whole Postgres cluster, so it is
 * created and given a password here, once, instead of racing in every test file.
 */
export default async function setup(): Promise<void> {
  const adminUrl = process.env.TEST_DATABASE_URL;
  if (!adminUrl) throw new Error('TEST_DATABASE_URL is not set (see README: Running the tests).');
  const admin = createPool(adminUrl);
  try {
    await admin.query(`DO $$
      BEGIN
        CREATE ROLE crm_app NOLOGIN;
      EXCEPTION WHEN duplicate_object OR unique_violation THEN
        NULL;
      END
      $$`);
    await admin.query(`ALTER ROLE crm_app WITH LOGIN PASSWORD '${TEST_APP_PASSWORD}'`);
  } finally {
    await admin.end();
  }
}
