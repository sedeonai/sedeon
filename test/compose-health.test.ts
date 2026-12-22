// The server starts once the database's health check passes (depends_on: service_healthy).
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const COMPOSE = readFileSync(join(import.meta.dir, '..', 'compose.yaml'), 'utf8');

test('the database health check asks over TCP — while a new database initializes, a temporary server answers on the socket only', () => {
  const checks = [...COMPOSE.matchAll(/^\s+test: \[(.*)\]$/gm)].map(m => m[1]!).filter(t => t.includes('pg_isready'));
  expect(checks).toHaveLength(1);
  expect(checks[0]).toMatch(/pg_isready -h 127\.0\.0\.1 /);
});
