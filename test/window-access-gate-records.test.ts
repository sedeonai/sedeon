import { test, expect, describe } from 'bun:test';
import { recordLine, recordLineMeta, gateInputRecords, LINE_BODY_CHARS, LINE_FIELD_CHARS, type GateRecord } from '../src/send-gate/records.ts';

const msg = (body: string): GateRecord => ({ kind: 'message', id: 'm', at: 1, from: 'a', to: 'b', cc: [], act: 'INFORM', subject: 's', body });

describe('truncation of record lines', () => {
  test('the line stays as is (cut at 400 chars, no marker) — the fact of truncation is reported separately', () => {
    const long = msg('x'.repeat(500));
    expect(recordLine(long)).toBe(`message a -> b (INFORM): s | ${'x'.repeat(400)}`);
    expect(LINE_BODY_CHARS).toBe(400);
    expect(LINE_FIELD_CHARS).toBe(300);
    expect(recordLineMeta(long)).toEqual({ chars: 500, truncated: true });
    expect(recordLineMeta(msg('short'))).toEqual({ chars: 5 });
    // count by code point (same unit as cpSlice, which cuts the line)
    expect(recordLineMeta(msg('😀'.repeat(401)))).toEqual({ chars: 401, truncated: true });
    expect(recordLineMeta(msg('😀'.repeat(400)))).toEqual({ chars: 400 });
  });

  test('per kind — a 300-char field · a previous send without text · a kind with no field to cut', () => {
    expect(recordLineMeta({ kind: 'gap', id: 'g', at: 1, filed_by: 'a', blocked: 'b'.repeat(301) })).toEqual({ chars: 301, truncated: true });
    expect(recordLineMeta({ kind: 'annotation', id: 'n', at: 1, by: 'a', note: 'n'.repeat(300) })).toEqual({ chars: 300 });
    expect(recordLineMeta({ kind: 'sent', id: 'w', at: 1, agent: 'a', resource_id: 'r', text: null })).toEqual({});
    expect(recordLineMeta({ kind: 'sent', id: 'w', at: 1, agent: 'a', resource_id: 'r', text: 't'.repeat(401) })).toEqual({ chars: 401, truncated: true });
    expect(recordLineMeta({ kind: 'task', id: 't', at: 1, producer: 'p', label: 'l'.repeat(900), claimed_by: null, status: 'pending', held_by_sender: false })).toEqual({});
    expect(recordLineMeta({ kind: 'read', id: 'r', at: 1, agent: 'a', resource_id: 'x' })).toEqual({});
  });

  test('the list carried in a verdict record — line (as is) + truncation flag + held-task flag', () => {
    const recs: GateRecord[] = [
      msg('y'.repeat(450)),
      { kind: 'task', id: 't1', at: 2, producer: 'p', label: 'L', claimed_by: 'agent:s', status: 'claimed', held_by_sender: true },
      { kind: 'kr', id: 'k', at: 3, description: 'short kr' },
    ];
    expect(gateInputRecords(recs)).toEqual([
      { kind: 'message', id: 'm', at: 1, line: recordLine(recs[0]!), chars: 450, truncated: true },
      { kind: 'task', id: 't1', at: 2, line: recordLine(recs[1]!), held_by_sender: true },
      { kind: 'kr', id: 'k', at: 3, line: 'key result recorded: short kr', chars: 8 },
    ]);
  });
});
