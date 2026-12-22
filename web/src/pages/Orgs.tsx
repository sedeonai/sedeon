import { useState } from 'react';
import { Typography, Table, Empty, Button, Modal, Form, Input, App as AntApp, Popconfirm, Space, Tag, Tooltip } from 'antd';
import { PlusOutlined, TeamOutlined, KeyOutlined, SlackOutlined } from '@ant-design/icons';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, ApiError } from '../auth';
import { uiTokens } from '../theme';
import { emptyOr, ListError } from '../listError';

interface OrgRow { id: string; name: string; created_at: number; member_count: number }
interface MemberRow { agent_id: string; joined_at: number }

const MONO: React.CSSProperties = { fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12, color: uiTokens.inkSubtle };

function CreateOrgModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm<{ id: string; name?: string }>();

  const mut = useMutation({
    mutationFn: (body: { id: string; name?: string }) => apiJson('/api/orgs', { method: 'POST', body }),
    onSuccess: () => {
      message.success('org created');
      qc.invalidateQueries({ queryKey: ['orgs'] });
      form.resetFields();
      onClose();
    },
    onError: (err: Error) => message.error(`create failed: ${err.message}`),
  });

  return (
    <Modal title="Create org" open={open} onCancel={() => { form.resetFields(); onClose(); }} footer={null} width={480}>
      <Form form={form} layout="vertical" onFinish={(v) => mut.mutate(v)}>
        <Form.Item
          label="Org id" name="id"
          rules={[{ required: true, message: 'org id required' }]}
          extra="stable identifier, e.g. org:acme"
        >
          <Input placeholder="org:acme" />
        </Form.Item>
        <Form.Item label="Display name" name="name" extra="optional, defaults to the id">
          <Input placeholder="Acme Inc" />
        </Form.Item>
        <Form.Item style={{ marginBottom: 0 }}>
          <Space>
            <Button onClick={() => { form.resetFields(); onClose(); }}>Cancel</Button>
            <Button type="primary" htmlType="submit" loading={mut.isPending}>Create</Button>
          </Space>
        </Form.Item>
      </Form>
    </Modal>
  );
}

function Members({ orgId }: { orgId: string }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [agentId, setAgentId] = useState('');

  const { data, isLoading, error } = useQuery<{ rows: MemberRow[] }>({
    queryKey: ['org-members', orgId],
    queryFn: () => apiJson(`/api/orgs/${encodeURIComponent(orgId)}/members`),
  });

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['org-members', orgId] });
    qc.invalidateQueries({ queryKey: ['orgs'] });
  };

  const add = useMutation({
    mutationFn: (agent_id: string) => apiJson(`/api/orgs/${encodeURIComponent(orgId)}/members`, { method: 'POST', body: { agent_id } }),
    onSuccess: () => { setAgentId(''); invalidate(); },
    onError: (err: Error) => message.error(`add failed: ${err.message}`),
  });

  const remove = useMutation({
    mutationFn: (agent_id: string) => apiJson(`/api/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(agent_id)}`, { method: 'DELETE' }),
    onSuccess: () => invalidate(),
    onError: (err: Error) => message.error(`remove failed: ${err.message}`),
  });

  return (
    <div style={{ padding: '8px 4px' }}>
      <Space style={{ marginBottom: 10 }} wrap>
        {isLoading ? <span style={{ color: uiTokens.inkSubtle }}>loading…</span>
          : error ? <ListError compact error={error} noun="members" />
          : (data?.rows ?? []).length === 0 ? <span style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>no members yet</span>
          : (data?.rows ?? []).map(m => (
            <Popconfirm key={m.agent_id} title={`Remove ${m.agent_id}?`} onConfirm={() => remove.mutate(m.agent_id)} okText="Remove" okButtonProps={{ danger: true }}>
              <Tag closable onClose={(e) => e.preventDefault()} style={{ background: uiTokens.surface2, borderColor: 'transparent', fontSize: 12, padding: '2px 8px', cursor: 'pointer' }}>
                <span style={MONO}>{m.agent_id}</span>
              </Tag>
            </Popconfirm>
          ))}
      </Space>
      <Space.Compact style={{ width: '100%', maxWidth: 420 }}>
        <Input
          placeholder="agent:newmember"
          value={agentId}
          onChange={(e) => setAgentId(e.target.value)}
          onPressEnter={() => agentId.trim() && add.mutate(agentId.trim())}
        />
        <Button type="primary" loading={add.isPending} disabled={!agentId.trim()} onClick={() => add.mutate(agentId.trim())}>
          Add member
        </Button>
      </Space.Compact>
    </div>
  );
}

interface KeyRow { kid: string; status: 'active' | 'retiring' | 'retired'; created_at: number; retiring_at: number | null; retired_at: number | null }

const KEY_STATUS_COLOR: Record<KeyRow['status'], string> = { active: 'green', retiring: 'orange', retired: 'default' };

function Keys({ orgId }: { orgId: string }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();

  const { data, isLoading, error } = useQuery<{ rows: KeyRow[] }>({
    queryKey: ['org-keys', orgId],
    queryFn: () => apiJson(`/api/orgs/${encodeURIComponent(orgId)}/keys`),
  });

  const rotate = useMutation<{ kid: string }, Error, void>({
    mutationFn: () => apiJson(`/api/orgs/${encodeURIComponent(orgId)}/keys/rotate`, { method: 'POST' }) as Promise<{ kid: string }>,
    onSuccess: (r) => {
      message.success(`rotated → ${r.kid}`);
      qc.invalidateQueries({ queryKey: ['org-keys', orgId] });
    },
    onError: (err) => message.error(
      err instanceof ApiError && err.status === 503 ? 'rotation unavailable: server has no KEK (set SEDEON_KEK)' : `rotate failed: ${err.message}`,
    ),
  });

  const rows = data?.rows ?? [];
  const active = rows.find(k => k.status === 'active');

  return (
    <div style={{ padding: '8px 4px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
        <Typography.Text style={{ fontSize: 12, fontWeight: 600, color: uiTokens.inkSubtle, letterSpacing: '0.4px' }}>
          SIGNING KEYS
        </Typography.Text>
        <Popconfirm
          title="Rotate signing key?"
          description="New tokens use the new key. The current key keeps verifying until it's pruned."
          okText="Rotate" onConfirm={() => rotate.mutate()}
        >
          <Button size="small" icon={<KeyOutlined />} loading={rotate.isPending}>
            {active ? 'Rotate key' : 'Create key'}
          </Button>
        </Popconfirm>
      </div>
      <Space direction="vertical" size={4} style={{ width: '100%' }}>
        {isLoading ? <span style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>loading…</span>
          : error ? <ListError compact error={error} noun="signing keys" />
          : rows.length === 0 ? <span style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>no per-org key — tokens use the global signing key</span>
          : rows.map(k => (
            <div key={k.kid} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Tag color={KEY_STATUS_COLOR[k.status]} style={{ fontSize: 11, margin: 0, minWidth: 64, textAlign: 'center' }}>{k.status}</Tag>
              <span style={MONO}>{k.kid}</span>
              <span style={{ ...MONO, color: uiTokens.inkSubtle }}>{new Date(k.created_at).toISOString().slice(0, 19).replace('T', ' ')}</span>
            </div>
          ))}
      </Space>
    </div>
  );
}

interface SlackInstallRow {
  installed: boolean;
  slack_team_id?: string;
  team_name?: string | null;
  bot_user_id?: string | null;
  created_at?: number;
  count?: number;
  installs?: Array<{ slack_team_id: string; team_name: string | null; bot_user_id: string | null; created_at: number }>;
}

// Two steps — given only xoxb-, verify with Slack auth.test and extract the metadata; save after the preview is confirmed.
interface VerifyResult { ok: boolean; slack_team_id?: string; team_name?: string; bot_user_id?: string; error?: string }

function SlackInstallModal({ open, orgId, onClose }: { open: boolean; orgId: string; onClose: () => void }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [token, setToken] = useState('');
  const [preview, setPreview] = useState<VerifyResult | null>(null);

  function reset() { setToken(''); setPreview(null); }

  const verify = useMutation<VerifyResult, Error, string>({
    mutationFn: (bot_token) => apiJson(`/api/orgs/${encodeURIComponent(orgId)}/slack/install/verify`,
      { method: 'POST', body: { bot_token } }),
    onSuccess: (r) => {
      if (r.ok) setPreview(r);
      else message.error(`Slack rejected the token: ${r.error ?? 'unknown'}`);
    },
    onError: (err) => message.error(`verify failed: ${err.message}`),
  });

  const install = useMutation({
    mutationFn: () => apiJson(`/api/orgs/${encodeURIComponent(orgId)}/slack/install`, {
      method: 'POST',
      body: {
        slack_team_id: preview!.slack_team_id, bot_token: token,
        team_name: preview!.team_name, bot_user_id: preview!.bot_user_id,
      },
    }),
    onSuccess: () => {
      message.success(`Slack workspace ${preview?.team_name ?? ''} installed`);
      qc.invalidateQueries({ queryKey: ['org-slack-install', orgId] });
      reset();
      onClose();
    },
    onError: (err: Error) => message.error(
      err instanceof ApiError && err.status === 503 ? 'install unavailable: server has no KEK (contact your sedeon operator)' : `install failed: ${err.message}`,
    ),
  });

  function close() { reset(); onClose(); }
  const canVerify = token.trim().startsWith('xoxb-');

  return (
    <Modal title="Install Slack workspace" open={open} onCancel={close} footer={null} width={540}>
      <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 13, marginBottom: 12 }}>
        Connect your Slack workspace so this org receives two-way bot delivery (DM notifications, [Ack] buttons, thread replies).
      </Typography.Paragraph>

      <div style={{ padding: '10px 12px', background: uiTokens.surface2, border: `1px solid ${uiTokens.hairline}`, borderRadius: 6, marginBottom: 16 }}>
        <Typography.Text strong style={{ display: 'block', fontSize: 12, color: uiTokens.inkSubtle, letterSpacing: '0.3px', marginBottom: 6 }}>
          HOW TO GET A BOT TOKEN
        </Typography.Text>
        <ol style={{ margin: 0, paddingLeft: 18, color: uiTokens.inkMuted, fontSize: 13 }}>
          <li>Open <a href="https://api.slack.com/apps" target="_blank" rel="noreferrer">api.slack.com/apps</a> and pick the <b>sedeon</b> Slack app (your service operator set this up).</li>
          <li>Open <b>OAuth & Permissions</b> → click <b>Install to Workspace</b> for the workspace you want to connect.</li>
          <li>Copy the <b>Bot User OAuth Token</b> (starts with <code>xoxb-</code>) and paste it below.</li>
        </ol>
      </div>

      <Typography.Text strong style={{ display: 'block', marginBottom: 6, fontSize: 13 }}>Bot token</Typography.Text>
      <Input.Password
        value={token}
        onChange={(e) => { setToken(e.target.value); setPreview(null); }}
        placeholder="xoxb-..."
        style={MONO}
        disabled={install.isPending}
        autoFocus
      />
      <Typography.Text type={canVerify || !token ? 'secondary' : 'danger'} style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
        {!token ? 'paste the xoxb- token to continue' : canVerify ? 'click Verify — we ask Slack to confirm the token before saving' : 'must start with xoxb-'}
      </Typography.Text>

      {preview && preview.ok && (
        <div style={{ marginTop: 14, padding: '10px 12px', background: uiTokens.surface2, border: `1px solid ${uiTokens.hairlineStrong}`, borderRadius: 6 }}>
          <Typography.Text strong style={{ display: 'block', fontSize: 12, color: uiTokens.success, letterSpacing: '0.3px', marginBottom: 6 }}>
            VERIFIED · about to install
          </Typography.Text>
          <div style={{ fontSize: 13, color: uiTokens.ink, lineHeight: 1.7 }}>
            <div>Workspace: <b>{preview.team_name ?? '(no name)'}</b> · <span style={MONO}>{preview.slack_team_id}</span></div>
            <div>Bot user: <span style={MONO}>{preview.bot_user_id ?? '(none)'}</span></div>
          </div>
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 }}>
        <Button onClick={close} disabled={install.isPending}>Cancel</Button>
        {preview?.ok ? (
          <Button type="primary" loading={install.isPending} onClick={() => install.mutate()}>
            Install
          </Button>
        ) : (
          <Button type="primary" loading={verify.isPending} disabled={!canVerify} onClick={() => verify.mutate(token.trim())}>
            Verify with Slack
          </Button>
        )}
      </div>
    </Modal>
  );
}

function SlackInstall({ orgId }: { orgId: string }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);

  const { data, isLoading, error } = useQuery<SlackInstallRow>({
    queryKey: ['org-slack-install', orgId],
    queryFn: () => apiJson(`/api/orgs/${encodeURIComponent(orgId)}/slack/install`),
  });

  const uninstall = useMutation({
    mutationFn: () => apiJson<{ ok: boolean; removed?: string[] }>(`/api/orgs/${encodeURIComponent(orgId)}/slack/install`, { method: 'DELETE' }),
    onSuccess: (r) => {
      message.success(r.removed ? (r.removed.length ? `Uninstalled: ${r.removed.join(', ')}` : 'Nothing was installed') : 'Slack workspace uninstalled');
      qc.invalidateQueries({ queryKey: ['org-slack-install', orgId] });
    },
    onError: (err: Error) => message.error(`uninstall failed: ${err.message}`),
  });

  const installed = data?.installed === true;
  const count = data?.count ?? (installed ? 1 : 0);

  return (
    <div style={{ padding: '8px 4px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
        <Typography.Text style={{ fontSize: 12, fontWeight: 600, color: uiTokens.inkSubtle, letterSpacing: '0.4px' }}>
          SLACK WORKSPACE
        </Typography.Text>
        {installed ? (
          <Popconfirm
            title={count > 1 ? `Uninstall all ${count} Slack workspaces?` : 'Uninstall Slack workspace?'}
            description="The bot token is deleted; two-way Slack stops for this org. Reversible by re-installing."
            okText="Uninstall" okButtonProps={{ danger: true }} onConfirm={() => uninstall.mutate()}
          >
            <Button size="small" danger icon={<SlackOutlined />} loading={uninstall.isPending}>
              Uninstall
            </Button>
          </Popconfirm>
        ) : (
          <Button size="small" icon={<SlackOutlined />} onClick={() => setModalOpen(true)}>
            Install
          </Button>
        )}
      </div>
      {isLoading ? (
        <span style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>loading…</span>
      ) : error ? (
        <ListError compact error={error} noun="the Slack install" />
      ) : !installed ? (
        <span style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
          no Slack workspace — install to enable two-way bot for this org
        </span>
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Tag color="success" style={{ fontSize: 11, margin: 0 }}>installed</Tag>
          {count > 1 && <Tag color="warning" style={{ fontSize: 11, margin: 0 }}>{`${count} workspaces installed`}</Tag>}
          {data?.team_name ? <span style={{ fontSize: 13, color: uiTokens.ink }}>{data.team_name}</span> : null}
          <span style={MONO}>{data?.slack_team_id}</span>
          {data?.bot_user_id ? (
            <Tooltip title="Bot user id (mention/self-filter)"><span style={MONO}>bot {data.bot_user_id}</span></Tooltip>
          ) : null}
          {data?.created_at ? (
            <span style={{ ...MONO, color: uiTokens.inkSubtle }}>
              {new Date(data.created_at).toISOString().slice(0, 19).replace('T', ' ')}
            </span>
          ) : null}
        </div>
      )}
      {installed && count > 1 && (data?.installs ?? []).length > 0 && (
        <div style={{ marginTop: 6 }}>
          {(data?.installs ?? []).map(i => (
            <div key={i.slack_team_id} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '2px 0' }}>
              <span style={{ fontSize: 13, color: uiTokens.ink }}>{i.team_name ?? '(no name)'}</span>
              <span style={MONO}>{i.slack_team_id}</span>
              {i.bot_user_id ? <span style={MONO}>{`bot ${i.bot_user_id}`}</span> : null}
              <span style={{ ...MONO, color: uiTokens.inkSubtle }}>{new Date(i.created_at).toISOString().slice(0, 19).replace('T', ' ')}</span>
            </div>
          ))}
        </div>
      )}
      <SlackInstallModal open={modalOpen} orgId={orgId} onClose={() => setModalOpen(false)} />
    </div>
  );
}

function PageHeader({ count, onCreate }: { count: number | null; onCreate: () => void }) {
  return (
    <div style={{ padding: '20px 0', borderBottom: `1px solid ${uiTokens.hairline}`, marginBottom: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
        <div>
          <Typography.Title level={3} style={{ margin: 0, fontWeight: 600, letterSpacing: '-0.6px', color: uiTokens.ink }}>
            Orgs
          </Typography.Title>
          <Typography.Text style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
            {count ?? '—'} tenant{count === 1 ? '' : 's'} — membership decides which org a token may be scoped to
          </Typography.Text>
        </div>
        <Button type="primary" icon={<PlusOutlined />} onClick={onCreate}>Create org</Button>
      </div>
    </div>
  );
}

function NameCell({ org }: { org: OrgRow }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(org.name);

  const mut = useMutation({
    mutationFn: (name: string) => apiJson(`/api/orgs/${encodeURIComponent(org.id)}`, { method: 'PUT', body: { name } }),
    onSuccess: () => { setEditing(false); qc.invalidateQueries({ queryKey: ['orgs'] }); },
    onError: (err: Error) => message.error(`rename failed: ${err.message}`),
  });

  const save = () => {
    const next = val.trim();
    if (!next || next === org.name) { setEditing(false); setVal(org.name); return; }
    mut.mutate(next);
  };

  if (editing) {
    return (
      <Input
        size="small" autoFocus value={val} style={{ maxWidth: 240 }}
        onChange={(e) => setVal(e.target.value)}
        onPressEnter={save} onBlur={save}
        disabled={mut.isPending}
      />
    );
  }
  const blank = org.name === org.id;
  return (
    <Tooltip title="Click to rename">
      <span
        onClick={() => { setVal(org.name); setEditing(true); }}
        style={{ fontSize: 13, cursor: 'pointer', color: blank ? uiTokens.inkSubtle : undefined }}
      >
        {blank ? '— rename' : org.name}
      </span>
    </Tooltip>
  );
}

export function Orgs() {
  const [createOpen, setCreateOpen] = useState(false);
  const { data, isLoading, error } = useQuery<{ rows: OrgRow[] }>({
    queryKey: ['orgs'],
    queryFn: () => apiJson('/api/orgs'),
  });

  const columns = [
    { title: 'ORG', dataIndex: 'id', render: (id: string) => <span style={{ fontSize: 13, fontWeight: 500 }}>{id}</span> },
    { title: 'NAME', dataIndex: 'name', render: (_: string, r: OrgRow) => <NameCell org={r} /> },
    {
      title: 'MEMBERS', dataIndex: 'member_count', width: 120,
      render: (n: number) => <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><TeamOutlined style={{ color: uiTokens.inkSubtle }} /><span style={{ fontSize: 13 }}>{n}</span></span>,
    },
    {
      title: 'CREATED', dataIndex: 'created_at', width: 170,
      render: (ts: number) => ts ? <span style={MONO}>{new Date(ts).toISOString().replace('T', ' ').slice(0, 19)}</span> : <span style={{ color: uiTokens.inkSubtle }}>(backfilled)</span>,
    },
  ];

  return (
    <div>
      <PageHeader count={error ? null : data?.rows.length ?? 0} onCreate={() => setCreateOpen(true)} />
      <Table<OrgRow>
        loading={isLoading}
        rowKey="id"
        columns={columns}
        dataSource={data?.rows ?? []}
        pagination={{ pageSize: 25, showSizeChanger: false }}
        size="small"
        expandable={{
          expandedRowRender: (r) => (
            <div>
              <Members orgId={r.id} />
              <div style={{ borderTop: `1px solid ${uiTokens.hairline}`, margin: '4px 0' }} />
              <Keys orgId={r.id} />
              <div style={{ borderTop: `1px solid ${uiTokens.hairline}`, margin: '4px 0' }} />
              <SlackInstall orgId={r.id} />
            </div>
          ),
          rowExpandable: () => true,
        }}
        locale={{ emptyText: emptyOr(error, 'organizations', <Empty description="No orgs yet — create one to scope tokens" />) }}
      />
      <CreateOrgModal open={createOpen} onClose={() => setCreateOpen(false)} />
    </div>
  );
}
