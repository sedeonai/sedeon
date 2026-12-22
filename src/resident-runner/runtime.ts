import type { RuntimeSignal } from './state.ts';

export type Guarantee = 'yes' | 'no' | 'best-effort';

export interface RuntimeGuarantees {
  liveInput: Guarantee;
  interrupt: Guarantee;
  resume: Guarantee;
  stateSignals: Guarantee;
  credentialRefresh: 'live' | 'restart' | 'no';
}

export interface RuntimeStartOptions {
  resident: string;
  /** persona and contract go in the system prompt layer — they must survive compression, and are not mixed with the product preamble. */
  persona: string;
  contract: string;
  mcp: { command: string[]; env: Record<string, string> };
  stateDir: string;
  model?: string;
  resumeId?: string | null;
  credential?: { value: string; kind: 'oauth' | 'api_key' } | null;
  /** Despite the name, a cap on steps within one turn (a runaway checkpoint). */
  maxTurns: number;
  hooks: { preCompact: string; afterCompact: string };
}

export interface RuntimeSession {
  readonly pid: number | undefined;
  /** send and interrupt return true only when the input was really delivered — a false success makes the runner believe it was delivered and not wake again for the same event. */
  send(text: string): boolean;
  interrupt(): boolean;
  end(): void;
  kill(): void;
}

export interface RuntimeHandlers {
  signal(s: RuntimeSignal): void;
  exit(code: number | null, signal: string | null): void;
  stderr?(text: string): void;
}

export interface RuntimeAdapter {
  readonly name: string;
  readonly guarantees: RuntimeGuarantees;
  start(o: RuntimeStartOptions, on: RuntimeHandlers): RuntimeSession;
}
