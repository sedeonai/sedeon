// The server enforces the parent's TrustDomain boundary and cycles — a violation shows the 400 as the message.

import { useState } from 'react';
import { Typography, Button, Input, Select, Tag, Space, Empty, Popconfirm, App as AntApp } from 'antd';
import { DeleteOutlined } from '@ant-design/icons';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, govCapOf, type Me } from './auth';
import { uiTokens } from './theme';

interface OrgNode { id: string; trust_domain_id: string; label: string; kind: string }
interface ContainsEdge { parent_node_id: string; child_node_id: string }
interface Objective { id: string; objective_ref: string; title: string; status: string }
interface NodeObjective { objective_id: string; objective_ref: string; title: string; status: string }
interface NodeCanonItem { id: string; text: string; authority_level: string; node_endorsed: boolean; direct: boolean; inherited: boolean }
interface CanonBelief { id: string; text: string }

const KINDS = ['company', 'division', 'department', 'team', 'committee', 'working-group'].map(k => ({ value: k, label: k }));
const card: React.CSSProperties = { background: uiTokens.surface1, border: `1px solid ${uiTokens.hairline}`, borderRadius: 8, padding: 14 };
const lbl: React.CSSProperties = { fontSize: 12, color: uiTokens.inkSubtle, marginBottom: 4 };

function NodeEndorsements({ node, objectives, canWrite }: { node: OrgNode; objectives: Objective[]; canWrite: boolean }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [pick, setPick] = useState<string | undefined>(undefined);
  const { data } = useQuery<{ objectives: NodeObjective[] }>({ queryKey: ['node-objectives', node.id], queryFn: () => apiJson(`/api/org-nodes/${node.id}/objectives`) });
  const endorsed = data?.objectives ?? [];
  const invalidate = () => qc.invalidateQueries({ queryKey: ['node-objectives', node.id] });
  const endorse = useMutation({
    mutationFn: (objective_id: string) => apiJson('/api/org-nodes/endorse', { method: 'POST', body: { node_id: node.id, objective_id } }),
    onSuccess: () => { message.success('endorsed'); setPick(undefined); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const unendorse = useMutation({
    mutationFn: (objective_id: string) => apiJson('/api/org-nodes/unendorse', { method: 'POST', body: { node_id: node.id, objective_id } }),
    onSuccess: () => { invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const endorsedIds = new Set(endorsed.map(o => o.objective_id));
  const available = objectives.filter(o => !endorsedIds.has(o.id));
  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12, color: uiTokens.inkSubtle }}>endorses:</span>
        {endorsed.length === 0 && <span style={{ fontSize: 12, color: uiTokens.inkSubtle }}>—</span>}
        {endorsed.map(o => (
          <Tag key={o.objective_id} closable={canWrite} onClose={e => { e.preventDefault(); unendorse.mutate(o.objective_id); }} color={uiTokens.primary} style={{ borderColor: 'transparent' }}>
            {o.objective_ref}: {o.title}
          </Tag>
        ))}
      </div>
      {canWrite && available.length > 0 && (
        <Space.Compact style={{ marginTop: 6 }}>
          <Select size="small" style={{ width: 220 }} placeholder="Assign an objective…" value={pick} onChange={setPick}
            options={available.map(o => ({ value: o.id, label: `${o.objective_ref}: ${o.title}` }))} />
          <Button size="small" type="primary" disabled={!pick} loading={endorse.isPending} onClick={() => pick && endorse.mutate(pick)}>endorse</Button>
        </Space.Compact>
      )}
    </div>
  );
}

function NodeCanon({ node, canWrite }: { node: OrgNode; canWrite: boolean }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [pick, setPick] = useState<string | undefined>(undefined);
  const { data } = useQuery<{ canon: NodeCanonItem[] }>({ queryKey: ['node-canon', node.id], queryFn: () => apiJson(`/api/org-nodes/${node.id}/canon`) });
  const { data: allData } = useQuery<{ rows: CanonBelief[] }>({ queryKey: ['org-canon'], queryFn: () => apiJson('/api/canon') });
  const items = data?.canon ?? [];
  const invalidate = () => { qc.invalidateQueries({ queryKey: ['node-canon', node.id] }); qc.invalidateQueries({ queryKey: ['org-canon'] }); };
  const endorse = useMutation({
    mutationFn: (memory_id: string) => apiJson('/api/org-nodes/endorse-belief', { method: 'POST', body: { node_id: node.id, memory_id } }),
    onSuccess: () => { message.success('Canon endorsed'); setPick(undefined); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const unendorse = useMutation({
    mutationFn: (memory_id: string) => apiJson('/api/org-nodes/unendorse-belief', { method: 'POST', body: { node_id: node.id, memory_id } }),
    onSuccess: () => { invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const directIds = new Set(items.filter(i => i.direct).map(i => i.id));
  const available = (allData?.rows ?? []).filter(b => !directIds.has(b.id));
  return (
    <div style={{ marginTop: 8, paddingTop: 8, borderTop: `1px dashed ${uiTokens.hairline}` }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12, color: uiTokens.inkSubtle }} title="Canon this node sees (node-scoped recall). direct = endorsed here, inherited = from an ancestor">canon:</span>
        {items.length === 0 && <span style={{ fontSize: 12, color: uiTokens.inkSubtle }}>—</span>}
        {items.map(c => c.direct ? (
          <Tag key={c.id} closable={canWrite} onClose={e => { e.preventDefault(); unendorse.mutate(c.id); }} color={uiTokens.success} style={{ borderColor: 'transparent' }} title="Endorsed directly by this node (can be unendorsed)">{c.text}</Tag>
        ) : (
          <Tag key={c.id} style={{ borderColor: uiTokens.hairline, color: uiTokens.inkSubtle }} title={c.inherited ? 'Inherited from an ancestor node' : 'Organization-wide (not endorsed)'}>{c.text}{c.inherited ? ' ↑' : ''}</Tag>
        ))}
      </div>
      {canWrite && available.length > 0 && (
        <Space.Compact style={{ marginTop: 6 }}>
          <Select size="small" style={{ width: 220 }} placeholder="Endorse canon…" value={pick} onChange={setPick}
            options={available.map(b => ({ value: b.id, label: b.text }))} />
          <Button size="small" type="primary" disabled={!pick} loading={endorse.isPending} onClick={() => pick && endorse.mutate(pick)}>endorse</Button>
        </Space.Compact>
      )}
    </div>
  );
}

export function OrgChartPage({ me }: { me: Me }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const canWrite = govCapOf(me, 'okr:write');

  const { data } = useQuery<{ nodes: OrgNode[]; edges: ContainsEdge[] }>({ queryKey: ['org-nodes'], queryFn: () => apiJson('/api/org-nodes') });
  const { data: objData } = useQuery<{ objectives: Objective[] }>({ queryKey: ['objectives'], queryFn: () => apiJson('/api/objectives?all=1') });
  const nodes = data?.nodes ?? [];
  const edges = data?.edges ?? [];
  const objectives = objData?.objectives ?? [];

  const [label, setLabel] = useState('');
  const [kind, setKind] = useState('team');
  const [parent, setParent] = useState<string | undefined>(undefined);

  const invalidate = () => qc.invalidateQueries({ queryKey: ['org-nodes'] });
  const create = useMutation({
    mutationFn: () => apiJson('/api/org-nodes', { method: 'POST', body: { label: label.trim(), kind, parent_node_id: parent ?? null } }),
    onSuccess: () => { message.success('Node created'); setLabel(''); setParent(undefined); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const reparent = useMutation({
    mutationFn: (v: { id: string; parent_node_id: string | null }) => apiJson('/api/org-nodes/parent', { method: 'POST', body: v }),
    onSuccess: () => { message.success('Moved'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const del = useMutation({
    mutationFn: (id: string) => apiJson('/api/org-nodes/delete', { method: 'POST', body: { id } }),
    onSuccess: () => { message.success('Deleted (with its subtree)'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });

  const parentOf = new Map(edges.map(e => [e.child_node_id, e.parent_node_id]));
  const childrenOf = new Map<string | null, string[]>();
  for (const n of nodes) { const p = parentOf.get(n.id) ?? null; if (!childrenOf.has(p)) childrenOf.set(p, []); childrenOf.get(p)!.push(n.id); }
  const byId = new Map(nodes.map(n => [n.id, n]));
  const roots = childrenOf.get(null) ?? [];

  const subtreeIds = (id: string): Set<string> => {
    const out = new Set<string>([id]); const stack = [id];
    while (stack.length) { const cur = stack.pop()!; for (const ch of childrenOf.get(cur) ?? []) { out.add(ch); stack.push(ch); } }
    return out;
  };

  const renderNode = (id: string, depth: number): React.ReactNode => {
    const n = byId.get(id)!;
    const banned = subtreeIds(id);
    const parentOpts = [{ value: '__root__', label: '(root)' }, ...nodes.filter(x => !banned.has(x.id)).map(x => ({ value: x.id, label: x.label }))];
    return (
      <div key={id} style={{ marginLeft: depth * 24, marginTop: 8 }}>
        <div style={{ ...card }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Tag style={{ borderColor: uiTokens.hairline }}>{n.kind}</Tag>
            <span style={{ fontSize: 15, color: uiTokens.ink, flex: 1, minWidth: 120 }}>{n.label}</span>
            {canWrite && (
              <Space size={6}>
                <span style={{ fontSize: 12, color: uiTokens.inkSubtle }}>parent:</span>
                <Select size="small" style={{ width: 150 }} value={parentOf.get(id) ?? '__root__'} options={parentOpts}
                  onChange={v => reparent.mutate({ id, parent_node_id: v === '__root__' ? null : v })} />
                <Popconfirm title="Delete this node and everything under it?" onConfirm={() => del.mutate(id)}>
                  <Button size="small" danger icon={<DeleteOutlined />} />
                </Popconfirm>
              </Space>
            )}
          </div>
          <NodeEndorsements node={n} objectives={objectives} canWrite={canWrite} />
          <NodeCanon node={n} canWrite={canWrite} />
        </div>
        {(childrenOf.get(id) ?? []).map(c => renderNode(c, depth + 1))}
      </div>
    );
  };

  return (
    <div style={{ height: '100%', overflow: 'auto', background: uiTokens.canvas }}>
      <div style={{ maxWidth: 900, margin: '0 auto', padding: '28px 32px 64px' }}>
        <Typography.Title level={3} style={{ color: uiTokens.ink, marginBottom: 4 }}>Org Chart</Typography.Title>
        <Typography.Paragraph style={{ color: uiTokens.inkSubtle, marginBottom: 24 }}>
          Organization structure (Authority) — the unit hierarchy and which unit carries which <b>Objective</b>. {!canWrite && '(editing needs the okr:write permission — read-only for now)'}
        </Typography.Paragraph>

        {canWrite && (
          <div style={{ ...card, marginBottom: 28 }}>
            <Typography.Text strong style={{ color: uiTokens.ink }}>New node</Typography.Text>
            <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr', gap: 12, marginTop: 12 }}>
              <div><div style={lbl}>Label</div><Input value={label} onChange={e => setLabel(e.target.value)} placeholder="Sales" /></div>
              <div><div style={lbl}>Kind</div><Select style={{ width: '100%' }} value={kind} onChange={setKind} options={KINDS} /></div>
              <div><div style={lbl}>Parent (empty = root)</div>
                <Select style={{ width: '100%' }} allowClear placeholder="(root)" value={parent} onChange={setParent}
                  options={nodes.map(n => ({ value: n.id, label: n.label }))} /></div>
            </div>
            <Button type="primary" style={{ marginTop: 14 }} loading={create.isPending} disabled={!label.trim()} onClick={() => create.mutate()}>Create</Button>
          </div>
        )}

        {roots.length === 0
          ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No org nodes" />
          : roots.map(r => renderNode(r, 0))}
      </div>
    </div>
  );
}
