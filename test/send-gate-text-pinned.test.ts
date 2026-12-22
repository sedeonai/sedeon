import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { CLAIM_KINDS, CLAIM_KIND_TEXT, CLAIM_NONE_TEXT, claimsInstruction, VIOLATION_INSTRUCTION, VIOLATION_POLICY, QUESTION_VERSION, POLICY_VERSION } from '../src/send-gate/questions.ts';
import { BUILTIN_CALIBRATION } from '../src/send-gate/config.ts';

// A threshold holds only for the judge text it was measured with. Each question's text is pinned to the version pair
// a threshold is keyed by: changing the text without bumping the version would put an old threshold on new text, so
// this fails first — bump the version, measure on labelled data, then add the new pair and its hash here.
const MEASURED: Record<string, string> = {
  'claims@2 I-1@1': 'a5a727f63a843470a22e256b647f411a127f34d0131d4a08b0227b782dfb0646',
  'violation@1 I-1@1+gate@2': '6e36c9fa42d800dd87afc34881b8d6ff5099288b077f374911e724597f92b9fe',
};

const sha = (parts: string[]): string => createHash('sha256').update(parts.join('\u0000')).digest('hex');
const claimsText = (): string => sha([...CLAIM_KINDS.flatMap(k => [k, CLAIM_KIND_TEXT[k]]), 'none', CLAIM_NONE_TEXT, claimsInstruction('{s}')]);
const violationText = (): string => sha([VIOLATION_INSTRUCTION, VIOLATION_POLICY]);

describe('send-gate judge text is pinned to the version its threshold was measured for', () => {
  test('claims', () => {
    expect(MEASURED[`${QUESTION_VERSION.claims} ${POLICY_VERSION.claims}`]).toBe(claimsText());
  });

  test('violation', () => {
    expect(MEASURED[`${QUESTION_VERSION.violation} ${POLICY_VERSION.violation}`]).toBe(violationText());
  });

  test('every built-in threshold is for a measured version pair', () => {
    for (const c of BUILTIN_CALIBRATION) expect(Object.keys(MEASURED)).toContain(`${c.question_version} ${c.policy_version}`);
  });
});
