import { useState } from 'react';
import { Typography, Table, Tag, Empty, Button, Modal, Form, Input, InputNumber, Select, App as AntApp, Popconfirm, Space, Segmented, Tooltip } from 'antd';
import { PlusOutlined, CopyOutlined } from '@ant-design/icons';
import { useQuery, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson } from '../auth';
import { uiTokens } from '../theme';
import { LoadMoreButton, loadedWindow, lastPageMore, windowLine, type ListWindow } from '../listWindow';
import { emptyOr } from '../listError';
import { TokenConnections } from './TokenConnections';

interface TokenRow {
  jti: string;
  sub: string | null;
  issued_by: string;
  caps: string[];
  iss: string | null;
  issued_at: number;
  exp: number | null;
  revoked_at: number | null;
  cutoff_at: number | null;
  state: 'revoked' | 'cut_off' | 'expired' | 'active';
  subject_status: string | null;
  org_id: string | null;
  can_revoke?: boolean;
}

const NO_ORG_CLAIM_HELP = "This token carries no org claim, so it also works outside this organization. It can't be revoked one by one here — cut off the member's tokens to stop it.";
const unclaimed = (r: TokenRow): boolean => r.can_revoke === false && r.org_id == null;

const MONO: React.CSSProperties = {
  fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace",
  fontSize: 12,
  color: uiTokens.inkSubtle,
};

function statusOf(r: TokenRow): { label: string; color: string } {
  if (r.state === 'revoked') return { label: 'revoked', color: uiTokens.danger };
  if (r.state === 'cut_off') return { label: 'cut off', color: uiTokens.danger };
  if (r.state === 'expired') return { label: 'expired', color: uiTokens.warning };
  return { label: 'active', color: uiTokens.success };
}

const columns = [
  {
    title: 'STATUS', dataIndex: 'status', width: 100,
    render: (_: unknown, r: TokenRow) => {
      const s = statusOf(r);
      return (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: s.color }} />
          <span style={{ fontSize: 12, fontWeight: 500, letterSpacing: '0.3px' }}>{s.label}</span>
        </span>
      );
    },
  },
  {
    title: 'SUBJECT', dataIndex: 'sub', width: 200,
    render: (s: string | null, r: TokenRow) => (
      <span style={{ fontSize: 13 }}>
        {s ?? '—'}
        {r.subject_status === 'suspended' ? <Tag color="red" style={{ marginLeft: 6, fontSize: 11 }}>suspended</Tag> : null}
        {unclaimed(r) ? <Tooltip title={NO_ORG_CLAIM_HELP}><Tag style={{ marginLeft: 6, fontSize: 11 }}>no org claim</Tag></Tooltip> : null}
      </span>
    ),
  },
  {
    title: 'ISSUED BY', dataIndex: 'issued_by', width: 180,
    render: (s: string) => <span style={MONO}>{s}</span>,
  },
  {
    title: 'JTI', dataIndex: 'jti', width: 240,
    render: (j: string) => <span style={MONO}>{j}</span>,
  },
  {
    title: 'CAPS', dataIndex: 'caps',
    render: (caps: string[]) => caps.length === 0 ? '—' : (
      <span>{caps.map((c) => (
        <Tag key={c} style={{ background: uiTokens.surface2, borderColor: 'transparent', fontSize: 11, marginRight: 4 }}>{c}</Tag>
      ))}</span>
    ),
  },
  {
    title: 'ISSUED', dataIndex: 'issued_at', width: 170,
    render: (ts: number) => <span style={MONO}>{new Date(ts).toISOString().replace('T', ' ').slice(0, 19)}</span>,
  },
  {
    title: 'EXPIRES', dataIndex: 'exp', width: 170,
    render: (exp: number | null) => exp ? <span style={MONO}>{new Date(exp).toISOString().replace('T', ' ').slice(0, 19)}</span> : '—',
  },
  {
    title: 'REVOKED', dataIndex: 'revoked_at', width: 170,
    render: (rv: number | null, r: TokenRow) => {
      const at = rv ?? r.cutoff_at;
      return at ? <span style={{ ...MONO, color: uiTokens.danger }}>{new Date(at).toISOString().replace('T', ' ').slice(0, 19)}</span> : '—';
    },
  },
];

interface TokensPage {
  rows: TokenRow[]; total: number; window?: ListWindow; omitted_closed?: number; omitted_active?: number; next_before?: string | null;
  counts?: { active: number; revoked: number; cut_off: number; expired: number; active_without_org_claim?: number };
}

function PageHeader({ count, onIssue }: { count: number | null; onIssue: () => void }) {
  return (
    <div style={{ padding: '20px 0', borderBottom: `1px solid ${uiTokens.hairline}`, marginBottom: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
        <div>
          <Typography.Title level={3} style={{ margin: 0, fontWeight: 600, letterSpacing: '-0.6px', color: uiTokens.ink }}>
            Tokens
          </Typography.Title>
          <Typography.Text style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
            {count === null ? 'JWT lifecycle events' : `${count} tokens issued in total`} (reconstructed from audit_log)
          </Typography.Text>
        </div>
        <Button type="primary" icon={<PlusOutlined />} onClick={onIssue}>Issue token</Button>
      </div>
    </div>
  );
}

const CAPS_OPTIONS = [
  'admin:read', 'admin:write', 'admin:*',
  'memory:read', 'memory:write',
  'messages:send', 'messages:read',
  'grant:write', 'token:write',
  'mission:write', 'okr:write', 'okr:ratify',
  'canon:promote', 'canon:ratify',
  'dimension:veto',
  'probe:respond',
  'exploration:respond',
  'meeting:convene',
  'planning:propose', 'planning:review',
  'task:claim', 'task:create', 'task:complete',
  'governance:confidential', 'belief:share', 'belief:declassify',
  'reality:mutate',
  'org:key:rotate',
  'identity:bind',
  // A different permission from identity:bind — it handles the secret that proves a declaration, not the declaration.
  'credential:write',
  // Suspend and release are deliberately different capabilities — if they were one, producer ≠ releaser would not be a real boundary. It is the governance axis, so admin:* does not pass.
  'agent:suspend', 'agent:resume',
  'connector:install',
  // It changes what tools a resident has, so it is kept apart from the connector.
  'adapter:install',
  'pack:install',
  // A capability of the runner, not of a resident — it only consumes intents and does not create them.
  'wake:claim',
];

// The model has no role column (capabilities only), so a role is a preset bundle of capabilities — it can be edited freely after choosing.
const ROLE_PRESETS: { label: string; value: string; caps: string[] }[] = [
  { label: 'Dimension reviewer (veto)', value: 'dimension-reviewer', caps: ['dimension:veto', 'memory:read'] },
  { label: 'Probe responder (external scout)', value: 'probe-responder', caps: ['probe:respond', 'memory:read'] },
  { label: 'Governance reviewer (canon)', value: 'gov-reviewer', caps: ['canon:ratify', 'canon:promote', 'memory:read', 'messages:read'] },
  { label: 'Org admin', value: 'org-admin', caps: ['admin:read', 'admin:write'] },
  { label: 'Member (read + message)', value: 'member', caps: ['memory:read', 'messages:read', 'messages:send'] },
];

function IssueModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm<{ sub: string; caps: string[]; ttl_sec: number; iss?: string; org?: string }>();
  const [issued, setIssued] = useState<{ token: string; jti: string } | null>(null);

  // An org-scoped admin issues tokens only inside its own organization — any other org, or none, is refused; without an org claim the field stays a free choice.
  const { data: me } = useQuery<{ sub: string; caps: string[]; org: string | null }>({
    queryKey: ['me'],
    queryFn: () => apiJson('/api/me'),
    retry: false,
  });
  const myOrg = me?.org ?? null;

  const { data: orgs } = useQuery<{ rows: Array<{ id: string; name: string }> }>({
    queryKey: ['orgs'],
    queryFn: () => apiJson('/api/orgs'),
    enabled: open && !myOrg,
  });

  const mut = useMutation({
    mutationFn: (body: { sub: string; caps: string[]; ttl_sec: number; iss?: string; org?: string }) =>
      apiJson<{ token: string; jti: string }>('/api/tokens', { method: 'POST', body: myOrg ? { ...body, org: myOrg } : body }),
    onSuccess: (data) => {
      setIssued(data);
      qc.invalidateQueries({ queryKey: ['tokens'] });
      qc.invalidateQueries({ queryKey: ['audit'] });
    },
    onError: (err: Error) => message.error(`issue failed: ${err.message}`),
  });

  const close = () => { setIssued(null); form.resetFields(); onClose(); };

  return (
    <Modal title="Issue token" open={open} onCancel={close} footer={null} width={560}>
      {issued ? (
        <div>
          <Typography.Paragraph style={{ color: uiTokens.inkMuted, fontSize: 13 }}>
            Token issued. Copy it now — it is shown only this once.
          </Typography.Paragraph>
          <Input.TextArea
            value={issued.token}
            rows={5}
            readOnly
            style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 11 }}
          />
          <Space style={{ marginTop: 12 }}>
            <Button icon={<CopyOutlined />} onClick={async () => { await navigator.clipboard.writeText(issued.token); message.success('copied'); }}>
              Copy
            </Button>
            <Button type="primary" onClick={close}>Done</Button>
          </Space>
          <Typography.Text style={{ display: 'block', marginTop: 12, color: uiTokens.inkSubtle, fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 11 }}>
            jti={issued.jti}
          </Typography.Text>
        </div>
      ) : (
        <Form
          form={form}
          layout="vertical"
          initialValues={{ caps: ['admin:read'], ttl_sec: 3600 }}
          onFinish={(v) => mut.mutate(v)}
        >
          <Form.Item label="Subject (sub)" name="sub" rules={[{ required: true }]}>
            <Input placeholder="alice or agent:pat" />
          </Form.Item>
          <Form.Item label="Role preset" extra="optional — fills caps below (still editable). sedeon is cap-only, so a role is just a bundle of caps.">
            <Select
              allowClear
              placeholder="(none — pick caps directly)"
              options={ROLE_PRESETS.map(r => ({ label: r.label, value: r.value }))}
              onChange={(v?: string) => {
                const preset = ROLE_PRESETS.find(r => r.value === v);
                if (preset) form.setFieldValue('caps', preset.caps);
              }}
            />
          </Form.Item>
          <Form.Item label="Capabilities (caps)" name="caps" rules={[{ required: true, message: 'at least 1 cap' }]}>
            <Select mode="multiple" placeholder="select caps" options={CAPS_OPTIONS.map(c => ({ label: c, value: c }))} />
          </Form.Item>
          <Form.Item label="TTL (seconds)" name="ttl_sec" rules={[{ required: true }]}>
            <InputNumber min={60} max={604800} step={300} style={{ width: '100%' }} />
          </Form.Item>
          {myOrg ? (
            <Form.Item label="Org (tenant)" extra="Your token is scoped to this organization, so tokens are issued inside it. The subject must be a member (Orgs page).">
              <Input value={myOrg} disabled style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace" }} />
            </Form.Item>
          ) : (
            <Form.Item label="Org (tenant)" name="org" extra="optional — scopes the token to one org (sub must be a member)">
              <Select
                allowClear
                placeholder="no org (legacy / cross-workspace)"
                options={(orgs?.rows ?? []).map(o => ({ label: o.id === o.name ? o.id : `${o.name} (${o.id})`, value: o.id }))}
              />
            </Form.Item>
          )}
          <Form.Item label="Issuer (iss)" name="iss" extra="optional, default sedeon-auth">
            <Input placeholder="sedeon-auth" />
          </Form.Item>
          <Form.Item style={{ marginBottom: 0 }}>
            <Space>
              <Button onClick={close}>Cancel</Button>
              <Button type="primary" htmlType="submit" loading={mut.isPending}>Issue</Button>
            </Space>
          </Form.Item>
        </Form>
      )}
    </Modal>
  );
}

export function Tokens() {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [issueOpen, setIssueOpen] = useState(false);

  // Only the latest part of closed tokens comes — active tokens must all come so they can be revoked.
  const tokensQ = useInfiniteQuery({
    queryKey: ['tokens'],
    queryFn: ({ pageParam }) => apiJson<TokensPage>(pageParam ? `/api/tokens?before=${encodeURIComponent(pageParam)}` : '/api/tokens'),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_before ?? undefined,
  });
  const { isLoading } = tokensQ;
  const pages = tokensQ.data?.pages ?? [];
  const first = pages[0];
  const seen = new Set<string>();
  const allRows = pages.flatMap(p => p.rows ?? []).filter(r => (seen.has(r.jti) ? false : (seen.add(r.jti), true)));
  const [show, setShow] = useState<'active' | 'all'>('active');
  const activeRows = allRows.filter(r => r.state === 'active');
  const rows = show === 'active' ? activeRows : allRows;
  const win = loadedWindow(first?.window, allRows.length, lastPageMore(pages, tokensQ.hasNextPage));
  const omittedClosed = pages[pages.length - 1]?.omitted_closed ?? 0;
  // If a total was counted, use it; otherwise (old response) treat it as unknown — do not use the received row count as the total.
  const issuedTotal = first?.window ? (first.total ?? first.window.total ?? null) : null;
  const activeTotal = first?.counts?.active ?? activeRows.length;

  const revoke = useMutation({
    mutationFn: (jti: string) => apiJson(`/api/tokens/${encodeURIComponent(jti)}`, { method: 'DELETE' }),
    onSuccess: () => {
      message.success('revoked');
      qc.invalidateQueries({ queryKey: ['tokens'] });
      qc.invalidateQueries({ queryKey: ['audit'] });
    },
    onError: (err: Error) => message.error(`revoke failed: ${err.message}`),
  });

  const columnsWithAction = [
    ...columns,
    {
      title: '', dataIndex: 'action', width: 90,
      render: (_: unknown, r: TokenRow) => {
        if (r.state !== 'active') return null;
        if (r.can_revoke === false) {
          return <Tooltip title={NO_ORG_CLAIM_HELP}><span style={{ fontSize: 12, color: uiTokens.inkSubtle }}>member cut-off only</span></Tooltip>;
        }
        return (
          <Popconfirm title="Revoke this token?" onConfirm={() => revoke.mutate(r.jti)} okText="Revoke" okButtonProps={{ danger: true }}>
            <Button size="small" danger ghost>Revoke</Button>
          </Popconfirm>
        );
      },
    },
  ];

  return (
    <div>
      <PageHeader count={tokensQ.error ? null : issuedTotal} onIssue={() => setIssueOpen(true)} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
        <Segmented<'active' | 'all'>
          value={show}
          onChange={setShow}
          options={[{ label: tokensQ.error ? 'Active' : `Active (${activeTotal})`, value: 'active' }, { label: 'All', value: 'all' }]}
        />
        <span style={{ fontSize: 12, color: omittedClosed > 0 || (first?.omitted_active ?? 0) > 0 ? uiTokens.warning : uiTokens.inkSubtle }}>
          {win
            ? `${windowLine(win, 'tokens')}${omittedClosed > 0 ? ' — every active token is listed; the ones not shown are older closed tokens' : ''}${(first?.omitted_active ?? 0) > 0 ? ` — ${first!.omitted_active} active tokens past the server's safety cap are not listed` : ''}`
            : null}
        </span>
        {(first?.counts?.active_without_org_claim ?? 0) > 0 && (
          <span style={{ fontSize: 12, color: uiTokens.warning }}>
            {`Active member tokens without an org claim: ${first!.counts!.active_without_org_claim}`}
          </span>
        )}
        {tokensQ.hasNextPage && (
          <LoadMoreButton label="Load older closed tokens" onClick={() => { void tokensQ.fetchNextPage(); }} loading={tokensQ.isFetchingNextPage} remaining={omittedClosed} />
        )}
      </div>
      <Table<TokenRow>
        loading={isLoading}
        rowKey="jti"
        columns={columnsWithAction}
        dataSource={rows}
        pagination={{ pageSize: 25, showSizeChanger: false }}
        size="small"
        locale={{ emptyText: emptyOr(tokensQ.error, 'tokens', <Empty description="No tokens issued yet" />) }}
      />
      <TokenConnections />
      <IssueModal open={issueOpen} onClose={() => setIssueOpen(false)} />
    </div>
  );
}
