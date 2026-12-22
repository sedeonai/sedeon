// The server decides permission — pressing a button shows the server's refusal reason as is. A notification link is only a screen address.
import { useEffect, useState } from 'react';
import { Typography, Button, Tag, Space, Empty, Input, Segmented, Tooltip, App as AntApp } from 'antd';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, type Me } from './auth';
import { uiTokens } from './theme';
import { LIVE_QUERY } from './useOrgWS';

interface SourceHealth {
  stale: boolean; resyncing: boolean;
  freshness: { last_ok_at: number | null; last_push_at: number | null; failures: number; last_error: string | null };
  counts: { received: number; duplicate: number; rejected: number; dropped_fields: number; order_conflict: number; stale_changes: number };
  items: { open: number; unowned_open: number; archived: number; oldest_unacted_open_age_ms: number | null };
  routing: { unassigned_changes_24h: number; withheld_24h: number; coalesced_24h: number; withheld_by_reason_24h?: Record<string, number> };
  people?: { not_connected: number; not_connected_ids: string[]; unreachable: number; unreachable_ids: string[] };
  push: { enabled: boolean; reconciles: boolean; miss_rate: number | null; missed: number; pushed: number; verdict: 'ok' | 'alert' | 'indeterminate' | 'not_applicable' };
}
interface Source {
  source_key: string; provider: string; resident_agent_id: string | null; status: 'active' | 'disconnected' | 'removed'; status_reason: string | null;
  mode: 'observe' | 'live'; binding_state: 'none' | 'proposed' | 'confirmed'; binding_objective_id: string | null; binding_node_id: string | null;
  binding_proposed_by: string | null; urgent_rule: { attribute: string; values: string[] } | null; health: SourceHealth;
}
interface Item {
  source_key: string; item_id: string; status: string; stale: boolean; age_ms: number; last_kind: string;
  attributes: Record<string, string>; deadline_at: number | null; owner: string | null; owner_rev: number; last_acted_by: string | null;
}

const ago = (ms: number | null): string => {
  if (ms === null) return '—';
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
};
const at = (t: number | null): string => (t ? new Date(t).toISOString().replace('T', ' ').slice(0, 16) + 'Z' : '—');
const card = { border: `1px solid ${uiTokens.hairline}`, borderRadius: 8, padding: '12px 14px', marginBottom: 10, background: uiTokens.surface1 } as const;

function SourceCard({ s, onAct }: { s: Source; onAct: (path: string, body: object, done: string) => void }) {
  const [objective, setObjective] = useState('');
  const h = s.health;
  const verdictColor = h.push.verdict === 'alert' ? 'red' : h.push.verdict === 'ok' ? 'green' : 'default';
  const key = encodeURIComponent(s.source_key);
  return (
    <div style={card} data-testid={`source-${s.source_key}`}>
      <Space wrap size={6} style={{ marginBottom: 6 }}>
        <Typography.Text strong>{s.source_key}</Typography.Text>
        <Tag color={s.status === 'active' ? 'green' : s.status === 'disconnected' ? 'orange' : 'default'}>{s.status}</Tag>
        <Tag color={s.mode === 'live' ? 'blue' : 'default'}>{s.mode === 'live' ? 'live' : 'observe only'}</Tag>
        <Tag color={s.binding_state === 'confirmed' ? 'green' : s.binding_state === 'proposed' ? 'gold' : 'red'}>
          {s.binding_state === 'none' ? 'unbound — changes stay unassigned' : `binding ${s.binding_state}`}
        </Tag>
        {h.stale && <Tooltip title="Not reachable right now. Items are kept as they were — not completed."><Tag color="orange">stale</Tag></Tooltip>}
        {h.resyncing && <Tag color="purple">resyncing</Tag>}
        {h.push.enabled && <Tooltip title={h.push.verdict === 'indeterminate' ? 'Not enough samples to judge webhook loss (or no pull to reconcile)' : `missed ${h.push.missed} · pushed ${h.push.pushed}`}>
          <Tag color={verdictColor}>webhook {h.push.verdict}{h.push.miss_rate !== null ? ` · ${Math.round(h.push.miss_rate * 100)}% missed` : ''}</Tag>
        </Tooltip>}
      </Space>
      <div style={{ fontSize: 13, color: uiTokens.inkMuted }}>
        Open items {h.items.open} · unassigned {h.items.unowned_open} · oldest untouched {ago(h.items.oldest_unacted_open_age_ms)} ·
        {' '}last pull {at(h.freshness.last_ok_at)}{h.freshness.failures ? ` · ${h.freshness.failures} failures (${h.freshness.last_error ?? ''})` : ''}
      </div>
      <div style={{ fontSize: 13, color: uiTokens.inkMuted }}>
        Last 24h: {h.routing.unassigned_changes_24h} unassigned changes · {h.routing.withheld_24h} withheld recipients · {h.routing.coalesced_24h} coalesced ·
        {' '}dropped fields {h.counts.dropped_fields} · order conflicts {h.counts.order_conflict}
        {s.binding_objective_id && <> · objective {s.binding_objective_id}</>}{s.binding_node_id && <> · node {s.binding_node_id}</>}
        {s.urgent_rule && <> · urgent when {s.urgent_rule.attribute} ∈ {'{'}{s.urgent_rule.values.join(', ')}{'}'}</>}
        {s.status_reason && <> · {s.status_reason}</>}
      </div>
      {h.routing.withheld_by_reason_24h && Object.keys(h.routing.withheld_by_reason_24h).length > 0 && (
        <div style={{ fontSize: 13, color: uiTokens.inkMuted }}>
          Withheld recipients by reason (24h): {Object.entries(h.routing.withheld_by_reason_24h).map(([k, v]) => `${k} ${v}`).join(' · ')}
        </div>
      )}
      {h.people && (h.people.not_connected > 0 || h.people.unreachable > 0) && (
        <div style={{ fontSize: 13, color: uiTokens.inkMuted }} data-testid={`people-${s.source_key}`}>
          {h.people.not_connected > 0 && (
            <Tooltip title={`Not connected: ${h.people.not_connected_ids.join(', ')}. An operator links their account in this system (identity binding) — until then they get no notices and cannot take items.`}>
              <Tag color="orange">{h.people.not_connected} {h.people.not_connected === 1 ? 'person' : 'people'} on the responsible team not connected to this system</Tag>
            </Tooltip>
          )}
          {h.people.unreachable > 0 && (
            <Tooltip title={`No Slack or email: ${h.people.unreachable_ids.join(', ')}. Notices for them are recorded but reach nobody; overdue items they own also go to their team once.`}>
              <Tag color="red">{h.people.unreachable} {h.people.unreachable === 1 ? 'person' : 'people'} with no Slack or email</Tag>
            </Tooltip>
          )}
        </div>
      )}
      <Space wrap size={6} style={{ marginTop: 8 }}>
        <Button size="small" onClick={() => onAct(`/api/external/sources/${key}/mode`, { mode: s.mode === 'live' ? 'observe' : 'live' }, s.mode === 'live' ? 'Switched to observe only' : 'Switched to live')}>
          {s.mode === 'live' ? 'Switch to observe only' : 'Switch to live'}
        </Button>
        {s.binding_state === 'proposed' && (
          <Button size="small" type="primary" onClick={() => onAct(`/api/external/sources/${key}/binding/confirm`, {}, 'Binding confirmed')}>Confirm binding</Button>
        )}
        <Input size="small" style={{ width: 220 }} placeholder="Objective id to bind" value={objective} onChange={e => setObjective(e.target.value)} />
        <Button size="small" disabled={!objective.trim()} onClick={() => onAct(`/api/external/sources/${key}/binding/propose`, { objective_id: objective.trim() }, 'Binding proposed')}>Propose binding</Button>
      </Space>
    </div>
  );
}

export function ExternalPage({ me }: { me: Me }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [scope, setScope] = useState<'all' | 'mine' | 'unowned'>('all');
  const [linked] = useState<{ source: string; item: string } | null>(() => {
    const q = new URLSearchParams(window.location.search);
    const source = q.get('source'), item = q.get('item');
    return source && item ? { source, item } : null;
  });
  // Source health is for operators to view — after a 403, do not ask again (so the periodic refetch does not pile up the same refusal every 30 seconds)
  const forbidden = (q: { state: { error: unknown } }): boolean => (q.state.error as { status?: number } | null)?.status === 403;
  const sources = useQuery<{ sources: Source[] }, Error & { status?: number }>({
    queryKey: ['external-sources'], queryFn: () => apiJson('/api/external/sources'), retry: false,
    refetchInterval: (q) => (forbidden(q) ? false : LIVE_QUERY.refetchInterval), refetchOnWindowFocus: (q) => !forbidden(q),
  });
  const items = useQuery<{ items: Item[]; total: number; shown: number; note: string }>({ queryKey: ['external-items', scope], queryFn: () => apiJson(`/api/external/items?scope=${scope}&limit=50`), ...LIVE_QUERY });
  const linkedFound = !!linked && (items.data?.items ?? []).some(it => it.source_key === linked.source && it.item_id === linked.item);
  useEffect(() => {
    if (linkedFound) document.querySelector(`[data-testid="item-${CSS.escape(linked!.item)}"]`)?.scrollIntoView({ block: 'center' });
  }, [linkedFound, linked]);
  const act = useMutation({
    mutationFn: (v: { path: string; body: object; done: string }) => apiJson(v.path, { method: 'POST', body: v.body }),
    onSuccess: (_r, v) => { void message.success(v.done); void qc.invalidateQueries({ queryKey: ['external-sources'] }); void qc.invalidateQueries({ queryKey: ['external-items'] }); },
    onError: (e: Error) => { void message.error(e.message); },
  });
  const onAct = (path: string, body: object, done: string) => act.mutate({ path, body, done });
  const sourcesForbidden = sources.error?.status === 403;
  return (
    <div style={{ padding: '20px 24px', maxWidth: 1100 }}>
      <Typography.Title level={4} style={{ marginTop: 0 }}>External sources</Typography.Title>
      <Typography.Paragraph type="secondary" style={{ fontSize: 13 }}>
        Changes in connected systems reach the member who owns an item, or the whole team responsible for the source when nobody owns it.
        Residents read item contents with that source's own tools — nothing from the outside system is shown here except ids and declared attributes.
      </Typography.Paragraph>
      {sourcesForbidden
        ? <Typography.Paragraph type="secondary" style={{ fontSize: 13 }}>Source health is for operators (adapter:install), objective authorities (okr:write) and operations readers (admin:read).</Typography.Paragraph>
        : sources.isLoading ? null
          : (sources.data?.sources ?? []).length === 0
            ? <Empty description="No external sources in this organization" />
            : (sources.data?.sources ?? []).map(s => <SourceCard key={s.source_key} s={s} onAct={onAct} />)}
      <Space style={{ marginTop: 16, marginBottom: 8 }} align="center">
        <Typography.Title level={5} style={{ margin: 0 }}>Open items</Typography.Title>
        <Segmented size="small" value={scope} onChange={v => setScope(v as typeof scope)} options={[{ label: 'Mine + unassigned', value: 'all' }, { label: 'Mine', value: 'mine' }, { label: 'Unassigned', value: 'unowned' }]} />
      </Space>
      {items.data && <div style={{ fontSize: 12, color: uiTokens.inkMuted, marginBottom: 6 }} data-testid="items-note">{items.data.note}</div>}
      {linked && items.data && !linkedFound && (
        <div style={{ fontSize: 13, color: uiTokens.inkMuted, marginBottom: 6 }} data-testid="linked-missing">
          The item from your notice ({linked.source} {linked.item}) is not in this list — someone else may own it now, it may be closed, or you may not be able to read this source.
          {scope !== 'all' && ' Try the "Mine + unassigned" view.'}
        </div>
      )}
      {(items.data?.items ?? []).length === 0
        ? <Empty description="No open items you can act on" />
        : (items.data?.items ?? []).map(it => (
          <div key={`${it.source_key}/${it.item_id}`} style={{ ...card, padding: '8px 12px', ...(linked && linked.source === it.source_key && linked.item === it.item_id ? { border: `2px solid ${uiTokens.primaryHover}` } : {}) }} data-testid={`item-${it.item_id}`}>
            <Space wrap size={6}>
              <Typography.Text code>{it.source_key}</Typography.Text>
              <Typography.Text strong>{it.item_id}</Typography.Text>
              <Tag>{it.last_kind}</Tag>
              {it.stale && <Tag color="orange">stale source</Tag>}
              {Object.entries(it.attributes).map(([k, v]) => <Tag key={k}>{k}={v}</Tag>)}
              {it.deadline_at && <Tag color={it.deadline_at < Date.now() ? 'red' : 'gold'}>due {at(it.deadline_at)}</Tag>}
              <span style={{ fontSize: 12, color: uiTokens.inkMuted }}>age {ago(it.age_ms)} · {it.owner ? `owner ${it.owner}` : 'unassigned'}</span>
              {it.owner === me.sub
                ? <Button size="small" onClick={() => onAct('/api/external/items/release', { source_key: it.source_key, item_id: it.item_id, expected_rev: it.owner_rev }, 'Released')}>Release</Button>
                : !it.owner && <Button size="small" type="primary" onClick={() => onAct('/api/external/items/take', { source_key: it.source_key, item_id: it.item_id, expected_rev: it.owner_rev }, 'Taken — its next changes come to you')}>Take</Button>}
            </Space>
          </div>
        ))}
    </div>
  );
}
