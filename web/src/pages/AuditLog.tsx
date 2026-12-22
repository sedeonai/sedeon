import { useEffect, useState } from 'react';
import { Typography, Button, Input, Table, Tag, Space, DatePicker, Select } from 'antd';
import { ExportOutlined, SearchOutlined, LeftOutlined, RightOutlined } from '@ant-design/icons';
import { useQuery, keepPreviousData } from '@tanstack/react-query';
import type { Dayjs } from 'dayjs';
import { apiJson } from '../auth';
import { uiTokens } from '../theme';
import { windowLine, type ListWindow } from '../listWindow';
import { emptyOr, isForbidden } from '../listError';

interface AuditRow {
  ts: number;
  actor: string;
  op: string;
  target_kind: string;
  target_id: string;
  reason?: string | null;
  meta: Record<string, unknown> | null;
}
interface AuditResponse { rows: AuditRow[]; total?: number | null; window?: ListWindow; note?: string; next_cursor?: string | null }

const OP_COLOR: Record<string, string> = {
  WRITE: uiTokens.success,
  READ: '#5b8aff',
  GRANT: uiTokens.primary,
  REVOKE: uiTokens.warning,
  TOKEN_ISSUED: uiTokens.primary,
  TOKEN_REVOKED: uiTokens.danger,
  INVALIDATE: uiTokens.warning,
  PUSH_SENT: uiTokens.inkSubtle,
};
const OP_OPTIONS = [
  'WRITE', 'READ', 'GRANT', 'REVOKE', 'DENY', 'INVALIDATE',
  'TOKEN_ISSUED', 'TOKEN_REVOKED', 'TOKEN_CUTOFF', 'TOKEN_VERIFY_FAILED',
  'URGENT_REPORT', 'STOP_CORD', 'MEMBER_ISOLATION', 'AGENT_SUSPENDED', 'AGENT_RESUMED',
  'TASK_SUBMITTED', 'TASK_COMPLETED', 'MEETING_OPENED', 'MEETING_CLOSED',
  'CREDENTIAL_PUT', 'CREDENTIAL_REVOKED', 'CAP_SOURCE_CHANGED', 'CONTROL_FAILURE',
];
const PAGE_SIZE = 50;

function PageHeader() {
  return (
    <div style={{ padding: '20px 0', borderBottom: `1px solid ${uiTokens.hairline}`, marginBottom: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
        <div>
          <Typography.Title level={3} style={{ margin: 0, fontWeight: 600, letterSpacing: '-0.6px', color: uiTokens.ink }}>
            Audit log
          </Typography.Title>
          <Typography.Text style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
            All read/write/grant events tracked here
          </Typography.Text>
        </div>
        <Button type="primary" icon={<ExportOutlined />}>Export</Button>
      </div>
    </div>
  );
}

interface Filters { actor: string; target_id: string; target_kind: string; range: [Dayjs | null, Dayjs | null] | null; ops: string[] }
const EMPTY: Filters = { actor: '', target_id: '', target_kind: '', range: null, ops: [] };

function FilterBar({ value, onChange }: { value: Filters; onChange: (f: Filters) => void }) {
  const [draft, setDraft] = useState({ actor: value.actor, target_id: value.target_id, target_kind: value.target_kind });
  useEffect(() => {
    const t = setTimeout(() => {
      if (draft.actor !== value.actor || draft.target_id !== value.target_id || draft.target_kind !== value.target_kind) {
        onChange({ ...value, ...draft });
      }
    }, 400);
    return () => clearTimeout(t);
  }, [draft, value, onChange]);
  return (
    <Space size={8} style={{ marginBottom: 12, display: 'flex', flexWrap: 'wrap' }}>
      <Input
        prefix={<SearchOutlined style={{ color: uiTokens.inkSubtle }} />}
        placeholder="Actor (exact id)"
        allowClear
        value={draft.actor}
        onChange={(e) => setDraft(d => ({ ...d, actor: e.target.value.trim() }))}
        style={{ width: 200 }}
      />
      <Input
        placeholder="Target id (exact)"
        allowClear
        value={draft.target_id}
        onChange={(e) => setDraft(d => ({ ...d, target_id: e.target.value.trim() }))}
        style={{ width: 220 }}
      />
      <Input
        placeholder="Target kind"
        allowClear
        value={draft.target_kind}
        onChange={(e) => setDraft(d => ({ ...d, target_kind: e.target.value.trim() }))}
        style={{ width: 140 }}
      />
      <DatePicker.RangePicker
        showTime
        value={value.range}
        onChange={(r) => onChange({ ...value, range: r ? [r[0], r[1]] : null })}
      />
      <Select
        mode="tags"
        placeholder="Operations"
        style={{ minWidth: 220 }}
        value={value.ops}
        onChange={(ops: string[]) => onChange({ ...value, ops })}
        options={OP_OPTIONS.map(o => ({ label: o, value: o }))}
      />
      <Button onClick={() => { setDraft({ actor: '', target_id: '', target_kind: '' }); onChange(EMPTY); }}>Clear</Button>
    </Space>
  );
}

const MONO: React.CSSProperties = {
  fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, monospace",
  fontSize: 12,
  color: uiTokens.inkSubtle,
};

const metaValue = (v: unknown): string => (typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v));
const META_INLINE = 2;

const columns = [
  {
    title: 'TIMESTAMP', dataIndex: 'ts', width: 170,
    render: (ts: number) => <span style={MONO}>{new Date(ts).toISOString().replace('T', ' ').slice(0, 19)}</span>,
  },
  {
    title: 'ACTOR', dataIndex: 'actor', width: 160,
    render: (a: string) => <span style={{ fontSize: 13 }}>{a}</span>,
  },
  {
    title: 'OP', dataIndex: 'op', width: 150,
    render: (op: string) => (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
        <span style={{
          width: 6, height: 6, borderRadius: '50%',
          background: OP_COLOR[op] ?? uiTokens.inkSubtle,
        }} />
        <span style={{ fontSize: 12, fontWeight: 500, letterSpacing: '0.3px' }}>{op}</span>
      </span>
    ),
  },
  {
    title: 'TARGET_KIND', dataIndex: 'target_kind', width: 130,
    render: (k: string) => <Tag style={{ background: uiTokens.surface2, borderColor: 'transparent', fontSize: 12 }}>{k}</Tag>,
  },
  {
    title: 'TARGET_ID', dataIndex: 'target_id', width: 240,
    render: (id: string) => <span style={MONO}>{id}</span>,
  },
  {
    title: 'META', dataIndex: 'meta',
    render: (m: AuditRow['meta'], r: AuditRow) => {
      const entries = m ? Object.entries(m) : [];
      if (entries.length === 0 && !r.reason) return '—';
      const rest = entries.length - META_INLINE;
      return (
        <span style={{ fontSize: 12, color: uiTokens.inkSubtle }}>
          {r.reason && <span style={{ color: uiTokens.inkMuted }}>{`reason=${r.reason}`}{entries.length ? ' · ' : ''}</span>}
          {entries.slice(0, META_INLINE).map(([k, v]) => `${k}=${metaValue(v)}`).join(' · ')}
          {rest > 0 && <Tag style={{ marginLeft: 6, fontSize: 11 }}>{`+${rest} more — expand the row`}</Tag>}
        </span>
      );
    },
  },
];

export function AuditLog() {
  const [filters, setFilters] = useState<Filters>(EMPTY);
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors[cursors.length - 1];
  const applyFilters = (f: Filters): void => { setFilters(f); setCursors([]); };

  const params = new URLSearchParams({ limit: String(PAGE_SIZE), order: 'desc' });
  if (filters.actor) params.set('actor', filters.actor);
  if (filters.target_id) params.set('target_id', filters.target_id);
  if (filters.target_kind) params.set('target_kind', filters.target_kind);
  if (filters.range?.[0]) params.set('since', String(filters.range[0].valueOf()));
  if (filters.range?.[1]) params.set('until', String(filters.range[1].valueOf()));
  if (filters.ops.length) params.set('op', filters.ops.join(','));
  if (cursor) params.set('cursor', cursor);
  const qs = params.toString();

  const { data, isLoading, isFetching, error } = useQuery<AuditResponse>({
    queryKey: ['audit', qs],
    queryFn: () => apiJson(`/api/audit?${qs}`),
    placeholderData: keepPreviousData,
  });

  // The earlier pages are full pages, so the number of rows before this page is the page count × PAGE_SIZE.
  const before = cursors.length * PAGE_SIZE;
  const shown = data?.rows.length ?? 0;
  const rest = data?.window?.total ?? null;
  const total = rest !== null ? before + rest : null;
  const head = data?.window
    ? (total !== null
      ? `rows ${shown ? before + 1 : 0}–${before + shown} of ${total} audit rows (${data.window.order})${data.window.more ? '' : ' — end of the list'}`
      : windowLine(data.window, 'audit rows'))
    : null;

  return (
    <div>
      <PageHeader />
      <FilterBar value={filters} onChange={applyFilters} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <span style={{ fontSize: 12, color: data?.window?.more ? uiTokens.warning : uiTokens.inkSubtle, flex: 1 }}>
          {error ? `${isForbidden(error) ? 'No permission to view the audit log' : 'Could not load the audit log'} — ${(error as Error).message}` : head}
        </span>
        <Button size="small" icon={<LeftOutlined />} disabled={cursors.length === 0 || isFetching} onClick={() => setCursors(c => c.slice(0, -1))}>Newer</Button>
        <Button size="small" disabled={!data?.next_cursor || isFetching} onClick={() => { const n = data?.next_cursor; if (n) setCursors(c => [...c, n]); }}>
          Older <RightOutlined />
        </Button>
      </div>
      <Table<AuditRow>
        loading={isLoading || isFetching}
        rowKey={(r) => `${r.ts}-${r.target_id}-${r.op}-${r.actor}`}
        columns={columns}
        dataSource={data?.rows ?? []}
        pagination={false}
        size="small"
        bordered={false}
        locale={error ? { emptyText: emptyOr(error, 'the audit log', null) } : undefined}
        expandable={{
          rowExpandable: (r) => !!r.reason || (r.meta ? Object.keys(r.meta).length > 0 : false),
          expandedRowRender: (r) => (
            <div style={{ padding: '4px 8px' }}>
              {r.reason && <div style={{ fontSize: 12, marginBottom: 6 }}><span style={{ color: uiTokens.inkSubtle }}>reason </span>{r.reason}</div>}
              {r.meta && <pre style={{ ...MONO, margin: 0, whiteSpace: 'pre-wrap', color: uiTokens.inkMuted }}>{JSON.stringify(r.meta, null, 2)}</pre>}
            </div>
          ),
        }}
      />
    </div>
  );
}
