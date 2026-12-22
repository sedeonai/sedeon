// setClock is global state, so always restore it in finally — otherwise concurrently running tests are polluted.
import { test, expect, describe } from 'bun:test';
import { now, setClock, getClock, ulid } from '../src/db.ts';

describe('Clock DI — Temporal Independence', () => {
  test('the default is wall-clock (RealClock)', () => {
    const before = Date.now();
    const t = now();
    expect(t).toBeGreaterThanOrEqual(before);
    expect(t).toBeLessThan(before + 5000);
  });

  test('now() reads the injected logical clock (and it is restored)', () => {
    try {
      let virtual = 1_700_000_000_000;
      setClock({ now: () => virtual });
      expect(now()).toBe(1_700_000_000_000);
      virtual += 86_400_000;
      expect(now()).toBe(1_700_000_000_000 + 86_400_000);
      expect(getClock().now()).toBe(virtual);
    } finally {
      setClock(null);
    }
    expect(now()).toBeGreaterThan(1_700_000_000_000 + 86_400_000);
  });
});

// Ids must sort in creation order even within the same millisecond — queries that read insertion order with ORDER BY created_at, id (job queue etc.) rely on it.
describe('ULID — sorts in creation order even within the same millisecond', () => {
  test('ids created in a row with the same ts: lexicographic order = creation order', () => {
    const t = 1_700_000_000_000;
    const ids = Array.from({ length: 200 }, () => ulid(t));
    const sorted = [...ids].sort();
    expect(sorted).toEqual(ids);
    expect(new Set(ids).size, 'duplicate id').toBe(ids.length);
  });

  test('when the ms differ, the time part gives the order', () => {
    const a = ulid(1_700_000_000_000);
    const b = ulid(1_700_000_000_001);
    expect(a < b).toBe(true);
    expect(ulid(1_699_999_999_999) < a).toBe(true);
  });

  test('CK-U4: ids keep their order past September 2039 (2^41 ms), and the first 10 characters are the standard ULID time', () => {
    const wrap = 2 ** 41;
    expect(ulid(wrap - 1) < ulid(wrap)).toBe(true);
    expect(ulid(1_700_000_000_000) < ulid(wrap + 1)).toBe(true);
    const id = ulid(1_700_000_000_000);
    expect(id).toHaveLength(26);
    const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    expect([...id.slice(0, 10)].reduce((n, ch) => n * 32 + B32.indexOf(ch), 0)).toBe(1_700_000_000_000);
  });

  test('reversed/tied pairs are zero (it used to be 49.6%)', () => {
    let inversions = 0;
    for (let i = 0; i < 2000; i++) {
      const t = 1_700_000_000_000 + i;
      const a = ulid(t), b = ulid(t);
      if (a >= b) inversions++;
    }
    expect(inversions).toBe(0);
  });
});
