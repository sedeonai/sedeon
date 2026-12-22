import { useState } from 'react';
import { Typography, Select, List, Tag, Card, Empty, Space, Button, Drawer, Form, Input, Switch, Tooltip, App as AntApp } from 'antd';
import { EditOutlined } from '@ant-design/icons';
import { useQuery, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, getAuthToken, decodeTokenSub } from '../auth';
import { uiTokens } from '../theme';
import { WindowNote, LoadMoreButton, loadedWindow, lastPageMore, uniqueById, type ListWindow } from '../listWindow';
import { ListError } from '../listError';

const SPEECH_ACTS = ['INFORM', 'ASK', 'PROPOSE', 'REQUEST', 'COMMIT', 'DECIDE', 'REPORT', 'ESCALATE'] as const;

interface ComposeFields {
  to_agent: string;
  speech_act: string;
  scope: string;
  subject?: string;
  body?: string;
}

interface AgentInfo { agent_id: string; pending: number }
interface AgentsResponse { rows: AgentInfo[]; window?: ListWindow; total?: number }
interface MessageRow {
  id: string;
  ts: number;
  from_agent: string;
  to_agent: string;
  cc_agents?: string[];
  speech_act: string;
  subject: string | null;
  acked_at: number | null;
  reply_to: string | null;
  resolved?: boolean;
  my_acked_at?: number | null;
  role?: 'to' | 'cc' | 'from';
}
interface ThreadPage { rows: MessageRow[]; window?: ListWindow; next_before?: string | null }

const ACT_COLOR: Record<string, string> = {
  ASK: '#5b8aff',
  INFORM: uiTokens.success,
  PROPOSE: uiTokens.primary,
  REQUEST: uiTokens.warning,
  COMMIT: '#10b981',
  DECIDE: uiTokens.primary,
  REPORT: uiTokens.inkSubtle,
  ESCALATE: uiTokens.danger,
};

function PageHeader({ children }: { children?: React.ReactNode }) {
  return (
    <div style={{ padding: '20px 0', borderBottom: `1px solid ${uiTokens.hairline}`, marginBottom: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
        <div>
          <Typography.Title level={3} style={{ margin: 0, fontWeight: 600, letterSpacing: '-0.6px', color: uiTokens.ink }}>
            Inbox
          </Typography.Title>
          <Typography.Text style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
            Per-agent FIPA-ACL message threads
          </Typography.Text>
        </div>
        {children}
      </div>
    </div>
  );
}

function ComposeDrawer({
  open, onClose, agents, defaultTo,
}: {
  open: boolean;
  onClose: () => void;
  agents: AgentInfo[];
  defaultTo?: string;
}) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm<ComposeFields>();
  // from is not entered by the user — the server stamps it from the token's sub (blocking impersonation). It is only displayed.
  const fromSub = decodeTokenSub(getAuthToken());

  const mut = useMutation({
    mutationFn: (body: ComposeFields) => apiJson<{ ok: boolean; id: string }>('/api/messages', { method: 'POST', body }),
    onSuccess: (_res, vars) => {
      message.success(`Message sent to ${vars.to_agent}`);
      qc.invalidateQueries({ queryKey: ['inbox'] });
      form.resetFields();
      onClose();
    },
    onError: (e: Error) => message.error(e.message || 'Send failed'),
  });

  return (
    <Drawer
      title="Compose message"
      open={open}
      onClose={onClose}
      width={440}
      destroyOnClose
    >
      <Form<ComposeFields>
        form={form}
        layout="vertical"
        initialValues={{ speech_act: 'INFORM', scope: 'work', to_agent: defaultTo }}
        onFinish={(v) => mut.mutate(v)}
      >
        <Form.Item label="From">
          <Input value={fromSub ?? 'anonymous (dev mode)'} disabled />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            Sender is taken from your token — it can't be spoofed.
          </Typography.Text>
        </Form.Item>
        <Form.Item label="To agent" name="to_agent" rules={[{ required: true, message: 'recipient required' }]}>
          <Select
            showSearch
            placeholder="agent:erin"
            options={agents.map(a => ({ label: a.agent_id, value: a.agent_id }))}
          />
        </Form.Item>
        <Form.Item label="Speech act" name="speech_act" rules={[{ required: true }]}>
          <Select options={SPEECH_ACTS.map(a => ({ label: a, value: a }))} />
        </Form.Item>
        <Form.Item label="Scope" name="scope" rules={[{ required: true, message: 'scope required (audit/ACL key)' }]}>
          <Input placeholder="work" />
        </Form.Item>
        <Form.Item label="Subject" name="subject">
          <Input placeholder="(optional)" />
        </Form.Item>
        <Form.Item label="Body" name="body">
          <Input.TextArea rows={5} placeholder="(optional)" />
        </Form.Item>
        <Form.Item>
          <Button type="primary" htmlType="submit" loading={mut.isPending} block>
            Send
          </Button>
        </Form.Item>
      </Form>
    </Drawer>
  );
}

/** Judged by the chosen member's own ack (cc uses message_acks) — for a sent message, the recipient's state. */
function stateOf(m: MessageRow, agent: string): { done: boolean; incoming: boolean } {
  const role = m.role ?? (m.to_agent === agent ? 'to' : (m.cc_agents ?? []).includes(agent) ? 'cc' : 'from');
  const incoming = role !== 'from';
  const mine = m.my_acked_at !== undefined ? m.my_acked_at : (role === 'to' ? m.acked_at : null);
  return { done: incoming ? !!mine : !!m.acked_at, incoming };
}

export function Inbox() {
  const { data: agents, isLoading: agentsLoading, error: agentsError } = useQuery<AgentsResponse>({
    queryKey: ['inbox', 'agents'],
    queryFn: () => apiJson('/api/inbox/agents'),
    refetchInterval: 60_000, refetchOnWindowFocus: true,
  });
  const [selected, setSelected] = useState<string>('');
  const [composeOpen, setComposeOpen] = useState(false);
  const [pendingOnly, setPendingOnly] = useState(false);
  const members = agents?.rows ?? [];
  const target = selected || members[0]?.agent_id || '';

  const threadQ = useInfiniteQuery({
    queryKey: ['inbox', 'thread', target, pendingOnly],
    queryFn: ({ pageParam }) => apiJson<ThreadPage>(`/api/inbox/${encodeURIComponent(target)}?${pendingOnly ? 'open=1' : 'box=all'}${pageParam ? `&before=${encodeURIComponent(pageParam)}` : ''}`),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_before ?? undefined,
    enabled: !!target,
    refetchOnWindowFocus: true,
  });
  const pages = threadQ.data?.pages ?? [];
  const rows = uniqueById(pages.flatMap(p => p.rows ?? []));
  const win = loadedWindow(pages[0]?.window, rows.length, lastPageMore(pages, threadQ.hasNextPage));

  return (
    <div>
      <PageHeader>
        <Space>
          <Select
            showSearch
            placeholder="Select agent"
            style={{ minWidth: 280 }}
            value={target || undefined}
            onChange={setSelected}
            options={members.map(a => ({
              label: `${a.agent_id} (${a.pending} pending)`,
              value: a.agent_id,
            }))}
          />
          <Tooltip title="Only messages still open for this member — unacked as To, or Cc without their own ack">
            <Space size={6}>
              <Switch size="small" checked={pendingOnly} onChange={setPendingOnly} />
              <span style={{ fontSize: 13, color: uiTokens.inkMuted }}>Pending only</span>
            </Space>
          </Tooltip>
          <Button type="primary" icon={<EditOutlined />} onClick={() => setComposeOpen(true)}>
            Compose
          </Button>
        </Space>
      </PageHeader>

      <ComposeDrawer
        open={composeOpen}
        onClose={() => setComposeOpen(false)}
        agents={members}
        defaultTo={target || undefined}
      />

      {agents?.window?.more && <div style={{ marginBottom: 8 }}><WindowNote window={agents.window} noun="members" /></div>}
      {agentsError ? <ListError error={agentsError} noun="the members' inboxes" /> : !target ? <Empty description={agentsLoading ? 'Loading members…' : 'No members in this organization'} /> : (
        <Card bodyStyle={{ padding: 0 }} style={{ borderColor: uiTokens.hairline }}>
          {win && <div style={{ padding: '8px 16px', borderBottom: `1px solid ${uiTokens.hairline}` }}><WindowNote window={win} noun={pendingOnly ? 'open messages' : 'messages'} /></div>}
          <List
            loading={threadQ.isLoading}
            dataSource={rows}
            locale={{ emptyText: threadQ.error ? <ListError error={threadQ.error} noun="this member's messages" /> : pendingOnly ? 'Nothing open for this member' : 'Empty thread' }}
            renderItem={(m) => {
              const st = stateOf(m, target);
              return (
              <List.Item style={{ padding: '12px 16px', borderColor: uiTokens.hairline }}>
                <div style={{ width: '100%', display: 'flex', gap: 12, alignItems: 'baseline' }}>
                  <span style={{ width: 110, fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12, color: uiTokens.inkSubtle }}>
                    {new Date(m.ts).toISOString().slice(5, 16).replace('T', ' ')}
                  </span>
                  <Space size={4}>
                    <span style={{ width: 6, height: 6, borderRadius: '50%', background: ACT_COLOR[m.speech_act] ?? uiTokens.inkSubtle, display: 'inline-block' }} />
                    <Tag style={{ background: uiTokens.surface2, borderColor: 'transparent', fontSize: 11 }}>{m.speech_act}</Tag>
                  </Space>
                  <span style={{ fontSize: 13, color: uiTokens.inkMuted, minWidth: 240 }}>
                    {m.from_agent} → {m.to_agent}
                    {(m.cc_agents ?? []).length > 0 && <Tag style={{ marginLeft: 6, background: uiTokens.surface2, borderColor: 'transparent', fontSize: 10 }}>{`+${(m.cc_agents ?? []).length} cc`}</Tag>}
                  </span>
                  <span style={{ flex: 1, fontSize: 13, color: uiTokens.ink }}>{m.subject || '(no subject)'}</span>
                  <Tooltip title={st.incoming ? `${target}'s own ack state` : "The recipient's state"}>
                    <Tag color={st.done || m.resolved ? uiTokens.success : undefined} style={{ borderColor: 'transparent', fontSize: 11 }}>
                      {st.done ? 'acked' : m.resolved ? 'resolved' : 'open'}
                    </Tag>
                  </Tooltip>
                </div>
              </List.Item>
              );
            }}
          />
          {threadQ.hasNextPage && (
            <div style={{ padding: '10px 16px', borderTop: `1px solid ${uiTokens.hairline}`, textAlign: 'center' }}>
              <LoadMoreButton label="Load older" onClick={() => { void threadQ.fetchNextPage(); }} loading={threadQ.isFetchingNextPage} remaining={win?.omitted} />
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
