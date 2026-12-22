import { useRef, useState } from 'react';
import {
  Typography, Tag, Button, Input, Select, Empty, Spin, Modal, Form, Space, Tooltip,
  App as AntApp,
} from 'antd';
import {
  PlusOutlined, PaperClipOutlined, CrownOutlined, FileOutlined, SendOutlined, CloseOutlined,
} from '@ant-design/icons';
import { useQuery, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, apiUpload, apiDownload, capOf, type Me } from './auth';
import { uiTokens } from './theme';
import { LoadMoreButton, uniqueById, windowLine, type ListWindow } from './listWindow';

const KINDS = ['decision', 'ideation', 'investigation', 'discussion', 'sync'] as const;
const OUTCOMES = ['decided', 'findings_captured', 'escalated', 'dropped'] as const;
const STATE_COLOR: Record<string, string> = {
  in_session: uiTokens.primary, awaiting: uiTokens.warning,
  adjourned: uiTokens.inkSubtle, closed: uiTokens.success, scheduled: uiTokens.inkSubtle,
};
const MONO: React.CSSProperties = { fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace" };

interface Attachment { id: string; filename: string; size_bytes: number }
interface MeetingListRow { id: string; topic: string; kind: string; state: string; outcome: string | null; chair: string; turn_count: number; created_at: number; closed_at?: number | null }
interface WaitingInvite { meeting_id: string; topic: string; urgent_reason: string | null; respond_by: number | null }
interface WaitingCall { call_id: string; meeting_id: string; topic: string; caller: string; state: 'open' | 'expired'; reply_by: number | null }
interface WaitingOnYou {
  total: number; note: string; invites: WaitingInvite[]; calls: WaitingCall[];
  invites_window?: ListWindow; calls_window?: ListWindow;
}
interface MeetingListPage {
  rows: MeetingListRow[];
  omitted_closed: number;
  window?: ListWindow;
  note?: string;
  next_before?: string | null;
  waiting_on_you?: WaitingOnYou;
}
interface Participant { agent_id: string; role: string; criticality: string }
interface Turn { id: string; from_agent: string; body: string | null; attachments: Attachment[]; ts: number; hidden?: boolean }
interface Detail {
  meeting: MeetingListRow & { convener: string; deadline: number | null; max_turns: number | null; spawned_from: string | null; revealed: boolean; close_summary?: string | null };
  participants: Participant[];
  turns: Turn[];
}

function KindTag({ kind }: { kind: string }) {
  return <Tag style={{ background: uiTokens.surface2, borderColor: 'transparent', fontSize: 11, ...MONO }}>{kind}</Tag>;
}
function StateTag({ state }: { state: string }) {
  return <Tag color={STATE_COLOR[state]} style={{ borderColor: 'transparent', fontSize: 11 }}>{state}</Tag>;
}
function fileChip(a: Attachment) {
  return (
    <Tag
      key={a.id}
      icon={<FileOutlined />}
      style={{ cursor: 'pointer', background: uiTokens.surface1, borderColor: uiTokens.hairline, marginTop: 4 }}
      onClick={() => { void apiDownload(`/api/files/${encodeURIComponent(a.id)}`, a.filename); }}
    >
      {a.filename} <span style={{ color: uiTokens.inkSubtle }}>({Math.ceil(a.size_bytes / 1024)} KB)</span>
    </Tag>
  );
}

function ConveneModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  // Send objective_id so a meeting a human opened attaches to the objective.
  const [form] = Form.useForm<{ topic: string; kind: string; objective_id?: string; participants: string[] }>();
  const mut = useMutation({
    mutationFn: (v: { topic: string; kind: string; objective_id?: string; participants: string[] }) =>
      apiJson('/api/meetings', { method: 'POST', body: { topic: v.topic, kind: v.kind,
        ...(v.objective_id?.trim() ? { objective_id: v.objective_id.trim() } : {}),
        participants: (v.participants ?? []).map(a => ({ agent_id: a, criticality: 'optional' })) } }),
    onSuccess: () => { message.success('Meeting convened'); qc.invalidateQueries({ queryKey: ['meetings'] }); form.resetFields(); onClose(); },
    onError: (e: Error) => message.error(e.message),
  });
  return (
    <Modal title="Convene meeting" open={open} onCancel={onClose} footer={null} width={460} destroyOnClose>
      <Form form={form} layout="vertical" initialValues={{ kind: 'decision', participants: [] }} onFinish={(v) => mut.mutate(v)}>
        <Form.Item label="Topic" name="topic" rules={[{ required: true, message: 'topic required' }]}>
          <Input placeholder="Q4 launch date" />
        </Form.Item>
        <Form.Item label="Kind" name="kind" rules={[{ required: true }]} extra="Closing picks an outcome — not a forced decision.">
          <Select options={KINDS.map(k => ({ label: k, value: k }))} />
        </Form.Item>
        <Form.Item label="Objective" name="objective_id" extra="Which objective this meeting is about — id or ref (e.g. O1). If empty, the meeting is not attached to an objective, and that objective's retrospective cannot count it.">
          <Input placeholder="O1" />
        </Form.Item>
        <Form.Item label="Participants" name="participants" extra="You are chair. Add other agents (same org).">
          <Select mode="tags" placeholder="agent:erin" tokenSeparators={[',', ' ']} />
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={mut.isPending} block>Convene</Button>
      </Form>
    </Modal>
  );
}

function Composer({ meetingId }: { meetingId: string }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [atts, setAtts] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const upload = (files: FileList | null) => {
    Array.from(files ?? []).forEach((file) => {
      setUploading(true);
      apiUpload<Attachment>('/api/files', file)
        .then(meta => setAtts(a => [...a, meta]))
        .catch((e: Error) => message.error(e.message))
        .finally(() => setUploading(false));
    });
  };

  const send = useMutation({
    mutationFn: () => apiJson(`/api/meetings/${encodeURIComponent(meetingId)}/turns`, { method: 'POST', body: { text, ...(atts.length ? { attachments: atts } : {}) } }),
    onSuccess: () => { setText(''); setAtts([]); qc.invalidateQueries({ queryKey: ['meeting', meetingId] }); },
    onError: (e: Error) => message.error(e.message),
  });
  const canSend = !!text.trim() || atts.length > 0;

  return (
    <div style={{ borderTop: `1px solid ${uiTokens.hairline}`, padding: 12 }}>
      {atts.length > 0 && (
        <div style={{ marginBottom: 8 }}>
          {atts.map(a => (
            <Tag key={a.id} closable closeIcon={<CloseOutlined />} onClose={() => setAtts(l => l.filter(x => x.id !== a.id))} style={{ marginBottom: 4 }}>
              {a.filename}
            </Tag>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
        <input ref={fileRef} type="file" multiple style={{ display: 'none' }} onChange={(e) => { upload(e.target.files); e.target.value = ''; }} />
        <Button icon={<PaperClipOutlined />} loading={uploading} onClick={() => fileRef.current?.click()} style={{ flexShrink: 0 }} />
        <Input
          placeholder="Type a turn…"
          value={text}
          onChange={e => setText(e.target.value)}
          onPressEnter={() => canSend && send.mutate()}
          style={{ flex: 1, minWidth: 0 }}
        />
        <Button
          icon={<SendOutlined />}
          loading={send.isPending}
          disabled={!canSend}
          onClick={() => send.mutate()}
          style={{ flexShrink: 0, borderColor: uiTokens.primary, color: uiTokens.primaryHover }}
        >
          Speak
        </Button>
      </div>
      <Typography.Text style={{ fontSize: 11, color: uiTokens.inkSubtle }}>Press Enter to send</Typography.Text>
    </div>
  );
}

function RosterPanel({ detail, me }: { detail: Detail; me: Me }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const m = detail.meeting;
  const [outcome, setOutcome] = useState<string>('decided');
  // Decision text — the conclusion and the reason. Required when decided (the server refuses otherwise) · placed at the very top of the minutes.
  const [summary, setSummary] = useState('');
  const isChair = m.chair === me.sub;
  const inSession = m.state === 'in_session';
  const needsSummary = outcome === 'decided' && !summary.trim();

  const close = useMutation({
    mutationFn: () => apiJson(`/api/meetings/${encodeURIComponent(m.id)}/close`, { method: 'POST', body: { outcome, ...(summary.trim() ? { summary: summary.trim() } : {}) } }),
    onSuccess: () => { message.success('Closed — minutes generated'); qc.invalidateQueries({ queryKey: ['meeting', m.id] }); qc.invalidateQueries({ queryKey: ['meetings'] }); },
    onError: (e: Error) => message.error(e.message),
  });
  const cancel = useMutation({
    mutationFn: (reason: string) => apiJson(`/api/meetings/${encodeURIComponent(m.id)}/cancel`, { method: 'POST', body: reason ? { reason } : {} }),
    onSuccess: () => { message.success('Meeting ended (dropped) — no further artifacts will be produced'); qc.invalidateQueries({ queryKey: ['meeting', m.id] }); qc.invalidateQueries({ queryKey: ['meetings'] }); },
    onError: (e: Error) => message.error(e.message),
  });

  const files = detail.turns.flatMap(t => t.attachments.map(a => ({ ...a, from: t.from_agent })));
  const section: React.CSSProperties = { fontSize: 11, fontWeight: 700, letterSpacing: '0.05em', color: uiTokens.inkSubtle };

  return (
    <div style={{ width: 260, flexShrink: 0, borderLeft: `1px solid ${uiTokens.hairline}`, padding: 16, overflow: 'auto' }}>
      <div style={section}>ROSTER ({detail.participants.length})</div>
      <div style={{ margin: '8px 0 16px' }}>
        {detail.participants.map(p => (
          <div key={p.agent_id} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 0' }}>
            <span style={{ ...MONO, fontSize: 12, color: uiTokens.ink, flex: 1 }}>{p.agent_id}</span>
            {p.role === 'chair' && <Tooltip title="chair"><CrownOutlined style={{ color: uiTokens.warning }} /></Tooltip>}
            {p.criticality === 'required' && <Tag style={{ fontSize: 10, margin: 0, background: uiTokens.surface2, borderColor: 'transparent' }}>req</Tag>}
          </div>
        ))}
      </div>

      <div style={section}>DETAILS</div>
      <div style={{ margin: '8px 0 16px', fontSize: 13, color: uiTokens.inkMuted }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0' }}><span style={{ color: uiTokens.inkSubtle }}>kind</span><KindTag kind={m.kind} /></div>
        <div style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0' }}><span style={{ color: uiTokens.inkSubtle }}>state</span><StateTag state={m.state} /></div>
        <div style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0' }}><span style={{ color: uiTokens.inkSubtle }}>deadline</span><span style={MONO}>{m.deadline ? new Date(m.deadline).toISOString().slice(5, 16).replace('T', ' ') : '—'}</span></div>
        {m.outcome && <div style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0' }}><span style={{ color: uiTokens.inkSubtle }}>outcome</span><Tag color={uiTokens.success} style={{ borderColor: 'transparent', fontSize: 11 }}>{m.outcome}</Tag></div>}
        {m.close_summary && <div style={{ padding: '6px 0 2px' }}><div style={{ color: uiTokens.inkSubtle }}>conclusion</div><div style={{ color: uiTokens.ink, whiteSpace: 'pre-wrap' }}>{m.close_summary}</div></div>}
      </div>

      <div style={section}>ATTACHED FILES ({files.length})</div>
      <div style={{ margin: '8px 0 16px' }}>
        {files.length === 0
          ? <Typography.Text style={{ fontSize: 12, color: uiTokens.inkSubtle }}>No files attached</Typography.Text>
          : files.map(f => <div key={f.id}>{fileChip(f)}</div>)}
      </div>

      {isChair && inSession && (
        <div style={{ borderTop: `1px solid ${uiTokens.hairline}`, paddingTop: 12 }}>
          <div style={section}>CLOSE SESSION</div>
          <Typography.Paragraph style={{ fontSize: 11, color: uiTokens.inkSubtle, margin: '6px 0' }}>Not a forced decision — pick what fits.</Typography.Paragraph>
          <Select value={outcome} onChange={setOutcome} options={OUTCOMES.map(o => ({ label: o, value: o }))} style={{ width: '100%', marginBottom: 8 }} />
          <Input.TextArea rows={3} value={summary} onChange={e => setSummary(e.target.value)} style={{ marginBottom: 8 }}
            placeholder={outcome === 'decided' ? 'Conclusion (required): what was decided and why' : 'Conclusion (optional): what was found or why it ends here'} />
          <Button danger block loading={close.isPending} disabled={needsSummary} onClick={() => close.mutate()}>Close session</Button>
        </div>
      )}
      {isChair && m.state !== 'closed' && (
        <div style={{ borderTop: `1px solid ${uiTokens.hairline}`, paddingTop: 12, marginTop: 12 }}>
          <div style={section}>End meeting (abort / cancel)</div>
          <Typography.Paragraph style={{ fontSize: 11, color: uiTokens.inkSubtle, margin: '6px 0' }}>Use when the objective was superseded or there is no reason to go on. Ending closes the meeting with outcome=dropped; no further turns or artifacts are produced.</Typography.Paragraph>
          <Button danger block loading={cancel.isPending} onClick={() => cancel.mutate('ended by the chair (dropped)')}>End meeting (dropped)</Button>
        </div>
      )}
    </div>
  );
}

function MeetingView({ id, me, onSelect }: { id: string; me: Me; onSelect: (id: string) => void }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  // A statement a resident makes over a direct MCP connection has no push — a meeting in progress is re-read periodically.
  const { data, isLoading } = useQuery<Detail>({
    queryKey: ['meeting', id], queryFn: () => apiJson(`/api/meetings/${encodeURIComponent(id)}`),
    refetchInterval: (q) => (q.state.data?.meeting.state === 'in_session' ? 15_000 : false),
    refetchOnWindowFocus: true,
  });
  const spawn = useMutation({
    mutationFn: () => apiJson<{ id: string }>(`/api/meetings/${encodeURIComponent(id)}/spawn-decision`, { method: 'POST', body: {} }),
    onSuccess: (r) => { message.success('Decision meeting spun off'); qc.invalidateQueries({ queryKey: ['meetings'] }); onSelect(r.id); },
    onError: (e: Error) => message.error(e.message),
  });
  const reveal = useMutation({
    mutationFn: () => apiJson(`/api/meetings/${encodeURIComponent(id)}/reveal`, { method: 'POST', body: {} }),
    onSuccess: () => { message.success('Submissions revealed'); qc.invalidateQueries({ queryKey: ['meeting', id] }); },
    onError: (e: Error) => message.error(e.message),
  });
  if (isLoading || !data) return <div style={{ flex: 1, display: 'grid', placeItems: 'center' }}><Spin /></div>;
  const m = data.meeting;
  const canConvene = capOf(me, 'meeting:convene');
  const blindActive = m.kind === 'ideation' && !m.revealed && m.state !== 'closed';
  const isChair = m.chair === me.sub;
  return (
    <>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: '14px 18px', borderBottom: `1px solid ${uiTokens.hairline}` }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Typography.Title level={4} style={{ margin: 0 }}>{m.topic}</Typography.Title>
            <KindTag kind={m.kind} /><StateTag state={m.state} />
            <div style={{ flex: 1 }} />
            {blindActive && isChair && (
              <Tooltip title="Reveal all submissions (ends the blind round)">
                <Button size="small" type="primary" ghost loading={reveal.isPending} onClick={() => reveal.mutate()}>Reveal submissions</Button>
              </Tooltip>
            )}
            {canConvene && m.kind !== 'decision' && (
              <Tooltip title="Spin off a separate decision meeting (carries these participants)">
                <Button size="small" loading={spawn.isPending} onClick={() => spawn.mutate()}>→ Decision meeting</Button>
              </Tooltip>
            )}
          </div>
          <Typography.Text style={{ fontSize: 12, color: uiTokens.inkSubtle }}>
            chair · <span style={MONO}>{m.chair}</span>
            {m.spawned_from && <span> · <span style={{ color: uiTokens.primaryHover }}>↳ spun off from another meeting</span></span>}
          </Typography.Text>
        </div>
        <div style={{ flex: 1, overflow: 'auto', padding: 18 }}>
          {blindActive && (
            <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginBottom: 14, padding: '8px 10px', borderRadius: 8, background: uiTokens.surface2 }}>
              🔒 Blind round — submit independently. Others' submissions stay hidden until the chair reveals.
            </div>
          )}
          {data.turns.length === 0
            ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No turns yet" />
            : data.turns.map(t => (
              <div key={t.id} style={{ marginBottom: 16 }}>
                <span style={{ ...MONO, fontSize: 12, color: uiTokens.primaryHover, fontWeight: 500 }}>{t.from_agent}</span>
                {t.hidden
                  ? <div style={{ fontSize: 13, color: uiTokens.inkSubtle, fontStyle: 'italic', marginTop: 2 }}>submitted · hidden until reveal</div>
                  : <>
                      {t.body && <div style={{ fontSize: 14, color: uiTokens.ink, marginTop: 2 }}>{t.body}</div>}
                      {t.attachments.map(a => <div key={a.id}>{fileChip(a)}</div>)}
                    </>}
              </div>
            ))}
        </div>
        {m.state === 'in_session' && <Composer meetingId={id} />}
      </div>
      <RosterPanel detail={data} me={me} />
    </>
  );
}

const shortTime = (ms: number): string => new Date(ms).toISOString().slice(5, 16).replace('T', ' ');

function WaitingOnYouBlock({ w, onSelect }: { w: WaitingOnYou; onSelect: (id: string) => void }) {
  if (!w.total) return null;
  const item: React.CSSProperties = { padding: '6px 14px', cursor: 'pointer', fontSize: 12, color: uiTokens.ink };
  return (
    <div style={{ borderBottom: `1px solid ${uiTokens.hairline}`, paddingBottom: 6, marginBottom: 6 }}>
      <div style={{ padding: '4px 14px', fontSize: 11, fontWeight: 700, letterSpacing: '0.05em', color: uiTokens.warning }}>WAITING ON YOU ({w.total})</div>
      {w.invites.map(i => (
        <div key={`i-${i.meeting_id}`} style={item} onClick={() => onSelect(i.meeting_id)}>
          <div>{i.topic}</div>
          <div style={{ color: uiTokens.inkSubtle, fontSize: 11 }}>
            required invitation{i.urgent_reason ? ' · urgent' : ''}{i.respond_by ? ` · answer by ${shortTime(i.respond_by)}` : ''}
          </div>
        </div>
      ))}
      {w.calls.map(c => (
        <div key={`c-${c.call_id}`} style={item} onClick={() => onSelect(c.meeting_id)}>
          <div>{c.topic}</div>
          <div style={{ color: c.state === 'expired' ? uiTokens.danger : uiTokens.inkSubtle, fontSize: 11 }}>
            called by {c.caller}{c.state === 'expired' ? ' · past the reply-by time' : ''}{c.reply_by ? ` · reply by ${shortTime(c.reply_by)}` : ''}
          </div>
        </div>
      ))}
      {w.invites_window?.more && <div style={{ padding: '2px 14px', fontSize: 11, color: uiTokens.warning }}>{windowLine(w.invites_window, 'unanswered required invitations')}</div>}
      {w.calls_window?.more && <div style={{ padding: '2px 14px', fontSize: 11, color: uiTokens.warning }}>{windowLine(w.calls_window, 'open calls to you')}</div>}
    </div>
  );
}

export function MeetingsPage({ me }: { me: Me }) {
  const [selected, setSelected] = useState<string | null>(null);
  const [conveneOpen, setConveneOpen] = useState(false);
  // While only the first page is loaded, re-read periodically (a non-participant gets no push for a meeting opening or closing) — stop once more pages are loaded.
  const meetingsQ = useInfiniteQuery({
    queryKey: ['meetings'],
    queryFn: ({ pageParam }) => apiJson<MeetingListPage>(pageParam ? `/api/meetings?before=${encodeURIComponent(pageParam)}` : '/api/meetings'),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_before ?? undefined,
    refetchInterval: (q) => ((q.state.data?.pages.length ?? 1) > 1 ? false : 60_000),
    refetchOnWindowFocus: true,
  });
  const { isLoading } = meetingsQ;
  const pages = meetingsQ.data?.pages ?? [];
  // Later pages take only closed meetings — do not add open meetings again.
  const rows = uniqueById(pages.flatMap((p, i) => (i === 0 ? p.rows : p.rows.filter(r => r.state === 'closed'))));
  const lastPage = pages[pages.length - 1];
  const olderNotShown = lastPage?.omitted_closed ?? 0;
  const waiting = pages[0]?.waiting_on_you;
  const canConvene = capOf(me, 'meeting:convene');

  return (
    <div style={{ display: 'flex', height: '100%' }}>
      <div style={{ width: 240, flexShrink: 0, borderRight: `1px solid ${uiTokens.hairline}`, display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', alignItems: 'center', padding: '14px 14px 10px' }}>
          <span style={{ flex: 1, fontSize: 11, fontWeight: 700, letterSpacing: '0.05em', color: uiTokens.inkSubtle }}>MEETINGS</span>
          {canConvene && <Tooltip title="Convene meeting"><Button size="small" icon={<PlusOutlined />} onClick={() => setConveneOpen(true)} /></Tooltip>}
        </div>
        <div style={{ flex: 1, overflow: 'auto' }}>
          {waiting && <WaitingOnYouBlock w={waiting} onSelect={setSelected} />}
          {isLoading ? <div style={{ display: 'grid', placeItems: 'center', padding: 30 }}><Spin /></div>
            : rows.length === 0 && olderNotShown === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No meetings" style={{ marginTop: 30 }} />
            : rows.map(r => {
              const active = r.id === selected;
              return (
                <div key={r.id} onClick={() => setSelected(r.id)}
                  style={{ padding: '10px 14px', cursor: 'pointer', borderLeft: `2px solid ${active ? uiTokens.primary : 'transparent'}`, background: active ? 'rgba(94,106,210,0.10)' : 'transparent' }}>
                  <div style={{ fontSize: 13, color: uiTokens.ink, marginBottom: 4 }}>{r.topic}</div>
                  <Space size={4} wrap><KindTag kind={r.kind} /><StateTag state={r.state} />
                    {r.state === 'closed' && r.closed_at ? <span style={{ fontSize: 11, color: uiTokens.inkSubtle }}>closed {shortTime(r.closed_at)}</span> : null}
                  </Space>
                </div>
              );
            })}
          {!isLoading && olderNotShown > 0 && (
            <div style={{ padding: '10px 14px', borderTop: `1px solid ${uiTokens.hairline}` }}>
              <div style={{ fontSize: 12, color: uiTokens.warning, marginBottom: 6 }}>{olderNotShown} older closed meetings not shown</div>
              {meetingsQ.hasNextPage && (
                <LoadMoreButton label="Load older" onClick={() => { void meetingsQ.fetchNextPage(); }} loading={meetingsQ.isFetchingNextPage} />
              )}
            </div>
          )}
        </div>
      </div>

      {selected
        ? <MeetingView id={selected} me={me} onSelect={setSelected} />
        : <div style={{ flex: 1, display: 'grid', placeItems: 'center', color: uiTokens.inkSubtle }}>
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="Select a meeting" />
          </div>}

      <ConveneModal open={conveneOpen} onClose={() => setConveneOpen(false)} />
    </div>
  );
}
