// Invariant: Cost is a per-currency Vector and is never summed into one (a single score invites Goodhart).

import { uiTokens } from './theme';

export type Vec = Record<string, number>;

/** Judge magnitude by absolute value — so a negative number does not leak into exponent notation. */
export const fmtNum = (n: number): string => {
  if (n === 0) return '0';
  const abs = Math.abs(n);
  if (abs >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (abs >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (abs >= 0.001) return n.toLocaleString('en-US', { maximumFractionDigits: 4 });
  return Number(n.toPrecision(2)).toExponential(1);
};

export const fmtDuration = (ms: number | null): string => {
  if (ms == null) return '—';
  const s = ms / 1000;
  if (s < 60) return `${Math.round(s)}s`;
  const m = s / 60;
  if (m < 60) return `${Math.round(m)}m`;
  const h = m / 60;
  if (h < 24) return `${h.toFixed(1)}h`;
  return `${(h / 24).toFixed(1)}d`;
};

export const sectionLabel: React.CSSProperties = {
  fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.4,
  color: uiTokens.inkTertiary, marginBottom: 8,
};
const chip: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'baseline', gap: 6, padding: '3px 9px',
  background: uiTokens.surface2, border: `1px solid ${uiTokens.hairline}`,
  borderRadius: 6, fontSize: 12,
};
const cur: React.CSSProperties = { color: uiTokens.inkTertiary, fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 11 };

/** A per-currency Vector as a row of chips — never summed. */
export function VectorRow({ vec, unit, suffix }: { vec: Vec; unit?: (c: string) => string; suffix?: string }) {
  const entries = Object.entries(vec);
  if (entries.length === 0) return <span style={{ color: uiTokens.inkTertiary, fontSize: 12 }}>—</span>;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
      {entries.map(([c, v]) => (
        <span key={c} style={chip}>
          <b style={{ color: uiTokens.ink }}>{fmtNum(v)}{unit ? <span style={{ fontWeight: 400, color: uiTokens.inkSubtle }}> {unit(c)}</span> : null}</b>
          <span style={cur}>{c}</span>
          {suffix ? <span style={{ fontSize: 11, color: uiTokens.inkSubtle }}>{suffix}</span> : null}
        </span>
      ))}
    </div>
  );
}

export function RateBar({ rate, color, right }: { rate: number | null; color?: string; right?: React.ReactNode }) {
  if (rate == null) {
    return <span style={{ fontSize: 12, color: uiTokens.inkTertiary }}>Not measurable — no cases</span>;
  }
  const pct = Math.round(Math.max(0, Math.min(1, rate)) * 100);
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
      <div style={{ flex: 1, height: 8, background: uiTokens.surface2, borderRadius: 4, overflow: 'hidden' }}>
        <div style={{ width: `${pct}%`, height: '100%', background: color ?? uiTokens.success, borderRadius: 4 }} />
      </div>
      <span style={{ fontSize: 13, fontWeight: 600, color: uiTokens.ink, minWidth: 44, textAlign: 'right' }}>{pct}%</span>
      {right}
    </div>
  );
}

export function Stat({ label, value, hint, accent }: { label: string; value: React.ReactNode; hint?: string; accent?: string }) {
  return (
    <div style={{ minWidth: 84 }}>
      <div style={{ fontSize: 11, color: uiTokens.inkTertiary, marginBottom: 2 }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 600, color: accent ?? uiTokens.ink, lineHeight: 1.1 }}>{value}</div>
      {hint && <div style={{ fontSize: 10, color: uiTokens.inkTertiary, marginTop: 2 }}>{hint}</div>}
    </div>
  );
}
