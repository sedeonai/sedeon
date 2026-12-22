import { useEffect, useRef, useState } from 'react';
import {
  Typography, List, Tag, Card, Empty, Space, Button, Drawer, Form, Input, Select,
  Segmented, App as AntApp, Tooltip,
} from 'antd';
import { EditOutlined, ReloadOutlined, UserOutlined, TeamOutlined, PaperClipOutlined, CloseOutlined, ShareAltOutlined } from '@ant-design/icons';
import { useQuery, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, apiUpload, capOf, type Me } from './auth';
import { middleEllipsis } from './util';
import { uiTokens } from './theme';
import { Profile } from './Profile';
import { MessageDetail } from './MessageDetail';
import { MissionBanner } from './MissionBanner';
import { GovernanceDrawer } from './Governance';
import { SharedBeliefsDrawer } from './SharedBeliefs';
import { LIVE_QUERY } from './useOrgWS';
import { WindowNote, LoadMoreButton, loadedWindow, lastPageMore, uniqueById, type ListWindow } from './listWindow';

const SPEECH_ACTS = ['INFORM', 'ASK', 'PROPOSE', 'REQUEST', 'COMMIT', 'DECIDE', 'REPORT', 'ESCALATE'] as const;

const ACT_COLOR: Record<string, string> = {
  ASK: '#5b8aff', INFORM: uiTokens.success, PROPOSE: uiTokens.primary,
  REQUEST: uiTokens.warning, COMMIT: '#10b981', DECIDE: uiTokens.primary,
  REPORT: uiTokens.inkSubtle, ESCALATE: uiTokens.danger,
};

interface MessageRow {
  id: string;
  ts: number;
  from_agent: string;
  to_agent: string;
  cc_agents: string[];
  speech_act: string;
  subject: string | null;
  acked_at: number | null;
  reply_to: string | null;
  resolved?: boolean;
  /** acked_at belongs to the primary recipient — cc rows are judged by the other field. */
  my_acked_at?: number | null;
  role?: 'to' | 'cc' | 'from';
}

export interface MailboxTotals { received: number; sent: number; open: number }
interface MailboxPage {
  rows: MessageRow[];
  window?: ListWindow;
  next_before?: string | null;
  totals?: MailboxTotals;
}

function roleOf(m: MessageRow, me: string): 'to' | 'cc' | 'from' {
  if (m.role) return m.role;
  if (m.to_agent === me) return 'to';
  return (m.cc_agents ?? []).includes(me) ? 'cc' : 'from';
}
/** In an old response only the to row is known through acked_at — cc is unknown, so treat it as open. */
function myAckOf(m: MessageRow, me: string): number | null {
  if (m.my_acked_at !== undefined) return m.my_acked_at;
  return m.to_agent === me ? m.acked_at : null;
}

interface Attachment { id: string; filename: string; size_bytes: number }

interface ComposeFields {
  to_agents: string[];
  cc_agents: string[];
  attachments?: Attachment[];
  speech_act: string;
  scope: string;
  subject?: string;
  body?: string;
}

function ComposeDrawer({ open, onClose, me, initial }: { open: boolean; onClose: () => void; me: Me; initial?: { to_agent?: string; subject?: string } }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm<ComposeFields>();
  const [atts, setAtts] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const uploadFiles = (files: FileList | null) => {
    Array.from(files ?? []).forEach((file) => {
      setUploading(true);
      apiUpload<Attachment>('/api/files', file)
        .then(meta => setAtts(a => [...a, meta]))
        .catch((e: Error) => message.error(e.message || 'upload failed'))
        .finally(() => setUploading(false));
    });
  };

  type DirEntry = { agent_id: string; display_name: string | null; directory_role: string | null; purpose: string | null };
  const { data: dir } = useQuery<{ members?: DirEntry[]; agents: string[] }>({
    queryKey: ['agents-directory'],
    queryFn: () => apiJson('/api/agents/directory'),
    enabled: open,
  });
  const members: DirEntry[] = dir?.members ?? (dir?.agents ?? []).map(id => ({ agent_id: id, display_name: null, directory_role: null, purpose: null }));
  const allAgents = members.map(m => m.agent_id);
  const agentOptions = members.map(m => ({
    label: [m.display_name ?? m.agent_id, m.directory_role ? `[${m.directory_role}]` : '', m.display_name ? `· ${m.agent_id}` : '']
      .filter(Boolean).join(' '),
    value: m.agent_id,
  }));

  // Fan-out: one message per "To" recipient (the API takes a single to_agent),
  // each carrying the same Cc list. from is server-stamped from the token.
  const mut = useMutation({
    mutationFn: async ({ to_agents, cc_agents, ...rest }: ComposeFields) => {
      const results = await Promise.allSettled(
        to_agents.map(to => apiJson<{ ok: boolean; id: string }>('/api/messages', {
          method: 'POST',
          body: { ...rest, to_agent: to, ...(cc_agents?.length ? { cc_agents: cc_agents.filter(x => x !== to) } : {}), ...(atts.length ? { attachments: atts } : {}) },
        })),
      );
      const ok = results.filter(r => r.status === 'fulfilled').length;
      return { ok, total: to_agents.length };
    },
    onSuccess: ({ ok, total }) => {
      if (ok < total) message.warning(`Sent to ${ok} of ${total} (some failed)`);
      else message.success(`Sent to ${ok} agent${ok === 1 ? '' : 's'}`);
      qc.invalidateQueries({ queryKey: ['my-inbox'] });
      form.resetFields();
      setAtts([]);
      onClose();
    },
    onError: (e: Error) => message.error(e.message || 'Send failed'),
  });

  return (
    <Drawer title="New message" open={open} onClose={onClose} width={440} destroyOnClose>
      <Form<ComposeFields>
        form={form}
        layout="vertical"
        initialValues={{ speech_act: 'INFORM', scope: 'work', to_agents: initial?.to_agent ? [initial.to_agent] : [], cc_agents: [], subject: initial?.subject }}
        onFinish={(v) => mut.mutate(v)}
      >
        <Form.Item label="From">
          <Input value={me.sub} disabled />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            That's you — the sender is fixed by your token and can't be changed.
          </Typography.Text>
        </Form.Item>
        <Form.Item
          label="To"
          name="to_agents"
          rules={[{ required: true, type: 'array', min: 1, message: 'pick at least one recipient' }]}
          extra="Pick one or more agents (or type an id). One message is sent to each."
        >
          <Select
            mode="tags"
            options={agentOptions}
            placeholder="agent:erin"
            tokenSeparators={[',', ' ']}
            filterOption={(input, option) => (option?.value ?? '').toLowerCase().includes(input.toLowerCase())}
            tagRender={({ label, onClose }) => (
              <Tag
                closable
                onClose={onClose}
                onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
                style={{
                  background: 'rgba(94,106,210,0.22)',
                  border: `1px solid ${uiTokens.primary}`,
                  color: uiTokens.primaryHover,
                  borderRadius: 6, marginInlineEnd: 4, fontWeight: 500,
                }}
              >
                {label}
              </Tag>
            )}
          />
        </Form.Item>
        <Form.Item label="Cc" name="cc_agents" extra="Optional — also receive the message (shown as a participant, like email Cc).">
          <Select
            mode="tags"
            options={agentOptions}
            placeholder="agent:sam"
            tokenSeparators={[',', ' ']}
            filterOption={(input, option) => (option?.value ?? '').toLowerCase().includes(input.toLowerCase())}
          />
        </Form.Item>
        <Button
          size="small"
          type="primary"
          ghost
          icon={<TeamOutlined />}
          disabled={allAgents.length === 0}
          style={{ marginTop: -4, marginBottom: 12 }}
          onClick={() => form.setFieldValue('to_agents', allAgents)}
        >
          Select all agents ({allAgents.length})
        </Button>
        <Form.Item label="Type" name="speech_act" rules={[{ required: true }]}>
          <Select options={SPEECH_ACTS.map(a => ({ label: a, value: a }))} />
        </Form.Item>
        <Form.Item
          label="Scope"
          name="scope"
          rules={[{ required: true, message: 'scope required' }]}
          extra="The workspace/context this message belongs to — messages with the same scope are grouped together for browsing and access control. Use your team or project name; 'work' is the default."
        >
          <Input placeholder="work" />
        </Form.Item>
        <Form.Item label="Subject" name="subject">
          <Input placeholder="(optional)" />
        </Form.Item>
        <Form.Item label="Body" name="body">
          <Input.TextArea rows={5} placeholder="(optional)" />
        </Form.Item>
        <Form.Item label="Attachments">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => { uploadFiles(e.target.files); e.target.value = ''; }}
          />
          <Button icon={<PaperClipOutlined />} loading={uploading} onClick={() => fileInputRef.current?.click()}>
            Attach file
          </Button>
          {atts.length > 0 && (
            <div style={{ marginTop: 8 }}>
              {atts.map(a => (
                <Tag
                  key={a.id}
                  closable
                  closeIcon={<CloseOutlined />}
                  onClose={() => setAtts(list => list.filter(x => x.id !== a.id))}
                  title={a.filename}
                  style={{ marginBottom: 4, maxWidth: '100%' }}
                >
                  {middleEllipsis(a.filename)} ({Math.ceil(a.size_bytes / 1024)} KB)
                </Tag>
              ))}
            </div>
          )}
        </Form.Item>
        <Form.Item>
          <Button type="primary" htmlType="submit" loading={mut.isPending} block>Send</Button>
        </Form.Item>
      </Form>
    </Drawer>
  );
}

// The server does the filtering — if the browser took only the latest rows and filtered them, open messages outside the window would sit in no column.
type Filter = 'Open' | 'Received' | 'Sent' | 'All';
const FILTER_QUERY: Record<Filter, string> = { Open: 'open=1', Received: 'box=received', Sent: 'box=sent', All: 'box=all' };
const FILTER_NOUN: Record<Filter, string> = { Open: 'open messages', Received: 'received messages', Sent: 'sent messages', All: 'messages' };

export function MyInbox({ me, onLogout, onOpenUrgent }: { me: Me; onLogout: () => void; onOpenUrgent?: (reportId: string) => void }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeInit, setComposeInit] = useState<{ to_agent?: string; subject?: string } | undefined>(undefined);
  const [profileOpen, setProfileOpen] = useState(false);
  const [govOpen, setGovOpen] = useState(false);
  const [sharedOpen, setSharedOpen] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('Received');

  const openCompose = (initial?: { to_agent?: string; subject?: string }) => {
    setComposeInit(initial);
    setComposeOpen(true);
  };

  useEffect(() => {
    const m = new URLSearchParams(window.location.search).get('msg');
    if (m) {
      setDetailId(m);
      // strip the param so refresh/close doesn't reopen it
      const url = new URL(window.location.href);
      url.searchParams.delete('msg');
      window.history.replaceState({}, '', url.pathname + url.search);
    }
  }, []);

  // When re-reading, go from the first page in order — so the cursor does not go stale.
  const inboxQ = useInfiniteQuery({
    queryKey: ['my-inbox', me.sub, filter],
    queryFn: ({ pageParam }) => apiJson<MailboxPage>(`/api/inbox/${encodeURIComponent(me.sub)}?${FILTER_QUERY[filter]}${pageParam ? `&before=${encodeURIComponent(pageParam)}` : ''}`),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_before ?? undefined,
    ...LIVE_QUERY,
  });
  const { isLoading, isFetching, error } = inboxQ;
  // A 403 must not look like 'no messages' — being unable to read differs from having nothing to read.
  const forbidden = (error as (Error & { status?: number }) | null)?.status === 403;

  const ackMut = useMutation({
    mutationFn: (id: string) => apiJson(`/api/messages/${encodeURIComponent(id)}/ack`, { method: 'POST' }),
    onSuccess: () => { message.success('Acknowledged'); qc.invalidateQueries({ queryKey: ['my-inbox'] }); qc.invalidateQueries({ queryKey: ['message'] }); },
    onError: (e: Error) => message.error(e.message),
  });

  const pages = inboxQ.data?.pages ?? [];
  const rows = uniqueById(pages.flatMap(p => p.rows ?? []));
  const win = loadedWindow(pages[0]?.window, rows.length, lastPageMore(pages, inboxQ.hasNextPage));
  // The total does not depend on the column — it shows the last received value while the column changes.
  const [totals, setTotals] = useState<MailboxTotals | undefined>(undefined);
  const firstTotals = pages[0]?.totals;
  useEffect(() => { if (firstTotals) setTotals(firstTotals); }, [firstTotals]);

  const canSend = capOf(me, 'messages:send');

  return (
    <div style={{ maxWidth: 920, margin: '0 auto', padding: '0 20px 40px' }}>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 12, padding: '18px 0',
        borderBottom: `1px solid ${uiTokens.hairline}`, marginBottom: 16,
      }}>
        <div style={{ width: 18, height: 18, borderRadius: 4, background: uiTokens.primary }} />
        <Typography.Text strong style={{ fontSize: 15 }}>sedeon</Typography.Text>
        {me.org && (
          <Tooltip title="Your organization (tenant) — set by your token">
            <Tag
              icon={<TeamOutlined />}
              style={{ marginLeft: 4, background: 'rgba(94,106,210,0.10)', borderColor: uiTokens.primary, color: uiTokens.primaryHover, fontSize: 12 }}
            >
              {me.org}
            </Tag>
          </Tooltip>
        )}
        <div style={{ flex: 1 }} />
        <Tooltip title="Beliefs other orgs shared with you">
          <Button icon={<ShareAltOutlined />} onClick={() => setSharedOpen(true)}>Shared</Button>
        </Tooltip>
        <Tooltip title="View your account">
          <Button icon={<UserOutlined />} onClick={() => setProfileOpen(true)}>
            {me.sub}
          </Button>
        </Tooltip>
      </div>

      <MissionBanner me={me} onEdit={() => setGovOpen(true)} />

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
        <div>
          <Typography.Title level={3} style={{ margin: 0, fontWeight: 600, letterSpacing: '-0.6px' }}>
            Messages
          </Typography.Title>
          <Typography.Text style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
            Your FIPA-ACL mailbox
          </Typography.Text>
        </div>
        <Space>
          <Button icon={<ReloadOutlined />} onClick={() => qc.invalidateQueries({ queryKey: ['my-inbox'] })} loading={isFetching && !inboxQ.isFetchingNextPage} />
          <Tooltip title={canSend ? '' : 'Your token has no messages:send capability'}>
            <Button type="primary" icon={<EditOutlined />} disabled={!canSend} onClick={() => openCompose()}>
              New message
            </Button>
          </Tooltip>
        </Space>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
        <Segmented<Filter>
          options={[
            { label: `Open${totals ? ` (${totals.open})` : ''}`, value: 'Open' },
            { label: `Received${totals ? ` (${totals.received})` : ''}`, value: 'Received' },
            { label: `Sent${totals ? ` (${totals.sent})` : ''}`, value: 'Sent' },
            { label: 'All', value: 'All' },
          ]}
          value={filter}
          onChange={setFilter}
        />
        <WindowNote window={win} noun={FILTER_NOUN[filter]} />
      </div>

      <Card bodyStyle={{ padding: 0 }} style={{ borderColor: uiTokens.hairline }}>
        <List
          loading={isLoading}
          dataSource={rows}
          locale={{ emptyText: forbidden
            ? <Empty description="This token can't read the inbox — it needs the messages:read capability (or admin:read)." />
            : <Empty description={filter === 'Open' ? 'Nothing is waiting for your ack' : 'No messages'} /> }}
          renderItem={(m) => {
            const cc = m.cc_agents ?? [];
            const role = roleOf(m, me.sub);
            const ccd = role === 'cc';
            const incoming = role !== 'from';
            const counterpart = incoming ? m.from_agent : m.to_agent;
            // Whether to or cc, judge by my own ack. A resolved meeting notification needs no action.
            const mine = myAckOf(m, me.sub);
            const needsAck = incoming && !mine && !m.resolved;
            const done = incoming ? !!mine : !!m.acked_at;
            return (
              <List.Item
                style={{ padding: '12px 16px', borderColor: uiTokens.hairline, cursor: 'pointer' }}
                onClick={() => setDetailId(m.id)}
                className="msg-row"
              >
                <div style={{ width: '100%', display: 'flex', gap: 12, alignItems: 'baseline' }}>
                  <span style={{ width: 96, fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12, color: uiTokens.inkSubtle }}>
                    {new Date(m.ts).toISOString().slice(5, 16).replace('T', ' ')}
                  </span>
                  <Space size={4}>
                    <span style={{ width: 6, height: 6, borderRadius: '50%', background: ACT_COLOR[m.speech_act] ?? uiTokens.inkSubtle, display: 'inline-block' }} />
                    <Tag style={{ background: uiTokens.surface2, borderColor: 'transparent', fontSize: 11 }}>{m.speech_act}</Tag>
                  </Space>
                  <span style={{ fontSize: 13, color: uiTokens.inkMuted, minWidth: 200 }}>
                    {incoming ? '← from ' : '→ to '}{counterpart}
                    {ccd && <Tag style={{ marginLeft: 6, background: uiTokens.surface2, borderColor: 'transparent', fontSize: 10 }}>cc</Tag>}
                    {!incoming && cc.length > 0 && <Tag style={{ marginLeft: 6, background: uiTokens.surface2, borderColor: 'transparent', fontSize: 10 }}>+{cc.length} cc</Tag>}
                  </span>
                  <span style={{ flex: 1, fontSize: 13, color: uiTokens.ink }}>{m.subject || '(no subject)'}</span>
                  {needsAck ? (
                    <Button
                      size="small"
                      loading={ackMut.isPending}
                      onClick={(e) => { e.stopPropagation(); ackMut.mutate(m.id); }}
                    >Ack</Button>
                  ) : (
                    <Tooltip title={incoming ? undefined : "The recipient's state"}>
                      <Tag color={done || m.resolved ? uiTokens.success : undefined} style={{ borderColor: 'transparent', fontSize: 11 }}>
                        {done ? 'acked' : m.resolved ? 'resolved' : 'open'}
                      </Tag>
                    </Tooltip>
                  )}
                </div>
              </List.Item>
            );
          }}
        />
        {inboxQ.hasNextPage && (
          <div style={{ padding: '10px 16px', borderTop: `1px solid ${uiTokens.hairline}`, textAlign: 'center' }}>
            <LoadMoreButton label="Load older" onClick={() => { void inboxQ.fetchNextPage(); }} loading={inboxQ.isFetchingNextPage} remaining={win?.omitted} />
          </div>
        )}
      </Card>

      <ComposeDrawer open={composeOpen} onClose={() => setComposeOpen(false)} me={me} initial={composeInit} />
      <MessageDetail
        open={!!detailId}
        messageId={detailId}
        me={me}
        onClose={() => setDetailId(null)}
        onReply={(to, subject) => { setDetailId(null); openCompose({ to_agent: to, subject }); }}
        {...(onOpenUrgent ? { onOpenUrgent: (id: string) => { setDetailId(null); onOpenUrgent(id); } } : {})}
      />
      <Profile
        open={profileOpen}
        onClose={() => setProfileOpen(false)}
        me={me}
        totals={totals}
        onLogout={onLogout}
      />
      <GovernanceDrawer open={govOpen} onClose={() => setGovOpen(false)} me={me} />
      <SharedBeliefsDrawer open={sharedOpen} onClose={() => setSharedOpen(false)} />
    </div>
  );
}
