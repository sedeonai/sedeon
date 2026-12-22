// test/test-env-guard.test.ts runs only this file with a child `bun test` — it checks that the preload guard blocks it (it never touches the DB).
import { test, expect } from 'bun:test';
test('probe', () => { expect(1).toBe(1); });
