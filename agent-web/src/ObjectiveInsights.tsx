// Cost/ROI is a Vector (per currency) — never summed into one. reality=null is stated as 'not measurable' (not misleadingly as 0%).
// An agent has no ROI — contribution shows only the cost share.

import { useState } from 'react';
import { Spin, Segmented, Empty, Tooltip } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { apiJson } from './auth';
import { uiTokens } from './theme';
import { type Vec, sectionLabel, VectorRow } from './insightsShared';

interface ObjectiveROI { reality: number | null; kr_count: number; metric_backed_kr_count?: number; cost: Vec; roi: Vec; }
interface Contribution { agent_id: string; cost: Vec; share: Vec; }
interface NodeCostShare { node_id: string; cost: Vec; share: Vec; }
interface OrgNode { id: string; label: string; kind: string | null; }

function shareBar(share: Vec): { pct: number; label: string } | null {
  const entries = Object.entries(share);
  if (entries.length === 0) return null;
  const [c, v] = entries[0]!;
  return { pct: Math.max(0, Math.min(1, v)) * 100, label: entries.length > 1 ? `${c}…` : c };
}

export function ObjectiveInsights({ objectiveId }: { objectiveId: string }) {
  const [rollup, setRollup] = useState(false);
  const q = rollup ? '?rollup=1' : '';

  const roiQ = useQuery<{ roi: ObjectiveROI }>({
    queryKey: ['obj-roi', objectiveId, rollup],
    queryFn: () => apiJson(`/api/objectives/${encodeURIComponent(objectiveId)}/roi${q}`),
  });
  const contribQ = useQuery<{ contribution: Contribution[] }>({
    queryKey: ['obj-contrib', objectiveId, rollup],
    queryFn: () => apiJson(`/api/objectives/${encodeURIComponent(objectiveId)}/contribution${q}`),
  });
  const nodeQ = useQuery<{ cost_by_node: NodeCostShare[] }>({
    queryKey: ['obj-cost-by-node', objectiveId, rollup],
    queryFn: () => apiJson(`/api/objectives/${encodeURIComponent(objectiveId)}/cost-by-node${q}`),
  });
  const nodesQ = useQuery<{ nodes: OrgNode[] }>({
    queryKey: ['org-nodes-map'],
    queryFn: () => apiJson('/api/org-nodes'),
    staleTime: 60_000,
  });
  const nodeLabel = (id: string): string => nodesQ.data?.nodes.find(n => n.id === id)?.label ?? id;

  const roi = roiQ.data?.roi;
  const contribution = contribQ.data?.contribution ?? [];
  const costByNode = nodeQ.data?.cost_by_node ?? [];
  const loading = roiQ.isLoading || contribQ.isLoading || nodeQ.isLoading;

  const realityPct = roi?.reality != null ? Math.round(roi.reality * 100) : null;
  // Meaningful only within this objective — '1% progress' is worth something different for each objective, so cross-comparison is not valid.
  const costPerPct: Vec = {};
  if (roi && roi.reality != null && roi.reality > 0) {
    for (const [c, amt] of Object.entries(roi.cost)) {
      if (amt > 0) costPerPct[c] = amt / (roi.reality * 100);
    }
  }

  return (
    <div style={{ marginTop: 12, paddingTop: 14, borderTop: `1px solid ${uiTokens.hairline}` }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: uiTokens.ink }}>Results (4-Flow)</span>
        <Tooltip title="Also adds up cost and reality of the objectives below this one in the align tree.">
          <Segmented
            size="small" value={rollup ? 'rollup' : 'self'} onChange={v => setRollup(v === 'rollup')}
            options={[{ label: 'This objective only', value: 'self' }, { label: 'Include children', value: 'rollup' }]}
          />
        </Tooltip>
      </div>

      {loading ? <div style={{ padding: 16, textAlign: 'center' }}><Spin size="small" /></div> : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <div>
            <div style={sectionLabel}>Reality · progress</div>
            {realityPct == null ? (
              <span style={{ fontSize: 12, color: uiTokens.inkTertiary }}>
                {(roi?.metric_backed_kr_count ?? 0) > 0
                  ? `Waiting for data — ${roi!.metric_backed_kr_count} metric-backed KR(s) exist but no value has come in yet`
                  : 'Not measurable — no metric-backed KR (0)'}
              </span>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <div style={{ flex: 1, height: 8, background: uiTokens.surface2, borderRadius: 4, overflow: 'hidden' }}>
                  <div style={{ width: `${realityPct}%`, height: '100%', background: uiTokens.success, borderRadius: 4 }} />
                </div>
                <span style={{ fontSize: 13, fontWeight: 600, color: uiTokens.ink, minWidth: 44, textAlign: 'right' }}>{realityPct}%</span>
                <span style={{ fontSize: 11, color: uiTokens.inkTertiary }}>KR {roi?.kr_count ?? 0}</span>
              </div>
            )}
          </div>

          <div>
            <div style={sectionLabel}>Cost · spend (per currency)</div>
            <VectorRow vec={roi?.cost ?? {}} />
          </div>

          <div>
            <div style={sectionLabel}>
              ROI · cost efficiency
              <Tooltip title="What it cost (per currency) to move this objective's progress by one percentage point. Lower is more efficient. It is progress÷cost turned upside down so people can read it, instead of a tiny absolute number (4e-5). ★It only means something within this objective — what '1% progress' is worth differs between objectives, so do not compare it with other objectives (across currencies it cannot be compared at all).">
                <span style={{ marginLeft: 6, color: uiTokens.inkTertiary, cursor: 'help' }}>ⓘ</span>
              </Tooltip>
            </div>
            {Object.keys(costPerPct).length > 0
              ? (
                <>
                  <VectorRow vec={costPerPct} suffix="/ 1% progress" />
                  <div style={{ fontSize: 11, color: uiTokens.inkTertiary, marginTop: 5 }}>Relative to this objective — do not compare across objectives</div>
                </>
              )
              : <span style={{ fontSize: 12, color: uiTokens.inkTertiary }}>Cannot compute — no progress or no cost yet</span>}
          </div>

          <div>
            <div style={sectionLabel}>
              Contribution · by agent
              <Tooltip title="Which agents carried how much of this objective's execution cost (share). Progress (reality) belongs to the objective, not to an agent — there is no per-agent ROI (a guard against Goodhart's law).">
                <span style={{ marginLeft: 6, color: uiTokens.inkTertiary, cursor: 'help' }}>ⓘ</span>
              </Tooltip>
            </div>
            {contribution.length === 0
              ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={<span style={{ fontSize: 12 }}>No contribution recorded</span>} style={{ margin: '4px 0' }} />
              : <ShareList rows={contribution.map(r => ({ id: r.agent_id, cost: r.cost, share: r.share, name: r.agent_id }))} />}
          </div>

          {costByNode.length > 0 && (
            <div>
              <div style={sectionLabel}>
                Cost by node · paying unit
                <Tooltip title="Which node's (unit's) budget paid for this objective's execution. When several units chip in, the cost is split as co-funding.">
                  <span style={{ marginLeft: 6, color: uiTokens.inkTertiary, cursor: 'help' }}>ⓘ</span>
                </Tooltip>
              </div>
              <ShareList rows={costByNode.map(r => ({ id: r.node_id, cost: r.cost, share: r.share, name: nodeLabel(r.node_id) }))} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ShareList({ rows }: { rows: Array<{ id: string; name: string; cost: Vec; share: Vec }> }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {rows.map(r => {
        const bar = shareBar(r.share);
        return (
          <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <span style={{ fontSize: 12, color: uiTokens.ink, minWidth: 120, maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.name}>{r.name}</span>
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 8 }}>
              <div style={{ flex: 1, height: 6, background: uiTokens.surface2, borderRadius: 3, overflow: 'hidden' }}>
                <div style={{ width: `${bar?.pct ?? 0}%`, height: '100%', background: uiTokens.primary, borderRadius: 3 }} />
              </div>
              {bar && <span style={{ fontSize: 11, color: uiTokens.inkSubtle, minWidth: 34, textAlign: 'right' }}>{Math.round(bar.pct)}%</span>}
            </div>
            <div style={{ minWidth: 130 }}><VectorRow vec={r.cost} /></div>
          </div>
        );
      })}
    </div>
  );
}
