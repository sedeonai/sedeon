// State is set by runtime signals only — resting only by the end-of-turn signal, waiting only by a wait-tool call, so no wake happens from an unknown state.

export type ResidentState = 'starting' | 'active' | 'tool_busy' | 'waiting' | 'resting' | 'recovering' | 'unavailable';
export type TurnOutcome = 'success' | 'max_turns' | 'interrupted' | 'error' | 'limit';
export type LimitKind = 'session' | 'weekly' | 'other';
/** Why the model provider refused a turn. The runtime adapter sorts its own error codes into cause; the runner acts on cause alone.
 *  credential and billing do not go away by themselves — the same credential keeps being refused until the operator acts. */
export interface ProviderError { cause: 'credential' | 'billing' | 'other'; code: string | null; status: number | null }

export type RuntimeSignal =
  | { type: 'session'; id: string }
  /** The same id means pieces of the same response, so the breaker counts it once. */
  | { type: 'model_call'; id: string | null }
  | { type: 'tool_start'; id: string; name: string; wait: boolean }
  | { type: 'tool_end'; id: string }
  | { type: 'generating' }
  | { type: 'turn_end'; outcome: TurnOutcome; limit?: LimitKind; text?: string; error?: ProviderError }
  | { type: 'compacting' }
  | { type: 'compacted'; ok: boolean }
  /** Usage of the whole account, not of one resident — present only when the runtime reports it. */
  | { type: 'usage'; fiveHour?: number; sevenDay?: number };

export interface Transition { t: number; from: ResidentState; to: ResidentState; why: string }

export class ResidentTracker {
  state: ResidentState = 'starting';
  lastResultAt: number | null = null;
  lastInputAt: number | null = null;
  lastSignalAt: number;
  lastOutcome: TurnOutcome | null = null;
  sessionStartedAt: number;
  turns = 0;
  compactions = 0;
  private calls: number[] = [];
  private lastMsgId: string | null = null;
  private pending = new Map<string, boolean>();      // tool call id → is it a wait tool
  private beforeRecovering: ResidentState = 'active';
  readonly transitions: Transition[] = [];

  constructor(t: number) { this.sessionStartedAt = t; this.lastSignalAt = t; }

  private go(to: ResidentState, t: number, why: string): void {
    if (to === this.state) return;
    this.transitions.push({ t, from: this.state, to, why });
    this.state = to;
  }

  inputSent(t: number): void { this.lastInputAt = t; this.go('active', t, 'input'); }
  inputPending(): boolean { return this.lastInputAt !== null && (this.lastResultAt === null || this.lastInputAt > this.lastResultAt); }
  down(t: number, why: string): void { this.pending.clear(); this.go('unavailable', t, why); }
  restarted(t: number): void { this.sessionStartedAt = t; this.pending.clear(); this.lastSignalAt = t; this.go('starting', t, 'session start'); }

  feed(s: RuntimeSignal, t: number): void {
    this.lastSignalAt = t;
    switch (s.type) {
      case 'session': return;
      case 'usage': return;
      case 'model_call':
        if (s.id === null || s.id !== this.lastMsgId) { this.calls.push(t); this.lastMsgId = s.id; }
        return;
      case 'compacting':
        if (this.state !== 'recovering') this.beforeRecovering = this.state;
        this.go('recovering', t, 'compacting');
        return;
      case 'compacted':
        if (this.state === 'recovering') { if (s.ok) this.compactions += 1; this.go(this.beforeRecovering, t, 'compaction done'); }
        return;
      case 'tool_start':
        this.pending.set(s.id, s.wait);
        this.settle(t, 'tool call');
        return;
      case 'tool_end':
        this.pending.delete(s.id);
        if (this.pending.size === 0) this.go('active', t, 'tool returned'); else this.settle(t, 'tool returned');
        return;
      case 'generating':
        if (this.pending.size === 0) this.go('active', t, 'generating');
        return;
      case 'turn_end':
        this.pending.clear(); this.turns += 1; this.lastResultAt = t; this.lastOutcome = s.outcome;
        this.go('resting', t, `turn ended (${s.outcome})`);
        return;
    }
  }

  private settle(t: number, why: string): void {
    const waits = [...this.pending.values()];
    this.go(waits.length > 0 && waits.every(Boolean) ? 'waiting' : 'tool_busy', t, why);
  }

  callsInLastHour(t: number): number {
    const h = t - 3_600_000;
    while (this.calls.length && this.calls[0]! < h) this.calls.shift();
    return this.calls.length;
  }
}
