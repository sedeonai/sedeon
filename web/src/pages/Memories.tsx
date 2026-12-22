import { useState } from 'react';
import { Typography, Input, Slider, List, Tag, Card, Empty, Segmented, Button, Modal, Form, App as AntApp, Space } from 'antd';
import { SearchOutlined, ShareAltOutlined } from '@ant-design/icons';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson } from '../auth';
import { uiTokens } from '../theme';
import { LoadMoreButton, loadedWindow, lastPageMore, uniqueById, type ListWindow } from '../listWindow';
import { emptyOr } from '../listError';

interface MemoryRow {
  id: string;
  user_id: string;
  agent_id: string | null;
  topic_summary: string;
  kind: 'fact' | 'belief';
  holder: string | null;
  confidence: number | null;
  valid_at: number;
  invalid_at: number | null;
}
interface MemoriesPage { rows: MemoryRow[]; total?: number; window?: ListWindow; next_before?: string | null; mode?: string }

function PageHeader({ kind, onKind }: { kind: string; onKind: (k: string) => void }) {
  return (
    <div style={{ padding: '20px 0', borderBottom: `1px solid ${uiTokens.hairline}`, marginBottom: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
        <div>
          <Typography.Title level={3} style={{ margin: 0, fontWeight: 600, letterSpacing: '-0.6px', color: uiTokens.ink }}>
            Memories
          </Typography.Title>
          <Typography.Text style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
            Bi-temporal view: drag the time slider to see retroactive grants (Eq.3)
          </Typography.Text>
        </div>
        <Segmented options={['All', 'Fact', 'Belief']} value={kind} onChange={(v) => onKind(String(v))} />
      </div>
    </div>
  );
}

const NOW = Date.now();
const SLIDER_MIN = NOW - 60 * 86_400_000;

export function Memories() {
  const [kind, setKind] = useState('All');
  const [search, setSearch] = useState('');
  const [asOf, setAsOf] = useState(NOW);

  const params = new URLSearchParams();
  if (kind !== 'All') params.set('kind', kind.toLowerCase());
  if (search) params.set('query', search);
  // The 'All' search includes beliefs and fact units too — leaving them out would silently drop them from search.
  if (search && kind === 'All') { params.set('include_beliefs', 'true'); params.set('include_facts', 'true'); }
  if (asOf !== NOW) params.set('as_of', String(asOf));
  const qs = params.toString();

  const memQ = useInfiniteQuery({
    queryKey: ['memories', kind, search, asOf],
    queryFn: ({ pageParam }) => apiJson<MemoriesPage>(`/api/memories?${qs}${pageParam ? `${qs ? '&' : ''}before=${encodeURIComponent(pageParam)}` : ''}`),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_before ?? undefined,
  });
  const pages = memQ.data?.pages ?? [];
  const rows = uniqueById(pages.flatMap(p => p.rows ?? []));
  const firstWin = pages[0]?.window;
  const win = loadedWindow(firstWin, rows.length, lastPageMore(pages, memQ.hasNextPage));
  // Search is a ranked list, so it says only whether more exist, not the total.
  const searching = !!search;
  const summary = !win ? null
    : searching && !memQ.hasNextPage && win.total === null
      ? `${win.shown} best matches${win.more ? ' — more matches exist; refine the search' : ''}`
      : searching && !memQ.hasNextPage && !win.more
        ? `${win.shown} best matches`
        : win.total !== null
          ? `Showing ${win.shown} of ${win.total} (${firstWin?.order ?? 'newest first'})`
          : `Showing ${win.shown}${win.more ? ' — more available' : ''}`;
  const [grantOpen, setGrantOpen] = useState<MemoryRow | null>(null);

  return (
    <div>
      <PageHeader kind={kind} onKind={setKind} />

      <div style={{ display: 'flex', gap: 12, marginBottom: 12 }}>
        <Input
          prefix={<SearchOutlined style={{ color: uiTokens.inkSubtle }} />}
          placeholder="Search topic_summary…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ width: 360 }}
        />
        <div style={{ flex: 1, padding: '0 12px', borderRadius: 8, background: uiTokens.surface1, border: `1px solid ${uiTokens.hairline}` }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: uiTokens.inkSubtle, marginTop: 4 }}>
            <span style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace" }}>as_of: {new Date(asOf).toISOString().slice(0, 10)}</span>
            <span>{asOf === NOW ? 'now' : `${Math.round((NOW - asOf) / 86_400_000)}d ago`}</span>
          </div>
          <Slider
            min={SLIDER_MIN} max={NOW} step={86_400_000}
            value={asOf}
            onChange={(v) => setAsOf(typeof v === 'number' ? v : NOW)}
            tooltip={{ open: false }}
          />
        </div>
      </div>

      {summary && (
        <div style={{ fontSize: 12, color: win?.more ? uiTokens.warning : uiTokens.inkSubtle, marginBottom: 8 }}>{summary}</div>
      )}
      <Card bodyStyle={{ padding: 0 }} style={{ borderColor: uiTokens.hairline }}>
        <List
          loading={memQ.isLoading}
          dataSource={rows}
          locale={{ emptyText: emptyOr(memQ.error, 'memories', <Empty description="No memories visible at this time" />) }}
          renderItem={(m) => (
            <List.Item style={{ padding: '12px 16px', borderColor: uiTokens.hairline }}>
              <div style={{ width: '100%', display: 'flex', gap: 12, alignItems: 'baseline' }}>
                <Tag style={{ background: uiTokens.surface2, borderColor: 'transparent', fontSize: 11 }}>
                  {m.kind}
                </Tag>
                <span style={{ flex: 1, fontSize: 13, color: uiTokens.ink }}>{m.topic_summary}</span>
                {m.holder && <span style={{ fontSize: 12, color: uiTokens.inkSubtle }}>holder={m.holder}</span>}
                {m.confidence !== null && <span style={{ fontSize: 12, color: uiTokens.primary, fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace" }}>c={m.confidence}</span>}
                <span style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 11, color: uiTokens.inkSubtle }}>
                  {new Date(m.valid_at).toISOString().slice(0, 10)}
                </span>
                {m.kind === 'belief' && (
                  <Button
                    size="small"
                    type="text"
                    icon={<ShareAltOutlined />}
                    onClick={() => setGrantOpen(m)}
                    style={{ color: uiTokens.inkSubtle }}
                  >
                    Share
                  </Button>
                )}
              </div>
            </List.Item>
          )}
        />
        {memQ.hasNextPage && (
          <div style={{ padding: '10px 16px', borderTop: `1px solid ${uiTokens.hairline}`, textAlign: 'center' }}>
            <LoadMoreButton label="Load more" onClick={() => { void memQ.fetchNextPage(); }} loading={memQ.isFetchingNextPage} remaining={searching ? null : win?.omitted} />
          </div>
        )}
      </Card>
      <BeliefGrantModal target={grantOpen} onClose={() => setGrantOpen(null)} />
    </div>
  );
}

function BeliefGrantModal({ target, onClose }: { target: MemoryRow | null; onClose: () => void }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm<{ viewer_agent_id: string; scope?: string }>();
  const mut = useMutation({
    mutationFn: (body: { belief_memory_id: string; viewer_agent_id: string; scope?: string }) =>
      apiJson('/api/grants/belief', { method: 'POST', body }),
    onSuccess: () => {
      message.success('belief grant added');
      qc.invalidateQueries({ queryKey: ['audit'] });
      form.resetFields();
      onClose();
    },
    onError: (err: Error) => message.error(`grant failed: ${err.message}`),
  });
  return (
    <Modal
      title="Share belief with external viewer"
      open={!!target}
      onCancel={onClose}
      footer={null}
    >
      {target && (
        <Form
          form={form}
          layout="vertical"
          onFinish={(v) => mut.mutate({ belief_memory_id: target.id, viewer_agent_id: v.viewer_agent_id, ...(v.scope ? { scope: v.scope } : {}) })}
        >
          <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 12 }}>
            Belief: <span style={{ color: uiTokens.ink }}>{target.topic_summary}</span>
            <br />
            holder: <code style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace" }}>{target.holder}</code> · belief_id: <code style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace" }}>{target.id}</code>
          </Typography.Paragraph>
          <Form.Item label="Viewer agent ID" name="viewer_agent_id" rules={[{ required: true }]} extra="An agent in another org (cross-org) or an ext: partner. They'll see this under 'Shared with me'.">
            <Input placeholder="ext:audit-q4" />
          </Form.Item>
          <Form.Item label="Scope label" name="scope" extra="optional — e.g. partner / auditor">
            <Input placeholder="auditor" />
          </Form.Item>
          <Form.Item style={{ marginBottom: 0 }}>
            <Space>
              <Button onClick={onClose}>Cancel</Button>
              <Button type="primary" htmlType="submit" loading={mut.isPending}>Grant read</Button>
            </Space>
          </Form.Item>
        </Form>
      )}
    </Modal>
  );
}
