import { Card, Typography, Collapse, Button } from 'antd';
import { AimOutlined, EditOutlined, LockOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { apiJson, govCapOf, type Me } from './auth';
import { hasAnyGovCap } from './Governance';
import { uiTokens } from './theme';

interface OrgContext {
  org: { id: string; name: string } | null;
  mission: { content: string; confidential?: boolean } | null;
  okr: { content: string; quarter: string | null; confidential?: boolean } | null;
  canon: Array<{ id: string; text: string; holder: string | null; confidential?: boolean; authority_level?: 'candidate' | 'operational' }>;
  preamble: string;
  /** Canon awaiting ratification does not come in the canon list (canon=false) — read the count the server made. */
  canon_pending_count?: number;
}

const Lock = () => <LockOutlined style={{ marginLeft: 6, fontSize: 11, color: uiTokens.warning }} title="Confidential" />;

export function MissionBanner({ me, onEdit }: { me: Me; onEdit: () => void }) {
  const { data } = useQuery<OrgContext>({
    queryKey: ['org-context'],
    queryFn: () => apiJson('/api/org/context'),
  });
  const canon = data?.canon ?? [];
  // A missing authority_level is treated as operational — canon promoted before this field existed was binding.
  const operational = canon.filter(c => (c.authority_level ?? 'operational') === 'operational');
  const proposed = canon.filter(c => c.authority_level === 'candidate');
  const pendingCount = data?.canon_pending_count ?? 0;
  const canRatify = govCapOf(me, 'canon:ratify');
  const canEdit = hasAnyGovCap(me);
  // cap-holders (e.g. CEO) get an edit affordance even if nothing is set yet
  if (!data || (!data.mission && !data.okr && canon.length === 0 && pendingCount === 0)) {
    return canEdit ? (
      <div style={{ marginBottom: 16 }}>
        <Button size="small" type="dashed" icon={<EditOutlined />} onClick={onEdit}>Set company mission / OKRs</Button>
      </div>
    ) : null;
  }

  return (
    <Card
      size="small"
      style={{ marginBottom: 16, borderColor: uiTokens.primary, background: 'rgba(94,106,210,0.08)' }}
      styles={{ body: { padding: '12px 16px' } }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
        {data.mission ? (
          <div>
            <Typography.Text strong style={{ color: uiTokens.primaryHover, fontSize: 12, letterSpacing: '0.3px' }}>
              <AimOutlined style={{ marginRight: 6 }} />COMPANY MISSION{data.org ? ` · ${data.org.name}` : ''}{data.mission.confidential && <Lock />}
            </Typography.Text>
            <Typography.Paragraph style={{ margin: '4px 0 0', color: uiTokens.ink, fontSize: 14 }}>
              {data.mission.content}
            </Typography.Paragraph>
          </div>
        ) : <span />}
        {canEdit && <Button size="small" type="text" onClick={onEdit} style={{ color: uiTokens.inkSubtle }}>Edit</Button>}
      </div>
      {data.okr && (
        <Collapse
          ghost
          size="small"
          style={{ marginTop: data.mission ? 4 : 0 }}
          items={[{
            key: 'okr',
            label: <span style={{ color: uiTokens.inkMuted, fontSize: 13 }}>Current OKRs{data.okr.quarter ? ` (${data.okr.quarter})` : ''}{data.okr.confidential && <Lock />}</span>,
            children: (
              <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', margin: 0, color: uiTokens.inkMuted, fontSize: 13 }}>
                {data.okr.content.trim()}
              </Typography.Paragraph>
            ),
          }]}
        />
      )}
      {operational.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <Typography.Text strong style={{ color: uiTokens.inkSubtle, fontSize: 12, letterSpacing: '0.3px' }}>
            CANON · TEAM-AGREED TRUTHS
          </Typography.Text>
          <ul style={{ margin: '4px 0 0', paddingLeft: 18, color: uiTokens.inkMuted, fontSize: 13 }}>
            {operational.map(c => <li key={c.id}>{c.text}{c.confidential && <Lock />}</li>)}
          </ul>
        </div>
      )}
      {proposed.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <Typography.Text strong style={{ color: uiTokens.inkMuted, fontSize: 12, letterSpacing: '0.3px' }}>
            CANDIDATE CANON · PROPOSED, NOT BINDING
          </Typography.Text>
          <ul style={{ margin: '4px 0 0', paddingLeft: 18, color: uiTokens.inkMuted, fontSize: 13, opacity: 0.75 }}>
            {proposed.map(c => (
              <li key={c.id}>
                {c.text}{c.confidential && <Lock />}
                {c.holder && <span style={{ color: uiTokens.inkSubtle }}> — proposed by {c.holder}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {pendingCount > 0 && (
        <div style={{ marginTop: 8, fontSize: 12, color: uiTokens.warning }}>
          {`${pendingCount} canon proposal${pendingCount === 1 ? '' : 's'} awaiting ratification — not binding yet`}
          {canRatify ? ' · see Reviews' : ' · a canon:ratify holder decides them in Reviews'}
        </div>
      )}
    </Card>
  );
}
