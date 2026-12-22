import { useState } from 'react';
import { Card, Typography, Radio, Button, Space, Tag, Alert, Spin } from 'antd';
import { useQuery, useMutation } from '@tanstack/react-query';
import { apiJson, getToken, fetchMe, clearToken, type Me } from './auth';
import { Login } from './Login';
import { uiTokens } from './theme';
import { localTime } from './util';

interface ConnectAs { agent_id: string; display_name?: string | null; kind: 'self' | 'resident'; caps: string[]; not_carried?: string[]; idle_sec: number; ends_at?: number }
interface ConsentRequest {
  request: string;
  client: { client_id: string; name: string | null; self_reported_name: boolean; redirect_uri: string };
  scope: string | null;
  expires_at: number;
  org: string | null;
  access_ttl_sec: number;
  connect_as: ConnectAs[];
}

/** The authorization endpoint sends the browser here: /app/oauth/consent?request=… */
export function isConsentPath(pathname: string): boolean {
  return /\/oauth\/consent\/?$/.test(pathname);
}

const MONO: React.CSSProperties = { fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12 };

const days = (sec: number): string => {
  const d = Math.round(sec / 86_400);
  if (d >= 1) return `${d} day${d === 1 ? '' : 's'}`;
  const h = Math.round(sec / 3600);
  return h >= 1 ? `${h} hour${h === 1 ? '' : 's'}` : `${Math.max(1, Math.round(sec / 60))} minutes`;
};

function ConsentPage({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const requestId = new URLSearchParams(window.location.search).get('request') ?? '';
  const [as, setAs] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);

  // Keyed by who is signed in: after "Use a different account" the choices and caps are the new account's, not a cached answer for the last one.
  const q = useQuery<ConsentRequest>({
    queryKey: ['oauth-request', requestId, me.sub, me.org ?? null],
    queryFn: () => apiJson(`/api/oauth/requests/${encodeURIComponent(requestId)}`),
    enabled: !!requestId,
  });
  const decide = useMutation({
    mutationFn: (answer: { approve: true; as: string } | { approve: false }) => apiJson<{ redirect_to: string }>(
      `/api/oauth/requests/${encodeURIComponent(requestId)}/${answer.approve ? 'approve' : 'deny'}`,
      { method: 'POST', body: answer.approve ? { as: answer.as } : {} },
    ),
    onSuccess: (r) => { setLeaving(true); window.location.assign(r.redirect_to); },
  });

  const frame = (body: React.ReactNode) => (
    <div style={{ minHeight: '100%', display: 'grid', placeItems: 'center', background: uiTokens.canvas, padding: 16 }}>
      <Card style={{ width: 520, maxWidth: '100%', borderColor: uiTokens.hairline }}>
        <Space align="center" style={{ marginBottom: 4 }}>
          <div style={{ width: 18, height: 18, borderRadius: 4, background: uiTokens.primary }} />
          <Typography.Text strong style={{ fontSize: 16 }}>sedeon</Typography.Text>
        </Space>
        {body}
        <Typography.Text style={{ display: 'block', marginTop: 16, fontSize: 12, color: uiTokens.inkSubtle }}>
          Signed in as <span style={MONO}>{me.sub}</span>{me.org ? <> in <span style={MONO}>{me.org}</span></> : null} ·{' '}
          <Typography.Link style={{ fontSize: 12 }} onClick={onSignOut}>Use a different account</Typography.Link>
        </Typography.Text>
      </Card>
    </div>
  );

  if (!requestId) {
    return frame(<Alert type="error" showIcon style={{ marginTop: 12 }} message="This page needs a connection request. Start the connection again from your MCP client." />);
  }
  if (q.isLoading) return frame(<div style={{ padding: 24, textAlign: 'center' }}><Spin /></div>);
  if (q.isError || !q.data) {
    return frame(<Alert type="error" showIcon style={{ marginTop: 12 }} message={(q.error as Error | null)?.message ?? 'Could not read the connection request'} />);
  }
  if (leaving) return frame(<Typography.Paragraph style={{ marginTop: 12 }}>Returning to your MCP client…</Typography.Paragraph>);

  const r = q.data;
  const chosen = r.connect_as.find((o) => o.agent_id === as) ?? r.connect_as[0];
  const redirectHost = (() => { try { return new URL(r.client.redirect_uri).host; } catch { return r.client.redirect_uri; } })();

  return frame(
    <>
      <Typography.Title level={4} style={{ margin: '12px 0 4px', fontWeight: 600 }}>Connect an MCP client</Typography.Title>
      <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 13, marginBottom: 12 }}>
        <b style={{ color: uiTokens.ink }}>{r.client.name ?? 'An unnamed client'}</b>
        {' '}asks to use sedeon. The name is given by the client itself and is not checked.
        After you answer, your browser returns to <span style={MONO}>{redirectHost}</span>.
      </Typography.Paragraph>

      {!chosen ? (
        <>
          <Alert type="warning" showIcon style={{ marginTop: 4 }}
            message="There is no one you may connect as. A person connects as themself, with the caps of their sign-in token that are also in their cap source; connecting as a resident needs token:write both in that token and in the cap source." />
          <Space style={{ marginTop: 16, width: '100%', justifyContent: 'flex-end' }}>
            <Button loading={decide.isPending} onClick={() => decide.mutate({ approve: false })}>Deny</Button>
          </Space>
        </>
      ) : <>
      <Typography.Text strong style={{ display: 'block', marginBottom: 6 }}>Connect as</Typography.Text>
      <Radio.Group value={chosen.agent_id} onChange={(e) => setAs(e.target.value as string)} style={{ width: '100%' }}>
        <Space direction="vertical" style={{ width: '100%' }}>
          {r.connect_as.map((o) => (
            <Radio key={o.agent_id} value={o.agent_id}>
              <span style={MONO}>{o.agent_id}</span>
              {o.kind === 'self' ? <Tag style={{ marginLeft: 6, fontSize: 11 }}>you</Tag> : <Tag style={{ marginLeft: 6, fontSize: 11 }}>resident</Tag>}
              {o.display_name ? <span style={{ marginLeft: 4, color: uiTokens.inkSubtle, fontSize: 12 }}>{o.display_name}</span> : null}
            </Radio>
          ))}
        </Space>
      </Radio.Group>

      <Typography.Text strong style={{ display: 'block', margin: '14px 0 6px' }}>What it may do</Typography.Text>
      <Space size={[6, 6]} wrap>
        {chosen.caps.length === 0
          ? <Typography.Text type="secondary">No capabilities</Typography.Text>
          : chosen.caps.map((c) => <Tag key={c} style={{ background: uiTokens.surface2, borderColor: 'transparent', fontSize: 11 }}>{c}</Tag>)}
      </Space>
      {chosen.not_carried && chosen.not_carried.length > 0 && (
        <Typography.Text type="secondary" style={{ display: 'block', marginTop: 6, fontSize: 12 }}>
          Not carried — in the token you signed in with, but not in your cap source: <span style={MONO}>{chosen.not_carried.join(', ')}</span>
        </Typography.Text>
      )}

      <Alert
        type={chosen.kind === 'self' ? 'info' : 'warning'}
        showIcon
        style={{ marginTop: 14, fontSize: 13 }}
        message={chosen.kind === 'self'
          ? `The client acts as you. Its access tokens last ${days(r.access_ttl_sec)} and it renews them itself.`
          : `The client acts as ${chosen.agent_id}. What it does is recorded as that resident, with you as the member who approved the connection. Its access tokens last ${days(r.access_ttl_sec)} and it renews them itself.`}
        description={chosen.ends_at
          ? `It ends at ${localTime(chosen.ends_at)}, when the token you signed in with expires — you have no other way to renew your access. It also ends when you end it (Account → Connections) or when your access is withdrawn.`
          : `The connection ends when you end it (Account → Connections), when it goes unused for ${days(chosen.idle_sec)}, or when ${chosen.kind === 'self' ? 'your' : 'the resident\'s'} access is withdrawn.`}
      />

      {decide.isError ? <Alert type="error" showIcon style={{ marginTop: 12 }} message={(decide.error as Error).message} /> : null}

      <Space style={{ marginTop: 16, width: '100%', justifyContent: 'flex-end' }}>
        <Button disabled={decide.isPending} onClick={() => decide.mutate({ approve: false })}>Deny</Button>
        <Button type="primary" loading={decide.isPending} onClick={() => decide.mutate({ approve: true, as: chosen.agent_id })}>Approve</Button>
      </Space>
      </>}
      <Typography.Text style={{ display: 'block', marginTop: 8, fontSize: 12, color: uiTokens.inkSubtle }}>
        This request expires at {localTime(r.expires_at)}.
      </Typography.Text>
    </>,
  );
}

/** Sign-in first when needed — the request id stays in the address, so the page continues after it. */
export function ConsentGate() {
  const [token, setTok] = useState<string | null>(getToken());
  const me = useQuery<Me>({ queryKey: ['me', token], queryFn: fetchMe, enabled: !!token });
  if (token && me.isLoading) {
    return <div style={{ height: '100%', display: 'grid', placeItems: 'center', background: uiTokens.canvas }}><Spin /></div>;
  }
  if (!token || me.isError || !me.data) {
    return <Login note="Sign in to answer the MCP client's connection request." onLoggedIn={() => setTok(getToken())} />;
  }
  return <ConsentPage me={me.data} onSignOut={() => { clearToken(); setTok(null); }} />;
}
