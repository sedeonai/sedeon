// Approval is an explicit act by a reality:mutate holder — execution is done separately by the heartbeat. The buttons are only approve/reject.

import { useState } from 'react';
import { Typography, Button, Tag, Space, Empty, Popconfirm, Drawer, Descriptions, Spin, App as AntApp } from 'antd';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, govCapOf, type Me } from './auth';
import { uiTokens } from './theme';

interface MeetingTurn { id: string; from_agent: string; speech_act: string; body: string | null; ts: number; hidden?: boolean }
interface MeetingDetail { meeting: { id: string; topic: string; kind: string; state: string; outcome: string | null } | null; turns: MeetingTurn[] }

const SPEECH_COLOR: Record<string, string> = {
  DECIDE: 'green', PROPOSE: 'blue', INFORM: 'default', ASK: 'cyan', REQUEST: 'gold', ESCALATE: 'red', REPORT: 'purple', COMMIT: 'geekblue',
};

// On insufficient permission (403) or an error, the caller shows a link instead.
function MeetingTranscript({ meetingId }: { meetingId: string }) {
  const { data, isLoading, isError } = useQuery<MeetingDetail>({
    queryKey: ['meeting', meetingId], queryFn: () => apiJson(`/api/meetings/${meetingId}`), retry: false,
  });
  if (isLoading) return <div style={{ padding: '8px 0' }}><Spin size="small" /></div>;
  if (isError || !data) {
    return (
      <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 12, marginTop: 6, marginBottom: 0 }}>
        Could not load the deliberation transcript — the meeting may not exist, you may lack access, or the server request failed.
        If the Meetings page is also blocked with the same permissions, it is a permission problem; if that page opens, only this lookup failed.
      </Typography.Paragraph>
    );
  }
  const turns = data.turns ?? [];
  if (turns.length === 0) {
    return (
      <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 12, marginTop: 6, marginBottom: 0 }}>
        No turns were recorded (an automatic decision or an empty meeting). {data.meeting?.outcome && `Outcome: ${data.meeting.outcome}.`}
      </Typography.Paragraph>
    );
  }
  return (
    <div style={{ marginTop: 8, maxHeight: 260, overflow: 'auto', border: `1px solid ${uiTokens.hairline}`, borderRadius: 8, padding: 10, background: uiTokens.surface1 }}>
      {data.meeting && (
        <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginBottom: 8 }}>
          {data.meeting.topic} · <Tag style={{ fontSize: 10 }}>{data.meeting.kind}</Tag>{data.meeting.outcome && <Tag color="green" style={{ fontSize: 10 }}>{data.meeting.outcome}</Tag>}
        </div>
      )}
      <Space direction="vertical" size={8} style={{ width: '100%' }}>
        {turns.map(t => (
          <div key={t.id} style={{ fontSize: 13 }}>
            <Space size={6} style={{ marginBottom: 2 }}>
              <span style={{ fontWeight: 600, color: uiTokens.ink }}>{t.from_agent}</span>
              <Tag color={SPEECH_COLOR[t.speech_act] ?? 'default'} style={{ fontSize: 10, margin: 0 }}>{t.speech_act}</Tag>
            </Space>
            <div style={{ color: t.hidden ? uiTokens.inkSubtle : uiTokens.ink, fontStyle: t.hidden ? 'italic' : 'normal' }}>
              {t.hidden ? '(blind round — not revealed yet)' : (t.body ?? '—')}
            </div>
          </div>
        ))}
      </Space>
    </div>
  );
}

interface ActionDetail {
  adapter: string; action_kind: string;
  params: Record<string, unknown>; expected: { field: string; equals: string } | null;
  status: string; receipt: Record<string, unknown> | null;
  correlation_id: string | null; last_error: string | null;
}
interface Resolution {
  id: string; intent_id: string; target_action_id: string | null;
  resolution: 'reconcile' | 'inverse'; status: 'pending' | 'approved';
  decided_by: string | null; meeting_id: string | null;
  approved_by: string | null; approved_at: number | null; self_ratified: boolean;
  created_at: number; action: ActionDetail | null;
}

const RESOLUTION_COLOR: Record<string, string> = { reconcile: 'gold', inverse: 'volcano' };
const RESOLUTION_DESC: Record<string, string> = {
  reconcile: 'Reopen the failed external transaction and reconcile it',
  inverse: 'Undo a verified transaction in the external system (inverse operation)',
};

function entityLabel(a: ActionDetail | null): string {
  if (!a) return '(no action details)';
  const p = a.params ?? {};
  const owner = typeof p['owner'] === 'string' ? p['owner'] : '';
  const repo = typeof p['repo'] === 'string' ? p['repo'] : '';
  const num = a.receipt && typeof a.receipt['number'] === 'number' ? `#${a.receipt['number']}` : '';
  if (owner && repo) return `${owner}/${repo}${num}`;
  return `${a.adapter} ${a.action_kind}`;
}

// expected={field:'state',equals:'open'}; last_error "state mismatch (closed != open)" → observed=closed.
function observedValue(a: ActionDetail | null): string | null {
  if (!a) return null;
  const m = a.last_error?.match(/\(([^)!]+?)\s*!=/);
  if (m) return m[1].trim();
  if (a.receipt && typeof a.receipt['state'] === 'string') return a.receipt['state'] as string;
  return null;
}

function effectLine(r: Resolution): string {
  const ent = entityLabel(r.action);
  if (r.resolution === 'reconcile') return `Bring ${ent} back to the expected state (reopen + retry)`;
  return `Undo ${ent} with the inverse operation (close)`;
}

function externalUrl(a: ActionDetail | null): string | null {
  if (!a || a.adapter !== 'github') return null;
  const p = a.params ?? {};
  const owner = typeof p['owner'] === 'string' ? p['owner'] : '';
  const repo = typeof p['repo'] === 'string' ? p['repo'] : '';
  const num = a.receipt && typeof a.receipt['number'] === 'number' ? a.receipt['number'] : null;
  if (owner && repo && num != null) return `https://github.com/${owner}/${repo}/issues/${num}`;
  return null;
}

export function ApprovalsPage({ me }: { me: Me }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const canMutate = govCapOf(me, 'reality:mutate');
  const [detail, setDetail] = useState<Resolution | null>(null);

  const { data, isLoading } = useQuery<{ resolutions: Resolution[] }>({
    queryKey: ['resolutions', 'pending'], queryFn: () => apiJson('/api/resolutions/pending'),
  });
  const rows = data?.resolutions ?? [];
  const pending = rows.filter(r => r.status === 'pending');
  const approved = rows.filter(r => r.status === 'approved');

  const invalidate = () => qc.invalidateQueries({ queryKey: ['resolutions'] });

  const ratify = useMutation({
    mutationFn: (id: string) => apiJson(`/api/resolutions/${id}/ratify`, { method: 'POST' }),
    onSuccess: () => { message.success('Approved — the heartbeat will carry it out'); setDetail(null); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const reject = useMutation({
    // Pass body as an object — apiJson runs JSON.stringify (sent as a string, the server cannot read reason).
    mutationFn: (id: string) => apiJson(`/api/resolutions/${id}/reject`, { method: 'POST', body: { reason: 'rejected via approvals UI' } }),
    onSuccess: () => { message.success('Rejected'); setDetail(null); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });

  const sectionTitle: React.CSSProperties = { fontSize: 12, fontWeight: 700, letterSpacing: '0.04em', color: uiTokens.inkSubtle, textTransform: 'uppercase' };
  const card: React.CSSProperties = { border: `1px solid ${uiTokens.hairline}`, borderRadius: 8, padding: 16, background: uiTokens.surface1 };

  const summaryLine = (r: Resolution) => {
    const a = r.action;
    const exp = a?.expected ? `${a.expected.field}=${a.expected.equals}` : null;
    const obs = observedValue(a);
    return (
      <div style={{ fontSize: 13, color: uiTokens.ink }}>
        <span style={{ fontWeight: 600 }}>{entityLabel(a)}</span>
        {a && <span style={{ color: uiTokens.inkSubtle }}> · {a.adapter} {a.action_kind}</span>}
        {exp && obs && (
          <span style={{ color: uiTokens.inkSubtle }}> — expected <code style={{ color: uiTokens.ink }}>{exp}</code> · observed <code style={{ color: uiTokens.danger ?? '#ff5757' }}>{a!.expected!.field}={obs}</code></span>
        )}
        {!a && <span style={{ color: uiTokens.inkSubtle }}> — {RESOLUTION_DESC[r.resolution]}</span>}
      </div>
    );
  };

  return (
    <div style={{ height: '100%', overflow: 'auto', background: uiTokens.canvas }}>
      <div style={{ maxWidth: 880, margin: '0 auto', padding: '28px 32px 64px' }}>
        <Typography.Title level={3} style={{ color: uiTokens.ink, marginBottom: 4 }}>Approvals</Typography.Title>
        <Typography.Paragraph style={{ color: uiTokens.inkSubtle, marginBottom: 24 }}>
          The approval queue for decisions that change external reality (reconcile / inverse). Authority is exercised *here*;
          the heartbeat carries out the change separately. Click a card for the details (what changes, and why).
          {!canMutate && ' (approving needs the reality:mutate permission — read-only for now)'}
        </Typography.Paragraph>

        <div style={{ marginBottom: 36 }}>
          <div style={{ ...sectionTitle, marginBottom: 12 }}>Pending · awaiting approval ({pending.length})</div>
          {isLoading ? null : pending.length === 0 ? (
            <Empty description="No decisions are waiting for approval" image={Empty.PRESENTED_IMAGE_SIMPLE} />
          ) : (
            <Space direction="vertical" size={12} style={{ width: '100%' }}>
              {pending.map(r => (
                <div key={r.id} style={{ ...card, cursor: 'pointer' }} onClick={() => setDetail(r)}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <Space size={4} wrap style={{ marginBottom: 6 }}>
                        <Tag color={RESOLUTION_COLOR[r.resolution]}>{r.resolution.toUpperCase()}</Tag>
                        {r.action && <Tag color={r.action.status === 'failed' ? 'red' : r.action.status === 'verified' ? 'green' : 'default'}>{r.action.status}</Tag>}
                        {r.decided_by && <Tag>decided by {r.decided_by}</Tag>}
                      </Space>
                      {summaryLine(r)}
                    </div>
                    {canMutate && (
                      <Space size={6} onClick={(e) => e.stopPropagation()}>
                        <Popconfirm title="Approve a decision that changes external reality? (the heartbeat carries it out)" okText="Approve" onConfirm={() => ratify.mutate(r.id)}>
                          <Button type="primary" loading={ratify.isPending && ratify.variables === r.id}>Approve</Button>
                        </Popconfirm>
                        <Popconfirm title="Reject this decision?" okText="Reject" okButtonProps={{ danger: true }} onConfirm={() => reject.mutate(r.id)}>
                          <Button danger loading={reject.isPending && reject.variables === r.id}>Reject</Button>
                        </Popconfirm>
                      </Space>
                    )}
                  </div>
                </div>
              ))}
            </Space>
          )}
        </div>

        <div>
          <div style={{ ...sectionTitle, marginBottom: 12 }}>Approved · awaiting execution ({approved.length})</div>
          {approved.length === 0 ? (
            <Empty description="No approved decisions are waiting to run" image={Empty.PRESENTED_IMAGE_SIMPLE} />
          ) : (
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              {approved.map(r => (
                <div key={r.id} style={{ ...card, display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer' }} onClick={() => setDetail(r)}>
                  <Tag color={RESOLUTION_COLOR[r.resolution]}>{r.resolution.toUpperCase()}</Tag>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    {summaryLine(r)}
                    {r.approved_by && <span style={{ fontSize: 12, color: uiTokens.inkSubtle }}>approved by {r.approved_by}</span>}
                  </div>
                  {r.self_ratified && <Tag color="orange">self-ratified</Tag>}
                  {canMutate && (
                    <span onClick={(e) => e.stopPropagation()}>
                      <Popconfirm title="Withdraw the approval (reject)?" okText="Reject" okButtonProps={{ danger: true }} onConfirm={() => reject.mutate(r.id)}>
                        <Button size="small" danger loading={reject.isPending && reject.variables === r.id}>Reject</Button>
                      </Popconfirm>
                    </span>
                  )}
                </div>
              ))}
            </Space>
          )}
        </div>
      </div>

      <Drawer
        open={!!detail}
        onClose={() => setDetail(null)}
        width={520}
        title={detail ? <span><Tag color={RESOLUTION_COLOR[detail.resolution]}>{detail.resolution.toUpperCase()}</Tag> approval case</span> : null}
        styles={{ body: { background: uiTokens.canvas } }}
        extra={detail && canMutate ? (
          <Space size={6}>
            <Popconfirm title="Reject this decision?" okText="Reject" okButtonProps={{ danger: true }} onConfirm={() => reject.mutate(detail.id)}>
              <Button danger loading={reject.isPending && reject.variables === detail.id}>Reject</Button>
            </Popconfirm>
            {detail.status === 'pending' && (
              <Popconfirm title="Approve a decision that changes external reality?" okText="Approve" onConfirm={() => ratify.mutate(detail.id)}>
                <Button type="primary" loading={ratify.isPending && ratify.variables === detail.id}>Approve</Button>
              </Popconfirm>
            )}
          </Space>
        ) : null}
      >
        {detail && (
          <Space direction="vertical" size={20} style={{ width: '100%' }}>
            <div>
              <div style={{ ...sectionTitle, marginBottom: 8 }}>Origin · what was being attempted</div>
              <Descriptions column={1} size="small" bordered
                items={[
                  { key: 'intent', label: 'Intent', children: <code>{detail.intent_id}</code> },
                  { key: 'decided', label: 'Decided by', children: detail.decided_by ?? '—' },
                ]} />
            </div>

            <div>
              <div style={{ ...sectionTitle, marginBottom: 8 }}>Failure · what reality showed</div>
              {detail.action ? (
                <Descriptions column={1} size="small" bordered
                  items={[
                    { key: 'entity', label: 'Entity', children: <strong>{entityLabel(detail.action)}</strong> },
                    { key: 'op', label: 'Operation', children: `${detail.action.adapter} · ${detail.action.action_kind}` },
                    { key: 'status', label: 'Action status', children: <Tag color={detail.action.status === 'failed' ? 'red' : detail.action.status === 'verified' ? 'green' : 'default'}>{detail.action.status}</Tag> },
                    { key: 'exp', label: 'Expected', children: detail.action.expected ? <code>{detail.action.expected.field} = {detail.action.expected.equals}</code> : '—' },
                    { key: 'obs', label: 'Observed', children: observedValue(detail.action) ? <code style={{ color: uiTokens.danger ?? '#ff5757' }}>{detail.action.expected?.field} = {observedValue(detail.action)}</code> : '—' },
                    { key: 'err', label: 'Last error', children: detail.action.last_error ?? '—' },
                  ]} />
              ) : (
                <Typography.Paragraph style={{ color: uiTokens.inkSubtle }}>
                  No target action is linked (abandon closes the whole intent). If this is a reconcile / inverse and it is empty,
                  the target may not have been derived.
                </Typography.Paragraph>
              )}
              {externalUrl(detail.action) && (
                <div style={{ marginTop: 8 }}>
                  <Typography.Link href={externalUrl(detail.action)!} target="_blank" rel="noreferrer">View in the external system →</Typography.Link>
                </div>
              )}
            </div>

            <div>
              <div style={{ ...sectionTitle, marginBottom: 8 }}>Decision · what the meeting chose</div>
              <Descriptions column={1} size="small" bordered
                items={[
                  { key: 'res', label: 'Resolution', children: <Tag color={RESOLUTION_COLOR[detail.resolution]}>{detail.resolution.toUpperCase()}</Tag> },
                  { key: 'meeting', label: 'Meeting', children: detail.meeting_id ? <code>{detail.meeting_id}</code> : '— (automatic decision)' },
                  ...(detail.approved_by ? [{ key: 'appr', label: 'Approved by', children: <span>{detail.approved_by} {detail.self_ratified && <Tag color="orange">self-ratified</Tag>}</span> }] : []),
                ]} />
              {detail.meeting_id
                ? <MeetingTranscript meetingId={detail.meeting_id} />
                : <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 12, marginTop: 6, marginBottom: 0 }}>
                    Decided without a meeting (automatic decision). There is no deliberation transcript.
                  </Typography.Paragraph>}
            </div>

            <div>
              <div style={{ ...sectionTitle, marginBottom: 8 }}>Effect · what happens on approval</div>
              <div style={{ ...card }}>
                <div style={{ fontSize: 14, color: uiTokens.ink }}>{effectLine(detail)}</div>
                <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginTop: 6 }}>
                  Approving only exercises authority; the heartbeat makes the actual external call. Right before running it
                  observes reality again and applies the change only if it is still needed (otherwise it is voided).
                </div>
              </div>
            </div>
          </Space>
        )}
      </Drawer>
    </div>
  );
}
