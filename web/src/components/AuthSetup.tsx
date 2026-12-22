import { useState } from 'react';
import { Modal, Input, Form, Button, App as AntApp, Tooltip, Typography } from 'antd';
import { UserOutlined, EditOutlined } from '@ant-design/icons';
import { getAuthToken, setAuthToken, clearAuthToken, decodeTokenSub } from '../auth';
import { uiTokens } from '../theme';
import { useCliPrefix, cliLine } from '../cli';

export function AuthSetup() {
  const { message } = AntApp.useApp();
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState(getAuthToken() ?? '');
  const cli = useCliPrefix();
  const currentSub = decodeTokenSub(getAuthToken()) ?? 'anonymous (dev mode)';

  const save = () => {
    // Strip all whitespace — pasted JWTs can pick up newlines from wrapped text.
    const clean = token.replace(/\s+/g, '');
    if (!clean) {
      clearAuthToken();
      message.info('Token cleared (dev mode)');
    } else {
      setAuthToken(clean);
      message.success('Token saved');
    }
    setOpen(false);
    setTimeout(() => location.reload(), 200);
  };

  return (
    <>
      <Tooltip title="Account — switch token or sign out">
        <div
          onClick={() => setOpen(true)}
          style={{
            position: 'absolute', bottom: 12, left: 12, right: 12,
            padding: 8,
            background: uiTokens.surface1,
            border: `1px solid ${uiTokens.hairline}`,
            borderRadius: 6,
            display: 'flex', alignItems: 'center', gap: 8,
            cursor: 'pointer',
          }}
        >
          <UserOutlined style={{ color: uiTokens.inkSubtle }} />
          <Typography.Text style={{ color: uiTokens.inkMuted, fontSize: 13, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {currentSub}
          </Typography.Text>
          <EditOutlined style={{ color: uiTokens.inkSubtle, fontSize: 12 }} />
        </div>
      </Tooltip>
      <Modal
        title="Account"
        open={open}
        onCancel={() => setOpen(false)}
        footer={[
          <Button key="signout" danger onClick={() => { setToken(''); clearAuthToken(); message.info('Signed out'); setOpen(false); setTimeout(() => location.reload(), 200); }}>
            Sign out
          </Button>,
          <Button key="save" type="primary" onClick={save}>Save token</Button>,
        ]}
      >
        <Typography.Paragraph style={{ marginBottom: 16 }}>
          Signed in as <b>{currentSub}</b>. Sign out to return to the login screen,
          or paste a different token to switch identity.
        </Typography.Paragraph>
        <Form layout="vertical">
          <Form.Item
            label="Switch token (Authorization: Bearer ...)"
            help={`Issue via '${cliLine(cli, 'token issue --sub alice --caps admin:read,admin:write')}' or the Tokens page.`}
          >
            <Input.TextArea
              rows={4}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="eyJhbGciOiJFZERTQSJ9..."
              style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12 }}
            />
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}
