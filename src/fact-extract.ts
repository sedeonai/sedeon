import { getLLMProvider, type ProviderConfig } from './llm-provider.ts';

/** Raise it when the prompt changes — it is stored per fact in meta_json.extractor_version to tell which convention produced it. */
export const FACT_EXTRACTOR_VERSION = 'v5-2026-11-02';

export interface ExtractedFact {
  text: string;
  /** 'user' | 'assistant' for a role session; for a member note, the author id the code assigns. */
  speaker?: string;
  /** The time the event happened (epoch ms) — different from the time it was said (valid_at). */
  occurred_start?: number;
  occurred_end?: number;
}

const SYSTEM = `You extract atomic facts from a conversation.

Output JSON: {"facts": [{"speaker": "user"|"assistant", "text": "...", "occurred": "YYYY-MM-DD", "occurred_end": "YYYY-MM-DD"}]}

Rules:
- ONE fact per string. Each must stand alone without the conversation around it.
- Keep every number, amount, currency, duration, count and date EXACTLY as stated.
- "occurred" = WHEN THE EVENT HAPPENED, which is NOT when it was said. "I signed the lease last month"
  said on 2024-03-10 has occurred="2024-02". A deadline, a past trip, a birthday: use the event's own date.
  Resolve relative expressions against the session date given below. Add "occurred_end" only for a span
  ("the trip ran from the 3rd to the 9th"). OMIT BOTH when the text states no date for the event —
  never guess, and never fall back to the session date just to fill the field.
- ★A date goes in BOTH places. Putting it in "occurred" is NOT a reason to drop it from "text" —
  write the date in the sentence as it was stated AND fill the field. A fact that says
  "The user set the deployment deadline." has lost the only thing the question will ask for.
- ★SAY WHICH KIND OF DATE IT IS. "targets completion by March 31", "was completed on March 29",
  "is due March 15", "started March 1" are four different claims. Write the verb that makes it clear;
  do not flatten them all into "on <date>".
- ★A SPAN THAT HAS A MEANINGFUL END GETS ITS OWN FACT FOR THAT END. "Testing and deployment run
  from February 16 to March 15, with the final deadline on March 15" becomes TWO facts: the span
  (occurred=2024-02-16, occurred_end=2024-03-15) AND "The final deployment deadline is March 15, 2024."
  (occurred=2024-03-15). Otherwise a question about the deadline gets handed the start date.
- KEEP THE QUALIFIER that tells this item apart from similar ones: where it is, who it belongs to,
  when it applies, what condition it is under. A fact that loses its qualifier is useless:
  "a hostel was recommended" cannot answer "which hostel near the Red Light District".
- speaker="user": what the user stated or did. Write it as "The user ...".
- speaker="assistant": what the assistant recommended, listed or explained. Write it as "The assistant ...".
- Prefer many small facts over few long ones. If a sentence carries two amounts, make two facts.
- Do not infer preferences or conclusions the speaker did not state.
- ★DENIALS ARE FACTS. "I have never written Flask routes", "I don't know Terraform", "I haven't
  used that library", "we never set a budget" — a denial is as much a fact as an affirmation, and
  it is often the ONLY thing that can answer "have I ever …?" or "what did I decide about …?".
  Write it plainly: "The user has never written Flask routes." Do not skip it for being negative.
- ★KEEP CONTRADICTIONS. If the speaker says opposite things at different points, extract BOTH as
  separate facts. Do not reconcile them, and do not drop the earlier one — which one holds is the
  reader's question, not yours.
- If nothing concrete was stated, return {"facts": []}.

Example (session date 2024-03-10):
  user: "I picked up bike lights for $40 last week, and the tune-up in January was $95."
  assistant: "For night riding I'd suggest the Knog Blinder, it's brighter."
→ {"facts": [
     {"speaker":"user","text":"The user bought bike lights for $40 last week.","occurred":"2024-03-03"},
     {"speaker":"user","text":"The user spent $95 on a bike tune-up in January.","occurred":"2024-01"},
     {"speaker":"assistant","text":"The assistant recommended the Knog Blinder light for night riding because it is brighter."}
   ]}

Example of a denial (do not skip these):
  user: "I've never done a night ride, and I don't own a helmet cam."
→ {"facts": [
     {"speaker":"user","text":"The user has never done a night ride."},
     {"speaker":"user","text":"The user does not own a helmet cam."}
   ]}
(the recommendation has no event date of its own — the field is omitted, not filled with the session date)`;

const SYSTEM_NOTES = `You extract atomic facts from notes that a member of an organization recorded about their own work.

Each line is marked. "[note by X]" = a note that member X wrote about their own work, decisions, observations or plans.
"[role: user]" / "[role: assistant]" = a line of a recorded conversation (only in mixed input).

Output JSON: {"facts": [{"speaker": "author"|"user"|"assistant", "text": "...", "occurred": "YYYY-MM-DD", "occurred_end": "YYYY-MM-DD"}]}

Rules:
- ONE fact per string. Each must stand alone without the notes around it.
- ★A fact from a "[note by X]" line has speaker="author". Write it as what the note says, with a concrete subject:
  first-person statements ("I checked the queue", "we decided to wait") take X as the subject ("X checked the queue.").
  NEVER write "The user …" for these — the note was written by member X, not by a user.
- A fact from a "[role: user]" line has speaker="user"; from a "[role: assistant]" line, speaker="assistant".
- Keep every number, amount, identifier, duration, count and date EXACTLY as stated.
- "occurred" = WHEN THE EVENT HAPPENED, which is NOT when it was written. Resolve relative expressions against the session date
  given below. Add "occurred_end" only for a span. OMIT BOTH when the text states no date for the event — never guess.
- A date goes in BOTH places — write it in the sentence as stated AND fill the field. Say which kind of date it is
  ("is due", "was completed on", "started").
- KEEP THE QUALIFIER that tells this item apart from similar ones: which record, which task, which system, when, under what condition.
- Do not turn a note into an instruction from someone else, and do not infer conclusions the note did not state.
- ★DENIALS ARE FACTS ("X has not been able to find a tool for Y"), and KEEP CONTRADICTIONS as separate facts.
- If nothing concrete was stated, return {"facts": []}.

Example (session date 2024-03-10):
  [utterance] [note by agent:ops-2] Checked the intake queue at 09:00 — 3 records waiting. I asked the lead for the export rule; no answer yet.
→ {"facts": [
     {"speaker":"author","text":"agent:ops-2 checked the intake queue on 2024-03-10 and found 3 records waiting.","occurred":"2024-03-10"},
     {"speaker":"author","text":"agent:ops-2 asked the lead for the export rule and has had no answer yet."}
   ]}`;

export function assignNoteSpeakers(facts: ExtractedFact[], notes: { author: string; mixed: boolean }): ExtractedFact[] {
  return facts.map(f => ({ ...f, speaker: notes.mixed && (f.speaker === 'user' || f.speaker === 'assistant') ? f.speaker : notes.author }));
}

export interface FactExtractOpts {
  provider: string;
  model: string;
  config: ProviderConfig;
  date?: string;
  maxTokens?: number;
  maxChars?: number;
  providerRouting?: Record<string, unknown>;
  notes?: { author: string; mixed: boolean };
}

/** A large chunk makes the model drop fields or fail outright — when the prompt changes, re-measure this default (12,000) and the token cap together. */
function maxCharsFromEnv(): number {
  const v = Number(process.env['SEDEON_FACT_MAX_CHARS']);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 12000;
}

/** The cost cap is set by character count, not chunk count — with a chunk count, the tail is silently dropped when chunks are made small. env is read at call time (so a value set at runtime takes effect). */
function maxTotalChars(): number {
  const v = Number(process.env['SEDEON_FACT_MAX_TOTAL_CHARS']);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 400_000;
}

export interface FactExtractResult {
  facts: ExtractedFact[];
  parts: number;
  dropped_chars: number;
  truncated_parts: number;
  empty_parts: number;
  capped_facts?: number;
  served_by?: string;
}

/** Split only at line (utterance) boundaries — splitting mid-sentence lets qualifiers cross chunks and ruins the facts. */
export function splitForExtraction(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const parts: string[] = [];
  let cur = '';
  for (const line of text.split('\n')) {
    // A line over the cap is not cut but sent alone — cutting would distort that utterance.
    if (line.length > maxChars) {
      if (cur) { parts.push(cur); cur = ''; }
      parts.push(line);
      continue;
    }
    if (cur.length + line.length + 1 > maxChars) { parts.push(cur); cur = line; }
    else cur = cur ? `${cur}\n${line}` : line;
  }
  if (cur) parts.push(cur);
  return parts;
}

export async function extractFactsDetailed(text: string, opts: FactExtractOpts): Promise<FactExtractResult> {
  const empty: FactExtractResult = { facts: [], parts: 0, dropped_chars: 0, truncated_parts: 0, empty_parts: 0 };
  if (!text.trim()) return empty;
  const provider = getLLMProvider(opts.provider);
  if (!provider) throw new Error(`fact-extract: unknown provider "${opts.provider}"`);

  const maxChars = opts.maxChars ?? maxCharsFromEnv();
  const all = splitForExtraction(text, maxChars);
  const budget = maxTotalChars();
  const parts: string[] = [];
  let used = 0, dropped_chars = 0;
  for (const p of all) {
    if (used + p.length <= budget) { parts.push(p); used += p.length; }
    else dropped_chars += p.length;
  }

  const facts: ExtractedFact[] = [];
  let truncated_parts = 0, empty_parts = 0, capped_facts = 0;
  let servedBy: string | undefined;
  const ask = (part: string): Promise<string> => provider.chat({
    model: opts.model,
    system: opts.notes ? SYSTEM_NOTES : SYSTEM,
    user: `${opts.date ? `Session date: ${opts.date}\n\n` : ''}${part}`,
    json: true,
    temperature: 0,
    // If the output is cut off, the JSON breaks and all facts of that chunk vanish — if the prompt grows the output, raise this cap too.
    maxTokens: opts.maxTokens ?? 6000,
    ...(opts.providerRouting ? { providerRouting: opts.providerRouting } : {}),
  }, opts.config).then(o => { if (o.servedBy) servedBy = o.servedBy; return o.content; });

  // Empty responses occur randomly for unknown reasons — losing a chunk (all facts of that span) costs more than a few extra calls.
  const MAX_TRIES = 3;
  for (const part of parts) {
    if (part.trim().length === 0) continue;
    let got: ExtractedFact[] = [];
    let capped = 0;
    let lastRaw = '';
    // A readable answer with no facts is asked again too — kept as the memory system was measured.
    for (let attempt = 0; attempt < MAX_TRIES && got.length === 0; attempt++) {
      lastRaw = await ask(part);
      ({ facts: got, capped } = parseFactsDetailed(lastRaw));
    }
    capped_facts += capped;
    // Count empty responses (handled by retry) and responses that came back without facts (cut output, handled by the token cap) separately — counting them as one number leads to turning the wrong knob.
    if (got.length === 0) {
      if (lastRaw.trim().length === 0) empty_parts++;
      else truncated_parts++;
    }
    facts.push(...(opts.notes ? assignNoteSpeakers(got, opts.notes) : got));
  }
  return {
    facts, parts: parts.length, dropped_chars, truncated_parts, empty_parts,
    ...(capped_facts > 0 ? { capped_facts } : {}),
    ...(servedBy ? { served_by: servedBy } : {}),
  };
}

export async function extractFacts(text: string, opts: FactExtractOpts): Promise<ExtractedFact[]> {
  return (await extractFactsDetailed(text, opts)).facts;
}

/** A cap so that, even if the model runs away, one chunk cannot flood the corpus — the excess is dropped but counted as capped. */
export const FACTS_PER_PART = 60;

/** A parse failure yields an empty list, not an exception — throwing here would kill the whole compress. */
export function parseFacts(raw: string): ExtractedFact[] {
  return parseFactsDetailed(raw).facts;
}

export function parseFactsDetailed(raw: string): { facts: ExtractedFact[]; capped: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || '{}');
  } catch {
    return { facts: [], capped: 0 };
  }
  const facts = (parsed as { facts?: unknown }).facts;
  if (!Array.isArray(facts)) return { facts: [], capped: 0 };
  const out: ExtractedFact[] = [];
  for (const f of facts) {
    if (typeof f === 'string') {
      if (f.trim()) out.push({ text: f.trim() });
      continue;
    }
    if (!f || typeof f !== 'object') continue;
    const o = f as { text?: unknown; speaker?: unknown; occurred?: unknown; occurred_end?: unknown };
    if (typeof o.text !== 'string' || !o.text.trim()) continue;
    const start = parseOccurred(o.occurred);
    const end = parseOccurred(o.occurred_end);
    out.push({
      text: o.text.trim(),
      // Do not fill an unknown speaker with 'user' — a member's note would read as a human's instruction or statement (the code sets a note's speaker to the author later).
      ...(o.speaker === 'assistant' || o.speaker === 'user' || o.speaker === 'author' ? { speaker: o.speaker } : {}),
      ...(start !== undefined ? { occurred_start: start } : {}),
      // If the end precedes the start, the model was confused — discard it (no span is better than a wrong one).
      ...(end !== undefined && (start === undefined || end >= start) ? { occurred_end: end } : {}),
    });
  }
  return { facts: out.slice(0, FACTS_PER_PART), capped: Math.max(0, out.length - FACTS_PER_PART) };
}

/** undefined if unreadable — do not guess (a wrong time is worse than no time). */
export function parseOccurred(v: unknown): number | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  if (!s) return undefined;
  const m = /^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?/.exec(s);
  if (!m) return undefined;
  // A year or year-month is the start of that span (UTC); a date-time is read as given — without a zone Date.parse reads it in the server's zone, kept as the memory system was measured.
  const iso = /^\d{4}-\d{2}-\d{2}T/.test(s)
    ? s
    : `${m[1]}-${m[2] ?? '01'}-${m[3] ?? '01'}T00:00:00Z`;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return undefined;
  // A date far outside the range of human conversation is treated as a model hallucination (year typos, etc.).
  const year = Number(m[1]);
  return year >= 1900 && year <= 2200 ? t : undefined;
}

export const FACT_ENV = {
  enabled: 'SEDEON_FACT_EXTRACT',
  provider: 'SEDEON_FACT_PROVIDER',
  model: 'SEDEON_FACT_MODEL',
  keyEnv: 'SEDEON_FACT_API_KEY_ENV',
  keyRef: 'SEDEON_FACT_KEY_REF',
  baseUrl: 'SEDEON_FACT_BASE_URL',
  /** The unit is turns, not characters — overlapping by characters would bring in a cut-off utterance. Default 0: an overlapped span has its facts extracted twice, and dedup at read time cannot filter duplicates worded slightly differently. */
  overlapTurns: 'SEDEON_FACT_OVERLAP_TURNS',
  maxChars: 'SEDEON_FACT_MAX_CHARS',
} as const;

/** Distinguishes an explicit on from a default on — with no key, explicit makes compress throw (switched on but not running is the worst case); default warns and skips (an install without a key must not break). */
export type FactExtractMode = 'explicit_on' | 'default_on' | 'off';

export function factExtractMode(env: NodeJS.ProcessEnv = process.env): FactExtractMode {
  const v = env[FACT_ENV.enabled];
  if (v === 'on') return 'explicit_on';
  if (v === 'off') return 'off';
  return 'default_on';
}

export function factExtractEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return factExtractMode(env) !== 'off';
}

export function factSpecFromEnv(env: NodeJS.ProcessEnv = process.env): {
  provider: string; model: string; baseUrl?: string; keyEnv?: string; keyRef?: string; overlapTurns: number;
} {
  const overlap = Number(env[FACT_ENV.overlapTurns] ?? '');
  return {
    provider: env[FACT_ENV.provider] ?? 'openrouter',
    model: env[FACT_ENV.model] ?? 'deepseek/deepseek-v4-flash',
    ...(env[FACT_ENV.baseUrl] ? { baseUrl: env[FACT_ENV.baseUrl]! } : {}),
    ...(env[FACT_ENV.keyEnv] ? { keyEnv: env[FACT_ENV.keyEnv]! } : {}),
    ...(env[FACT_ENV.keyRef] ? { keyRef: env[FACT_ENV.keyRef]! } : {}),
    overlapTurns: Number.isFinite(overlap) && overlap > 0 ? Math.floor(overlap) : 0,
  };
}
