import { useState } from 'react';
import { Typography, Table, Tag, Empty, Button } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import { useInfiniteQuery } from '@tanstack/react-query';
import { apiJson } from '../auth';
import { OnboardingWizard } from '../components/OnboardingWizard';
import { uiTokens } from '../theme';
import { LoadMoreButton, type ListWindow } from '../listWindow';
import { emptyOr } from '../listError';

interface AgentRow {
  agent_id: string;
  sent: number;
  recv: number;
  beliefs: number;
  granted: boolean;
  revoked_at: number | null;
}

const MONO: React.CSSProperties = {
  fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace",
  fontSize: 12,
  color: uiTokens.inkSubtle,
};

const NUM: React.CSSProperties = {
  fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace",
  fontSize: 13,
  color: uiTokens.ink,
  textAlign: 'right',
};

const columns = [
  {
    title: 'STATUS', dataIndex: 'granted', width: 110,
    render: (granted: boolean, r: AgentRow) => {
      if (r.revoked_at) return (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: uiTokens.danger }} />
          <span style={{ fontSize: 12, fontWeight: 500, letterSpacing: '0.3px' }}>revoked</span>
        </span>
      );
      if (granted) return (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: uiTokens.success }} />
          <span style={{ fontSize: 12, fontWeight: 500, letterSpacing: '0.3px' }}>granted</span>
        </span>
      );
      return (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: uiTokens.inkSubtle }} />
          <span style={{ fontSize: 12, fontWeight: 500, letterSpacing: '0.3px', color: uiTokens.inkSubtle }}>no grant</span>
        </span>
      );
    },
  },
  {
    title: 'AGENT', dataIndex: 'agent_id',
    render: (id: string) => {
      const isExt = id.startsWith('ext:');
      const isSystem = id === 'agent:system' || id === 'system';
      return (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <span style={MONO}>{id}</span>
          {isExt && <Tag style={{ background: uiTokens.surface2, borderColor: 'transparent', fontSize: 11 }}>external</Tag>}
          {isSystem && <Tag style={{ background: uiTokens.surface2, borderColor: 'transparent', fontSize: 11 }}>system</Tag>}
        </span>
      );
    },
  },
  { title: 'SENT', dataIndex: 'sent', width: 80, align: 'right' as const, render: (n: number) => <span style={NUM}>{n}</span> },
  { title: 'RECV', dataIndex: 'recv', width: 80, align: 'right' as const, render: (n: number) => <span style={NUM}>{n}</span> },
  { title: 'BELIEFS', dataIndex: 'beliefs', width: 100, align: 'right' as const, render: (n: number) => <span style={NUM}>{n}</span> },
  {
    title: 'REVOKED', dataIndex: 'revoked_at', width: 170,
    render: (r: number | null) => r ? <span style={{ ...MONO, color: uiTokens.danger }}>{new Date(r).toISOString().slice(0, 10)}</span> : '—',
  },
];

interface AgentsPage { rows: AgentRow[]; total: number; window?: ListWindow; next_after?: string | null }

function PageHeader({ count, onOnboard }: { count: string; onOnboard: () => void }) {
  return (
    <div style={{ padding: '20px 0', borderBottom: `1px solid ${uiTokens.hairline}`, marginBottom: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
        <div>
          <Typography.Title level={3} style={{ margin: 0, fontWeight: 600, letterSpacing: '-0.6px', color: uiTokens.ink }}>
            Agents
          </Typography.Title>
          <Typography.Text style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
            {count} agents tracked. Includes personas, externals, and system actors.
          </Typography.Text>
        </div>
        <Button type="primary" icon={<PlusOutlined />} onClick={onOnboard}>Onboard agent</Button>
      </div>
    </div>
  );
}

export function Agents() {
  const [wizardOpen, setWizardOpen] = useState(false);
  const agentsQ = useInfiniteQuery({
    queryKey: ['agents'],
    queryFn: ({ pageParam }) => apiJson<AgentsPage>(pageParam ? `/api/agents?after=${encodeURIComponent(pageParam)}` : '/api/agents'),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_after ?? undefined,
  });
  const pages = agentsQ.data?.pages ?? [];
  const rows = pages.flatMap(p => p.rows ?? []);
  const first = pages[0];
  const total = first?.window ? (first.window.total ?? first.total) : null;
  const count = agentsQ.error ? '—' : total !== null && total !== rows.length ? `${rows.length} of ${total}` : String(total ?? rows.length);

  return (
    <div>
      <PageHeader count={count} onOnboard={() => setWizardOpen(true)} />
      <Table<AgentRow>
        loading={agentsQ.isLoading}
        rowKey="agent_id"
        columns={columns}
        dataSource={rows}
        pagination={{ pageSize: 50, showSizeChanger: false }}
        size="small"
        locale={{ emptyText: emptyOr(agentsQ.error, 'agents', <Empty description="No agents tracked yet" />) }}
      />
      {agentsQ.hasNextPage && (
        <div style={{ marginTop: 12, textAlign: 'center' }}>
          <LoadMoreButton label="Load more" onClick={() => { void agentsQ.fetchNextPage(); }} loading={agentsQ.isFetchingNextPage}
            remaining={total !== null ? Math.max(0, total - rows.length) : null} />
        </div>
      )}
      <OnboardingWizard open={wizardOpen} onClose={() => setWizardOpen(false)} />
    </div>
  );
}
