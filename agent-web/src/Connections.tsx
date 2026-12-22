import { Typography, Tag, Button, Space, Popconfirm, App as AntApp } from 'antd';
import { ApiOutlined } from '@ant-design/icons';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, type Me } from './auth';
import { uiTokens } from './theme';
import { localTime } from './util';

export interface Connection {
  id: string; client_id: string; client_name: string | null; subject: string; approver: string; org_id: string;
  kind: 'self' | 'resident'; caps: string[];
  created_at: number; last_used_at: number; expires_at: number; not_after: number | null;
  ended_at: number | null; ended_by: string | null; end_reason: string | null;
  state: 'active' | 'ended' | 'expired';
}
export interface ConnectionsPage { rows: Connection[]; total: number; more: boolean; limit: number }

const MONO: React.CSSProperties = { fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12 };

/** MCP clients connected as you, or connected as a resident with your approval. */
export function ConnectionsSection({ me }: { me: Me }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const q = useQuery<ConnectionsPage>({ queryKey: ['oauth-grants', 'mine'], queryFn: () => apiJson('/api/oauth/grants?scope=mine'), retry: false });
  const end = useMutation({
    mutationFn: (id: string) => apiJson(`/api/oauth/grants/${encodeURIComponent(id)}/revoke`, { method: 'POST' }),
    onSuccess: () => { message.success('Connection ended'); void qc.invalidateQueries({ queryKey: ['oauth-grants'] }); },
    onError: (e: Error) => message.error(e.message),
  });
  const rows = q.data?.rows ?? [];
  const active = rows.filter((r) => r.state === 'active');
  const closed = rows.filter((r) => r.state !== 'active').slice(0, 5);

  const line = (r: Connection) => (
    <div key={r.id} style={{ padding: '8px 10px', border: `1px solid ${uiTokens.hairline}`, borderRadius: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <Typography.Text strong style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {r.client_name ?? 'Unnamed client'}
        </Typography.Text>
        {r.state === 'active'
          ? (
            <Popconfirm title="End this connection?" description="The client stops at once and must be connected again." okText="End" okButtonProps={{ danger: true }} onConfirm={() => end.mutate(r.id)}>
              <Button size="small" danger ghost loading={end.isPending && end.variables === r.id}>End</Button>
            </Popconfirm>
          )
          : <Tag style={{ fontSize: 11 }}>{r.state}</Tag>}
      </div>
      <Typography.Text style={{ display: 'block', fontSize: 12, color: uiTokens.inkSubtle }}>
        {r.subject === me.sub
          ? (r.approver === me.sub ? 'as you' : <>as you · approved by <span style={MONO}>{r.approver}</span></>)
          : <>as <span style={MONO}>{r.subject}</span> · approved by you</>}
        {r.state === 'active'
          ? ` · last used ${localTime(r.last_used_at)} · ${r.not_after !== null ? `ends at ${localTime(r.not_after)} at the latest` : `ends if unused until ${localTime(r.expires_at)}`}`
          : r.ended_at ? ` · ended ${localTime(r.ended_at)}${r.end_reason ? ` — ${r.end_reason}` : ''}` : ` · expired ${localTime(r.expires_at)}`}
      </Typography.Text>
    </div>
  );

  return (
    <>
      <Typography.Text strong style={{ display: 'block', marginBottom: 4 }}>
        <ApiOutlined style={{ marginRight: 6 }} />Connections
      </Typography.Text>
      <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 13, marginBottom: 12 }}>
        MCP clients (such as Claude Code) you connected to sedeon. A client renews its own tokens until the connection is ended.
      </Typography.Paragraph>
      {q.isError
        ? <Typography.Text type="danger" style={{ fontSize: 12 }}>{`Could not list connections — ${(q.error as Error).message}`}</Typography.Text>
        : q.isLoading ? null
        : rows.length === 0
          ? <Typography.Text type="secondary" style={{ fontSize: 13 }}>No connections yet.</Typography.Text>
          : (
            <Space direction="vertical" style={{ width: '100%' }} size={6}>
              {active.map(line)}
              {closed.length > 0 ? <Typography.Text type="secondary" style={{ fontSize: 12, marginTop: 4 }}>Recently closed</Typography.Text> : null}
              {closed.map(line)}
              {q.data?.more ? <Typography.Text type="secondary" style={{ fontSize: 12 }}>{`Showing the latest ${q.data.limit} of ${q.data.total} connections.`}</Typography.Text> : null}
            </Space>
          )}
    </>
  );
}
