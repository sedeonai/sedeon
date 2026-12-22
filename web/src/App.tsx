import { Layout, Menu, Typography, Spin } from 'antd';
import { Link, Route, Routes, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { apiJson } from './auth';
import { Login } from './components/Login';
import {
  HistoryOutlined,
  SafetyOutlined,
  InboxOutlined,
  DatabaseOutlined,
  KeyOutlined,
  TeamOutlined,
  AimOutlined,
  ApartmentOutlined,
  RobotOutlined,
  AppstoreOutlined,
} from '@ant-design/icons';
import { AuditLog } from './pages/AuditLog';
import { Grants } from './pages/Grants';
import { Inbox } from './pages/Inbox';
import { Memories } from './pages/Memories';
import { Tokens } from './pages/Tokens';
import { Agents } from './pages/Agents';
import { ServiceAgents } from './pages/ServiceAgents';
import { Governance } from './pages/Governance';
import { Orgs } from './pages/Orgs';
import { Packs } from './pages/Packs';
import { AuthSetup } from './components/AuthSetup';
import { uiTokens } from './theme';

const { Sider, Content } = Layout;

const NAV = [
  { key: '/governance', icon: <AimOutlined />,    label: <Link to="/governance">Governance</Link> },
  { key: '/audit',    icon: <HistoryOutlined />,  label: <Link to="/audit">Audit log</Link> },
  { key: '/grants',   icon: <SafetyOutlined />,   label: <Link to="/grants">Grants</Link> },
  { key: '/inbox',    icon: <InboxOutlined />,    label: <Link to="/inbox">Inbox</Link> },
  { key: '/memories', icon: <DatabaseOutlined />, label: <Link to="/memories">Memories</Link> },
  { key: '/tokens',   icon: <KeyOutlined />,      label: <Link to="/tokens">Tokens</Link> },
  { key: '/orgs',     icon: <ApartmentOutlined />, label: <Link to="/orgs">Orgs</Link> },
  { key: '/agents',   icon: <TeamOutlined />,     label: <Link to="/agents">Agents</Link> },
  { key: '/service-agents', icon: <RobotOutlined />, label: <Link to="/service-agents">Service agents</Link> },
  { key: '/packs',    icon: <AppstoreOutlined />, label: <Link to="/packs">Packs</Link> },
];

export function App() {
  const location = useLocation();
  const selected = NAV.find(n => location.pathname.startsWith(n.key))?.key ?? '/audit';

  const { data: me, isLoading, isError } = useQuery<{ sub: string; caps: string[]; org: string | null }>({
    queryKey: ['me'],
    queryFn: () => apiJson('/api/me'),
    retry: false,
  });

  if (isLoading) {
    return <div style={{ height: '100vh', display: 'grid', placeItems: 'center', background: uiTokens.canvas }}><Spin /></div>;
  }
  if (isError) {
    return <Login />;
  }

  return (
    <Layout style={{ minHeight: '100vh', background: uiTokens.canvas }}>
      <Sider
        width={240}
        style={{
          background: uiTokens.canvas,
          borderRight: `1px solid ${uiTokens.hairline}`,
          paddingTop: 16,
        }}
      >
        <div style={{ padding: '0 16px 24px', display: 'flex', alignItems: 'center', gap: 8 }}>
          <div style={{
            width: 18, height: 18, borderRadius: 4,
            background: uiTokens.primary,
          }} />
          <Typography.Text strong style={{ color: uiTokens.ink, fontSize: 15 }}>sedeon</Typography.Text>
        </div>

        <div style={{ padding: '0 8px 16px' }}>
          <div title="The organization of the signed-in token. To work in another organization, sign in with a token for it." style={{
            padding: '6px 10px',
            background: uiTokens.surface1,
            border: `1px solid ${uiTokens.hairline}`,
            borderRadius: 6,
            fontSize: 13,
            color: uiTokens.inkMuted,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}>
            {me?.org ?? 'no organization'}
          </div>
        </div>

        <Menu
          mode="inline"
          selectedKeys={[selected]}
          items={NAV}
          style={{ background: 'transparent', borderRight: 0, padding: '0 4px' }}
        />

        <AuthSetup />
      </Sider>

      <Layout style={{ background: uiTokens.canvas }}>
        <Content style={{ padding: '0 24px 24px', overflow: 'auto' }}>
          <Routes>
            <Route path="/" element={<AuditLog />} />
            <Route path="/governance" element={<Governance />} />
            <Route path="/audit" element={<AuditLog />} />
            <Route path="/grants" element={<Grants />} />
            <Route path="/inbox" element={<Inbox />} />
            <Route path="/memories" element={<Memories />} />
            <Route path="/tokens" element={<Tokens />} />
            <Route path="/orgs" element={<Orgs />} />
            <Route path="/agents" element={<Agents />} />
            <Route path="/service-agents" element={<ServiceAgents />} />
            <Route path="/packs" element={<Packs />} />
          </Routes>
        </Content>
      </Layout>
    </Layout>
  );
}

