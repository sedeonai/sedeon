// This is the operator axis — only install, turn off, and connect or release required capabilities. Apply and item decisions are the founder axis and are not here.
// Install only with the hash received from the preview (byte binding) — bytes that changed in between are not installed.
import { useState } from 'react';
import { Typography, Table, Empty, Button, Modal, Input, Select, Space, Tag, Tooltip, Alert, App as AntApp } from 'antd';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson } from '../auth';
import { uiTokens } from '../theme';
import { ListError } from '../listError';

interface InstallRow { id: string; package_id: string; version: string; content_sha256: string; origin_tier: string; origin_basis: string; publisher: string | null;
  signature_status: string; security_status: string; installed_by: string; installed_at: number; reason: string | null }
interface PackRow { name: string; enabled: boolean; install: InstallRow }
interface Preview {
  package: string;
  admission: { admitted: true } | { admitted: false; reason: string; message: string };
  identity: { name: string; package_id: string; version: string } | null;
  provenance: { origin_tier: string; origin_basis: string; publisher: string | null; content_sha256: string; signature: { status: string } } | null;
  layers: { metric_categories: number; metrics: number; kr_templates: number; needs: number; role_patterns: number } | null;
  meaning: string[];
  install_request: { expect_sha256: string; needs_attestation: boolean };
}
interface Impl { link_id: string; kind: string; name: string; installed: string; secured: string; basis?: string; last_evidence_at?: number | null; provisioned_residents?: string[]; evidence_residents?: string[]; linked_package_id?: string | null; install_diff?: { added: string[]; removed: string[]; changed: string[] } }
interface NeedRow { need_id: string; statement: string; direction: string; origin: { package_id: string; item_id: string }; implementations: Impl[]; examples?: Array<{ claim: Record<string, unknown>; installed_here: boolean }> }

const MONO: React.CSSProperties = { fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12, color: uiTokens.inkSubtle };
const sub: React.CSSProperties = { fontSize: 12, color: uiTokens.inkSubtle };
const utc = (ms: number): string => `${new Date(Number(ms)).toISOString().slice(0, 16).replace('T', ' ')}Z`;
function Origin({ declared, tier, basis }: { declared: string; tier: string; basis: string }) {
  const ns = declared.split('/')[0] ?? '';
  return <Space size={4} wrap>
    <Tag color={tier === 'official' ? 'blue' : tier === 'community' ? 'gold' : 'default'}>verdict {tier}</Tag>
    <span style={sub}>{basis === 'publisher_claimed' ? 'publisher = an unverified claim' : basis === 'operator_attested' ? 'operator attestation' : basis}</span>
    {ns && ns !== tier && <Tooltip title="The package_id namespace is what the package declares — it is not a verdict"><Tag color="orange">declared {ns}</Tag></Tooltip>}
  </Space>;
}
const SECURED: Record<string, string> = { secured: 'evidence present', unverified: 'no evidence', not_provisioned: 'no credential', not_installed: 'not installed / off',
  not_bound: 'metric not bound', awaiting_ratification: 'metric awaiting ratification', failing: 'observation failing', unknown: 'unknown — recording in that direction is off' };

function InstallPanel() {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [pkg, setPkg] = useState('');
  const [pv, setPv] = useState<Preview | null>(null);
  const [reason, setReason] = useState('');
  const preview = useMutation({
    mutationFn: async () => apiJson<Preview>('/api/packs/preview', { method: 'POST', body: { package: pkg.trim() } }),
    onSuccess: (r) => { setPv(r); setReason(''); },
    onError: (e: Error) => { setPv(null); message.error(e.message); },
  });
  const install = useMutation({
    mutationFn: async () => apiJson('/api/packs', { method: 'POST', body: { package: pv!.package, expect_sha256: pv!.install_request.expect_sha256, ...(reason.trim() ? { reason: reason.trim() } : {}) } }),
    onSuccess: () => { message.success('Installed — nothing has been created in the organization yet (applying it is up to the founder)'); setPv(null); setPkg(''); qc.invalidateQueries({ queryKey: ['packs'] }); },
    onError: (e: Error) => message.error(e.message),
  });
  const ok = pv?.admission.admitted === true;
  return (
    <div style={{ border: `1px solid ${uiTokens.hairline}`, borderRadius: 8, padding: 12 }}>
      <Space.Compact style={{ width: '100%', maxWidth: 560 }}>
        <Input value={pkg} onChange={e => { setPkg(e.target.value); setPv(null); }} placeholder="Package directory (a name inside the pack plugin directory)" onPressEnter={() => pkg.trim() && preview.mutate()} />
        <Button onClick={() => preview.mutate()} disabled={!pkg.trim()} loading={preview.isPending}>Preview</Button>
      </Space.Compact>
      {pv && <div style={{ marginTop: 12 }}>
        {!ok && pv.admission.admitted === false && <Alert type="error" showIcon message={`Will not install — ${pv.admission.reason}`} description={pv.admission.message} />}
        {pv.identity && <div style={{ marginTop: 8 }}><b>{pv.identity.package_id}@{pv.identity.version}</b> <span style={MONO}>({pv.identity.name})</span></div>}
        {pv.provenance && <div style={{ marginTop: 6 }}>
          <Origin declared={pv.identity?.package_id ?? ''} tier={pv.provenance.origin_tier} basis={pv.provenance.origin_basis} />
          <div style={MONO}>sha256 {pv.provenance.content_sha256.slice(0, 16)}… · signature {pv.provenance.signature.status}{pv.provenance.publisher ? ` · publisher ${pv.provenance.publisher}` : ''}</div>
        </div>}
        {pv.layers && <div style={{ ...sub, marginTop: 6 }}>metrics {pv.layers.metrics} · needs {pv.layers.needs} · KR templates {pv.layers.kr_templates} · role patterns {pv.layers.role_patterns} · categories {pv.layers.metric_categories}</div>}
        <ul style={{ ...sub, margin: '8px 0 0 18px', padding: 0 }}>{pv.meaning.map((m, i) => <li key={i}>{m}</li>)}</ul>
        {ok && pv.install_request.needs_attestation && <Input.TextArea style={{ marginTop: 8 }} rows={2} value={reason} onChange={e => setReason(e.target.value)}
          placeholder="Operator attestation — for a local build, write what you checked before installing (it is recorded)" />}
        {ok && <Button style={{ marginTop: 8 }} type="primary" loading={install.isPending} disabled={pv.install_request.needs_attestation && !reason.trim()}
          onClick={() => install.mutate()}>Install these bytes</Button>}
      </div>}
    </div>
  );
}

function NeedLinks() {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const { data, error } = useQuery<{ view: string; needs: NeedRow[] }>({ queryKey: ['packs', 'needs-operator'], queryFn: () => apiJson('/api/needs'), retry: false });
  const { data: adapters } = useQuery<{ registered: Array<{ provider: string; origin: string }> }>({ queryKey: ['adapters'], queryFn: () => apiJson('/api/adapters'), retry: false });
  const { data: connectors } = useQuery<{ registered: Array<{ kind: string; origin: string }> }>({ queryKey: ['connectors', 'operator'], queryFn: () => apiJson('/api/connectors'), retry: false });
  const [linking, setLinking] = useState<NeedRow | null>(null);
  const [kind, setKind] = useState<'adapter' | 'connector'>('adapter');
  const [name, setName] = useState<string | undefined>();
  const [unlinking, setUnlinking] = useState<Impl | null>(null);
  const [reason, setReason] = useState('');
  const refresh = () => qc.invalidateQueries({ queryKey: ['packs'] });
  const link = useMutation({
    mutationFn: async () => apiJson(`/api/needs/${linking!.need_id}/implementations`, { method: 'POST', body: { kind, name } }),
    onSuccess: () => { message.success('Linked — whether it is secured is decided by evidence'); setLinking(null); refresh(); },
    onError: (e: Error) => message.error(e.message),
  });
  const unlink = useMutation({
    mutationFn: async () => apiJson(`/api/needs/implementations/${unlinking!.link_id}/unlink`, { method: 'POST', body: { reason } }),
    onSuccess: () => { message.success('Unlinked (the row stays)'); setUnlinking(null); refresh(); },
    onError: (e: Error) => message.error(e.message),
  });
  if (error) return <Alert type="info" showIcon message="Linking needs is per organization" description={`${(error as Error).message} — open this with a token of that organization (adapter:install or connector:install)`} />;
  const needs = data?.needs ?? [];
  if (needs.length === 0) return <Empty description="This organization has not accepted any needs" image={Empty.PRESENTED_IMAGE_SIMPLE} />;
  const names = kind === 'adapter' ? (adapters?.registered ?? []).map(a => ({ value: a.provider, label: `${a.provider} (${a.origin})` }))
    : (connectors?.registered ?? []).map(c => ({ value: c.kind, label: `${c.kind} (${c.origin})` }));
  return (
    <>
      <Table size="small" rowKey="need_id" dataSource={needs} pagination={false} columns={[
        { title: 'Need (accepted by the founder)', key: 'n', render: (_: unknown, n: NeedRow) => <div><b>{n.statement}</b> <Tag style={{ fontSize: 10 }}>{n.direction}</Tag>
          <div style={MONO}>{n.origin.package_id}#{n.origin.item_id}</div>
          {n.examples?.length ? <div style={sub}>Examples listed by the pack (not a guarantee, not required): {n.examples.map(e => `${String(e.claim['kind'])} ${String(e.claim['name'])}${e.installed_here ? ' (present in this deployment)' : ''}`).join(', ')}</div> : null}</div> },
        { title: 'Implementation · secured', key: 'i', render: (_: unknown, n: NeedRow) => n.implementations.length === 0 ? <span style={sub}>Not linked</span>
          : <Space direction="vertical" size={4}>{n.implementations.map(i => <div key={i.link_id}>
              <Tag>{i.kind}</Tag><b>{i.name}</b> <Tag color={i.installed === 'install_changed' ? 'red' : 'default'} style={{ fontSize: 10 }}>{i.installed === 'install_changed' ? 'installed version changed — the declared tools differ: unlink and link again to confirm' : i.installed}</Tag>
              {i.install_diff && <span style={{ fontSize: 11 }}> added {i.install_diff.added.join(', ') || 'none'} · removed {i.install_diff.removed.join(', ') || 'none'} · changed {i.install_diff.changed.join(', ') || 'none'}</span>}
              <Tag color={i.secured === 'secured' ? 'green' : 'default'} style={{ fontSize: 10 }}>{SECURED[i.secured] ?? i.secured}</Tag>
              {i.provisioned_residents && <div style={sub}>Residents with credentials: {i.provisioned_residents.join(', ') || 'none'} · residents with evidence: {(i.evidence_residents ?? []).join(', ') || 'none'}{i.last_evidence_at ? ` · last ${utc(i.last_evidence_at)}` : ''}</div>}
              <Button size="small" type="link" danger onClick={() => { setReason(''); setUnlinking(i); }}>Unlink</Button>
            </div>)}</Space> },
        { title: '', key: 'a', width: 90, render: (_: unknown, n: NeedRow) => <Button size="small" onClick={() => { setName(undefined); setLinking(n); }}>Link</Button> },
      ]} />
      <Modal open={!!linking} title="Link an implementation" okText="Link" cancelText="Cancel" okButtonProps={{ disabled: !name }} confirmLoading={link.isPending} onCancel={() => setLinking(null)} onOk={() => link.mutate()}>
        <Typography.Paragraph>{linking?.statement}</Typography.Paragraph>
        <Space>
          <Select value={kind} onChange={v => { setKind(v); setName(undefined); }} style={{ width: 130 }} options={[{ value: 'adapter', label: 'adapter' }, { value: 'connector', label: 'connector' }]} />
          <Select value={name} onChange={setName} style={{ width: 300 }} placeholder="An extension in this deployment" options={names} showSearch
            notFoundContent={<span style={sub}>{kind === 'adapter'
              ? 'No adapters registered — an installed adapter must be enabled, and built-in adapters are registered only in deployments with access observation on (SEDEON_ACCESS_PROVIDER=on)'
              : 'No connectors registered — an installed connector must be enabled'}</span>} />
        </Space>
        <div style={{ ...sub, marginTop: 8 }}>Linking is not installing — only installed and enabled extensions (or built-ins) can be linked. Whether the need is actually secured is decided by the evidence that follows.</div>
      </Modal>
      <Modal open={!!unlinking} title="Unlink" okText="Unlink" cancelText="Cancel" okButtonProps={{ danger: true, disabled: !reason.trim() }} confirmLoading={unlink.isPending}
        onCancel={() => setUnlinking(null)} onOk={() => unlink.mutate()}>
        <Input.TextArea rows={3} value={reason} onChange={e => setReason(e.target.value)} placeholder="Reason — the row stays" />
      </Modal>
    </>
  );
}

export function Packs() {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery<{ packs: PackRow[] }>({ queryKey: ['packs', 'installed'], queryFn: () => apiJson('/api/packs') });
  const toggle = useMutation({
    mutationFn: async ({ name, on }: { name: string; on: boolean }) => apiJson(`/api/packs/${name}/${on ? 'enable' : 'disable'}`, { method: 'POST' }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['packs'] }); },
    onError: (e: Error) => message.error(e.message),
  });
  const packs = data?.packs ?? [];
  return (
    <div style={{ paddingTop: 24 }}>
      <Typography.Title level={4} style={{ marginTop: 0 }}>Packs</Typography.Title>
      <Typography.Paragraph style={{ color: uiTokens.inkSubtle }}>
        The operator installs and disables packs and links implementations to needs. Applying a pack and deciding its items happen on the founder's screen (agent-web Packs) — an installed pack creates nothing in the organization.
      </Typography.Paragraph>
      <Typography.Title level={5}>Install</Typography.Title>
      <InstallPanel />
      <Typography.Title level={5} style={{ marginTop: 24 }}>Installed versions</Typography.Title>
      {error ? <ListError error={error} noun="installed packs" /> : packs.length === 0 && !isLoading ? <Empty description="No packs installed" image={Empty.PRESENTED_IMAGE_SIMPLE} /> :
        <Table size="small" rowKey="name" loading={isLoading} dataSource={packs} pagination={false} columns={[
          { title: 'Pack', key: 'p', render: (_: unknown, p: PackRow) => <div><b>{p.install.package_id}@{p.install.version}</b><div style={MONO}>{p.name}</div></div> },
          { title: 'Origin', key: 'o', render: (_: unknown, p: PackRow) => <Origin declared={p.install.package_id} tier={p.install.origin_tier} basis={p.install.origin_basis} /> },
          { title: 'Signature · hash', key: 's', render: (_: unknown, p: PackRow) => <div style={MONO}>{p.install.signature_status} · {p.install.content_sha256.slice(0, 12)}…</div> },
          { title: 'Installed', key: 'i', render: (_: unknown, p: PackRow) => <div style={sub}>{p.install.installed_by} · {utc(p.install.installed_at)}{p.install.reason ? <Tooltip title={p.install.reason}> · attestation</Tooltip> : null}</div> },
          { title: 'Status', key: 'st', width: 190, render: (_: unknown, p: PackRow) => <Space size={4}>
            {p.install.security_status !== 'normal' && <Tag color={p.install.security_status === 'revoked' ? 'red' : 'orange'}>{p.install.security_status === 'revoked' ? 'revoked' : 'warning'}</Tag>}
            <Tag color={p.enabled ? 'green' : 'default'}>{p.enabled ? 'on' : 'off'}</Tag>
            <Button size="small" loading={toggle.isPending} onClick={() => toggle.mutate({ name: p.name, on: !p.enabled })}>{p.enabled ? 'Disable' : 'Enable'}</Button>
          </Space> },
        ]} />}
      <Typography.Title level={5} style={{ marginTop: 24 }}>Needs — implementation links (this token's organization)</Typography.Title>
      <NeedLinks />
    </div>
  );
}
