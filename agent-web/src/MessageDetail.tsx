import { Drawer, Typography, Tag, Descriptions, Button, Space, Spin, Empty, App as AntApp } from 'antd';
import { CheckOutlined, RollbackOutlined, PaperClipOutlined, AlertOutlined } from '@ant-design/icons';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, apiDownload, capOf, type Me } from './auth';
import { localTime, middleEllipsis } from './util';
import { uiTokens } from './theme';

const ACT_COLOR: Record<string, string> = {
  ASK: '#5b8aff', INFORM: uiTokens.success, PROPOSE: uiTokens.primary,
  REQUEST: uiTokens.warning, COMMIT: '#10b981', DECIDE: uiTokens.primary,
  REPORT: uiTokens.inkSubtle, ESCALATE: uiTokens.danger,
};

interface FullMessage {
  id: string;
  ts: number;
  from_agent: string;
  to_agent: string;
  cc_agents: string[];
  speech_act: string;
  subject: string | null;
  payload: ({
    body?: string; attachments?: Array<{ id: string; filename: string; size_bytes: number }>;
    urgent_report?: { id: string; state?: string };
  } & Record<string, unknown>) | null;
  reply_to: string | null;
  default_action_at: number | null;
  acked_at: number | null;
  my_acked_at?: number | null;
  scope: string;
}

// A structured notification arrives with no body, only payload keys — every key other than body, attachments and urgent_report is shown.
const SHOWN_ELSEWHERE = new Set(['body', 'attachments', 'urgent_report']);
const MONO: React.CSSProperties = { fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12 };
const isIdKey = (k: string): boolean => /(^|_)ids?$/.test(k);
const isTimeKey = (k: string): boolean => /(_at|_by|deadline)$/.test(k);

function DetailValue({ k, v }: { k: string; v: unknown }) {
  if (typeof v === 'string') {
    return isIdKey(k)
      ? <Typography.Text copyable style={MONO}>{v}</Typography.Text>
      : <span style={{ whiteSpace: 'pre-wrap' }}>{v}</span>;
  }
  if (typeof v === 'number') {
    return isTimeKey(k) && v > 1e12 && v < 1e13
      ? <span>{localTime(v)} <span style={{ ...MONO, color: uiTokens.inkSubtle }}>({v})</span></span>
      : <span style={MONO}>{v}</span>;
  }
  if (typeof v === 'boolean') return <span style={MONO}>{String(v)}</span>;
  if (Array.isArray(v) && v.every(x => typeof x === 'string')) {
    return (
      <Space size={[4, 4]} wrap>
        {(v as string[]).map((x, i) => isIdKey(k)
          ? <Typography.Text key={`${x}-${i}`} copyable style={MONO}>{x}</Typography.Text>
          : <Tag key={`${x}-${i}`} style={{ background: uiTokens.surface2, borderColor: 'transparent' }}>{x}</Tag>)}
      </Space>
    );
  }
  return <pre style={{ ...MONO, margin: 0, whiteSpace: 'pre-wrap', color: uiTokens.inkMuted }}>{JSON.stringify(v, null, 2)}</pre>;
}

export function MessageDetail({
  open, messageId, me, onClose, onReply, onOpenUrgent,
}: {
  open: boolean;
  messageId: string | null;
  me: Me;
  onClose: () => void;
  onReply: (to: string, subject: string) => void;
  onOpenUrgent?: (reportId: string) => void;
}) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();

  const { data: msg, isLoading } = useQuery<FullMessage>({
    queryKey: ['message', messageId],
    queryFn: () => apiJson(`/api/messages/${encodeURIComponent(messageId!)}`),
    enabled: open && !!messageId,
  });

  const ackMut = useMutation({
    mutationFn: (id: string) => apiJson(`/api/messages/${encodeURIComponent(id)}/ack`, { method: 'POST' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['my-inbox'] });
      qc.invalidateQueries({ queryKey: ['message', messageId] });
    },
  });

  // A message received as cc is still received — ack is judged by the viewer's own (my_acked_at).
  const incoming = msg ? msg.to_agent === me.sub || (msg.cc_agents ?? []).includes(me.sub) : false;
  const myAck = msg ? (msg.my_acked_at !== undefined ? msg.my_acked_at : (msg.to_agent === me.sub ? msg.acked_at : null)) : null;
  const canAck = msg ? incoming && !myAck && capOf(me, 'messages:read') : false;
  const ackedAt = incoming ? myAck : msg?.acked_at ?? null;
  const body = msg?.payload?.body;
  const details = Object.entries(msg?.payload ?? {}).filter(([k, v]) => !SHOWN_ELSEWHERE.has(k) && v !== null && v !== undefined && v !== '');
  const urgentId = onOpenUrgent ? msg?.payload?.urgent_report?.id : undefined;

  return (
    <Drawer
      title="Message"
      open={open}
      onClose={onClose}
      width={460}
      footer={msg && (canAck || incoming || urgentId) ? (
        <Space>
          {urgentId && (
            <Button type="primary" danger icon={<AlertOutlined />} onClick={() => onOpenUrgent!(urgentId)}>
              Open urgent report
            </Button>
          )}
          {canAck && (
            <Button type="primary" icon={<CheckOutlined />} loading={ackMut.isPending} onClick={() => ackMut.mutate(msg.id)}>
              Acknowledge
            </Button>
          )}
          {incoming && (
            <Button
              icon={<RollbackOutlined />}
              onClick={() => onReply(msg.from_agent, msg.subject ? `Re: ${msg.subject}` : '')}
            >
              Reply
            </Button>
          )}
        </Space>
      ) : null}
    >
      {isLoading || !msg ? (
        open && messageId ? <div style={{ display: 'grid', placeItems: 'center', padding: 40 }}><Spin /></div>
                          : <Empty description="No message" />
      ) : (
        <>
          <Space size={8} align="center" style={{ marginBottom: 12 }}>
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: ACT_COLOR[msg.speech_act] ?? uiTokens.inkSubtle, display: 'inline-block' }} />
            <Tag style={{ background: uiTokens.surface2, borderColor: 'transparent' }}>{msg.speech_act}</Tag>
            <Tag color={ackedAt ? uiTokens.success : undefined} style={{ borderColor: 'transparent' }}>
              {ackedAt ? (incoming ? 'acked' : 'acked by recipient') : 'open'}
            </Tag>
          </Space>

          <Typography.Title level={4} style={{ marginTop: 0, marginBottom: 16, fontWeight: 600 }}>
            {msg.subject || '(no subject)'}
          </Typography.Title>

          <Descriptions
            column={1}
            size="small"
            styles={{ label: { color: uiTokens.inkSubtle, width: 96 } }}
            items={[
              { key: 'from', label: 'From', children: msg.from_agent },
              { key: 'to', label: 'To', children: msg.to_agent },
              ...((msg.cc_agents ?? []).length ? [{ key: 'cc', label: 'Cc', children: msg.cc_agents.join(', ') }] : []),
              { key: 'when', label: 'Sent', children: localTime(msg.ts) },
              { key: 'scope', label: 'Scope', children: <Tag style={{ background: uiTokens.surface2, borderColor: 'transparent' }}>{msg.scope}</Tag> },
              ...(ackedAt ? [{ key: 'acked', label: incoming ? 'You acked' : 'Recipient acked', children: localTime(ackedAt) }] : []),
              ...(msg.default_action_at ? [{ key: 'deadline', label: 'Action by', children: localTime(msg.default_action_at) }] : []),
              ...(msg.reply_to ? [{ key: 'replyto', label: 'In reply to', children: <span style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12 }}>{msg.reply_to}</span> }] : []),
            ]}
          />

          {(body || details.length === 0) && (
            <>
              <Typography.Text strong style={{ display: 'block', margin: '20px 0 8px' }}>Body</Typography.Text>
              {body
                ? <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', color: uiTokens.inkMuted }}>{body}</Typography.Paragraph>
                : <Typography.Text type="secondary">(no body)</Typography.Text>}
            </>
          )}

          {details.length > 0 && (
            <>
              <Typography.Text strong style={{ display: 'block', margin: '20px 0 8px' }}>Details</Typography.Text>
              <Descriptions
                column={1}
                size="small"
                bordered
                styles={{ label: { color: uiTokens.inkSubtle, width: 150, ...MONO } }}
                items={details.map(([k, v]) => ({ key: k, label: k, children: <DetailValue k={k} v={v} /> }))}
              />
            </>
          )}

          {(msg.payload?.attachments ?? []).length > 0 && (
            <>
              <Typography.Text strong style={{ display: 'block', margin: '20px 0 8px' }}>Attachments</Typography.Text>
              <Space direction="vertical" style={{ width: '100%' }}>
                {msg.payload!.attachments!.map(a => (
                  <Button
                    key={a.id}
                    icon={<PaperClipOutlined />}
                    title={a.filename}
                    style={{ textAlign: 'left', maxWidth: '100%' }}
                    onClick={() => apiDownload(`/api/files/${encodeURIComponent(a.id)}`, a.filename).catch((e: Error) => message.error(e.message || 'download failed'))}
                  >
                    {middleEllipsis(a.filename)} ({Math.ceil(a.size_bytes / 1024)} KB)
                  </Button>
                ))}
              </Space>
            </>
          )}
        </>
      )}
    </Drawer>
  );
}
