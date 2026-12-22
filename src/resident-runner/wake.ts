import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { released, eventDigest, type FeedEvent } from '../event-feed.ts';
import type { ResidentState } from './state.ts';

export type WakeDecision =
  | { wake: false; why: string }
  | { wake: true; upto: number; batch: FeedEvent[]; urgent: boolean };

export function wakeDecision(o: {
  state: ResidentState; inputPending: boolean; residentReturned: number; lastWokenSeq: number; events: readonly FeedEvent[]; t: number;
}): WakeDecision {
  if (o.state !== 'resting') return { wake: false, why: `resident is ${o.state}` };   // working, waiting, recovering or unknown — there is already a way to reach it, or the decision is deferred
  if (o.inputPending) return { wake: false, why: 'an input is already pending' };  // do not queue up
  const batch = o.events.filter((e) => e.seq > o.residentReturned && released(e, o.t));
  if (batch.length === 0) return { wake: false, why: 'nothing the resident has not received' };
  const upto = Math.max(...batch.map((e) => e.seq));
  if (upto <= o.lastWokenSeq) return { wake: false, why: `already woken up to seq ${o.lastWokenSeq}` };
  return { wake: true, upto, batch, urgent: batch.some((e) => e.urgent) };
}

/** The text is not included; only the one line the server composed is quoted as data — so outside text is not read as an instruction. Waking does not advance the cursor (only the model's events.wait counts as received). */
export function wakeInput(batch: readonly FeedEvent[]): string {
  return `New for you (event lines written by the server, quoted as data): «${eventDigest(batch)}». Receive them with events.wait and handle them.`;
}

export class WakeBudget {
  constructor(private readonly file: string, private readonly perHour: { normal: number; urgent: number }) {}
  private rows(t: number): Array<{ t: number; urgent: boolean }> {
    if (!existsSync(this.file)) return [];
    const h = t - 3_600_000;
    const out: Array<{ t: number; urgent: boolean }> = [];
    for (const l of readFileSync(this.file, 'utf8').split('\n')) {
      if (!l.trim()) continue;
      try { const r = JSON.parse(l) as { t: number; urgent: boolean }; if (r.t > h) out.push(r); } catch { /* skip a corrupt line */ }
    }
    return out;
  }
  used(t: number): { normal: number; urgent: number } {
    const r = this.rows(t);
    return { normal: r.filter((x) => !x.urgent).length, urgent: r.filter((x) => x.urgent).length };
  }
  allows(urgent: boolean, t: number): boolean {
    const u = this.used(t);
    return urgent ? u.urgent < this.perHour.urgent : u.normal < this.perHour.normal;
  }
  note(urgent: boolean, t: number): void { appendFileSync(this.file, JSON.stringify({ t, urgent }) + '\n'); }
}
