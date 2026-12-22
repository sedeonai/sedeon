// The server picks the buttons (viewer.actions · my_actions on a row) — it is the same check function as enforcement, so the screen keeps no rules of its own.
import { useEffect, useState } from 'react';
import { Typography, Button, Tag, Space, Empty, Input, Modal, Spin, Segmented, Tooltip, Descriptions, Select, App as AntApp } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import { useQuery, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, type Me } from './auth';
import { uiTokens } from './theme';
import { localTime } from './util';
import { WindowNote, LoadMoreButton, loadedWindow, lastPageMore, uniqueById, windowLine, type ListWindow } from './listWindow';

type UrgentState = 'reported' | 'unassigned' | 'acknowledged' | 'declined' | 'acted' | 'mitigated'
  | 'resolved' | 'downgraded' | 'withdrawn' | 'unacknowledged' | 'unresolved';
type UrgentAction = 'take' | 'act' | 'mitigate' | 'resolve' | 'decline' | 'downgrade' | 'withdraw' | 'disclose';
type CordAction = 'confirm' | 'extend' | 'release' | 'withdraw';

interface UrgentReport {
  id: string; reason: string; reporters: string[]; suspects: string[];
  refs: Array<{ kind: string; id: string; added_by: string; added_at: number }>;
  owners: string[]; state: UrgentState; acked_by: string | null; acked_at: number | null;
  recipients: string[]; withheld: string[]; notified: string[];
  disclosed_at: number | null; disclosed_by: string | null;
  created_at: number; updated_at: number; closed_at: number | null; close_note: string | null;
  control: { kind: string; occurrences: number; first_seen_at: number; last_seen_at: number } | null;
  ladder: { kind: 'ack' | 'act' | null; level: number; next_at: number | null; end_at: number | null; escalated_to: string[] };
}
interface StopCord {
  id: string; report_id: string; pulled_by: string; target_kind: string; target_id: string;
  link: { ref: string; relation: string }; impact: { agents: string[]; tasks: string[] };
  state: 'active' | 'released'; release_kind: string | null; hold_until: number; max_until: number;
  confirmed_by: string | null; confirmed_at: number | null; extended: number; created_at: number;
  released_at: number | null; released_by: string | null; release_note: string | null;
  ladder: { level: number; next_at: number | null; escalated_to: string[] };
  my_actions: CordAction[];
  extension_requests?: Array<{ ts: number; actor: string; live: boolean }>;
}
interface CordTarget { kind: string; id: string; ref: string; relation: string }
interface HistoryEntry { ts: number; actor: string; action: string; note: string | null; from: string | null; to: string | null }
interface Detail {
  report: UrgentReport;
  viewer: { actions: UrgentAction[]; attach: boolean; human_owner: boolean };
  history: HistoryEntry[];
  cords: { rows: StopCord[]; targets: CordTarget[]; window?: ListWindow };
}
interface UrgentListPage { rows: UrgentReport[]; window?: ListWindow; next_cursor?: string | null }
interface DeclarerStats { agent_id: string; reported: number; merged_into: number; taken: number; acted: number; downgraded: number; withdrawn: number }
interface PullerStats { agent_id: string; pulled: number; expired: number; unreviewed: number; withdrawn: number; released_early: number }

const STATE_COLOR: Record<UrgentState, string> = {
  reported: 'red', unassigned: 'volcano', acknowledged: 'blue', declined: 'orange', acted: 'cyan', mitigated: 'geekblue',
  resolved: 'green', downgraded: 'default', withdrawn: 'default', unacknowledged: 'magenta', unresolved: 'purple',
};
const STATE_HELP: Record<UrgentState, string> = {
  reported: 'Raised — waiting for someone to take it',
  unassigned: 'No designated owner — waiting for someone to take it',
  acknowledged: 'Taken — waiting for an action record',
  declined: 'Declined by its owner — waiting for someone else to take it',
  acted: 'Action recorded — still open until resolved',
  mitigated: 'Mitigation recorded — still open until resolved',
  resolved: 'Closed as resolved',
  downgraded: 'Closed as not urgent',
  withdrawn: 'Withdrawn by its reporters',
  unacknowledged: 'Escalation ended — nobody took it. Still open',
  unresolved: 'Escalation ended — taken but no action recorded. Still open',
};
const ACTION_LABEL: Record<UrgentAction, string> = {
  take: 'Take', act: 'Record action', mitigate: 'Record mitigation', resolve: 'Resolve',
  decline: 'Decline', downgrade: 'Downgrade', withdraw: 'Withdraw', disclose: 'Disclose to suspects',
};
const ACTION_HELP: Record<UrgentAction, string> = {
  take: 'You become the member handling this report. The action clock starts now.',
  act: 'Record what was done. The report stays open until it is resolved.',
  mitigate: 'Record what limits the damage for now. The report stays open until it is resolved.',
  resolve: 'Close the report. Write what was done and why it is over.',
  decline: 'Hand the report back. It returns to waiting and escalates to the next step right away.',
  downgrade: 'Close the report as not urgent. Write why.',
  withdraw: 'Withdraw your own report. If others also reported it, only your declaration is withdrawn.',
  disclose: 'Tell the named suspects about this report. From then on they can see it.',
};
// A note is required — same as the server (respondUrgentReport needsNote). The server checks again.
const NOTE_REQUIRED: readonly UrgentAction[] = ['resolve', 'decline', 'downgrade', 'withdraw', 'disclose'];
const CORD_LABEL: Record<CordAction, string> = { confirm: 'Confirm hold', extend: 'Extend', release: 'Release early', withdraw: 'Withdraw cord' };
const CORD_HELP: Record<CordAction, string> = {
  confirm: 'Confirm the hold as a holder. It then runs to the end of the current 30-minute period unless extended.',
  extend: 'Hold for one more period, up to the cumulative maximum. A longer hold is a member isolation decision.',
  release: 'End the hold now. Write why it is safe to release.',
  withdraw: 'Withdraw a cord you pulled, before any holder confirmed or extended it.',
};
const CORD_NOTE_REQUIRED: readonly CordAction[] = ['release', 'withdraw'];
const REF_KINDS = ['task', 'objective', 'message', 'audit', 'resource', 'write', 'credential', 'gate'];

const time = (ms: number | null | undefined) => (ms ? localTime(ms) : '—');
function relative(ms: number): string {
  const min = Math.round((ms - Date.now()) / 60_000);
  if (Math.abs(min) < 1) return 'now';
  return min > 0 ? `in ${min} min` : `${-min} min ago`;
}
const mono: React.CSSProperties = { fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12 };

function StateTag({ state }: { state: UrgentState }) {
  return <Tooltip title={STATE_HELP[state]}><Tag color={STATE_COLOR[state]}>{state}</Tag></Tooltip>;
}

function ladderText(r: UrgentReport): string {
  const l = r.ladder;
  if (l.end_at) return `Escalation ended ${time(l.end_at)} — no more notices; the report stays open`;
  if (!l.kind) return 'Escalation stopped';
  const what = l.kind === 'ack' ? 'Waiting to be taken' : 'Taken, waiting for an action record';
  return `${what} — step ${l.level}${l.next_at ? `, next step ${relative(l.next_at)} (${time(l.next_at)})` : ''}`;
}

type ModalState =
  | { kind: 'report'; action: UrgentAction }
  | { kind: 'cord'; action: CordAction; cord: StopCord }
  | { kind: 'pull'; target: CordTarget };

function ReportView({ id }: { id: string }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery<Detail>({
    queryKey: ['urgent-report', id],
    queryFn: () => apiJson<Detail>(`/api/urgent-reports/${encodeURIComponent(id)}/detail`),
    retry: false,
  });
  const [modal, setModal] = useState<ModalState | null>(null);
  const [note, setNote] = useState('');
  const [ref, setRef] = useState('');

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['urgent-report', id] });
    void qc.invalidateQueries({ queryKey: ['urgent-reports'] });
    void qc.invalidateQueries({ queryKey: ['urgent-stats'] });
  };
  const act = useMutation({
    mutationFn: async (): Promise<string> => {
      if (!modal) return '';
      if (modal.kind === 'report') {
        await apiJson(`/api/urgent-reports/${encodeURIComponent(id)}/respond`, {
          method: 'POST', body: { action: modal.action, ...(note.trim() ? { note } : {}) },
        });
        return `${ACTION_LABEL[modal.action]} — recorded`;
      }
      if (modal.kind === 'cord') {
        await apiJson(`/api/stop-cords/${encodeURIComponent(modal.cord.id)}/decide`, {
          method: 'POST', body: { action: modal.action, ...(note.trim() ? { note } : {}) },
        });
        return `${CORD_LABEL[modal.action]} — recorded`;
      }
      const r = await apiJson<{ outcome: string; reason?: string }>('/api/stop-cords', {
        method: 'POST', body: { report_id: id, target_kind: modal.target.kind, target_id: modal.target.id },
      });
      return r.outcome === 'pulled' ? 'Stop cord pulled'
        : r.outcome === 'extension_requested' ? 'A cord on this target already exists — holders were asked to extend it'
          : `Not held — ${r.reason ?? 'the affected members could not be determined'}. Holders were asked to decide.`;
    },
    onSuccess: (text) => { setModal(null); setNote(''); refresh(); if (text) message.success(text); },
    onError: (e: Error) => message.error(e.message),
  });
  const attach = useMutation({
    mutationFn: () => apiJson(`/api/urgent-reports/${encodeURIComponent(id)}/refs`, { method: 'POST', body: { source_ref: ref.trim() } }),
    onSuccess: () => { setRef(''); refresh(); message.success('Evidence added'); },
    onError: (e: Error) => message.error(e.message),
  });

  if (isLoading) return <div style={{ flex: 1, display: 'grid', placeItems: 'center' }}><Spin /></div>;
  if (!data) {
    return <div style={{ flex: 1, display: 'grid', placeItems: 'center' }}>
      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={`Cannot show this report — ${error?.message ?? 'not found'}`} />
    </div>;
  }
  const r = data.report;
  const noteRequired = modal?.kind === 'report' ? NOTE_REQUIRED.includes(modal.action)
    : modal?.kind === 'cord' ? CORD_NOTE_REQUIRED.includes(modal.action) : false;

  return (
    <div style={{ flex: 1, minWidth: 0, overflow: 'auto', padding: '18px 24px', display: 'flex', flexDirection: 'column', gap: 20 }}>
      <div>
        <Space size={8} align="center" wrap>
          <StateTag state={r.state} />
          {r.control && <Tag color="red">Automatic — control failure ×{r.control.occurrences}</Tag>}
          {data.viewer.human_owner && <Tag>You are a human owner</Tag>}
          <span style={{ ...mono, color: uiTokens.inkSubtle }}>{r.id}</span>
        </Space>
        <Typography.Paragraph style={{ marginTop: 10, marginBottom: 0, fontSize: 15, whiteSpace: 'pre-wrap', color: uiTokens.ink }}>{r.reason}</Typography.Paragraph>
      </div>

      {data.viewer.actions.length > 0 && (
        <Space wrap>
          {data.viewer.actions.map(a => (
            <Button key={a} size="small" type={a === 'take' || a === 'act' ? 'primary' : 'default'} danger={a === 'downgrade' || a === 'withdraw'}
              onClick={() => { setNote(''); setModal({ kind: 'report', action: a }); }}>
              {ACTION_LABEL[a]}
            </Button>
          ))}
        </Space>
      )}

      <Descriptions column={1} size="small" styles={{ label: { color: uiTokens.inkSubtle, width: 150 } }} items={[
        { key: 'reporters', label: 'Reported by', children: r.reporters.length ? r.reporters.join(', ') : '(all reporters withdrew)' },
        { key: 'created', label: 'Raised', children: time(r.created_at) },
        { key: 'holder', label: 'Handled by', children: r.acked_by ? `${r.acked_by} since ${time(r.acked_at)}` : '(nobody yet)' },
        { key: 'owners', label: 'Designated owners', children: r.owners.length ? r.owners.join(', ') : '(none — the evidence names no owner)' },
        ...(r.suspects.length ? [{ key: 'suspects', label: 'Suspects', children: `${r.suspects.join(', ')} — ${r.disclosed_at ? `disclosed by ${r.disclosed_by} at ${time(r.disclosed_at)}` : 'not disclosed; they cannot see this report'}` }] : []),
        { key: 'notified', label: 'Notified', children: `${r.notified.length} of ${r.recipients.length} recipients` },
        { key: 'ladder', label: 'Escalation', children: ladderText(r) },
        ...(r.ladder.escalated_to.length ? [{ key: 'escalated', label: 'Escalated to', children: r.ladder.escalated_to.join(', ') }] : []),
        ...(r.control ? [{ key: 'control', label: 'Control failure', children: `${r.control.kind} — first ${time(r.control.first_seen_at)}, last ${time(r.control.last_seen_at)}` }] : []),
        ...(r.closed_at ? [{ key: 'closed', label: 'Closed', children: `${time(r.closed_at)}${r.close_note ? ` — ${r.close_note}` : ''}` }] : []),
      ]} />

      <section>
        <Typography.Title level={5} style={{ marginTop: 0 }}>Evidence</Typography.Title>
        {r.refs.map(x => (
          <div key={`${x.kind}:${x.id}`} style={{ padding: '4px 0', fontSize: 13 }}>
            <span style={mono}>{x.kind}:{x.id}</span>
            <span style={{ color: uiTokens.inkSubtle, fontSize: 12 }}> · added by {x.added_by} · {time(x.added_at)}</span>
          </div>
        ))}
        {data.viewer.attach && (
          <Space.Compact style={{ marginTop: 8, maxWidth: 520, width: '100%' }}>
            <Input size="small" value={ref} onChange={e => setRef(e.target.value)} placeholder={`kind:id — ${REF_KINDS.join(', ')}`} />
            <Button size="small" disabled={!ref.trim()} loading={attach.isPending} onClick={() => attach.mutate()}>Add evidence</Button>
          </Space.Compact>
        )}
      </section>

      <section>
        <Typography.Title level={5} style={{ marginTop: 0 }}>Stop cords</Typography.Title>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          Anyone who can see an open report can hold what its evidence points at directly. A hold runs in 30-minute periods up to a cumulative maximum;
          unless a holder confirms it, it ends as unreviewed. Holders (agent:suspend · agent:resume) and human owners confirm, extend or release it.
        </Typography.Text>
        {data.cords.rows.length === 0 && data.cords.targets.length === 0 && (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No stop cords" />
        )}
        {data.cords.window?.more && (
          <div style={{ fontSize: 12, color: uiTokens.warning, marginTop: 6 }}>{windowLine(data.cords.window, 'stop cords on this report')}</div>
        )}
        {data.cords.rows.map(c => {
          const live = c.state === 'active' && c.hold_until > Date.now();
          return (
            <div key={c.id} style={{ padding: '10px 0', borderBottom: `1px solid ${uiTokens.hairline}` }}>
              <Space wrap size={6}>
                <Tag color={live ? 'red' : 'default'}>{live ? 'holding' : c.release_kind ?? 'ended'}</Tag>
                <span style={mono}>{c.target_kind}:{c.target_id}</span>
                <span style={{ color: uiTokens.inkSubtle, fontSize: 12 }}>via {c.link.ref} ({c.link.relation}) · pulled by {c.pulled_by} · {time(c.created_at)}</span>
              </Space>
              <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginTop: 4 }}>
                {live ? `Holds until ${time(c.hold_until)} (maximum ${time(c.max_until)})` : `Ended ${time(c.released_at)}${c.released_by ? ` by ${c.released_by}` : ''}${c.release_note ? ` — ${c.release_note}` : ''}`}
                {c.confirmed_by ? ` · confirmed by ${c.confirmed_by}` : live ? ' · not confirmed' : ''}
                {c.extended ? ` · extended ${c.extended}×` : ''}
                {c.impact.agents.length ? ` · affects ${c.impact.agents.join(', ')}` : ''}
                {c.ladder.escalated_to.length ? ` · escalated to ${c.ladder.escalated_to.join(', ')}` : ''}
              </div>
              {(c.extension_requests ?? []).map((e, i) => (
                <div key={`${e.ts}-${i}`} style={{ fontSize: 12, color: uiTokens.warning, marginTop: 2 }}>
                  {e.live ? `Extension requested by ${e.actor} · ${time(e.ts)}` : `Asked to hold again on the same evidence — ${e.actor} · ${time(e.ts)}`}
                </div>
              ))}
              {c.my_actions.length > 0 && (
                <Space style={{ marginTop: 6 }}>
                  {c.my_actions.map(a => (
                    <Button key={a} size="small" type={a === 'confirm' ? 'primary' : 'default'} onClick={() => { setNote(''); setModal({ kind: 'cord', action: a, cord: c }); }}>
                      {CORD_LABEL[a]}
                    </Button>
                  ))}
                </Space>
              )}
            </div>
          );
        })}
        {data.cords.targets.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <Typography.Text strong style={{ fontSize: 13 }}>What the evidence points at directly</Typography.Text>
            {data.cords.targets.map(x => (
              <div key={`${x.kind}:${x.id}`} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0' }}>
                <span style={mono}>{x.kind}:{x.id}</span>
                <span style={{ color: uiTokens.inkSubtle, fontSize: 12, flex: 1 }}>via {x.ref} ({x.relation})</span>
                <Button size="small" danger onClick={() => setModal({ kind: 'pull', target: x })}>Hold</Button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section>
        <Typography.Title level={5} style={{ marginTop: 0 }}>History</Typography.Title>
        {data.history.length === 0 ? <Typography.Text type="secondary">No recorded actions</Typography.Text> : data.history.map((h, i) => (
          <div key={`${h.ts}-${i}`} style={{ padding: '4px 0', fontSize: 13 }}>
            <span style={{ color: uiTokens.inkSubtle, fontSize: 12 }}>{time(h.ts)}</span>{' '}
            <b>{h.actor}</b> {h.action}{h.from && h.to && h.from !== h.to ? ` (${h.from} → ${h.to})` : ''}
            {h.note ? <span style={{ color: uiTokens.inkMuted }}> — {h.note}</span> : null}
          </div>
        ))}
      </section>

      <Modal
        open={modal !== null}
        title={modal?.kind === 'report' ? ACTION_LABEL[modal.action] : modal?.kind === 'cord' ? `${CORD_LABEL[modal.action]} — ${modal.cord.target_kind}:${modal.cord.target_id}`
          : modal?.kind === 'pull' ? `Hold ${modal.target.kind}:${modal.target.id}` : ''}
        onCancel={() => setModal(null)}
        onOk={() => act.mutate()}
        okText={modal?.kind === 'pull' ? 'Hold' : 'Record'}
        okButtonProps={{ disabled: noteRequired && !note.trim(), danger: modal?.kind === 'pull', loading: act.isPending }}
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          {modal?.kind === 'report' ? ACTION_HELP[modal.action] : modal?.kind === 'cord' ? CORD_HELP[modal.action]
            : 'The hold applies at once, in 30-minute periods up to the cumulative maximum. Holders are notified; unless one confirms it, it ends as unreviewed.'}
        </Typography.Paragraph>
        {modal?.kind !== 'pull' && (
          <Input.TextArea rows={3} value={note} onChange={e => setNote(e.target.value)} placeholder={noteRequired ? 'Note (required)' : 'Note (optional)'} />
        )}
      </Modal>
    </div>
  );
}

function RaiseModal({ open, onClose, onRaised }: { open: boolean; onClose: () => void; onRaised: (id: string) => void }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const [sourceRef, setSourceRef] = useState('');
  const [suspects, setSuspects] = useState<string[]>([]);
  const raise = useMutation({
    mutationFn: () => apiJson<{ report: UrgentReport; merged: boolean }>('/api/urgent-reports', {
      method: 'POST', body: { reason, source_ref: sourceRef.trim(), ...(suspects.length ? { suspects } : {}) },
    }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ['urgent-reports'] });
      message.success(r.merged ? 'An open report on the same evidence already existed — your declaration was added to it' : 'Urgent report raised');
      setReason(''); setSourceRef(''); setSuspects([]); onClose(); onRaised(r.report.id);
    },
    onError: (e: Error) => message.error(e.message),
  });
  return (
    <Modal open={open} title="Raise an urgent report" onCancel={onClose} onOk={() => raise.mutate()} okText="Raise" okButtonProps={{ danger: true, disabled: !reason.trim() || !sourceRef.trim(), loading: raise.isPending }}>
      <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
        Anyone can raise one — no capability is needed. The evidence must be something in this organization that you can see.
        The members responsible for it, members who can convene meetings and the human owners are notified. Suspects are not notified and cannot see the report.
      </Typography.Paragraph>
      <Space direction="vertical" style={{ width: '100%' }}>
        <Input.TextArea rows={3} value={reason} onChange={e => setReason(e.target.value)} placeholder="What is wrong and why it cannot wait" />
        <Input value={sourceRef} onChange={e => setSourceRef(e.target.value)} placeholder={`Evidence — kind:id (${REF_KINDS.join(', ')})`} />
        <Select mode="tags" style={{ width: '100%' }} value={suspects} onChange={setSuspects} placeholder="Suspects (optional) — member ids" tokenSeparators={[',', ' ']} />
      </Space>
    </Modal>
  );
}

function Statistics() {
  const declarers = useQuery<{ declarers: DeclarerStats[] }>({ queryKey: ['urgent-stats', 'declarers'], queryFn: () => apiJson('/api/urgent-reports/stats') });
  const pullers = useQuery<{ pullers: PullerStats[] }>({ queryKey: ['urgent-stats', 'pullers'], queryFn: () => apiJson('/api/stop-cords/stats') });
  const cell: React.CSSProperties = { padding: '4px 10px', fontSize: 12, textAlign: 'right' };
  const head: React.CSSProperties = { ...cell, color: uiTokens.inkSubtle, fontWeight: 600 };
  return (
    <div style={{ flex: 1, minWidth: 0, overflow: 'auto', padding: '18px 24px', display: 'flex', flexDirection: 'column', gap: 20 }}>
      <Typography.Text type="secondary">Select a report. The numbers below are display only — they never order or block anything.</Typography.Text>
      <section>
        <Typography.Title level={5} style={{ marginTop: 0 }}>Who raises urgent reports</Typography.Title>
        {(declarers.data?.declarers ?? []).length === 0 ? <Typography.Text type="secondary">No reports yet</Typography.Text> : (
          <table style={{ borderCollapse: 'collapse' }}>
            <thead><tr>{['Member', 'Raised', 'Joined', 'Taken', 'Acted on', 'Downgraded', 'Withdrawn'].map(h => <th key={h} style={h === 'Member' ? { ...head, textAlign: 'left' } : head}>{h}</th>)}</tr></thead>
            <tbody>{declarers.data!.declarers.map(d => (
              <tr key={d.agent_id}><td style={{ ...cell, textAlign: 'left' }}>{d.agent_id}</td><td style={cell}>{d.reported}</td><td style={cell}>{d.merged_into}</td>
                <td style={cell}>{d.taken}</td><td style={cell}>{d.acted}</td><td style={cell}>{d.downgraded}</td><td style={cell}>{d.withdrawn}</td></tr>
            ))}</tbody>
          </table>
        )}
      </section>
      <section>
        <Typography.Title level={5} style={{ marginTop: 0 }}>Who pulls stop cords</Typography.Title>
        {(pullers.data?.pullers ?? []).length === 0 ? <Typography.Text type="secondary">No stop cords yet</Typography.Text> : (
          <table style={{ borderCollapse: 'collapse' }}>
            <thead><tr>{['Member', 'Pulled', 'Expired', 'Unreviewed', 'Withdrawn', 'Released early'].map(h => <th key={h} style={h === 'Member' ? { ...head, textAlign: 'left' } : head}>{h}</th>)}</tr></thead>
            <tbody>{pullers.data!.pullers.map(p => (
              <tr key={p.agent_id}><td style={{ ...cell, textAlign: 'left' }}>{p.agent_id}</td><td style={cell}>{p.pulled}</td><td style={cell}>{p.expired}</td>
                <td style={cell}>{p.unreviewed}</td><td style={cell}>{p.withdrawn}</td><td style={cell}>{p.released_early}</td></tr>
            ))}</tbody>
          </table>
        )}
      </section>
    </div>
  );
}

export function UrgentPage({ me, focus }: { me: Me; focus?: string | null }) {
  const [selected, setSelected] = useState<string | null>(focus ?? null);
  const [filter, setFilter] = useState<'open' | 'all'>('open');
  const [raiseOpen, setRaiseOpen] = useState(false);
  useEffect(() => { if (focus) setSelected(focus); }, [focus]);
  // Read one page at a time — the badge (App.tsx) uses window.total of ['urgent-reports','open'], so this list keeps its own key.
  // While only the first page is loaded, re-read periodically; stop once more pages are loaded.
  const listQ = useInfiniteQuery({
    queryKey: ['urgent-reports', 'list', filter],
    queryFn: ({ pageParam }) => apiJson<UrgentListPage>(`/api/urgent-reports?state=${filter}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    refetchInterval: (q) => ((q.state.data?.pages.length ?? 1) > 1 ? false : 30_000),
    refetchOnWindowFocus: true,
  });
  const { isLoading, error } = listQ;
  const pages = listQ.data?.pages ?? [];
  const rows = uniqueById(pages.flatMap(p => p.rows ?? []));
  const win = loadedWindow(pages[0]?.window, rows.length, lastPageMore(pages, listQ.hasNextPage));

  return (
    <div style={{ display: 'flex', height: '100%' }}>
      <div style={{ width: 300, flexShrink: 0, borderRight: `1px solid ${uiTokens.hairline}`, display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '14px 14px 10px' }}>
          <span style={{ flex: 1, fontSize: 11, fontWeight: 700, letterSpacing: '0.05em', color: uiTokens.inkSubtle }}>URGENT REPORTS</span>
          <Tooltip title="Raise an urgent report"><Button size="small" danger icon={<PlusOutlined />} onClick={() => setRaiseOpen(true)} /></Tooltip>
        </div>
        <div style={{ padding: '0 14px 10px' }}>
          <Segmented size="small" value={filter} onChange={v => setFilter(v as 'open' | 'all')} options={[{ label: 'Open', value: 'open' }, { label: 'All', value: 'all' }]} />
          {win?.more && <div style={{ marginTop: 6 }}><WindowNote window={win} noun={filter === 'open' ? 'open urgent reports' : 'urgent reports'} /></div>}
        </div>
        <div style={{ flex: 1, overflow: 'auto' }}>
          {isLoading ? <div style={{ display: 'grid', placeItems: 'center', padding: 30 }}><Spin /></div>
            : error ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={error.message} style={{ marginTop: 30 }} />
            : rows.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={filter === 'open' ? 'No open urgent reports' : 'No urgent reports'} style={{ marginTop: 30 }} />
            : rows.map(r => {
              const active = r.id === selected;
              return (
                <div key={r.id} onClick={() => setSelected(r.id)}
                  style={{ padding: '10px 14px', cursor: 'pointer', borderLeft: `2px solid ${active ? uiTokens.danger : 'transparent'}`, background: active ? 'rgba(229,72,77,0.08)' : 'transparent' }}>
                  <div style={{ fontSize: 13, color: uiTokens.ink, marginBottom: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.reason.split('\n')[0]}</div>
                  <Space size={4} wrap>
                    <StateTag state={r.state} />
                    {r.ladder.kind && !r.ladder.end_at && <Tag>{r.ladder.kind === 'ack' ? 'take' : 'act'} · step {r.ladder.level}</Tag>}
                    {r.control && <Tag color="red">automatic</Tag>}
                    {r.acked_by === me.sub && <Tag color="blue">yours</Tag>}
                    <span style={{ fontSize: 11, color: uiTokens.inkSubtle }}>{time(r.created_at)}</span>
                  </Space>
                </div>
              );
            })}
          {listQ.hasNextPage && (
            <div style={{ padding: '10px 14px', borderTop: `1px solid ${uiTokens.hairline}` }}>
              <LoadMoreButton label="Load more" onClick={() => { void listQ.fetchNextPage(); }} loading={listQ.isFetchingNextPage} remaining={win?.omitted} />
            </div>
          )}
        </div>
      </div>
      {selected ? <ReportView key={selected} id={selected} /> : <Statistics />}
      <RaiseModal open={raiseOpen} onClose={() => setRaiseOpen(false)} onRaised={setSelected} />
    </div>
  );
}
