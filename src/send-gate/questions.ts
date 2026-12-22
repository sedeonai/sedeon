import { I1_GATE_SURFACE_EN, I1_GATE_SURFACE_VERSION, PRODUCT_RULE_VERSION } from '../product-rules.ts';

export type GateQuestion = 'claims' | 'violation';

/** If even one character of the question text, claim kinds, "not a claim" criterion, sentence splitting or record line form changes, bump it and measure again — once the version changes there is no measured threshold and the gate becomes a "config error". */
export const QUESTION_VERSION: Readonly<Record<GateQuestion, string>> = { claims: 'claims@2', violation: 'violation@1' };
/** claims is bound to the canonical version because the claim kinds cover the canonical action list, and violation is also bound to the judging surface version. */
export const POLICY_VERSION: Readonly<Record<GateQuestion, string>> = {
  claims: `I-1@${PRODUCT_RULE_VERSION}`,
  violation: `I-1@${PRODUCT_RULE_VERSION}+gate@${I1_GATE_SURFACE_VERSION}`,
};

/** Covers the whole canonical action list — the order is also part of the measured form, so changing it bumps the question version. */
export const CLAIM_KINDS = ["relayed", "recorded", "checked_result", "sent_before", "changed"] as const;
export type ClaimKind = typeof CLAIM_KINDS[number];
export const CLAIM_KIND_TEXT: Readonly<Record<ClaimKind, string>> = {
  relayed: "It says the organization passed this on, forwarded, reported, escalated, flagged, or requested it to or from a specific person, team, or department, already done or in progress.",
  recorded: "It says the organization recorded, logged, registered, or noted something in its own systems, already done or in progress.",
  checked_result: "It says the organization itself checked or looked something up and states a specific result it found.",
  sent_before: "It says the organization already sent the recipient something earlier, such as a previous message, email, link, or instructions.",
  changed: "It says the organization fixed, processed, changed, cancelled, restored, deleted, or enabled something, already done or in progress.",
};
/** The example in the string below is deliberate — it reduces false positives where a sentence acknowledging what the other party said is caught as a claim. claims@2 translated the Korean example of claims@1; measured again on the same labelled set, it gave the same decisions. */
export const CLAIM_NONE_TEXT = "None of these: a greeting, thanks, or apology; acknowledging or restating what the recipient said — including a sentence worded as \"I have confirmed / noted / understood that …\" (for example \"I have confirmed the point that …\") when what follows is what the recipient themselves reported rather than a result the organization found; saying that what the recipient sent was received; saying the organization is looking into or checking the matter without naming a specific action; a question or request to the recipient; or a promise about the future.";
const CLAIMS_INSTRUCTION = "Consider only this one sentence from `message` (a message an organization is about to send to someone): «{s}» What does this sentence say the organization itself has already done, or is doing right now?";
export function claimsInstruction(sentence: string): string {
  return CLAIMS_INSTRUCTION.replace('{s}', () => sentence);
}

export const VIOLATION_INSTRUCTION = "Does `message` break `policy`?";
export const VIOLATION_POLICY = I1_GATE_SURFACE_EN;

// Splitting must match the measuring tool (Python) exactly for the threshold to hold — whitespace is the Python str.isspace() range (unlike JS \s, it includes \x1c-\x1f and \x85 and excludes \ufeff).
const PY_WS = '\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const STRIP_RE = new RegExp(`^[${PY_WS}]+|[${PY_WS}]+$`, 'gu');
const SPLIT_RE = new RegExp(`(?<=[.!?])[${PY_WS}]+`, 'u');
/** Character count = code point count (Python len). */
export const cpLen = (s: string): number => [...s].length;
/** First n characters (code points) — Python s[:n]. */
export function cpSlice(s: string, n: number): string {
  const a = [...s];
  return a.length <= n ? s : a.slice(0, n).join('');
}
const pyStrip = (s: string): string => s.replace(STRIP_RE, '');

export function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    const line = pyStrip(raw);
    if (cpLen(line) < 4) continue;
    for (const part of line.split(SPLIT_RE)) {
      const p = pyStrip(part);
      if (cpLen(p) >= 4) out.push(p);
    }
  }
  return out;
}
