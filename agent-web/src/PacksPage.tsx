// Capability checks use only govCapOf (authority axis) — the server routes use anyGovCap/hasGovCap, so admin:* does not pass.
// Every query key starts with 'packs' — useOrgWS invalidates them all at once by this prefix.
import { useState } from 'react';
import { Typography, Button, Tag, Space, Empty, Table, Modal, Input, Select, Tooltip, Collapse, App as AntApp } from 'antd';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, govCapOf, type Me } from './auth';
import { uiTokens } from './theme';

interface InstallRow { id: string; package_id: string; version: string; origin_tier: string; origin_basis: string; security_status: string; manifest_raw: string }
interface PackRow { name: string; enabled: boolean; install: InstallRow }
interface Application { id: string; path: string; applied_by: string; applied_at: number; package_id: string; version: string; origin_tier: string; origin_basis: string; pending?: number }
interface NeedDraft { id: string; statement: string; rationale?: string; direction: 'acquired' | 'produced'; examples?: Array<Record<string, unknown>> }
interface Item { layer: 'metric' | 'need'; item_id: string; classified_as: string; target_id: string | null; carried_from: string | null; prior_decision_id?: string | null; state: string | null; draft_json: Record<string, unknown> }
interface MetricRow { id: string; name: string; unit: string | null; description: string | null; status: string; evidence_ceiling: string | null }
interface Impl { link_id: string; kind: string; name: string; installed: string; secured: string; basis?: string; last_evidence_at?: number | null; residents_provisioned?: number; residents_with_evidence?: number; install_diff?: { added: string[]; removed: string[]; changed: string[] } }
interface NeedRow { need_id: string; statement: string; direction: string; origin: { package_id: string; item_id: string }; implementation: string; implementations: Impl[]; rationale?: string | null; accepted_by?: string; examples?: Array<{ claim: Record<string, unknown>; installed_here: boolean }>; retired?: { by: string | null; at: number; reason: string | null } }
interface Template { template_id: string; description: string; kr_type?: string; direction?: string; metric: { name: string; status: string | null }; origin: { package_id: string; version: string } }
interface Decision { id: string; ts: number; actor: string; layer: string; item_id: string; decision: string; decided_via: string; reason: string | null; rule_id: string | null }
interface TemplateMatch { kr_id: string; package_id: string; template_id: string; basis: string; reported_use: string | null }

const sub = { fontSize: 12, color: uiTokens.inkSubtle } as const;
/** A grade a pack writes is the pack's own claim — even 'official' is not presented as verified. */
const claimedTier = (t: unknown): string => t === 'official' ? 'says official — not verified' : `the pack claims ${String(t)}`;
const utc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')}Z`;

function OriginTag({ tier, basis }: { tier: string; basis: string }) {
  const label = basis === 'publisher_claimed' ? `${tier} · publisher = an unverified claim` : basis === 'operator_attested' ? `${tier} · operator attestation` : `${tier} · ${basis}`;
  return <Tooltip title="A fact about the origin — a tier or a signature does not replace ratification"><Tag color={tier === 'official' ? 'blue' : tier === 'community' ? 'gold' : 'default'} style={{ fontSize: 11 }}>{label}</Tag></Tooltip>;
}

const STATE_COLOR: Record<string, string> = { proposed: 'gold', pending: 'gold', deferred: 'default', active: 'green', accepted: 'green', modified: 'cyan', rejected: 'red', superseded: 'default', deprecated: 'default' };
const CLASS_NOTE: Record<string, string> = {
  new: 'Newly proposed by the pack',
  identical_proposed: 'A proposal with the same definition already exists — the pack did not create a new one (that proposal belongs to whoever proposed it)',
  identical_active: 'The same definition is already active — nothing to do',
  identical_rejected: 'The same definition was rejected before — the pack did not create it again',
  differs: 'A different definition with the same name exists — the metric from the pack was not created',
  deprecated: 'That name was deprecated — the pack did not revive it',
  carried: 'Carried over the decision made on the previous version',
  carried_open: 'Carried over an open or deferred item from the previous version in the same state (the deferral reason stays chained in the decision log)',
};
const INSTALLED_LABEL: Record<string, string> = { installed: 'installed', builtin: 'built-in', disabled: 'off', not_installed: 'not installed', install_changed: 'installed version changed — the declared tools differ; waiting for the operator to confirm again' };
const SECURED_LABEL: Record<string, string> = {
  secured: 'evidence present', unverified: 'no evidence', not_provisioned: 'no credential', not_installed: 'not installed / off',
  not_bound: 'metric not bound', awaiting_ratification: 'metric awaiting ratification', failing: 'observation failing', unknown: 'unknown — recording in that direction is off',
  install_changed: 'not confirmed again yet — not counted as secured',
};
const BASIS_LABEL: Record<string, string> = { adapter_reported_acquisition: 'reads reported by the adapter', adapter_reported_production: 'writes reported by the adapter', metric_observations: 'metric observations' };

function PrevDiff({ item, prev, prevItems, text }: { item: Item; prev?: Application; prevItems: Map<string, Item>; text: (i: Item) => string }) {
  if (!prev) return null;
  const p = prevItems.get(`${item.layer}:${item.item_id}`);
  if (!p) return <div style={sub}><Tag color="blue" style={{ fontSize: 10 }}>new in this version</Tag></div>;
  if (JSON.stringify(p.draft_json) === JSON.stringify(item.draft_json)) return null;
  return <div style={sub}><Tag color="orange" style={{ fontSize: 10 }}>differs from the previous version ({prev.version})</Tag> before: {text(p)}</div>;
}

type Decide =
  | { kind: 'metric-reject' | 'need-accept' | 'need-reject' | 'need-defer'; item: Item }
  | { kind: 'metric-modify'; item: Item; before: { unit: string | null; description: string | null } }
  | { kind: 'need-modify'; item: Item; proposed: NeedDraft };

function ApplicationItems({ app, prev, canDecide, metrics, metricsByName }: { app: Application; prev?: Application; canDecide: boolean; metrics: Map<string, MetricRow>; metricsByName: Map<string, MetricRow> }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const { data, isLoading } = useQuery<{ items: Item[] }>({ queryKey: ['packs', 'items', app.id], queryFn: () => apiJson(`/api/pack-applications/${app.id}/items`) });
  const { data: prevData } = useQuery<{ items: Item[] }>({ queryKey: ['packs', 'items', prev?.id], queryFn: () => apiJson(`/api/pack-applications/${prev!.id}/items`), enabled: !!prev });
  const { data: log } = useQuery<{ decisions: Decision[] }>({ queryKey: ['packs', 'decisions', app.id], queryFn: () => apiJson(`/api/pack-applications/${app.id}/decisions`) });
  const [open, setOpen] = useState<Decide | null>(null);
  const [reason, setReason] = useState('');
  const [ruleId, setRuleId] = useState('');
  const [unit, setUnit] = useState(''), [desc, setDesc] = useState('');
  const [statement, setStatement] = useState(''), [rationale, setRationale] = useState(''), [direction, setDirection] = useState<'acquired' | 'produced'>('acquired');
  const act = useMutation({
    mutationFn: async ({ path, body }: { path: string; body?: unknown }) => apiJson(path, { method: 'POST', body: body ?? {} }),
    onSuccess: () => { message.success('Recorded'); setOpen(null); qc.invalidateQueries({ queryKey: ['packs'] }); },
    onError: (e: Error) => message.error(e.message),
  });
  const begin = (d: Decide) => {
    setReason(''); setRuleId('');
    if (d.kind === 'metric-modify') { setUnit(d.before.unit ?? ''); setDesc(d.before.description ?? ''); }
    if (d.kind === 'need-modify') { setStatement(d.proposed.statement); setRationale(d.proposed.rationale ?? ''); setDirection(d.proposed.direction); }
    setOpen(d);
  };
  const decideNeed = (i: Item, body: Record<string, unknown>) => act.mutate({ path: `/api/pack-candidates/${i.target_id}/decide`, body: { ...body, ...(ruleId.trim() ? { rule_id: ruleId.trim() } : {}) } });
  const submit = () => {
    if (!open) return;
    const i = open.item;
    if (open.kind === 'metric-reject') act.mutate({ path: `/api/metrics/${i.target_id}/reject`, body: { reason } });
    else if (open.kind === 'metric-modify') {
      // A field that was empty (null) and is left empty stays null — do not turn it into an empty string (a unit of '' is a value in itself)
      const keep = (orig: string | null, v: string): string | null => (orig === null && v === '' ? null : v);
      act.mutate({ path: `/api/metrics/${i.target_id}/modify`, body: { before: open.before, after: { unit: keep(open.before.unit, unit), description: keep(open.before.description, desc) }, reason } });
    } else if (open.kind === 'need-modify') {
      const after: NeedDraft = { id: open.proposed.id, statement: statement.trim(), direction, ...(rationale.trim() ? { rationale: rationale.trim() } : {}), examples: open.proposed.examples ?? [] };
      decideNeed(i, { decision: 'modify', after, reason });
    } else if (open.kind === 'need-accept') decideNeed(i, { decision: 'accept', ...(reason.trim() ? { reason: reason.trim() } : {}) });
    else decideNeed(i, { decision: open.kind === 'need-reject' ? 'reject' : 'defer', reason });
  };
  const items = data?.items ?? [];
  const prevItems = new Map((prevData?.items ?? []).map(p => [`${p.layer}:${p.item_id}`, p]));
  const dropped = prev ? (prevData?.items ?? []).filter(p => !items.some(i => i.layer === p.layer && i.item_id === p.item_id)) : [];
  const text = (i: Item): string => i.layer === 'metric'
    ? `${String(i.draft_json['unit'] ?? '').trim() || '—'} · ${String(i.draft_json['description'] ?? '—')}`
    : `${String(i.draft_json['statement'])} (${String(i.draft_json['direction'])})`;
  const columns = [
    { title: 'Layer', dataIndex: 'layer', width: 90, render: (l: string) => <Tag>{l === 'metric' ? 'metric' : 'need'}</Tag> },
    { title: 'Item (as the pack words it)', key: 'what', render: (_: unknown, i: Item) => {
      const d = i.draft_json;
      if (i.layer === 'metric') {
        const cur = i.target_id ? metrics.get(i.target_id) : undefined;
        const changed = cur && (cur.unit !== (d['unit'] ?? null) || cur.description !== (d['description'] ?? null));
        const ex = i.classified_as === 'differs' || i.classified_as === 'deprecated' ? metricsByName.get(String(d['name'])) : undefined;
        return <div><b>{String(d['name'])}</b>{d['unit'] ? <span style={sub}> ({String(d['unit']).trim()})</span> : null}
          <div style={sub}>{String(d['description'] ?? '')}</div>
          {changed && <div style={sub}>current definition (modified): {cur!.unit ?? '—'} · {cur!.description ?? '—'}</div>}
          {ex && <div style={sub}>same name in this organization ({ex.status}): {ex.unit ?? '—'} · {ex.description ?? '—'}</div>}
          <PrevDiff item={i} prev={prev} prevItems={prevItems} text={text} />
          {d['source_kind'] ? <div style={sub}>proposed observation source: {String(d['source_kind'])} (binding it is a separate act by the authority)</div> : null}</div>;
      }
      const ex = Array.isArray(d['examples']) ? d['examples'] as Array<Record<string, unknown>> : [];
      return <div><b>{String(d['statement'])}</b> <Tag style={{ fontSize: 10 }}>{String(d['direction'])}</Tag>
        {d['rationale'] ? <div style={sub}>{String(d['rationale'])}</div> : null}
        {ex.length > 0 && <div style={sub}>Examples listed by the pack (not a guarantee, not required): {ex.map(e => `${String(e['name'])}(${claimedTier(e['origin_tier'])})`).join(', ')}</div>}
        <PrevDiff item={i} prev={prev} prevItems={prevItems} text={text} /></div>;
    } },
    { title: 'Classification', dataIndex: 'classified_as', width: 150, render: (c: string, it: Item) => <Tooltip title={it.prior_decision_id ? 'Asked again because the wording differs from the final decision on the previous version (that decision is in the ratification log)' : CLASS_NOTE[c] ?? c}>
      <Tag style={{ fontSize: 11 }}>{it.prior_decision_id ? `${c} · asked again` : c}</Tag></Tooltip> },
    { title: 'State', dataIndex: 'state', width: 110, render: (s: string | null) => s ? <Tag color={STATE_COLOR[s] ?? 'default'}>{s}</Tag> : <span style={sub}>—</span> },
    { title: '', key: 'act', width: 230, render: (_: unknown, i: Item) => {
      if (!canDecide || !i.target_id) return null;
      if (i.layer === 'metric' && i.state === 'proposed') {
        const cur = metrics.get(i.target_id);
        return <Space size={4}>
          <Button size="small" type="primary" loading={act.isPending} onClick={() => act.mutate({ path: `/api/metrics/${i.target_id}/ratify` })}>Ratify</Button>
          <Button size="small" disabled={!cur} onClick={() => cur && begin({ kind: 'metric-modify', item: i, before: { unit: cur.unit, description: cur.description } })}>Modify</Button>
          <Button size="small" danger onClick={() => begin({ kind: 'metric-reject', item: i })}>Reject</Button>
        </Space>;
      }
      if (i.layer === 'need' && (i.state === 'pending' || i.state === 'deferred')) return <Space size={4}>
        <Button size="small" type="primary" onClick={() => begin({ kind: 'need-accept', item: i })}>Accept</Button>
        <Button size="small" onClick={() => begin({ kind: 'need-modify', item: i, proposed: i.draft_json as unknown as NeedDraft })}>Modify</Button>
        <Button size="small" onClick={() => begin({ kind: 'need-defer', item: i })}>Defer</Button>
        <Button size="small" danger onClick={() => begin({ kind: 'need-reject', item: i })}>Reject</Button>
      </Space>;
      return null;
    } },
  ];
  const title = !open ? '' : open.kind === 'metric-reject' ? 'Reject metric' : open.kind === 'metric-modify' ? 'Modify metric definition' : open.kind === 'need-modify' ? 'Modify and accept need'
    : open.kind === 'need-accept' ? 'Accept need' : open.kind === 'need-defer' ? 'Defer need' : 'Reject need';
  // A reason is optional only for accept (server: every decision other than accept requires one) · an amendment also needs the sentence
  const ready = (open?.kind === 'need-accept' || !!reason.trim()) && (open?.kind !== 'need-modify' || !!statement.trim());
  return (
    <>
      <Table size="small" rowKey={i => `${i.layer}:${i.item_id}`} loading={isLoading} dataSource={items} columns={columns} pagination={false} />
      {dropped.length > 0 && <div style={{ ...sub, marginTop: 6 }}>Items in the previous version ({prev!.version}) but not in this one: {dropped.map(p => `${p.layer === 'metric' ? 'metric' : 'need'} ${p.item_id}`).join(', ')} — decisions already made and rows already created stay as they are</div>}
      <Collapse ghost size="small" style={{ marginTop: 6 }} items={[{ key: 'log', label: <span style={sub}>Ratification log ({log?.decisions.length ?? 0})</span>, children: (log?.decisions ?? []).length === 0
        ? <span style={sub}>No decisions yet</span>
        : <Table size="small" rowKey="id" dataSource={log!.decisions} pagination={false} columns={[
            { title: 'Time', key: 'ts', width: 150, render: (_: unknown, r: Decision) => <span style={sub}>{utc(r.ts)}</span> },
            { title: 'Item', key: 'it', width: 150, render: (_: unknown, r: Decision) => <span>{r.layer === 'metric' ? 'metric' : 'need'} {r.item_id}</span> },
            { title: 'Decision', key: 'd', width: 120, render: (_: unknown, r: Decision) => <Space size={4}><Tag>{r.decision}</Tag>{r.decided_via === 'fixture' && <Tooltip title="A decision made by a harness or a test — not a human decision"><Tag color="purple">fixture</Tag></Tooltip>}</Space> },
            { title: 'Who', dataIndex: 'actor', width: 160 },
            { title: 'Reason · rule', key: 'r', render: (_: unknown, r: Decision) => <span style={sub}>{r.reason ?? '—'}{r.rule_id ? ` · ${r.rule_id}` : ''}</span> },
          ]} /> }]} />
      <Modal open={!!open} title={title} okText="Record" cancelText="Cancel" okButtonProps={{ disabled: !ready }} confirmLoading={act.isPending} onCancel={() => setOpen(null)} onOk={submit}>
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          {open?.kind === 'metric-modify' && <>
            <div style={sub}>If the definition you looked at changed in the meantime, this is not recorded (409) — reopen the list.</div>
            <Input addonBefore="Unit" value={unit} onChange={e => setUnit(e.target.value)} />
            <Input.TextArea rows={2} value={desc} onChange={e => setDesc(e.target.value)} placeholder="Description" />
          </>}
          {open?.kind === 'need-modify' && <>
            <Input.TextArea rows={2} value={statement} onChange={e => setStatement(e.target.value)} placeholder="The need, as a sentence" maxLength={500} />
            <Select value={direction} onChange={v => setDirection(v)} style={{ width: 260 }} options={[
              { value: 'acquired', label: 'acquired — taken in from outside' }, { value: 'produced', label: 'produced — sent outside' }]} />
            <Input.TextArea rows={2} value={rationale} onChange={e => setRationale(e.target.value)} placeholder="Rationale (optional)" maxLength={2000} />
            <div style={sub}>The examples listed by the pack stay as they are — an example is neither a guarantee nor an implementation choice.</div>
          </>}
          {open?.kind === 'need-accept' && <Typography.Paragraph style={{ marginBottom: 0 }}>{String(open.item.draft_json['statement'])}</Typography.Paragraph>}
          <Input.TextArea rows={3} value={reason} onChange={e => setReason(e.target.value)} placeholder={open?.kind === 'need-accept' ? 'Reason (optional)' : 'Reason — what you based this on (input for the next version)'} />
          {open && open.kind !== 'metric-reject' && open.kind !== 'metric-modify' && <Input value={ruleId} onChange={e => setRuleId(e.target.value)} placeholder="Rule id applied (optional · e.g. R-a)" />}
        </Space>
      </Modal>
    </>
  );
}

function AcceptedNeeds({ canRetire }: { canRetire: boolean }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const { data } = useQuery<{ needs: NeedRow[] }>({ queryKey: ['packs', 'needs'], queryFn: () => apiJson('/api/needs?include_retired=1') });
  const [retiring, setRetiring] = useState<NeedRow | null>(null);
  const [reviving, setReviving] = useState<NeedRow | null>(null);
  const [reason, setReason] = useState('');
  // Withdrawing does not delete the implementation link — show beforehand the link that would come back.
  const revivePreview = useQuery<{ links: Array<{ link_id: string; kind: string; name: string }> }>({ queryKey: ['packs', 'revive', reviving?.need_id], enabled: !!reviving,
    queryFn: () => apiJson(`/api/needs/${reviving!.need_id}/revive`) });
  const revive = useMutation({
    mutationFn: async () => apiJson(`/api/needs/${reviving!.need_id}/revive`, { method: 'POST', body: { reason } }),
    onSuccess: () => { message.success('Acceptance restored'); setReviving(null); qc.invalidateQueries({ queryKey: ['packs'] }); },
    onError: (e: Error) => message.error(e.message),
  });
  const retire = useMutation({
    mutationFn: async () => apiJson(`/api/needs/${retiring!.need_id}/retire`, { method: 'POST', body: { reason } }),
    onSuccess: () => { message.success('Acceptance withdrawn'); setRetiring(null); qc.invalidateQueries({ queryKey: ['packs'] }); },
    onError: (e: Error) => message.error(e.message),
  });
  const needs = data?.needs ?? [];
  if (needs.length === 0) return <Empty description="No accepted needs" image={Empty.PRESENTED_IMAGE_SIMPLE} />;
  return (
    <>
      <Table size="small" rowKey="need_id" dataSource={needs} pagination={false} columns={[
        { title: 'Accepted', key: 'acc', render: (_: unknown, n: NeedRow) => <div><b>{n.statement}</b> <Tag style={{ fontSize: 10 }}>{n.direction}</Tag>{n.retired && <Tag color="default" style={{ fontSize: 10 }}>withdrawn</Tag>}
          <div style={sub}>{n.origin.package_id}#{n.origin.item_id}{n.accepted_by ? ` · ${n.accepted_by}` : ''}</div></div> },
        { title: 'Implementation choice', key: 'impl', render: (_: unknown, n: NeedRow) => n.implementation === 'none_chosen'
          ? <div><span style={sub}>None — the operator does the linking</span>
              {n.examples?.length ? <div style={sub}>Examples listed by the pack: {n.examples.map(e => `${String(e.claim['name'])}${e.installed_here ? ' (installed in this deployment · not a choice)' : ''}`).join(', ')}</div> : null}</div>
          : <Space direction="vertical" size={2}>{n.implementations.map(i => <span key={i.link_id}><Tag>{i.kind}</Tag>{i.name} <Tag color={i.installed === 'install_changed' ? 'red' : 'default'} style={{ fontSize: 10 }}>{INSTALLED_LABEL[i.installed] ?? i.installed}</Tag>
              {i.install_diff && <div style={sub}>Declared tools in the new version — added {i.install_diff.added.join(', ') || 'none'} · removed {i.install_diff.removed.join(', ') || 'none'} · changed {i.install_diff.changed.join(', ') || 'none'}</div>}</span>)}</Space> },
        { title: 'Actually secured', key: 'sec', render: (_: unknown, n: NeedRow) => n.implementations.length === 0 ? <span style={sub}>—</span>
          : <Space direction="vertical" size={2}>{n.implementations.map(i => <span key={i.link_id}>
              <Tag color={i.secured === 'secured' ? 'green' : i.secured === 'failing' ? 'red' : 'default'}>{SECURED_LABEL[i.secured] ?? i.secured}</Tag>
              {i.basis && <span style={sub}>{BASIS_LABEL[i.basis] ?? i.basis}</span>}
              {i.residents_provisioned !== undefined && <span style={sub}> · credentials on {i.residents_provisioned} resident(s) · evidence from {i.residents_with_evidence ?? 0} resident(s)</span>}
              {i.last_evidence_at ? <span style={sub}> · last {utc(i.last_evidence_at)}</span> : null}</span>)}</Space> },
        { title: '', key: 'r', width: 80, render: (_: unknown, n: NeedRow) => !canRetire ? null
          : n.retired ? <Tooltip title={`withdrawn · ${n.retired.reason ?? ''}`}><Button size="small" onClick={() => { setReason(''); setReviving(n); }}>Restore</Button></Tooltip>
          : <Button size="small" onClick={() => { setReason(''); setRetiring(n); }}>Withdraw</Button> },
      ]} />
      <Modal open={!!retiring} title="Withdraw acceptance" okText="Withdraw" cancelText="Cancel" okButtonProps={{ danger: true, disabled: !reason.trim() }} confirmLoading={retire.isPending}
        onCancel={() => setRetiring(null)} onOk={() => retire.mutate()}>
        <Typography.Paragraph>{retiring?.statement}</Typography.Paragraph>
        <Input.TextArea rows={3} value={reason} onChange={e => setReason(e.target.value)} placeholder="Reason — why this capability is no longer needed" />
      </Modal>
      <Modal open={!!reviving} title="Restore acceptance" okText="Restore" cancelText="Cancel" okButtonProps={{ disabled: !reason.trim() }} confirmLoading={revive.isPending}
        onCancel={() => setReviving(null)} onOk={() => revive.mutate()}>
        <Typography.Paragraph>{reviving?.statement}</Typography.Paragraph>
        <div style={sub}>Withdrawal reason: {reviving?.retired?.reason ?? '—'}</div>
        <div style={sub}>Implementation links restored with it: {(revivePreview.data?.links ?? []).map(l => `${l.kind} ${l.name}`).join(', ') || 'none'}</div>
        <Input.TextArea rows={3} value={reason} onChange={e => setReason(e.target.value)} placeholder="Reason — why it is needed again" />
      </Modal>
    </>
  );
}

function Templates({ metricsByName }: { metricsByName: Map<string, MetricRow> }) {
  const { data } = useQuery<{ templates: Template[]; matches?: TemplateMatch[] }>({ queryKey: ['packs', 'templates'], queryFn: () => apiJson('/api/kr-templates') });
  const ts = data?.templates ?? [], matches = data?.matches ?? [];
  if (ts.length === 0) return <Empty description="No KR templates" image={Empty.PRESENTED_IMAGE_SIMPLE} />;
  return (
    <Table size="small" rowKey={t => `${t.origin.package_id}#${t.template_id}`} dataSource={ts} pagination={false} columns={[
      { title: 'Template', key: 't', render: (_: unknown, t: Template) => <div>{t.description}<div style={sub}>{t.origin.package_id}@{t.origin.version}#{t.template_id}{t.kr_type ? ` · ${t.kr_type}` : ''}{t.direction ? ` · ${t.direction}` : ''}</div></div> },
      { title: 'metric', key: 'm', render: (_: unknown, t: Template) => <span>{t.metric.name} <Tag color={t.metric.status === 'active' ? 'green' : 'gold'} style={{ fontSize: 10 }}>{t.metric.status ?? '—'}</Tag>
        {t.kr_type === 'committed' && metricsByName.get(t.metric.name)?.evidence_ceiling === 'weak' && <div style={{ ...sub, color: uiTokens.warning }}>This metric's evidence ceiling is weak — it cannot be ratified as committed</div>}</span> },
      { title: 'For residents', key: 'v', width: 130, render: (_: unknown, t: Template) => t.metric.status === 'active' ? <Tag color="green">visible</Tag> : <Tooltip title="Visible once that metric is ratified"><Tag>not visible yet</Tag></Tooltip> },
      { title: 'KRs on that metric', key: 'u', width: 170, render: (_: unknown, t: Template) => {
        const ms = matches.filter(m => m.package_id === t.origin.package_id && m.template_id === t.template_id);
        return ms.length === 0 ? <span style={sub}>0</span>
          : <Tooltip title="Matches computed by the OS (that metric · direction) — use reported by residents is counted separately"><span>{ms.length} · reported {ms.filter(m => m.reported_use).length}</span></Tooltip>;
      } },
    ]} />
  );
}

function PackPreview({ raw }: { raw: string }) {
  let m: { description?: string; metrics?: Array<{ name: string; unit?: string; description?: string }>; needs?: Array<{ statement: string; direction: string; examples?: Array<{ name: string }> }>;
    kr_templates?: Array<{ description: string }>; role_patterns?: Array<{ title: string; description: string }> };
  try { m = JSON.parse(raw); } catch { return <span style={sub}>cannot read the manifest</span>; }
  const list = (t: string, xs: string[]) => xs.length === 0 ? null : <div style={{ marginTop: 8 }}><b style={{ fontSize: 13 }}>{t} {xs.length}</b>
    <ul style={{ margin: '4px 0 0 18px', padding: 0, fontSize: 12, color: uiTokens.inkMuted }}>{xs.map((x, k) => <li key={k}>{x}</li>)}</ul></div>;
  return <div style={{ maxHeight: 320, overflow: 'auto', border: `1px solid ${uiTokens.hairline}`, borderRadius: 6, padding: 10, marginBottom: 10 }}>
    <div style={sub}>What the pack claims — the sentences below have not been reviewed</div>
    {m.description && <div style={{ fontSize: 12, marginTop: 6 }}>{m.description}</div>}
    {list('metric', (m.metrics ?? []).map(x => `${x.name}${x.unit ? ` (${x.unit.trim()})` : ''}${x.description ? ` — ${x.description}` : ''}`))}
    {list('Needs', (m.needs ?? []).map(x => `${x.statement} [${x.direction}]${x.examples?.length ? ` · examples: ${x.examples.map(e => e.name).join(', ')}` : ''}`))}
    {list('KR templates', (m.kr_templates ?? []).map(x => x.description))}
    {list('Role patterns (reference — they do not create residents)', (m.role_patterns ?? []).map(x => `${x.title} — ${x.description}`))}
  </div>;
}

export function PacksPage({ me }: { me: Me }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const canApply = govCapOf(me, 'mission:write');      // POST /api/packs/:name/apply — anyGovCap(mission:write)
  const canDecide = govCapOf(me, 'okr:write');         // decide · metric ratify|reject|modify · needs retire — hasGovCap/anyGovCap(okr:write)
  const { data: packs } = useQuery<{ packs: PackRow[] }>({ queryKey: ['packs', 'installed'], queryFn: () => apiJson('/api/packs') });
  const { data: apps } = useQuery<{ applications: Application[] }>({ queryKey: ['packs', 'applications'], queryFn: () => apiJson('/api/pack-applications') });
  // An amendment is a CAS, so it needs the pending metric's current definition as before.
  const { data: ms } = useQuery<{ metrics: MetricRow[] }>({ queryKey: ['packs', 'metrics'], queryFn: () => apiJson('/api/metrics'), enabled: canDecide });
  const metrics = new Map((ms?.metrics ?? []).map(m => [m.id, m]));
  const metricsByName = new Map((ms?.metrics ?? []).map(m => [m.name, m]));
  const [applyTo, setApplyTo] = useState<PackRow | null>(null);
  const [path, setPath] = useState<'genesis' | 'adoption'>('adoption');
  const apply = useMutation({
    mutationFn: async () => apiJson(`/api/packs/${applyTo!.name}/apply`, { method: 'POST', body: { path } }),
    onSuccess: () => { message.success('Applied — now decide the items one by one'); setApplyTo(null); qc.invalidateQueries({ queryKey: ['packs'] }); },
    onError: (e: Error) => message.error(e.message),
  });
  const packTitle = (raw: string): string => { try { return String((JSON.parse(raw) as { title?: unknown }).title ?? ''); } catch { return ''; } };
  const section = (t: string, s?: string) => (
    <div style={{ margin: '22px 0 8px' }}><Typography.Title level={5} style={{ margin: 0 }}>{t}</Typography.Title>{s && <div style={sub}>{s}</div>}</div>
  );
  const installed = packs?.packs ?? [], applications = apps?.applications ?? [];
  return (
    <div style={{ padding: 24, maxWidth: 1180 }}>
      <Typography.Title level={4} style={{ marginTop: 0 }}>Packs</Typography.Title>
      <Typography.Paragraph style={{ color: uiTokens.inkSubtle }}>
        A pack is a bundle of metrics, needs and KR templates. Applying it creates the items as pending decisions, and <b>only the items you decide on</b> become visible to the organization (its residents).
        An origin tier or a signature does not replace ratification.
      </Typography.Paragraph>

      {section('Installed packs', 'Installed by the operator — can be applied to this organization')}
      {installed.length === 0 ? <Empty description="No packs installed" image={Empty.PRESENTED_IMAGE_SIMPLE} /> : (
        <Table size="small" rowKey="name" dataSource={installed} pagination={false} columns={[
          { title: 'Pack', key: 'p', render: (_: unknown, p: PackRow) => <div><b>{packTitle(p.install.manifest_raw) || p.name}</b><div style={sub}>{p.install.package_id}@{p.install.version}</div></div> },
          { title: 'Origin', key: 'o', render: (_: unknown, p: PackRow) => <OriginTag tier={p.install.origin_tier} basis={p.install.origin_basis} /> },
          { title: '', key: 'a', width: 170, render: (_: unknown, p: PackRow) => <Space size={4}>
            {/* Security status is a fact (vocabulary SECURITY_STATUSES) — turning a revoked version back on is the operator's decision, so the screen does not block applying it (the server decides) */}
            {p.install.security_status !== 'normal' && <Tag color={p.install.security_status === 'revoked' ? 'red' : 'orange'}>{p.install.security_status === 'revoked' ? 'revoked' : 'warning'}</Tag>}
            {!p.enabled ? <Tag>off</Tag> : canApply ? <Button size="small" onClick={() => setApplyTo(p)}>Apply</Button> : null}
          </Space> },
        ]} />
      )}

      {section('Applied', 'Metrics: ratify / modify / reject · needs: accept / modify / defer / reject — one at a time')}
      {applications.length === 0 ? <Empty description="No packs applied to this organization" image={Empty.PRESENTED_IMAGE_SIMPLE} /> :
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          {applications.map((a, idx) => (
            <div key={a.id} style={{ border: `1px solid ${uiTokens.hairline}`, borderRadius: 8, padding: 12 }}>
              <Space size={8} style={{ marginBottom: 8 }} wrap>
                <b>{a.package_id}@{a.version}</b><OriginTag tier={a.origin_tier} basis={a.origin_basis} /><Tag>{a.path}</Tag>
                <span style={sub}>{a.applied_by} · {utc(a.applied_at)}</span>
                {a.pending ? <Tag color="gold">{a.pending} to decide</Tag> : null}
              </Space>
              <ApplicationItems app={a} prev={applications.slice(idx + 1).find(b => b.package_id === a.package_id)} canDecide={canDecide} metrics={metrics} metricsByName={metricsByName} />
            </div>
          ))}
        </Space>}

      {section('Accepted needs', 'The three columns are different facts — accepted ≠ implementation chosen ≠ actually secured')}
      <AcceptedNeeds canRetire={canDecide} />

      {section('KR templates', 'Reference material — residents see a template only once its metric is ratified · it does not create KRs')}
      <Templates metricsByName={metricsByName} />

      <Modal open={!!applyTo} title={applyTo ? `Apply — ${applyTo.install.package_id}@${applyTo.install.version}` : ''} okText="Apply" cancelText="Cancel"
        onCancel={() => setApplyTo(null)} onOk={() => apply.mutate()} confirmLoading={apply.isPending}>
        <Typography.Paragraph>Applying only creates the items as pending decisions — residents see nothing yet. You decide the items one by one.</Typography.Paragraph>
        {applyTo && <PackPreview raw={applyTo.install.manifest_raw} />}
        <Select value={path} onChange={v => setPath(v)} style={{ width: 300 }} options={[
          { value: 'adoption', label: 'adoption — bring it into a running organization' },
          { value: 'genesis', label: 'genesis — start an empty organization' },
        ]} />
        <div style={{ ...sub, marginTop: 6 }}>The path is only recorded — the items created are the same.</div>
      </Modal>
    </div>
  );
}
