import { useState } from 'react';
import { Typography, Table, Empty, Button, Modal, Form, Input, InputNumber, Select, App as AntApp, Popconfirm, Space, Tag, Switch, Tooltip } from 'antd';
import { PlusOutlined, LinkOutlined, RobotOutlined, KeyOutlined } from '@ant-design/icons';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, decodeTokenOrg, getAuthToken } from '../auth';
import { uiTokens } from '../theme';
import { emptyOr, isForbidden, ListError } from '../listError';

interface AgentRow { agent_id: string; display_name: string | null; kind: string; owner: string | null; purpose: string | null; execution_profile: Record<string, unknown> | null; status: string; standing: boolean; backend: string | null; last_seen_at: number | null; org_id?: string | null }
interface BindingRow { id: string; agent_id: string; provider: string; subject: string; purpose: string; status: 'proposed' | 'active' | 'revoked'; bound_by: string | null; reason: string | null; bound_at: number }
// Only metadata comes back for credentials — the value (enc) is in no response.
interface CredentialRow { id: string; org_id: string; agent_id: string | null; adapter: string; kind: string; fingerprint: string | null; status: 'active' | 'revoked'; expires_at: number; expired: boolean; last_used_at: number | null; revoked_at?: number | null; revoked_by?: string | null }

const MONO: React.CSSProperties = { fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12, color: uiTokens.inkSubtle };
const KIND_COLOR: Record<string, string> = { service: 'geekblue', human: 'green', system: 'purple', external: 'default' };
const BIND_COLOR: Record<BindingRow['status'], string> = { active: 'green', proposed: 'orange', revoked: 'default' };

function CreateAgentModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm<{ agent_id: string; kind: string; display_name?: string; owner?: string; purpose?: string; execution_profile?: string }>();

  const mut = useMutation({
    mutationFn: (body: object) => apiJson('/api/service-agents', { method: 'POST', body }),
    onSuccess: () => {
      message.success('service agent registered');
      qc.invalidateQueries({ queryKey: ['service-agents'] });
      form.resetFields();
      onClose();
    },
    onError: (err: Error) => message.error(`register failed: ${err.message}`),
  });

  const submit = (v: { agent_id: string; kind: string; display_name?: string; owner?: string; purpose?: string; execution_profile?: string }) => {
    let execution_profile: Record<string, unknown> | undefined;
    if (v.execution_profile && v.execution_profile.trim()) {
      try { execution_profile = JSON.parse(v.execution_profile); }
      catch { message.error('execution profile: invalid JSON'); return; }
    }
    mut.mutate({ ...v, execution_profile });
  };

  return (
    <Modal title="Register service agent" open={open} onCancel={() => { form.resetFields(); onClose(); }} footer={null} width={480}>
      <Form form={form} layout="vertical" initialValues={{ kind: 'service' }} onFinish={submit}>
        <Form.Item label="Agent id" name="agent_id" rules={[{ required: true, message: 'agent_id required' }]} extra="stable identifier, e.g. agent:research-bot">
          <Input placeholder="agent:research-bot" />
        </Form.Item>
        <Form.Item label="Kind" name="kind">
          <Select options={['service', 'system', 'human', 'external'].map(k => ({ value: k, label: k }))} />
        </Form.Item>
        <Form.Item label="Display name" name="display_name"><Input placeholder="Research Bot" /></Form.Item>
        <Form.Item label="Owner" name="owner" extra="accountability — who answers for this agent (not used in ACL)">
          <Input placeholder="owner@example.com" />
        </Form.Item>
        <Form.Item label="Purpose" name="purpose"><Input placeholder="autonomous research" /></Form.Item>
        <Form.Item label="Execution profile (optional)" name="execution_profile" extra="behavior spec (JSON) — persona (identity/tone), model, and tools. tools like web_search gate which Execution Queue tasks this agent can see/claim. Registry stores it; the external runtime loads & executes it (empty = deterministic actor).">
          <Input.TextArea rows={3} placeholder='{"persona":"research-v3","model":"claude","tools":["web_search"]}' style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12 }} />
        </Form.Item>
        <Form.Item style={{ marginBottom: 0 }}>
          <Space>
            <Button onClick={() => { form.resetFields(); onClose(); }}>Cancel</Button>
            <Button type="primary" htmlType="submit" loading={mut.isPending}>Register</Button>
          </Space>
        </Form.Item>
      </Form>
    </Modal>
  );
}

function Bindings({ agentId }: { agentId: string }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm<{ provider: string; subject: string; purpose: string; reason?: string }>();
  const key = ['agent-bindings', agentId];

  const { data, isLoading, error } = useQuery<{ rows: BindingRow[] }>({
    queryKey: key,
    queryFn: () => apiJson(`/api/service-agents/${encodeURIComponent(agentId)}/bindings`),
  });
  const invalidate = () => qc.invalidateQueries({ queryKey: key });

  const bind = useMutation({
    mutationFn: (body: object) => apiJson<{ status?: string }>(`/api/service-agents/${encodeURIComponent(agentId)}/bindings`, { method: 'POST', body }),
    onSuccess: (r) => { message.success(`bound (${r.status ?? 'active'})`); form.resetFields(); invalidate(); },
    onError: (err: Error) => message.error(isForbidden(err) ? `not permitted — ${err.message}` : `bind failed: ${err.message}`),
  });
  const revoke = useMutation({
    mutationFn: (provider: string) => apiJson(`/api/service-agents/${encodeURIComponent(agentId)}/bindings?provider=${encodeURIComponent(provider)}`, { method: 'DELETE' }),
    onSuccess: () => { message.success('revoked'); invalidate(); },
    onError: (err: Error) => message.error(`revoke failed: ${err.message}`),
  });
  const ratify = useMutation({
    mutationFn: (id: string) => apiJson(`/api/service-agents/${encodeURIComponent(agentId)}/bindings/${encodeURIComponent(id)}/ratify`, { method: 'POST' }),
    onSuccess: () => { message.success('ratified → active'); invalidate(); },
    onError: (err: Error) => message.error(`ratify failed: ${err.message}`),
  });

  const rows = (data?.rows ?? []).filter(b => b.status !== 'revoked');

  return (
    <div style={{ padding: '8px 4px' }}>
      <Typography.Text style={{ fontSize: 12, fontWeight: 600, color: uiTokens.inkSubtle, letterSpacing: '0.4px' }}>
        VENDOR IDENTITY BINDINGS
      </Typography.Text>
      <Space direction="vertical" size={4} style={{ width: '100%', margin: '8px 0' }}>
        {isLoading ? <span style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>loading…</span>
          : error ? <ListError compact error={error} noun="vendor identity bindings" />
          : rows.length === 0 ? <span style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>no active binding — bind a vendor identity below</span>
          : rows.map(b => (
            <div key={b.id} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Tag color={BIND_COLOR[b.status]} style={{ fontSize: 11, margin: 0, minWidth: 64, textAlign: 'center' }}>{b.status}</Tag>
              <span style={{ fontSize: 13 }}>{b.provider}</span>
              <span style={MONO}>{b.subject}</span>
              <Tag style={{ fontSize: 10, margin: 0 }}>{b.purpose}</Tag>
              {b.status === 'proposed' && (
                <Button size="small" type="link" loading={ratify.isPending} onClick={() => ratify.mutate(b.id)}>ratify</Button>
              )}
              <Popconfirm title="Revoke binding?" description="Vendor access via this identity stops." okText="Revoke" okButtonProps={{ danger: true }} onConfirm={() => revoke.mutate(b.provider)}>
                <Button size="small" danger type="link" loading={revoke.isPending}>revoke</Button>
              </Popconfirm>
            </div>
          ))}
      </Space>
      <Form form={form} layout="inline" initialValues={{ provider: 'google', purpose: 'resource_access' }} onFinish={(v) => bind.mutate(v)} style={{ rowGap: 8 }}>
        <Form.Item name="provider" rules={[{ required: true }]}><Input placeholder="provider (google)" style={{ width: 130 }} /></Form.Item>
        <Form.Item name="subject" rules={[{ required: true }]}><Input placeholder="vendor identity (email / SA)" style={{ width: 260, ...MONO }} /></Form.Item>
        <Form.Item name="purpose"><Select style={{ width: 150 }} options={['resource_access', 'authentication'].map(p => ({ value: p, label: p }))} /></Form.Item>
        <Form.Item name="reason"><Input placeholder="reason (optional)" style={{ width: 160 }} /></Form.Item>
        <Form.Item><Button type="primary" icon={<LinkOutlined />} htmlType="submit" loading={bind.isPending}>Bind</Button></Form.Item>
      </Form>
    </div>
  );
}

// A binding is a declaration that "this resident is that vendor principal"; this is the secret that proves it, so the capability differs (credential:write).
function Credentials({ agentId, residentOrg }: { agentId: string; residentOrg: string | null }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm<{ adapter: string; kind: string; secret: string; expires_days: number; reason?: string }>();
  const key = ['agent-credentials', agentId];
  const base = `/api/service-agents/${encodeURIComponent(agentId)}/credentials`;
  const [showRevoked, setShowRevoked] = useState(false);

  const { data, isLoading, error } = useQuery<{ rows: CredentialRow[] }>({ queryKey: key, queryFn: () => apiJson(`${base}?all=1`) });
  const invalidate = () => qc.invalidateQueries({ queryKey: key });
  // The list is filtered by the token's organization — if it differs from the resident's, this resident's credentials may not show.
  const tokenOrg = decodeTokenOrg(getAuthToken());
  const orgMismatch = !!tokenOrg && !!residentOrg && tokenOrg !== residentOrg;

  const put = useMutation({
    mutationFn: (body: object) => apiJson<{ fingerprint: string; rotated_from: string | null }>(base, { method: 'POST', body }),
    // Shows a fingerprint, not the value — the value is never shown again.
    onSuccess: (r) => { message.success(`${r.rotated_from ? 'rotated' : 'stored'} — fingerprint ${r.fingerprint}`); form.resetFields(); invalidate(); },
    onError: (err: Error) => message.error(isForbidden(err) ? `not permitted — ${err.message}` : `store failed: ${err.message}`),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => apiJson(`${base}/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSuccess: () => { message.success('revoked'); invalidate(); },
    onError: (err: Error) => message.error(`revoke failed: ${err.message}`),
  });

  const allRows = data?.rows ?? [];
  const activeRows = allRows.filter(c => c.status === 'active');
  const revokedRows = allRows.filter(c => c.status !== 'active');
  const rows = showRevoked ? allRows : activeRows;
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

  return (
    <div style={{ padding: '8px 4px' }}>
      <Typography.Text style={{ fontSize: 12, fontWeight: 600, color: uiTokens.inkSubtle, letterSpacing: '0.4px' }}>
        VENDOR CREDENTIALS
      </Typography.Text>
      <Typography.Paragraph style={{ fontSize: 12, color: uiTokens.inkSubtle, margin: '4px 0 8px' }}>
        Stored encrypted (AES-256-GCM, server KEK) — the value is never shown again, only its fingerprint.
        Expiry is required; storing again rotates and revokes the previous one.
        {residentOrg ? ` Stored under this resident's org: ${residentOrg}.` : ''}
      </Typography.Paragraph>
      {orgMismatch && (
        <Typography.Paragraph style={{ fontSize: 12, color: uiTokens.warning, margin: '0 0 8px' }}>
          {`Your token is scoped to org ${tokenOrg}, but this resident belongs to org ${residentOrg}. The list below shows ${tokenOrg}'s credentials only, so this resident's credentials may not appear here.`}
        </Typography.Paragraph>
      )}
      <Space direction="vertical" size={4} style={{ width: '100%', marginBottom: 8 }}>
        {isLoading ? <span style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>loading…</span>
          : error ? <ListError compact error={error} noun="credentials" />
          : rows.length === 0 ? <span style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>no active credential — this resident gets no adapter tools that need one</span>
          : rows.map(cr => (
            <div key={cr.id} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Tag color={cr.status !== 'active' ? 'default' : cr.expired ? 'red' : 'green'} style={{ fontSize: 11, margin: 0, minWidth: 64, textAlign: 'center' }}>{cr.status !== 'active' ? cr.status : cr.expired ? 'expired' : cr.status}</Tag>
              <span style={{ fontSize: 13 }}>{cr.adapter}</span>
              <Tag style={{ fontSize: 10, margin: 0 }}>{cr.kind}</Tag>
              <span style={MONO}>fp {cr.fingerprint ?? '—'}</span>
              {cr.status === 'active'
                ? <span style={MONO}>expires {day(cr.expires_at)}</span>
                : <span style={MONO}>{`revoked ${cr.revoked_at ? day(cr.revoked_at) : '—'}${cr.revoked_by ? ` by ${cr.revoked_by}` : ''}`}</span>}
              <span style={MONO}>last used {cr.last_used_at ? day(cr.last_used_at) : 'never'}</span>
              {cr.org_id && residentOrg && cr.org_id !== residentOrg && <Tag color="orange" style={{ fontSize: 10, margin: 0 }}>{`org ${cr.org_id}`}</Tag>}
              {cr.status === 'active' && (
                <Popconfirm title="Revoke credential?" description="This resident stops acting as its vendor identity." okText="Revoke" okButtonProps={{ danger: true }} onConfirm={() => revoke.mutate(cr.id)}>
                  <Button size="small" danger type="link" loading={revoke.isPending}>revoke</Button>
                </Popconfirm>
              )}
            </div>
          ))}
        {revokedRows.length > 0 && (
          <Button size="small" type="link" style={{ paddingLeft: 0 }} onClick={() => setShowRevoked(v => !v)}>
            {showRevoked ? `hide ${revokedRows.length} revoked` : `${revokedRows.length} revoked — show`}
          </Button>
        )}
      </Space>
      <Form form={form} layout="inline" initialValues={{ adapter: 'google_drive', kind: 'sa_key', expires_days: 90 }} onFinish={(v) => put.mutate(v)} style={{ rowGap: 8 }}>
        <Form.Item name="adapter" rules={[{ required: true }]}><Input placeholder="adapter" style={{ width: 130 }} /></Form.Item>
        <Form.Item name="kind"><Select style={{ width: 140 }} options={['sa_key', 'oauth_refresh', 'raw_token'].map(k => ({ value: k, label: k }))} /></Form.Item>
        <Form.Item name="secret" rules={[{ required: true }]} style={{ flex: '1 1 260px' }}>
          <Input.Password placeholder="paste key material (never displayed again)" style={{ ...MONO }} />
        </Form.Item>
        <Form.Item name="expires_days" rules={[{ required: true, message: 'expiry required' }]}>
          <InputNumber min={1} max={365} style={{ width: 110 }} addonAfter="days" />
        </Form.Item>
        <Form.Item name="reason"><Input placeholder="reason (optional)" style={{ width: 150 }} /></Form.Item>
        <Form.Item><Button type="primary" icon={<KeyOutlined />} htmlType="submit" loading={put.isPending}>Store</Button></Form.Item>
      </Form>
    </div>
  );
}

function PageHeader({ count, onCreate }: { count: number | null; onCreate: () => void }) {
  return (
    <div style={{ padding: '20px 0', borderBottom: `1px solid ${uiTokens.hairline}`, marginBottom: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
        <div>
          <Typography.Title level={3} style={{ margin: 0, fontWeight: 600, letterSpacing: '-0.6px', color: uiTokens.ink }}>
            Service agents
          </Typography.Title>
          <Typography.Text style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
            {count ?? '—'} registered — internal principals + governed vendor identity bindings (identity:bind)
          </Typography.Text>
        </div>
        <Button type="primary" icon={<PlusOutlined />} onClick={onCreate}>Register agent</Button>
      </div>
    </div>
  );
}

export function ServiceAgents() {
  const [createOpen, setCreateOpen] = useState(false);
  const qc = useQueryClient();
  const { message } = AntApp.useApp();
  const { data, isLoading, error } = useQuery<{ rows: AgentRow[] }>({
    queryKey: ['service-agents'],
    queryFn: () => apiJson('/api/service-agents'),
  });

  const standing = useMutation({
    mutationFn: ({ id, standing }: { id: string; standing: boolean }) =>
      apiJson(`/api/service-agents/${encodeURIComponent(id)}/standing`, { method: 'POST', body: { standing } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['service-agents'] }),
    onError: (e: Error) => message.error(e.message),
  });

  // running/stalled is judged by last_seen (a ping within 5 minutes = running) — without an execution_profile it cannot run continuously.
  const LIVENESS_MS = 5 * 60_000;
  const runState = (r: AgentRow): 'running' | 'stalled' | null => {
    if (!r.standing) return null;
    return r.last_seen_at != null && Date.now() - r.last_seen_at <= LIVENESS_MS ? 'running' : 'stalled';
  };

  const columns = [
    { title: 'AGENT', dataIndex: 'agent_id', render: (id: string) => <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><RobotOutlined style={{ color: uiTokens.inkSubtle }} /><span style={{ fontSize: 13, fontWeight: 500 }}>{id}</span></span> },
    { title: 'KIND', dataIndex: 'kind', width: 100, render: (k: string) => <Tag color={KIND_COLOR[k] ?? 'default'} style={{ fontSize: 11 }}>{k}</Tag> },
    { title: 'NAME', dataIndex: 'display_name', render: (n: string | null) => n ?? <span style={{ color: uiTokens.inkSubtle }}>—</span> },
    {
      title: 'STANDING', width: 150, render: (_: unknown, r: AgentRow) => {
        const st = runState(r);
        return (
          <Space size={8}>
            <Tooltip title={r.execution_profile ? `backend: ${r.backend ?? '—'}` : 'no execution_profile — not a runnable worker'}>
              <Switch size="small" checked={r.standing} disabled={!r.execution_profile || standing.isPending}
                onChange={(v) => standing.mutate({ id: r.agent_id, standing: v })} />
            </Tooltip>
            {st === 'running' && <Tag color="green" style={{ fontSize: 11 }}>running</Tag>}
            {st === 'stalled' && <Tag color="red" style={{ fontSize: 11 }}>not running</Tag>}
          </Space>
        );
      },
    },
    { title: 'PURPOSE', dataIndex: 'purpose', render: (p: string | null) => p ?? <span style={{ color: uiTokens.inkSubtle }}>—</span> },
  ];

  return (
    <div>
      <PageHeader count={error ? null : data?.rows.length ?? 0} onCreate={() => setCreateOpen(true)} />
      <Table<AgentRow>
        loading={isLoading}
        rowKey="agent_id"
        columns={columns}
        dataSource={data?.rows ?? []}
        pagination={{ pageSize: 25, showSizeChanger: false }}
        size="small"
        expandable={{
          expandedRowRender: (r) => (
            <div>
              <div style={{ padding: '4px 4px 8px' }}>
                <Typography.Text style={{ fontSize: 12, fontWeight: 600, color: uiTokens.inkSubtle, letterSpacing: '0.4px' }}>EXECUTION PROFILE</Typography.Text>
                <div style={{ marginTop: 4 }}>
                  {r.execution_profile
                    ? <pre style={{ ...MONO, margin: 0, whiteSpace: 'pre-wrap' }}>{JSON.stringify(r.execution_profile, null, 2)}</pre>
                    : <span style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>none — deterministic actor (no LLM runtime)</span>}
                </div>
              </div>
              <div style={{ borderTop: `1px solid ${uiTokens.hairline}`, margin: '4px 0' }} />
              <Bindings agentId={r.agent_id} />
              <div style={{ borderTop: `1px solid ${uiTokens.hairline}`, margin: '4px 0' }} />
              <Credentials agentId={r.agent_id} residentOrg={r.org_id ?? null} />
            </div>
          ),
          rowExpandable: () => true,
        }}
        locale={{ emptyText: emptyOr(error, 'service agents', <Empty description="No service agents — register one to bind vendor ACLs" />) }}
      />
      <CreateAgentModal open={createOpen} onClose={() => setCreateOpen(false)} />
    </div>
  );
}
