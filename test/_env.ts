// Unit tests do not depend on a live provider — the default is off, so a key in .env.local never calls a real LLM.
// `??=` keeps an explicit value (SEDEON_FACT_EXTRACT=on turns it on).
process.env['SEDEON_FACT_EXTRACT'] ??= 'off';
// Off, so the servers a test starts do not each spawn a periodic-job child process. To turn it on, pass ServerOpts.periodic or startPeriodic directly.
process.env['SEDEON_PERIODIC_INTERVAL_SEC'] ??= '0';
// Many older tests mint tokens without an organization claim (issueToken) — off by default for the suite. A test that needs the behaviour turns it on itself.
process.env['SEDEON_REQUIRE_ORG_CLAIM'] ??= 'off';

// A leaked SEDEON_API_URL sends the MCP tests to that server instead of a direct connection, and if the DB name is not sedeon_test, openTestDb TRUNCATEs that DB.
// Only blocks values that leaked in from the shell at startup.
import { connString } from '../src/db.ts';
if (process.env['SEDEON_API_URL']) {
  throw new Error(`[test/_env] the shell has SEDEON_API_URL=${process.env['SEDEON_API_URL']} — the tests would go to that server. Rerun with env -u SEDEON_API_URL`);
}
const TEST_DB = ((): string => { try { return new URL(connString()).pathname.replace(/^\//, ''); } catch { return ''; } })();
if (!/^sedeon_test/.test(TEST_DB)) {
  throw new Error(`[test/_env] test DB '${TEST_DB || connString()}' is not sedeon_test… — openTestDb TRUNCATEs that DB. Run with SEDEON_DATABASE_URL=…/sedeon_test`);
}
