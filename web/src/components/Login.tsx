import { useState } from 'react';
import { Card, Input, Button, Typography, App as AntApp, Space, Divider } from 'antd';
import { setAuthToken, decodeTokenSub } from '../auth';
import { GoogleButton } from '../GoogleButton';
import { uiTokens } from '../theme';
import { useCliPrefix, cliLine } from '../cli';

export function Login() {
  const { message } = AntApp.useApp();
  const [token, setTokenInput] = useState('');
  const cli = useCliPrefix();

  // Strip all whitespace — pasted JWTs pick up newlines from wrapped text.
  const clean = (s: string) => s.replace(/\s+/g, '');
  const preview = decodeTokenSub(clean(token));

  const signInWithToken = () => {
    const t = clean(token);
    if (!t) { message.warning('Paste an admin token first'); return; }
    setAuthToken(t);
    location.reload();
  };

  return (
    <div style={{ height: '100%', display: 'grid', placeItems: 'center', background: uiTokens.canvas, padding: 16 }}>
      <Card style={{ width: 440, maxWidth: '100%', borderColor: uiTokens.hairline }}>
        <Space align="center" style={{ marginBottom: 4 }}>
          <div style={{ width: 18, height: 18, borderRadius: 4, background: uiTokens.primary }} />
          <Typography.Text strong style={{ fontSize: 16 }}>sedeon <span style={{ color: uiTokens.inkSubtle, fontWeight: 400 }}>admin</span></Typography.Text>
        </Space>
        <Typography.Title level={4} style={{ margin: '12px 0 4px', fontWeight: 600 }}>Admin sign in</Typography.Title>
        <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 13, marginBottom: 16 }}>
          Sign in with an admin token, or with a Google account linked to an admin agent.
        </Typography.Paragraph>

        <Input.TextArea
          rows={4}
          value={token}
          onChange={(e) => setTokenInput(e.target.value)}
          placeholder="eyJhbGciOi..."
          style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12 }}
          onPressEnter={(e) => { e.preventDefault(); signInWithToken(); }}
        />
        {preview && (
          <Typography.Text style={{ color: uiTokens.inkSubtle, fontSize: 12, display: 'block', marginTop: 6 }}>
            Identity in token: <b style={{ color: uiTokens.inkMuted }}>{preview}</b>
          </Typography.Text>
        )}
        <Button type="primary" block onClick={signInWithToken} style={{ marginTop: 16 }}>Sign in</Button>

        <Divider style={{ borderColor: uiTokens.hairline, margin: '20px 0 12px' }} plain>
          <Typography.Text style={{ color: uiTokens.inkTertiary, fontSize: 12 }}>or</Typography.Text>
        </Divider>
        <GoogleButton onLoggedIn={() => location.reload()} />

        <Typography.Paragraph style={{ color: uiTokens.inkTertiary, fontSize: 12, marginTop: 16, marginBottom: 0, textAlign: 'center' }}>
          No admin yet? Run <code>{cliLine(cli, 'init-admin --agent agent:root --email you@example.com')}</code>
        </Typography.Paragraph>
      </Card>
    </div>
  );
}
