import { Drawer, Typography, Empty, Tag, Space, Spin } from 'antd';
import { ShareAltOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { apiJson } from './auth';
import { uiTokens } from './theme';

interface SharedBelief {
  belief_id: string;
  text: string;
  holder: string | null;
  source_org_id: string | null;
  scope: string | null;
  granted_by: string;
  granted_at: number;
}

// Only beliefs another organization allowed this agent to read — separate from the inbox and recall inside the organization wall (read-only).
export function SharedBeliefsDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { data, isLoading } = useQuery<{ rows: SharedBelief[] }>({
    queryKey: ['shared-beliefs'],
    queryFn: () => apiJson('/api/shared-beliefs'),
    enabled: open,
  });
  const rows = data?.rows ?? [];

  return (
    <Drawer
      title={<span><ShareAltOutlined style={{ marginRight: 8 }} />Shared with me</span>}
      open={open}
      onClose={onClose}
      width={460}
    >
      <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
        Beliefs other organizations have explicitly shared with you. These live outside your own
        workspace — you can read them here, but they never mix into your normal memory.
      </Typography.Paragraph>
      {isLoading ? (
        <div style={{ display: 'grid', placeItems: 'center', padding: 40 }}><Spin /></div>
      ) : rows.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="Nothing shared with you yet" />
      ) : (
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          {rows.map(r => (
            <div key={r.belief_id} style={{ padding: '10px 12px', borderRadius: 8, background: uiTokens.surface2 }}>
              <div style={{ fontSize: 14, color: uiTokens.ink, marginBottom: 6 }}>{r.text}</div>
              <Space size={6} wrap>
                {r.source_org_id && (
                  <Tag style={{ background: 'rgba(94,106,210,0.10)', borderColor: uiTokens.primary, color: uiTokens.primaryHover, fontSize: 11 }}>
                    from {r.source_org_id}
                  </Tag>
                )}
                {r.scope && <Tag style={{ background: uiTokens.surface1, borderColor: 'transparent', fontSize: 11 }}>{r.scope}</Tag>}
                <span style={{ fontSize: 11, color: uiTokens.inkSubtle }}>
                  shared by {r.granted_by}{r.holder ? ` · orig. ${r.holder}` : ''}
                </span>
              </Space>
            </div>
          ))}
        </Space>
      )}
    </Drawer>
  );
}
