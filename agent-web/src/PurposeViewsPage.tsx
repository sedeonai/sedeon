// Shows the three cards side by side and does not compare or sum them — each purpose has a different Projection, and merging them into one score invites Goodhart.

import { Typography, Spin, Empty, Tooltip } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { apiJson, type Me } from './auth';
import { uiTokens } from './theme';
import { type Vec, fmtDuration, sectionLabel, VectorRow, RateBar, Stat } from './insightsShared';

interface IncidentRecovery {
  raised: number; resolved: number; resolution_rate: number | null;
  by_resolution: Record<string, number>; mttr_ms: number | null; recovery_cost: Vec;
}
interface ExplorationCoverage {
  frontier: number; explored: number; pending: number; coverage_rate: number | null; exploration_cost: Vec;
}
interface MaintenanceDebt { open: number; serviced: number; maintenance_cost: Vec; }
interface PurposeViews { incident: IncidentRecovery; exploration: ExplorationCoverage; maintenance: MaintenanceDebt; }

const card: React.CSSProperties = {
  background: uiTokens.surface1, border: `1px solid ${uiTokens.hairline}`, borderRadius: 10, padding: 20,
};
const cardTitle = (color: string, name: string, purpose: string, projection: string) => (
  <div style={{ marginBottom: 16 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <span style={{ width: 8, height: 8, borderRadius: 2, background: color }} />
      <span style={{ fontSize: 15, fontWeight: 600, color: uiTokens.ink }}>{name}</span>
      <span style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 11, color: uiTokens.inkTertiary }}>{purpose}</span>
    </div>
    <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginTop: 3 }}>{projection}</div>
  </div>
);
const statRow: React.CSSProperties = { display: 'flex', gap: 24, flexWrap: 'wrap', marginBottom: 16 };
const RESO_COLOR: Record<string, string> = {
  reconcile: uiTokens.success, inverse: uiTokens.primary, abandon: uiTokens.warning,
};
const RESO_LABEL: Record<string, string> = { reconcile: 'fixed', inverse: 'undone', abandon: 'abandoned' };

function IncidentCard({ r }: { r: IncidentRecovery }) {
  const resoEntries = Object.entries(r.by_resolution).filter(([, v]) => v > 0);
  const totalReso = resoEntries.reduce((s, [, v]) => s + v, 0);
  return (
    <div style={card}>
      {cardTitle(uiTokens.danger, 'Recovery', 'INCIDENT', 'How much and how incidents were recovered. It looks at the quality of the endings, not just a recovery rate.')}
      <div style={statRow}>
        <Stat label="Raised" value={r.raised} />
        <Stat label="Resolved" value={r.resolved} />
        <Stat label="MTTR" value={fmtDuration(r.mttr_ms)} hint="Mean time to recover" />
      </div>
      <div style={{ marginBottom: 16 }}>
        <div style={sectionLabel}>Resolution rate</div>
        <RateBar rate={r.resolution_rate} color={uiTokens.danger} right={<span style={{ fontSize: 11, color: uiTokens.inkTertiary }}>{r.resolved}/{r.raised}</span>} />
      </div>
      <div style={{ marginBottom: 16 }}>
        <div style={sectionLabel}>
          How they ended
          <Tooltip title="Abandoning means giving up, not fixing. Even with the same number closed, fixed / undone and abandoned are different qualities of recovery — so they are shown as a distribution, not added up.">
            <span style={{ marginLeft: 6, color: uiTokens.inkTertiary, cursor: 'help' }}>ⓘ</span>
          </Tooltip>
        </div>
        {resoEntries.length === 0
          ? <span style={{ fontSize: 12, color: uiTokens.inkTertiary }}>No resolved incidents</span>
          : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', height: 10, borderRadius: 5, overflow: 'hidden', background: uiTokens.surface2 }}>
                {resoEntries.map(([k, v]) => (
                  <div key={k} style={{ width: `${(v / totalReso) * 100}%`, background: RESO_COLOR[k] ?? uiTokens.inkSubtle }} title={`${RESO_LABEL[k] ?? k}: ${v}`} />
                ))}
              </div>
              <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                {resoEntries.map(([k, v]) => (
                  <span key={k} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: uiTokens.inkSubtle }}>
                    <span style={{ width: 8, height: 8, borderRadius: 2, background: RESO_COLOR[k] ?? uiTokens.inkSubtle }} />
                    {RESO_LABEL[k] ?? k} {v}
                  </span>
                ))}
              </div>
            </div>
          )}
      </div>
      <div>
        <div style={sectionLabel}>Recovery cost (per currency)</div>
        <VectorRow vec={r.recovery_cost} />
      </div>
    </div>
  );
}

function ExplorationCard({ e }: { e: ExplorationCoverage }) {
  return (
    <div style={card}>
      {cardTitle(uiTokens.primary, 'Coverage', 'EXPLORATION', 'How much of the exploration frontier is covered. The covered share, not how much was produced.')}
      <div style={statRow}>
        <Stat label="Frontier" value={e.frontier} hint="Everything there is to explore" />
        <Stat label="Explored" value={e.explored} accent={uiTokens.primary} />
        <Stat label="Pending" value={e.pending} />
      </div>
      <div style={{ marginBottom: 16 }}>
        <div style={sectionLabel}>Coverage rate</div>
        <RateBar rate={e.coverage_rate} color={uiTokens.primary} right={<span style={{ fontSize: 11, color: uiTokens.inkTertiary }}>{e.explored}/{e.frontier}</span>} />
      </div>
      <div>
        <div style={sectionLabel}>Exploration cost (per currency)</div>
        <VectorRow vec={e.exploration_cost} />
      </div>
    </div>
  );
}

function MaintenanceCard({ m }: { m: MaintenanceDebt }) {
  return (
    <div style={card}>
      {cardTitle(uiTokens.warning, 'Debt', 'MAINTENANCE', 'The maintenance backlog that has built up. What matters is what is still open, not progress.')}
      <div style={statRow}>
        <Stat label="Open" value={m.open} accent={m.open > 0 ? uiTokens.warning : uiTokens.ink} hint="Backlog that has built up" />
        <Stat label="Serviced" value={m.serviced} />
      </div>
      <div>
        <div style={sectionLabel}>Maintenance cost (per currency)</div>
        <VectorRow vec={m.maintenance_cost} />
      </div>
    </div>
  );
}

export function PurposeViewsPage({ me }: { me: Me }) {
  const { data, isLoading, error } = useQuery<PurposeViews>({
    queryKey: ['purpose-views'],
    queryFn: () => apiJson('/api/org/purpose-views'),
  });
  const forbidden = (error as (Error & { status?: number }) | null)?.status === 403;

  return (
    <div style={{ height: '100%', overflow: 'auto', background: uiTokens.canvas }}>
      <div style={{ maxWidth: 1100, margin: '0 auto', padding: '28px 32px 64px' }}>
        <Typography.Title level={3} style={{ color: uiTokens.ink, marginBottom: 4 }}>Operations</Typography.Title>
        <Typography.Paragraph style={{ color: uiTokens.inkSubtle, marginBottom: 24 }}>
          How the <b>ongoing operational work</b> outside the Objectives is going. Each kind of work has
          <b> its own results view</b> — they are not merged into one score. Objectives are measured by <b>ROI</b>
          <span style={{ color: uiTokens.inkTertiary }}> (“Results” on the Objectives page)</span>;
          here the other three sit side by side: incidents = <b>Recovery</b> · exploration = <b>Coverage</b> · maintenance = <b>Debt</b>.
          <br />{me.org && <span style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12, color: uiTokens.inkTertiary }}>org: {me.org}</span>}
        </Typography.Paragraph>

        {forbidden ? (
          <Empty description="This token cannot view this — it needs the memory:read (or admin:read) permission." />
        ) : isLoading || !data ? (
          <div style={{ padding: 48, textAlign: 'center' }}><Spin /></div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 16, alignItems: 'start' }}>
            <IncidentCard r={data.incident} />
            <ExplorationCard e={data.exploration} />
            <MaintenanceCard m={data.maintenance} />
          </div>
        )}
      </div>
    </div>
  );
}
