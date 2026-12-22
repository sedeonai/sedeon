import { useState } from 'react';
import { Card, Input, Button, Typography, App as AntApp, Space, Divider } from 'antd';
import { fetchMe, setToken, clearToken, decodeTokenSub } from './auth';
import { GoogleButton } from './GoogleButton';
import { uiTokens } from './theme';

export function Login({ onLoggedIn, note }: { onLoggedIn: () => void; note?: string }) {
  const { message } = AntApp.useApp();
  const [token, setTokenInput] = useState('');
  const [busy, setBusy] = useState(false);

  // Strip ALL whitespace — pasting from a wrapped code block can inject newlines
  // and spaces into the (whitespace-free) JWT, which only fail at signature check.
  const clean = (s: string) => s.replace(/\s+/g, '');
  const preview = decodeTokenSub(clean(token));

  const login = async () => {
    const t = clean(token);
    if (!t) { message.warning('Paste your token first'); return; }
    setBusy(true);
    setToken(t);  // tentatively store so fetchMe sends it
    try {
      const me = await fetchMe();
      message.success(`Signed in as ${me.sub}`);
      onLoggedIn();
    } catch (e) {
      clearToken();
      message.error((e as Error).message || 'Token rejected');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ height: '100%', display: 'grid', placeItems: 'center', background: uiTokens.canvas, padding: 16 }}>
      <Card style={{ width: 440, maxWidth: '100%', borderColor: uiTokens.hairline }}>
        <Space align="center" style={{ marginBottom: 4 }}>
          <div style={{ width: 18, height: 18, borderRadius: 4, background: uiTokens.primary }} />
          <Typography.Text strong style={{ fontSize: 16 }}>sedeon</Typography.Text>
        </Space>
        <Typography.Title level={4} style={{ margin: '12px 0 4px', fontWeight: 600 }}>Sign in</Typography.Title>
        <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 13, marginBottom: 16 }}>
          {note ? <>{note}<br /></> : null}
          Paste the access token your workspace admin issued for you.
        </Typography.Paragraph>

        <Input.TextArea
          rows={4}
          value={token}
          onChange={(e) => setTokenInput(e.target.value)}
          placeholder="eyJhbGciOi..."
          style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12 }}
          onPressEnter={(e) => { e.preventDefault(); void login(); }}
        />
        {preview && (
          <Typography.Text style={{ color: uiTokens.inkSubtle, fontSize: 12, display: 'block', marginTop: 6 }}>
            Identity in token: <b style={{ color: uiTokens.inkMuted }}>{preview}</b>
          </Typography.Text>
        )}

        <Button type="primary" block loading={busy} onClick={() => void login()} style={{ marginTop: 16 }}>
          Sign in
        </Button>

        <Divider style={{ borderColor: uiTokens.hairline, margin: '20px 0 12px' }} plain>
          <Typography.Text style={{ color: uiTokens.inkTertiary, fontSize: 12 }}>or</Typography.Text>
        </Divider>
        <GoogleButton onLoggedIn={onLoggedIn} />
      </Card>
    </div>
  );
}
