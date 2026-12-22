// A negative remaining is shown in red as overspend, without blocking. Only okr:write holders can write (admin:* cannot give org authority) — otherwise read-only.

import { useMemo, useState } from 'react';
import { Typography, Button, Input, Select, Empty, Spin, App as AntApp, Tooltip, Tag } from 'antd';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, govCapOf, type Me } from './auth';
import { uiTokens } from './theme';
import { fmtNum } from './insightsShared';

interface OrgNode { id: string; label: string; kind: string | null; }
interface AccountBalance { org_node_id: string; currency_type: string; allocated: number; spent: number; remaining: number; }

const card: React.CSSProperties = { background: uiTokens.surface1, border: `1px solid ${uiTokens.hairline}`, borderRadius: 8, padding: 16 };
const label: React.CSSProperties = { fontSize: 12, color: uiTokens.inkSubtle, marginBottom: 4 };
const th: React.CSSProperties = { fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.4, color: uiTokens.inkTertiary, textAlign: 'right', padding: '6px 10px' };
const td: React.CSSProperties = { fontSize: 13, padding: '8px 10px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' };
const mono: React.CSSProperties = { fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace" };

export function BudgetPage({ me }: { me: Me }) {
  const qc = useQueryClient();
  const canWrite = govCapOf(me, 'okr:write');

  const nodesQ = useQuery<{ nodes: OrgNode[] }>({ queryKey: ['org-nodes-map'], queryFn: () => apiJson('/api/org-nodes'), staleTime: 60_000 });
  const acctQ = useQuery<{ accounts: AccountBalance[] }>({ queryKey: ['budget-accounts'], queryFn: () => apiJson('/api/budget/accounts') });
  const curQ = useQuery<{ canonical: string[]; aliases: Record<string, string> }>({ queryKey: ['currencies'], queryFn: () => apiJson('/api/currencies'), staleTime: 300_000 });

  const nodes = nodesQ.data?.nodes ?? [];
  const accounts = acctQ.data?.accounts ?? [];
  const currencies = curQ.data?.canonical ?? [];
  const forbidden = (acctQ.error as (Error & { status?: number }) | null)?.status === 403;
  const nodeLabel = (id: string): string => nodes.find(n => n.id === id)?.label ?? id;

  const byNode = useMemo(() => {
    const m = new Map<string, AccountBalance[]>();
    for (const a of accounts) { const arr = m.get(a.org_node_id) ?? []; arr.push(a); m.set(a.org_node_id, arr); }
    return m;
  }, [accounts]);
  const nodeIds = useMemo(() => {
    const withAcct = [...byNode.keys()];
    const rest = nodes.map(n => n.id).filter(id => !byNode.has(id));
    return [...withAcct, ...rest];
  }, [byNode, nodes]);

  const invalidate = () => { qc.invalidateQueries({ queryKey: ['budget-accounts'] }); };

  const nodeOpts = nodes.map(n => ({ value: n.id, label: `${n.label}${n.kind ? ` (${n.kind})` : ''}` }));
  const curOpts = currencies.map(c => ({ value: c, label: c }));

  return (
    <div style={{ height: '100%', overflow: 'auto', background: uiTokens.canvas }}>
      <div style={{ maxWidth: 940, margin: '0 auto', padding: '28px 32px 64px' }}>
        <Typography.Title level={3} style={{ color: uiTokens.ink, marginBottom: 4 }}>Budget</Typography.Title>
        <Typography.Paragraph style={{ color: uiTokens.inkSubtle, marginBottom: 24 }}>
          Budget balances per unit (org-node). <b>Inject</b> outside budget, or <b>allocate</b> from a parent to a child.
          Injecting raises the total; allocating moves an amount from the parent to the child (conserved — the total does not change).
          {!canWrite && ' (injecting or allocating needs the okr:write permission — view-only for now)'}
          <br />{me.org && <span style={{ ...mono, fontSize: 12, color: uiTokens.inkTertiary }}>org: {me.org}</span>}
        </Typography.Paragraph>

        {canWrite && <WriteForms nodeOpts={nodeOpts} curOpts={curOpts} onDone={invalidate} />}

        <Typography.Text strong style={{ color: uiTokens.ink }}>Balances</Typography.Text>
        <div style={{ marginTop: 12 }}>
          {forbidden ? (
            <Empty description="This token cannot view this — it needs the memory:read (or admin:read) permission." />
          ) : acctQ.isLoading || nodesQ.isLoading ? (
            <div style={{ padding: 32, textAlign: 'center' }}><Spin /></div>
          ) : nodeIds.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No org-nodes yet — create a node in Org Chart first." />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {nodeIds.map(id => {
                const rows = byNode.get(id) ?? [];
                return (
                  <div key={id} style={card}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: rows.length ? 10 : 0 }}>
                      <span style={{ fontSize: 14, fontWeight: 600, color: uiTokens.ink }}>{nodeLabel(id)}</span>
                      <span style={{ ...mono, fontSize: 11, color: uiTokens.inkTertiary }}>{id}</span>
                    </div>
                    {rows.length === 0 ? (
                      <span style={{ fontSize: 12, color: uiTokens.inkTertiary }}>No accounts</span>
                    ) : (
                      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                        <thead>
                          <tr>
                            <th style={{ ...th, textAlign: 'left' }}>Currency</th>
                            <th style={th}>Allocated</th>
                            <th style={th}>Spent</th>
                            <th style={th}>Remaining</th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map(r => {
                            const neg = r.remaining < 0;
                            return (
                              <tr key={r.currency_type} style={{ borderTop: `1px solid ${uiTokens.hairline}` }}>
                                <td style={{ ...td, textAlign: 'left', ...mono, fontSize: 12, color: uiTokens.inkSubtle }}>{r.currency_type}</td>
                                <td style={td}>{fmtNum(r.allocated)}</td>
                                <td style={{ ...td, color: uiTokens.inkSubtle }}>{fmtNum(r.spent)}</td>
                                <td style={{ ...td, fontWeight: 600, color: neg ? uiTokens.danger : uiTokens.ink }}>
                                  {neg && <Tooltip title="A negative remainder means overspend: spending passed the allocation. It is shown, not blocked — the spend has already happened."><span style={{ marginRight: 4 }}>⚠</span></Tooltip>}
                                  {fmtNum(r.remaining)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function WriteForms({ nodeOpts, curOpts, onDone }: {
  nodeOpts: { value: string; label: string }[];
  curOpts: { value: string; label: string }[];
  onDone: () => void;
}) {
  const { message } = AntApp.useApp();
  const [mode, setMode] = useState<'inject' | 'allocate'>('inject');
  const [node, setNode] = useState<string | undefined>();
  const [toNode, setToNode] = useState<string | undefined>();
  const [currency, setCurrency] = useState<string | undefined>();
  const [amount, setAmount] = useState('');

  const reset = () => { setNode(undefined); setToNode(undefined); setCurrency(undefined); setAmount(''); };

  const inject = useMutation({
    mutationFn: () => apiJson('/api/budget/inject', { method: 'POST', body: { org_node_id: node, currency_type: currency, amount: Number(amount) } }),
    onSuccess: () => { message.success('Budget injected'); reset(); onDone(); },
    onError: (e: Error) => message.error(e.message),
  });
  const allocate = useMutation({
    mutationFn: () => apiJson('/api/budget/allocate', { method: 'POST', body: { from_node_id: node, to_node_id: toNode, currency_type: currency, amount: Number(amount) } }),
    onSuccess: () => { message.success('Budget allocated'); reset(); onDone(); },
    onError: (e: Error) => message.error(e.message),
  });

  const amt = Number(amount);
  const amtValid = amount.trim() !== '' && Number.isFinite(amt) && amt > 0;
  const canSubmit = mode === 'inject'
    ? !!(node && currency && amtValid)
    : !!(node && toNode && currency && amtValid && node !== toNode);

  return (
    <div style={{ ...card, marginBottom: 28 }}>
      <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
        <Button size="small" type={mode === 'inject' ? 'primary' : 'default'} onClick={() => setMode('inject')}>Inject</Button>
        <Button size="small" type={mode === 'allocate' ? 'primary' : 'default'} onClick={() => setMode('allocate')}>Allocate</Button>
        <Tooltip title="Inject = bring budget in from outside; the total goes up (usually into the root node). Allocate = move budget from a parent node to a child node; the total stays the same (conserved).">
          <span style={{ alignSelf: 'center', color: uiTokens.inkTertiary, cursor: 'help', fontSize: 13 }}>ⓘ</span>
        </Tooltip>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: mode === 'allocate' ? '1fr 1fr 1fr 1fr' : '1fr 1fr 1fr', gap: 12 }}>
        <div>
          <div style={label}>{mode === 'inject' ? 'Target node' : 'Source node (from)'}</div>
          <Select style={{ width: '100%' }} showSearch optionFilterProp="label" value={node} onChange={setNode} options={nodeOpts} placeholder="Pick a node" />
        </div>
        {mode === 'allocate' && (
          <div>
            <div style={label}>Target node (to)</div>
            <Select style={{ width: '100%' }} showSearch optionFilterProp="label" value={toNode} onChange={setToNode} options={nodeOpts.filter(o => o.value !== node)} placeholder="Child node" />
          </div>
        )}
        <div>
          <div style={label}>Currency</div>
          <Select style={{ width: '100%' }} showSearch value={currency} onChange={setCurrency} options={curOpts} placeholder="e.g. provider_tokens" />
        </div>
        <div>
          <div style={label}>Amount (&gt; 0)</div>
          <Input type="number" value={amount} onChange={e => setAmount(e.target.value)} placeholder="1000" />
        </div>
      </div>
      <div style={{ marginTop: 14 }}>
        <Button
          type="primary"
          loading={inject.isPending || allocate.isPending}
          disabled={!canSubmit}
          onClick={() => (mode === 'inject' ? inject : allocate).mutate()}
        >
          {mode === 'inject' ? 'Inject' : 'Allocate'}
        </Button>
        {mode === 'allocate' && node && toNode && node === toNode && (
          <Tag color={uiTokens.warning} style={{ marginLeft: 10, borderColor: 'transparent' }}>from and to cannot be the same</Tag>
        )}
      </div>
    </div>
  );
}
