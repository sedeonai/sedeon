// A reason is required to reject (the server enforces it too) — the submitter reads that sentence, fixes the work and submits again.
import { useState } from 'react';
import { Typography, Button, Tag, Space, Empty, Input, Tooltip, App as AntApp } from 'antd';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, capOf, type Me } from './auth';
import { uiTokens } from './theme';
import { WindowNote, type ListWindow } from './listWindow';

interface PriorDecision { decision: 'accepted' | 'rework'; actor: string; note: string | null; created_at: number; quotes?: string[]; keep?: string }
export interface AwaitingTask {
  id: string; kind: string; ref: string; label: string | null; context: string | null;
  domain: string | null; lane: string | null; mode: string | null;
  producer: string | null; claimed_by: string | null; submitted_by: string | null;
  submitted_at: number | null; created_at: number;
  objective_id: string | null; objective_ref: string | null; objective_title: string | null;
  output: string | null; observations: number; observation_excerpts: string[];
  self_submitted: boolean | null; reject_count: number;
  prior: PriorDecision[];
  observations_total?: number; observation_excerpts_shown?: number; observation_excerpts_omitted?: number;
  observation_note?: string | null;
  output_source?: 'deliverable' | 'audit_copy' | null; output_truncated?: boolean;
}
interface AwaitingPage { rows: AwaitingTask[]; window?: ListWindow; note?: string }

const card: React.CSSProperties = { background: uiTokens.surface1, border: `1px solid ${uiTokens.hairline}`, borderRadius: 8, padding: 16 };
const mono: React.CSSProperties = { fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12, color: uiTokens.inkSubtle };
const sectionTitle: React.CSSProperties = { fontSize: 12, fontWeight: 700, letterSpacing: '0.04em', color: uiTokens.inkSubtle, textTransform: 'uppercase' };

function waited(since: number | null): { text: string; hours: number } {
  if (since == null) return { text: '—', hours: 0 };
  const ms = Math.max(0, Date.now() - since);
  const h = ms / 3_600_000;
  if (h < 1) return { text: `waiting ${Math.round(ms / 60_000)}m`, hours: h };
  if (h < 48) return { text: `waiting ${Math.floor(h)}h`, hours: h };
  return { text: `waiting ${Math.floor(h / 24)}d`, hours: h };
}

function Deliverable({ t }: { t: AwaitingTask }) {
  if (t.output) {
    return (
      <div style={{ marginTop: 8, padding: 10, borderRadius: 6, background: uiTokens.surface2, border: `1px solid ${uiTokens.hairline}` }}>
        <div style={{ ...sectionTitle, fontSize: 10, marginBottom: 4 }}>Output</div>
        {t.output_truncated && (
          <Tooltip title="Submitted before full outputs were stored — only a 500-character audit copy exists; the cut is marked at the end.">
            <Tag color={uiTokens.warning} style={{ borderColor: 'transparent', marginBottom: 6 }}>Audit copy — cut at 500 chars</Tag>
          </Tooltip>
        )}
        <div style={{ fontSize: 13, color: uiTokens.ink, whiteSpace: 'pre-wrap' }}>{t.output}</div>
      </div>
    );
  }
  // The observation count is the last submission's (observations_total) — observations counts audit rows, so after a resubmission it no longer matches the excerpt.
  const obsTotal = t.observations_total ?? t.observations;
  if (obsTotal > 0) {
    return (
      <div style={{ marginTop: 8, padding: 10, borderRadius: 6, background: uiTokens.surface2, border: `1px solid ${uiTokens.hairline}` }}>
        <div style={{ ...sectionTitle, fontSize: 10, marginBottom: 4 }}>Observations ({obsTotal})</div>
        {t.observation_excerpts.map((o, i) => (
          <div key={i} style={{ fontSize: 13, color: uiTokens.ink, marginBottom: 4 }}>· {o}</div>
        ))}
        {t.observation_note !== undefined
          ? (t.observation_note && <div style={{ ...mono, color: (t.observation_excerpts_omitted ?? 0) > 0 ? uiTokens.warning : uiTokens.inkSubtle }}>{t.observation_note}</div>)
          : t.observations > t.observation_excerpts.length && (
            <div style={mono}>… and {t.observations - t.observation_excerpts.length} more</div>
          )}
      </div>
    );
  }
  // An empty submission is stated, not hidden — it can be grounds for rejection.
  return (
    <div style={{ marginTop: 8, fontSize: 13, color: uiTokens.warning }}>
      No recorded output — it was submitted with neither output nor observations.
    </div>
  );
}

function TaskCard({ t, canAccept, onAccept, onRework, busy }: {
  t: AwaitingTask; canAccept: boolean;
  onAccept: (note: string) => void; onRework: (note: string) => void; busy: boolean;
}) {
  const [mode, setMode] = useState<null | 'accept' | 'rework'>(null);
  const [note, setNote] = useState('');
  const w = waited(t.submitted_at);
  const reworked = t.prior.filter(p => p.decision === 'rework');
  const lastRework = reworked[reworked.length - 1];
  const close = () => { setMode(null); setNote(''); };

  return (
    <div style={card}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <Space size={4} wrap style={{ marginBottom: 6 }}>
            {t.objective_ref
              ? <Tooltip title={t.objective_title ?? undefined}><Tag color={uiTokens.primary} style={{ borderColor: 'transparent' }}>{t.objective_ref}</Tag></Tooltip>
              : <Tag>No objective</Tag>}
            <Tag>{t.kind}</Tag>
            {t.lane && <Tag>{t.lane}</Tag>}
            <Tag color={w.hours >= 24 ? uiTokens.warning : undefined} style={w.hours >= 24 ? { borderColor: 'transparent' } : undefined}>{w.text}</Tag>
            {reworked.length > 0 && <Tag color={uiTokens.warning} style={{ borderColor: 'transparent' }}>submission #{reworked.length + 1}</Tag>}
            {t.reject_count > 0 && <Tag>returned mid-task {t.reject_count}×</Tag>}
          </Space>
          <div style={{ fontSize: 14, color: uiTokens.ink, fontWeight: 600 }}>{t.label ?? t.ref}</div>
          {t.context && <div style={{ fontSize: 13, color: uiTokens.inkMuted, marginTop: 4, whiteSpace: 'pre-wrap' }}>{t.context}</div>}

          <div style={{ ...mono, marginTop: 6 }}>
            {t.ref} · submitted by {t.submitted_by ?? '—'}
            {t.self_submitted === false && t.claimed_by && <span style={{ color: uiTokens.warning }}> (claimed by {t.claimed_by})</span>}
            {t.self_submitted === null && <span style={{ color: uiTokens.warning }}> (submitted without a claim — no record of the work)</span>}
            {t.producer && ` · requested by ${t.producer}`}
          </div>

          <Deliverable t={t} />

          {lastRework && (
            <div style={{ marginTop: 8, padding: 10, borderRadius: 6, border: `1px solid ${uiTokens.hairline}`, background: 'rgba(245,158,11,0.06)' }}>
              <div style={{ ...sectionTitle, fontSize: 10, marginBottom: 4, color: uiTokens.warning }}>Last sent back by {lastRework.actor}</div>
              <div style={{ fontSize: 13, color: uiTokens.inkMuted }}>{lastRework.note ?? '—'}</div>
              {(lastRework.quotes ?? []).length > 0 && (
                <div style={{ marginTop: 6 }}>
                  <div style={{ ...mono, marginBottom: 2 }}>Flagged passages (verbatim):</div>
                  {lastRework.quotes!.map((q, i) => (
                    <div key={i} style={{ ...mono, color: uiTokens.ink, whiteSpace: 'pre-wrap', borderLeft: `2px solid ${uiTokens.warning}`, paddingLeft: 8, marginTop: 2 }}>{q}</div>
                  ))}
                </div>
              )}
              {lastRework.keep && <div style={{ ...mono, marginTop: 6, whiteSpace: 'pre-wrap' }}>{`Keep: ${lastRework.keep}`}</div>}
            </div>
          )}
        </div>

        {canAccept && mode === null && (
          <Space size={6}>
            <Button size="small" type="primary" loading={busy} onClick={() => setMode('accept')}>Accept → done</Button>
            <Button size="small" danger loading={busy} onClick={() => setMode('rework')}>Send back</Button>
          </Space>
        )}
      </div>

      {mode !== null && (
        <div style={{ marginTop: 10 }}>
          <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginBottom: 4 }}>
            {mode === 'rework'
              ? 'Reason for rework — the submitter reads this, fixes the work and submits again. Say what has to change (required).'
              : 'Acceptance note — what you checked before accepting (optional). It stays in the decision record.'}
          </div>
          <Input.TextArea rows={3} value={note} autoFocus onChange={e => setNote(e.target.value)}
            placeholder={mode === 'rework' ? 'e.g. No source links — attach the records this is based on and submit again.' : 'e.g. Checked the 3 observations; sources are cited.'} />
          <Space size={6} style={{ marginTop: 6 }}>
            {mode === 'rework'
              ? <Button size="small" danger type="primary" loading={busy} disabled={!note.trim()}
                  onClick={() => { onRework(note.trim()); close(); }}>Send back for rework</Button>
              : <Button size="small" type="primary" loading={busy}
                  onClick={() => { onAccept(note.trim()); close(); }}>Accept → done</Button>}
            <Button size="small" onClick={close}>Cancel</Button>
          </Space>
        </div>
      )}
    </div>
  );
}

export function AcceptancePage({ me }: { me: Me }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const canAccept = capOf(me, 'task:complete');

  // The header count comes from window.total (a COUNT with the same condition) — counting by length stops at 100.
  const { data, isLoading } = useQuery<AwaitingPage>({
    queryKey: ['tasks-awaiting-acceptance'], queryFn: () => apiJson('/api/tasks/awaiting-acceptance'),
  });
  const rows = data?.rows ?? [];
  const total = data?.window?.total ?? rows.length;

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['tasks-awaiting-acceptance'] });
    qc.invalidateQueries({ queryKey: ['tasks'] });
  };
  const decide = useMutation({
    mutationFn: (v: { id: string; decision: 'accepted' | 'rework'; note: string }) =>
      apiJson(`/api/tasks/${encodeURIComponent(v.id)}/accept`, { method: 'POST', body: { decision: v.decision, ...(v.note ? { note: v.note } : {}) } }),
    onSuccess: (_r, v) => { message.success(v.decision === 'accepted' ? 'Accepted — done' : 'Sent back — returned to the submitter'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });

  return (
    <div style={{ height: '100%', overflow: 'auto', background: uiTokens.canvas }}>
      <div style={{ maxWidth: 880, margin: '0 auto', padding: '28px 32px 64px' }}>
        <Typography.Title level={3} style={{ color: uiTokens.ink, marginBottom: 4 }}>Acceptance</Typography.Title>
        <Typography.Paragraph style={{ color: uiTokens.inkSubtle, marginBottom: 24 }}>
          Submitted work waits here for acceptance. <b>Submitting is the worker's event; completion is the acceptor's event</b> —
          residents can only take a task as far as <code>submitted</code>; <code>done</code> happens only here.
          Nothing is promoted automatically: until someone decides, it does not finish, and the waiting time builds up on the card.
          {!canAccept && ' (deciding needs the task:complete permission — read-only for now)'}
        </Typography.Paragraph>

        <div style={{ ...sectionTitle, marginBottom: data?.window?.more ? 4 : 12 }}>Awaiting acceptance ({total})</div>
        {data?.window?.more && (
          <div style={{ marginBottom: 12 }}>
            {data.note
              ? <Typography.Text style={{ fontSize: 12, color: uiTokens.warning }}>{data.note}</Typography.Text>
              : <WindowNote window={data.window} noun="submitted tasks awaiting acceptance" />}
          </div>
        )}
        {isLoading ? null : rows.length === 0 ? (
          <Empty description="Nothing is waiting for acceptance" image={Empty.PRESENTED_IMAGE_SIMPLE} />
        ) : (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            {rows.map(t => (
              <TaskCard
                key={t.id} t={t} canAccept={canAccept}
                busy={decide.isPending && decide.variables?.id === t.id}
                onAccept={note => decide.mutate({ id: t.id, decision: 'accepted', note })}
                onRework={note => decide.mutate({ id: t.id, decision: 'rework', note })}
              />
            ))}
          </Space>
        )}
      </div>
    </div>
  );
}
