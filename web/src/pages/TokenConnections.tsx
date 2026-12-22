import { Typography, Table, Tag, Empty, Button, Popconfirm, App as AntApp } from 'antd';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson } from '../auth';
import { uiTokens } from '../theme';
import { emptyOr } from '../listError';

interface Connection {
  id: string; client_id: string; client_name: string | null; subject: string; approver: string; org_id: string;
  kind: 'self' | 'resident'; caps: string[];
  created_at: number; last_used_at: number; expires_at: number; not_after: number | null;
  ended_at: number | null; ended_by: string | null; end_reason: string | null;
  state: 'active' | 'ended' | 'expired';
}
interface ConnectionsPage { rows: Connection[]; total: number; more: boolean; limit: number }

const MONO: React.CSSProperties = { fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12, color: uiTokens.inkSubtle };
const at = (ms: number | null): React.ReactNode => ms ? <span style={MONO}>{new Date(ms).toISOString().replace('T', ' ').slice(0, 19)}</span> : '—';

/** MCP client connections of the organization — each renews its own short tokens, so they are listed here and not as tokens. */
export function TokenConnections() {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const q = useQuery<ConnectionsPage>({ queryKey: ['oauth-grants', 'org'], queryFn: () => apiJson('/api/oauth/grants?scope=org'), retry: false });
  const end = useMutation({
    mutationFn: (id: string) => apiJson(`/api/oauth/grants/${encodeURIComponent(id)}/revoke`, { method: 'POST' }),
    onSuccess: () => { message.success('connection ended'); void qc.invalidateQueries({ queryKey: ['oauth-grants'] }); void qc.invalidateQueries({ queryKey: ['audit'] }); },
    onError: (err: Error) => message.error(`end failed: ${err.message}`),
  });
  const rows = q.data?.rows ?? [];
  const activeCount = rows.filter((r) => r.state === 'active').length;

  const columns = [
    {
      title: 'STATUS', dataIndex: 'state', width: 100,
      render: (s: Connection['state']) => {
        const color = s === 'active' ? uiTokens.success : s === 'expired' ? uiTokens.warning : uiTokens.danger;
        return (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span style={{ width: 6, height: 6, borderRadius: '50%', background: color }} />
            <span style={{ fontSize: 12, fontWeight: 500, letterSpacing: '0.3px' }}>{s}</span>
          </span>
        );
      },
    },
    {
      title: 'CLIENT', dataIndex: 'client_name', width: 180,
      render: (n: string | null, r: Connection) => <span title={`client id ${r.client_id} — the name is given by the client`} style={{ fontSize: 13 }}>{n ?? 'Unnamed client'}</span>,
    },
    {
      title: 'ACTS AS', dataIndex: 'subject', width: 190,
      render: (s: string, r: Connection) => (
        <span style={{ fontSize: 13 }}>{s}{r.kind === 'resident' ? <Tag style={{ marginLeft: 6, fontSize: 11 }}>resident</Tag> : null}</span>
      ),
    },
    { title: 'APPROVED BY', dataIndex: 'approver', width: 170, render: (s: string) => <span style={MONO}>{s}</span> },
    {
      title: 'CAPS', dataIndex: 'caps',
      render: (caps: string[]) => caps.length === 0 ? '—' : (
        <span>{caps.map((c) => <Tag key={c} style={{ background: uiTokens.surface2, borderColor: 'transparent', fontSize: 11, marginRight: 4 }}>{c}</Tag>)}</span>
      ),
    },
    { title: 'LAST USED', dataIndex: 'last_used_at', width: 170, render: (ms: number) => at(ms) },
    {
      title: 'ENDS', dataIndex: 'expires_at', width: 170,
      render: (ms: number, r: Connection) => r.ended_at
        ? <span title={r.end_reason ?? undefined} style={{ ...MONO, color: uiTokens.danger }}>{new Date(r.ended_at).toISOString().replace('T', ' ').slice(0, 19)}</span>
        : <span title={r.not_after !== null ? 'when the sign-in token that approved it expires' : 'if unused until then'}>{at(r.not_after ?? ms)}</span>,
    },
    {
      title: '', dataIndex: 'action', width: 80,
      render: (_: unknown, r: Connection) => r.state !== 'active' ? null : (
        <Popconfirm title="End this connection?" description="The client stops at once and must be connected again." onConfirm={() => end.mutate(r.id)} okText="End" okButtonProps={{ danger: true }}>
          <Button size="small" danger ghost>End</Button>
        </Popconfirm>
      ),
    },
  ];

  return (
    <div style={{ marginTop: 28 }}>
      <Typography.Title level={5} style={{ margin: '0 0 4px', fontWeight: 600, color: uiTokens.ink }}>
        Connections{q.data ? ` (${activeCount} active)` : ''}
      </Typography.Title>
      <Typography.Paragraph style={{ fontSize: 13, color: uiTokens.inkSubtle, marginBottom: 10 }}>
        MCP clients a member connected through the sign-in flow. A connection renews its own short-lived tokens; ending it stops them at once.
        {q.data?.more ? ` Showing the latest ${q.data.limit} of ${q.data.total}.` : ''}
      </Typography.Paragraph>
      <Table<Connection>
        loading={q.isLoading}
        rowKey="id"
        columns={columns}
        dataSource={rows}
        pagination={{ pageSize: 25, showSizeChanger: false }}
        size="small"
        locale={{ emptyText: emptyOr(q.error, 'connections', <Empty description="No MCP client connections yet" />) }}
      />
    </div>
  );
}
