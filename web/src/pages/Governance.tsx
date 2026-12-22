import { Typography, Card, Empty, Tag, Space } from 'antd';
import { AimOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { apiJson } from '../auth';
import { uiTokens } from '../theme';
import { ListError } from '../listError';

interface OrgContext {
  mission: { content: string } | null;
  okr: { content: string; quarter: string | null } | null;
  canon: Array<{ id: string; text: string; holder: string | null }>;
}

// Read-only — editing organization governance lives in the agent console, which needs governance capabilities; the technical admin only oversees.
function PageHeader() {
  return (
    <div style={{ padding: '20px 0', borderBottom: `1px solid ${uiTokens.hairline}`, marginBottom: 16 }}>
      <Typography.Title level={3} style={{ margin: 0, fontWeight: 600, letterSpacing: '-0.6px', color: uiTokens.ink }}>
        Governance
      </Typography.Title>
      <Typography.Text style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
        Read-only oversight of Mission · OKR · Canon. Editing is done by agents with
        governance caps in the agent app — admin oversees, it doesn't author.
      </Typography.Text>
    </div>
  );
}

export function Governance() {
  const { data, error } = useQuery<OrgContext>({ queryKey: ['org-context'], queryFn: () => apiJson('/api/org/context') });
  const canon = data?.canon ?? [];

  if (error) return <div><PageHeader /><ListError error={error} noun="the organization's mission, OKRs and canon" /></div>;

  return (
    <div>
      <PageHeader />

      <Card size="small" title={<span><AimOutlined style={{ marginRight: 6, color: uiTokens.primary }} />Mission</span>}
        style={{ borderColor: uiTokens.hairline, marginBottom: 16 }}>
        {data?.mission
          ? <Typography.Paragraph style={{ margin: 0, color: uiTokens.ink }}>{data.mission.content}</Typography.Paragraph>
          : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No mission set" />}
      </Card>

      <Card size="small" title={`Current OKRs${data?.okr?.quarter ? ` (${data.okr.quarter})` : ''}`}
        style={{ borderColor: uiTokens.hairline, marginBottom: 16 }}>
        {data?.okr
          ? <Typography.Paragraph style={{ margin: 0, whiteSpace: 'pre-wrap', fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12, color: uiTokens.inkMuted }}>{data.okr.content.trim()}</Typography.Paragraph>
          : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No OKRs set" />}
      </Card>

      <Card size="small" title="Canon — team-agreed truths" style={{ borderColor: uiTokens.hairline }}>
        {canon.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No canon beliefs" /> : (
          <Space direction="vertical" style={{ width: '100%' }}>
            {canon.map(c => (
              <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Tag color={uiTokens.success} style={{ borderColor: 'transparent' }}>canon</Tag>
                <span style={{ flex: 1, color: uiTokens.ink }}>{c.text}</span>
                {c.holder && <Typography.Text type="secondary" style={{ fontSize: 12 }}>{c.holder}</Typography.Text>}
              </div>
            ))}
          </Space>
        )}
      </Card>
    </div>
  );
}
