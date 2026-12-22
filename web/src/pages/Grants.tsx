import { useState } from 'react';
import { Typography, Button, Tabs, Tag, Card, Empty, Modal, Form, Input, App as AntApp, Popconfirm, Space } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson } from '../auth';
import { uiTokens } from '../theme';
import { LoadMoreButton, loadedWindow, lastPageMore, windowLine, type ListWindow } from '../listWindow';
import { ListError } from '../listError';

interface UagRow {
  user_id: string;
  agent_id: string;
  granted_at: number;
  revoked_at: number | null;
  granted_by: string;
}

/** Choose by granted_at without relying on the server's order — a re-grant is a new row, so if an old row won, an active grant would show as revoked. */
interface GrantsPage { rows: UagRow[]; total: number; window?: ListWindow; has_more?: boolean }

function latestByPair(rows: readonly UagRow[]): Map<string, UagRow> {
  const out = new Map<string, UagRow>();
  for (const r of rows) {
    const k = `${r.user_id}::${r.agent_id}`;
    const cur = out.get(k);
    if (!cur || r.granted_at > cur.granted_at) out.set(k, r);
  }
  return out;
}

function PageHeader({ count, onAdd }: { count: number | null; onAdd: () => void }) {
  return (
    <div style={{ padding: '20px 0', borderBottom: `1px solid ${uiTokens.hairline}`, marginBottom: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
        <div>
          <Typography.Title level={3} style={{ margin: 0, fontWeight: 600, letterSpacing: '-0.6px', color: uiTokens.ink }}>
            Grants matrix
          </Typography.Title>
          <Typography.Text style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
            {count ?? '—'} user → agent pairs tracked. Who can access what.
          </Typography.Text>
        </div>
        <Button type="primary" icon={<PlusOutlined />} onClick={onAdd}>Add grant</Button>
      </div>
    </div>
  );
}

function AddGrantModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm<{ agent_id: string }>();
  // The server keeps the grant under the organization in the signed-in token, so the form names only the agent.
  const mut = useMutation({
    mutationFn: (body: { agent_id: string }) =>
      apiJson('/api/grants/uag', { method: 'POST', body }),
    onSuccess: () => {
      message.success('grant added');
      qc.invalidateQueries({ queryKey: ['grants'] });
      qc.invalidateQueries({ queryKey: ['audit'] });
      form.resetFields();
      onClose();
    },
    onError: (err: Error) => message.error(`grant failed: ${err.message}`),
  });
  return (
    <Modal title="Add grant (user → agent)" open={open} onCancel={onClose} footer={null}>
      <Form form={form} layout="vertical" onFinish={(v) => mut.mutate(v)}>
        <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
          The grant is kept under your organization — the one your sign-in belongs to.
        </Typography.Paragraph>
        <Form.Item label="Agent ID" name="agent_id" rules={[{ required: true }]} extra="agent:<name> for LLM, ext:<name> for external, or plain name for human">
          <Input placeholder="agent:pat" />
        </Form.Item>
        <Form.Item style={{ marginBottom: 0 }}>
          <Space>
            <Button onClick={onClose}>Cancel</Button>
            <Button type="primary" htmlType="submit" loading={mut.isPending}>Grant</Button>
          </Space>
        </Form.Item>
      </Form>
    </Modal>
  );
}

function Matrix({ rows }: { rows: UagRow[] }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const revoke = useMutation({
    mutationFn: (body: { user_id: string; agent_id: string }) =>
      apiJson('/api/grants/uag', { method: 'DELETE', body }),
    onSuccess: () => {
      message.success('revoked');
      qc.invalidateQueries({ queryKey: ['grants'] });
      qc.invalidateQueries({ queryKey: ['audit'] });
    },
    onError: (err: Error) => message.error(`revoke failed: ${err.message}`),
  });

  if (rows.length === 0) {
    return <Empty description="No grants yet" />;
  }
  const users = Array.from(new Set(rows.map(r => r.user_id))).sort();
  const agents = Array.from(new Set(rows.map(r => r.agent_id))).sort();
  const lookup = latestByPair(rows);

  const cell = (u: string, a: string) => {
    const row = lookup.get(`${u}::${a}`);
    if (!row) return <span style={{ color: uiTokens.inkTertiary, fontSize: 11 }}>—</span>;
    if (row.revoked_at) {
      return (
        <Tag style={{ background: uiTokens.surface2, color: uiTokens.inkSubtle, textDecoration: 'line-through', fontSize: 11 }}>
          revoked
        </Tag>
      );
    }
    return (
      <Popconfirm
        title={`Revoke grant ${u} → ${a}?`}
        onConfirm={() => revoke.mutate({ user_id: u, agent_id: a })}
        okText="Revoke" okButtonProps={{ danger: true }}
      >
        <Tag color={uiTokens.primary} style={{ borderColor: 'transparent', fontSize: 11, cursor: 'pointer' }}>active</Tag>
      </Popconfirm>
    );
  };

  return (
    <Card style={{ borderColor: uiTokens.hairline, overflow: 'auto' }} bodyStyle={{ padding: 0 }}>
      <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 13 }}>
        <thead>
          <tr style={{ background: uiTokens.surface1 }}>
            <th style={th}>USER ↓ / AGENT →</th>
            {agents.map(a => <th key={a} style={th}>{a}</th>)}
          </tr>
        </thead>
        <tbody>
          {users.map(u => (
            <tr key={u} style={{ borderTop: `1px solid ${uiTokens.hairline}` }}>
              <td style={{ ...td, fontWeight: 500 }}>{u}</td>
              {agents.map(a => <td key={a} style={td}>{cell(u, a)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

const th: React.CSSProperties = {
  padding: '10px 12px',
  textAlign: 'left',
  fontSize: 11,
  fontWeight: 500,
  color: uiTokens.inkSubtle,
  letterSpacing: '0.3px',
  textTransform: 'uppercase',
  fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace",
};
const td: React.CSSProperties = {
  padding: '8px 12px',
  fontSize: 13,
  color: uiTokens.inkMuted,
};

export function Grants() {
  const [addOpen, setAddOpen] = useState(false);
  // Rows are grant history, so the header counts pairs — only the latest part of the history comes, so say so when more exist.
  const grantsQ = useInfiniteQuery({
    queryKey: ['grants', 'uag'],
    queryFn: ({ pageParam }) => apiJson<GrantsPage>(pageParam ? `/api/grants/uag?offset=${pageParam}` : '/api/grants/uag'),
    initialPageParam: 0,
    getNextPageParam: (last, _all, lastParam) => (last.window?.more ? lastParam + (last.rows?.length ?? 0) : undefined),
  });
  const { isLoading } = grantsQ;
  const pages = grantsQ.data?.pages ?? [];
  const rows = pages.flatMap(p => p.rows ?? []);
  const pairs = latestByPair(rows);
  const active = [...pairs.values()].filter(r => !r.revoked_at).length;
  const win = loadedWindow(pages[0]?.window, rows.length, lastPageMore(pages, grantsQ.hasNextPage));
  const capped = win ? win.more : pages[0]?.has_more === true;

  return (
    <div>
      <PageHeader count={grantsQ.error ? null : pairs.size} onAdd={() => setAddOpen(true)} />
      {capped && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12, color: uiTokens.warning, marginBottom: 8 }}>
          <span>
            {win
              ? `${windowLine(win, 'grant records')} — a pair whose records are all older is missing from the matrix`
              : `Only the newest ${rows.length} grant records are shown — a pair whose records are all older is missing from the matrix`}
          </span>
          {grantsQ.hasNextPage && (
            <LoadMoreButton label="Load older records" onClick={() => { void grantsQ.fetchNextPage(); }} loading={grantsQ.isFetchingNextPage} remaining={win?.omitted} />
          )}
        </div>
      )}
      <Tabs
        items={[
          { key: 'uag', label: grantsQ.error ? 'User → Agent' : `User → Agent (${pairs.size} pairs · ${active} active)`, children: isLoading ? <div>Loading…</div> : grantsQ.error ? <ListError error={grantsQ.error} noun="grants" /> : <Matrix rows={rows} /> },
          { key: 'agr', label: 'Agent → Resource', children: <Empty description="Coming soon" /> },
          { key: 'belief', label: 'Belief perms', children: <Empty description="Coming soon" /> },
        ]}
      />
      <AddGrantModal open={addOpen} onClose={() => setAddOpen(false)} />
    </div>
  );
}
