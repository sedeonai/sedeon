import { test, expect, describe } from 'bun:test';
import { buildStewardPrompt, STEWARD_PROTOCOL, DEFAULT_CURATOR_VIEW } from '../src/planning-steward-lib.ts';

const P = { objective_ref: 'O9', title: '엔터프라이즈 ARR 성장' };

describe('buildStewardPrompt — Planning Memory', () => {
  test('past reviews with lessons are rendered into the user prompt (learning input)', () => {
    const { user } = buildStewardPrompt(P, 'Heartbeat 미션', undefined, [], [
      { title: 'SMB 확장', outcome: 'missed', lessons: ['채널 확보를 먼저 했어야'] },
    ]);
    expect(user).toContain('Planning memory');
    expect(user).toContain('[missed] SMB 확장: 채널 확보를 먼저 했어야');
    expect(user).toContain('learn from these');
  });

  test('reviews without lessons are excluded (an empty outcome snapshot has no learning value)', () => {
    const { user } = buildStewardPrompt(P, null, undefined, [], [
      { title: '무교훈 목표', outcome: 'achieved', lessons: [] },
    ]);
    expect(user).not.toContain('Planning memory');
  });

  test('without Planning Memory the section is not attached at all (backward compatible)', () => {
    const { user } = buildStewardPrompt(P, null, undefined, []);
    expect(user).not.toContain('Planning memory');
    expect(user).toContain('Objective proposal under review [O9]');
  });

  test('limited to at most 5', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ title: `O${i}`, outcome: 'partial', lessons: [`lesson${i}`] }));
    const { user } = buildStewardPrompt(P, null, undefined, [], many);
    const shown = (user.match(/lesson\d/g) ?? []).length;
    expect(shown).toBe(5);
  });
});

// Gives only a question list, not a judgement algorithm — an algorithm would let the Steward encroach on Authority.
describe('Steward taxonomy — evidence_independence', () => {
  test('the axis is in both the advisory slug list and the Curator View (without a slot it is not used)', () => {
    expect(STEWARD_PROTOCOL).toContain('evidence_independence');
    expect(STEWARD_PROTOCOL).toContain('retrospective_activity_shape');
    expect(DEFAULT_CURATOR_VIEW).toContain('evidence_independence');
    expect(DEFAULT_CURATOR_VIEW).toContain('retrospective_activity_shape');
  });

  test('gives questions only — no A/B/C definitions or ceiling rules', () => {
    expect(DEFAULT_CURATOR_VIEW).toContain('who produces the value');
    expect(DEFAULT_CURATOR_VIEW).toContain('population');
    expect(DEFAULT_CURATOR_VIEW).toContain('verification path');
    expect(DEFAULT_CURATOR_VIEW).not.toContain('ceiling');
    expect(DEFAULT_CURATOR_VIEW.toLowerCase()).not.toContain('provenance independence');
  });

  test('the boundary against assigning grades is in the output contract (L1) — it survives replacing the prompt', () => {
    // The Curator View (L2) can be replaced wholesale by execution_profile, so the boundary must be in L1.
    expect(STEWARD_PROTOCOL).toContain('NEVER assign, state, or override');
    expect(STEWARD_PROTOCOL).toContain('grade');
    expect(STEWARD_PROTOCOL).toContain('ceiling');
    expect(STEWARD_PROTOCOL).toContain('the Authority');
  });
});
