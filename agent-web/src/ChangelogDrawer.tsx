// 'Got it' in auto mode sets last_seen to the response's until — so changes between reading and closing are not skipped. Manual mode leaves last_seen alone.

import { useState } from 'react';
import { Drawer, Typography, Empty, Spin, Button, Space, Tag, Segmented } from 'antd';
import { ClockCircleOutlined } from '@ant-design/icons';
import { useInfiniteQuery } from '@tanstack/react-query';
import { apiJson } from './auth';
import { uiTokens } from './theme';
import { WindowNote, LoadMoreButton, loadedWindow, lastPageMore, type ListWindow } from './listWindow';

type Period = '24h' | '7d' | '30d';
const PERIOD_MS: Record<Period, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

/** Same list as the server's CHANGELOG_KINDS — when it grows, grow the switch in kindMeta too. */
type ChangelogKind =
  | 'mission_changed' | 'okr_changed' | 'objective_changed' | 'kr_changed'
  | 'canon_proposed' | 'canon_ratified' | 'canon_adopted' | 'canon_superseded' | 'canon_revoked'
  | 'canon_under_review' | 'canon_reaffirmed' | 'canon_challenged' | 'canon_annotated' | 'canon_promoted'
  | 'meeting_decided';

interface ChangelogItem {
  ts: number;
  kind: ChangelogKind;
  actor: string;
  target_id: string;
  title: string;
  source_id?: string;
  meta: {
    meeting_id?: string;
    meeting_topic?: string;
    holder?: string;
    quarter?: string;
    confidential?: boolean;
    event?: string;
    superseded_by?: string;
    via?: string;
    change?: string;
    status?: string;
    outcome?: string;
    objective_ref?: string;
  };
}

interface ChangelogResponse {
  since: number;
  until: number;
  items: ChangelogItem[];
  note?: string;
  window?: ListWindow;
  next_since?: number;
  earlier_before?: string | null;
  unrecognized_events?: string[];
}

function fmtAge(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function kindMeta(k: ChangelogKind): { label: string; color: string } {
  switch (k) {
    case 'mission_changed': return { label: 'Mission', color: uiTokens.primary };
    case 'okr_changed': return { label: 'OKR text', color: '#9c6ade' };
    case 'objective_changed': return { label: 'Objective', color: '#7e57c2' };
    case 'kr_changed': return { label: 'Key result', color: '#ab47bc' };
    case 'canon_proposed': return { label: 'Canon proposed', color: '#26a69a' };
    case 'canon_ratified': return { label: 'Canon ratified', color: '#43a047' };
    case 'canon_adopted': return { label: 'Canon adopted', color: '#4caf50' };
    case 'canon_superseded': return { label: 'Canon superseded', color: '#ffa726' };
    case 'canon_revoked': return { label: 'Canon revoked', color: '#ff7043' };
    case 'canon_under_review': return { label: 'Canon under review', color: '#fbc02d' };
    case 'canon_reaffirmed': return { label: 'Canon kept', color: '#66bb6a' };
    case 'canon_challenged': return { label: 'Canon challenged', color: '#ef5350' };
    case 'canon_annotated': return { label: 'Canon note', color: '#78909c' };
    case 'canon_promoted': return { label: 'Canon promoted (legacy)', color: '#8d6e63' };
    case 'meeting_decided': return { label: 'Meeting decided', color: '#42a5f5' };
    default: {
      const unknown: never = k;
      return { label: String(unknown), color: uiTokens.inkSubtle };
    }
  }
}

function metaLine(it: ChangelogItem): string {
  const m = it.meta;
  const parts: string[] = [];
  if (it.kind === 'objective_changed' || it.kind === 'kr_changed') {
    if (m.objective_ref) parts.push(m.objective_ref);
    if (m.change) parts.push(m.change);
    if (m.status) parts.push(`status ${m.status}`);
    if (m.outcome) parts.push(`outcome ${m.outcome}`);
  }
  if (m.superseded_by) parts.push(`superseded by ${m.superseded_by}`);
  if (m.via) parts.push(`via ${m.via}`);
  return parts.join(' · ');
}

type PageParam = { since: number; before: string } | null;

export function ChangelogDrawer({
  autoSince, manualOpen, onAutoClose, onManualClose,
}: {
  autoSince: number | null;
  manualOpen: boolean;
  onAutoClose: (until?: number) => void;
  onManualClose: () => void;
}) {
  const isManual = manualOpen;
  const open = autoSince !== null || manualOpen;
  const now = Date.now();

  const [period, setPeriod] = useState<Period>('24h');

  // Keep queryKey to stable values — computing since from Date.now() on every render refetches forever.
  const q = useInfiniteQuery({
    queryKey: isManual ? ['changelog', 'manual', period] : ['changelog', 'auto', autoSince],
    queryFn: ({ pageParam }: { pageParam: PageParam }) => {
      if (pageParam) {
        return apiJson<ChangelogResponse>(`/api/org/changelog?since=${encodeURIComponent(String(pageParam.since))}&before=${encodeURIComponent(pageParam.before)}`);
      }
      const since = isManual ? Date.now() - PERIOD_MS[period] : (autoSince ?? Date.now());
      return apiJson<ChangelogResponse>(`/api/org/changelog?since=${encodeURIComponent(String(since))}`);
    },
    initialPageParam: null as PageParam,
    getNextPageParam: (last): PageParam | undefined => (last.earlier_before ? { since: last.since, before: last.earlier_before } : undefined),
    enabled: open,
  });
  const pages = q.data?.pages ?? [];
  const first = pages[0];
  const items = [...pages].reverse().flatMap(p => p.items ?? []);
  const win = loadedWindow(first?.window, items.length, lastPageMore(pages, q.hasNextPage));
  const unrecognized = [...new Set(pages.flatMap(p => p.unrecognized_events ?? []))];
  const onClose = isManual ? onManualClose : () => onAutoClose(first?.until);

  return (
    <Drawer
      title={
        <Space>
          <ClockCircleOutlined style={{ color: uiTokens.primary }} />
          <span>{isManual ? 'Recent governance changes' : 'What changed while you were away'}</span>
        </Space>
      }
      open={open}
      onClose={onClose}
      width={500}
      footer={
        <Button type="primary" block onClick={onClose}>
          {isManual ? 'Close' : 'Got it'}
        </Button>
      }
    >
      {isManual ? (
        <div style={{ marginBottom: 14 }}>
          <Segmented<Period>
            block
            value={period}
            onChange={(v) => setPeriod(v)}
            options={[
              { label: 'Last 24h', value: '24h' },
              { label: 'Last 7 days', value: '7d' },
              { label: 'Last 30 days', value: '30d' },
            ]}
          />
        </div>
      ) : autoSince ? (
        <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
          Since your last activity ({fmtAge(now - autoSince)}), the following governance changes happened.
          This view only appears after long breaks — close it to mark caught up.
        </Typography.Paragraph>
      ) : null}
      {unrecognized.length > 0 && (
        <Typography.Paragraph style={{ color: uiTokens.warning, fontSize: 12 }}>
          {`Some changes are not listed — the server recorded event names this view does not recognize yet: ${unrecognized.join(', ')}.`}
        </Typography.Paragraph>
      )}
      {q.isLoading ? (
        <div style={{ display: 'grid', placeItems: 'center', padding: 40 }}><Spin /></div>
      ) : q.isError && items.length === 0 ? (
        // Failing to read is not 'no changes'.
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={`Could not load the changes — ${(q.error as Error).message}`} />
      ) : items.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={isManual ? 'No governance changes in this period.' : 'No governance changes since your last visit.'} />
      ) : (
        <>
          {win?.more && (
            <div style={{ marginBottom: 12 }}>
              <WindowNote window={win} noun="governance changes" style={{ display: 'block', marginBottom: 6 }} />
              <LoadMoreButton label="Load earlier" onClick={() => { void q.fetchNextPage(); }} loading={q.isFetchingNextPage} />
            </div>
          )}
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            {items.map((it, i) => {
              const km = kindMeta(it.kind);
              const extra = metaLine(it);
              return (
                <div key={`${it.source_id ?? it.target_id}-${it.ts}-${i}`} style={{ padding: '10px 12px', borderRadius: 8, background: uiTokens.surface2 }}>
                  <Space size={6} wrap style={{ marginBottom: 6 }}>
                    <Tag style={{ background: 'transparent', borderColor: km.color, color: km.color, fontSize: 11 }}>
                      {km.label}
                    </Tag>
                    {it.meta.quarter && (
                      <Tag style={{ background: uiTokens.surface1, borderColor: 'transparent', fontSize: 11 }}>
                        {it.meta.quarter}
                      </Tag>
                    )}
                    {it.meta.confidential && (
                      <Tag color="orange" style={{ fontSize: 11 }}>confidential</Tag>
                    )}
                    <span style={{ fontSize: 11, color: uiTokens.inkSubtle }}>{fmtAge(now - it.ts)}</span>
                  </Space>
                  <div style={{ fontSize: 14, color: uiTokens.ink, marginBottom: 4 }}>{it.title}</div>
                  <div style={{ fontSize: 12, color: uiTokens.inkSubtle }}>
                    by {it.actor}
                    {it.meta.holder && ` · from belief held by ${it.meta.holder}`}
                    {it.meta.meeting_topic && ` · in meeting "${it.meta.meeting_topic}"`}
                    {extra && ` · ${extra}`}
                  </div>
                </div>
              );
            })}
          </Space>
        </>
      )}
    </Drawer>
  );
}
