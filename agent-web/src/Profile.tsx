import { useState } from 'react';
import { Drawer, Typography, Tag, Descriptions, Statistic, Row, Col, Button, Divider, Space, Input, App as AntApp } from 'antd';
import { LogoutOutlined, SlackOutlined, CheckCircleFilled, MailOutlined } from '@ant-design/icons';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, clearToken, decodeTokenClaims, getToken, type Me } from './auth';
import { uiTokens } from './theme';
import { localTime } from './util';
import type { MailboxTotals } from './MyInbox';
import { ConnectionsSection } from './Connections';

interface DeliveryHealth {
  channel: string;
  last_state: string | null;
  last_error: string | null;
  last_done_at: number | null;
  last_sent_at: number | null;
  failed_since_last_sent: number;
  in_flight: number;
}

function DeliveryLine({ channel }: { channel: 'slack' | 'email' }) {
  // Even on failure (old server, permission) the connection screen still works — only this line is missing.
  const { data } = useQuery<{ channels: DeliveryHealth[] }>({
    queryKey: ['me-deliveries'],
    queryFn: () => apiJson('/api/me/deliveries'),
    retry: false,
  });
  const h = data?.channels?.find(c => c.channel === channel);
  if (!h) return null;
  const when = (ms: number) => localTime(ms);
  if (h.last_state === 'failed') {
    return (
      <Typography.Text style={{ display: 'block', fontSize: 12, color: uiTokens.danger, marginTop: 8, whiteSpace: 'pre-wrap' }}>
        {`Last deliveries failed — ${h.last_error ?? 'no error text was recorded'}`}
        {h.failed_since_last_sent > 0 ? ` · ${h.failed_since_last_sent} failed since the last successful delivery` : ''}
        {h.last_sent_at ? ` (last successful ${when(h.last_sent_at)})` : ' (no successful delivery yet)'}
      </Typography.Text>
    );
  }
  return (
    <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12, marginTop: 8 }}>
      {h.last_sent_at ? `Last delivered ${when(h.last_sent_at)}` : 'No successful delivery yet'}
      {h.last_state === 'skipped' ? ' · the latest delivery was skipped' : ''}
      {h.in_flight > 0 ? ` · ${h.in_flight} in flight` : ''}
    </Typography.Text>
  );
}

const CAP_LABELS: Record<string, string> = {
  'messages:send': 'Send messages',
  'messages:read': 'Read & acknowledge messages',
  'memory:read': 'Read memories',
  'memory:write': 'Write memories',
  'admin:read': 'Admin — read everything',
  'admin:write': 'Admin — write everything',
  'admin:*': 'Admin — full access',
};

function capLabel(cap: string): string {
  return CAP_LABELS[cap] ?? cap;
}

/** A channel set before the person's tokens were cut off is not used — the server says so, and this shows it. */
function StaleChannelNote({ note }: { note?: string | undefined }) {
  if (!note) return null;
  return <Typography.Text style={{ display: 'block', fontSize: 12, color: uiTokens.warning }}>{note}</Typography.Text>;
}

function SlackSection() {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [url, setUrl] = useState('');

  const { data, isLoading } = useQuery<{ connected: boolean; note?: string }>({
    queryKey: ['slack'],
    queryFn: () => apiJson('/api/me/slack'),
  });

  const connect = useMutation({
    mutationFn: (webhook_url: string) => apiJson('/api/me/slack', { method: 'PUT', body: { webhook_url } }),
    onSuccess: () => { message.success('Slack connected'); setUrl(''); qc.invalidateQueries({ queryKey: ['slack'] }); },
    onError: (e: Error) => message.error(e.message || 'Could not connect'),
  });
  const disconnect = useMutation({
    mutationFn: () => apiJson('/api/me/slack', { method: 'DELETE' }),
    onSuccess: () => { message.success('Slack disconnected'); qc.invalidateQueries({ queryKey: ['slack'] }); },
    onError: (e: Error) => message.error(e.message),
  });

  const connected = data?.connected;

  return (
    <>
      <Typography.Text strong style={{ display: 'block', marginBottom: 4 }}>
        <SlackOutlined style={{ marginRight: 6 }} />Slack
      </Typography.Text>
      <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 13, marginBottom: 12 }}>
        Get incoming messages pushed to Slack — sender, subject, body, and a link straight to the message here.
      </Typography.Paragraph>

      {isLoading ? null : connected ? (
        <Space direction="vertical" style={{ width: '100%' }}>
          <Tag icon={<CheckCircleFilled />} color={uiTokens.success} style={{ borderColor: 'transparent' }}>
            Connected
          </Tag>
          <StaleChannelNote note={data?.note} />
          <Button danger block loading={disconnect.isPending} onClick={() => disconnect.mutate()}>
            Disconnect Slack
          </Button>
        </Space>
      ) : (
        <Space direction="vertical" style={{ width: '100%' }}>
          <Input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://hooks.slack.com/services/..."
            style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12 }}
          />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            Paste a Slack Incoming Webhook URL (Slack → Apps → Incoming Webhooks).
          </Typography.Text>
          <Button
            type="primary" icon={<SlackOutlined />} block
            loading={connect.isPending}
            disabled={!url.trim()}
            onClick={() => connect.mutate(url.trim())}
          >
            Connect Slack
          </Button>
        </Space>
      )}
      <DeliveryLine channel="slack" />
    </>
  );
}

interface SlackBinding { slack_user_id: string; slack_team_id: string | null; created_at: number }

function SlackTwoWaySection() {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [code, setCode] = useState<string | null>(null);

  const { data, isLoading } = useQuery<{ bindings: SlackBinding[] }>({
    queryKey: ['slack-bindings'],
    queryFn: () => apiJson('/api/me/slack/bindings'),
  });

  const issue = useMutation({
    mutationFn: () => apiJson<{ code: string; expires_in_ms: number }>('/api/me/slack/link', { method: 'POST' }),
    onSuccess: (r) => setCode(r.code),
    onError: (e: Error) => message.error(e.message || 'Could not generate code'),
  });
  const unlink = useMutation({
    mutationFn: (slackUserId: string) => apiJson(`/api/me/slack/bindings/${encodeURIComponent(slackUserId)}`, { method: 'DELETE' }),
    onSuccess: () => { message.success('Slack account disconnected'); qc.invalidateQueries({ queryKey: ['slack-bindings'] }); },
    onError: (e: Error) => message.error(e.message),
  });

  const bindings = data?.bindings ?? [];

  return (
    <>
      <Typography.Text strong style={{ display: 'block', marginBottom: 4 }}>
        <SlackOutlined style={{ marginRight: 6 }} />Slack two-way (slash bot)
      </Typography.Text>
      <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 13, marginBottom: 12 }}>
        Run <code>/sedeon inbox</code>, <code>/sedeon reply</code>, <code>/sedeon ack</code> straight in Slack — without leaving the channel.
      </Typography.Paragraph>

      {!isLoading && bindings.length > 0 && (
        <Space direction="vertical" style={{ width: '100%', marginBottom: 12 }}>
          {bindings.map((b) => (
            <div key={b.slack_user_id} style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '6px 10px', border: `1px solid ${uiTokens.hairline}`, borderRadius: 6,
            }}>
              <Space direction="vertical" size={0}>
                <Tag icon={<CheckCircleFilled />} color={uiTokens.success} style={{ borderColor: 'transparent', marginRight: 0 }}>
                  Connected
                </Tag>
                <Typography.Text style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12 }}>
                  {b.slack_user_id}{b.slack_team_id ? ` · ${b.slack_team_id}` : ''}
                </Typography.Text>
              </Space>
              <Button size="small" danger loading={unlink.isPending && unlink.variables === b.slack_user_id}
                onClick={() => unlink.mutate(b.slack_user_id)}>
                Disconnect
              </Button>
            </div>
          ))}
        </Space>
      )}

      {code ? (
        <div style={{ padding: 12, border: `1px solid ${uiTokens.hairline}`, borderRadius: 6, background: uiTokens.surface2 }}>
          <Typography.Text style={{ display: 'block', marginBottom: 6, color: uiTokens.inkSubtle, fontSize: 12 }}>
            In Slack, type:
          </Typography.Text>
          <Typography.Text copyable={{ text: `/sedeon link ${code}` }}
            style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 14, display: 'block', marginBottom: 6 }}>
            /sedeon link {code}
          </Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            Valid for 10 minutes · one-time use
          </Typography.Text>
          <Button size="small" type="link" style={{ marginLeft: 8, paddingLeft: 0 }} onClick={() => setCode(null)}>
            Done
          </Button>
        </div>
      ) : (
        <Button block icon={<SlackOutlined />} loading={issue.isPending} onClick={() => issue.mutate()}>
          {bindings.length > 0 ? 'Pair another Slack account' : 'Generate link code'}
        </Button>
      )}
    </>
  );
}

function EmailSection() {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [addr, setAddr] = useState('');

  const { data, isLoading } = useQuery<{ email: string | null; note?: string }>({
    queryKey: ['email'],
    queryFn: () => apiJson('/api/me/email'),
  });
  const connect = useMutation({
    mutationFn: (email: string) => apiJson('/api/me/email', { method: 'PUT', body: { email } }),
    onSuccess: () => { message.success('Email set'); setAddr(''); qc.invalidateQueries({ queryKey: ['email'] }); },
    onError: (e: Error) => message.error(e.message || 'Could not set'),
  });
  const disconnect = useMutation({
    mutationFn: () => apiJson('/api/me/email', { method: 'DELETE' }),
    onSuccess: () => { message.success('Email removed'); qc.invalidateQueries({ queryKey: ['email'] }); },
    onError: (e: Error) => message.error(e.message),
  });

  return (
    <>
      <Typography.Text strong style={{ display: 'block', marginBottom: 4 }}>
        <MailOutlined style={{ marginRight: 6 }} />Email
      </Typography.Text>
      <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 13, marginBottom: 12 }}>
        Get incoming messages (and ones you're Cc'd on) emailed here, with a link back.
      </Typography.Paragraph>
      {isLoading ? null : data?.email ? (
        <Space direction="vertical" style={{ width: '100%' }}>
          <Tag icon={<CheckCircleFilled />} color={uiTokens.success} style={{ borderColor: 'transparent' }}>{data.email}</Tag>
          <StaleChannelNote note={data.note} />
          <Button danger block loading={disconnect.isPending} onClick={() => disconnect.mutate()}>Remove email</Button>
        </Space>
      ) : (
        <Space direction="vertical" style={{ width: '100%' }}>
          <Input value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="you@company.com" />
          <Button type="primary" icon={<MailOutlined />} block loading={connect.isPending} disabled={!addr.trim()} onClick={() => connect.mutate(addr.trim())}>
            Set email
          </Button>
        </Space>
      )}
      <DeliveryLine channel="email" />
    </>
  );
}

export function Profile({
  open, onClose, me, totals, onLogout,
}: {
  open: boolean;
  onClose: () => void;
  me: Me;
  /** The total the server counted — counting in the 200 received rows stops at 200 and misses cc. */
  totals: MailboxTotals | undefined;
  onLogout: () => void;
}) {
  const claims = decodeTokenClaims(getToken());
  const pending = totals?.open ?? 0;
  const expiresAt = claims?.exp ? new Date(claims.exp * 1000) : null;
  const expired = expiresAt ? expiresAt.getTime() < Date.now() : false;

  return (
    <Drawer
      title="Account"
      open={open}
      onClose={onClose}
      width={440}
    >
      <Space align="center" size={12} style={{ marginBottom: 20 }}>
        <div style={{
          width: 44, height: 44, borderRadius: 10, background: uiTokens.primary,
          display: 'grid', placeItems: 'center', fontSize: 18, fontWeight: 700, color: '#fff',
        }}>
          {me.sub.replace(/^agent:/, '').charAt(0).toUpperCase()}
        </div>
        <div>
          <Typography.Text strong style={{ fontSize: 16, display: 'block' }}>{me.sub}</Typography.Text>
          <Typography.Text style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>Signed in</Typography.Text>
        </div>
      </Space>

      <Row gutter={8} style={{ marginBottom: 12 }}>
        <Col span={8}><Statistic title="Received" value={totals ? totals.received : '—'} /></Col>
        <Col span={8}><Statistic title="Sent" value={totals ? totals.sent : '—'} /></Col>
        <Col span={8}><Statistic title="To ack" value={totals ? totals.open : '—'} valueStyle={pending > 0 ? { color: uiTokens.warning } : undefined} /></Col>
      </Row>

      <Divider style={{ borderColor: uiTokens.hairline }} />

      <Typography.Text strong style={{ display: 'block', marginBottom: 8 }}>What you can do</Typography.Text>
      <Space size={[6, 6]} wrap style={{ marginBottom: 20 }}>
        {me.caps.length === 0
          ? <Typography.Text type="secondary">No capabilities</Typography.Text>
          : me.caps.map(c => (
              <Tag key={c} style={{ background: uiTokens.surface2, borderColor: 'transparent' }}>{capLabel(c)}</Tag>
            ))}
      </Space>

      <Descriptions
        column={1}
        size="small"
        title="Session"
        styles={{ label: { color: uiTokens.inkSubtle, width: 120 } }}
        items={[
          { key: 'iss', label: 'Issued by', children: claims?.iss ?? '—' },
          {
            key: 'exp', label: 'Token expires',
            children: expiresAt
              ? <span style={{ color: expired ? uiTokens.danger : undefined }}>
                  {localTime(expiresAt)}{expired ? ' (expired)' : ''}
                </span>
              : '—',
          },
          { key: 'jti', label: 'Token id', children: <span style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12 }}>{claims?.jti ?? '—'}</span> },
        ]}
      />

      <Divider style={{ borderColor: uiTokens.hairline }} />

      <SlackSection />

      <Divider style={{ borderColor: uiTokens.hairline }} />

      <SlackTwoWaySection />

      <Divider style={{ borderColor: uiTokens.hairline }} />

      <EmailSection />

      <Divider style={{ borderColor: uiTokens.hairline }} />

      <ConnectionsSection me={me} />

      <Divider style={{ borderColor: uiTokens.hairline }} />

      <Button danger icon={<LogoutOutlined />} block onClick={() => { clearToken(); onLogout(); }}>
        Sign out
      </Button>
    </Drawer>
  );
}
