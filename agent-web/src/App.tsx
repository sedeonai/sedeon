import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Spin, Tag, Tooltip } from 'antd';
import { ApiOutlined, AlertOutlined, StopOutlined, InboxOutlined, TeamOutlined, LogoutOutlined, ClockCircleOutlined, AuditOutlined, ExperimentOutlined, SafetyCertificateOutlined, AimOutlined, ApartmentOutlined, SolutionOutlined, DashboardOutlined, WalletOutlined, CheckSquareOutlined, AppstoreOutlined } from '@ant-design/icons';
import { Badge } from 'antd';
import { fetchMe, getToken, clearToken, apiJson, capOf, govCapOf, type Me } from './auth';
import { Login } from './Login';
import { MyInbox } from './MyInbox';
import { MeetingsPage } from './MeetingsPage';
import { ReviewsPage } from './ReviewsPage';
import { DimensionsPage } from './DimensionsPage';
import { SuspensionPage } from './SuspensionPage';
import { UrgentPage } from './UrgentPage';
import { ExternalPage } from './ExternalPage';
import { ApprovalsPage } from './ApprovalsPage';
import { AcceptancePage } from './AcceptancePage';
import { ObjectivesPage } from './ObjectivesPage';
import { PurposeViewsPage } from './PurposeViewsPage';
import { BudgetPage } from './BudgetPage';
import { PlanningPage } from './PlanningPage';
import { OrgChartPage } from './OrgChartPage';
import { PacksPage } from './PacksPage';
import { uiTokens } from './theme';
import { useOrgWS, LIVE_QUERY } from './useOrgWS';
import { useLastSeen } from './useLastSeen';
import { ChangelogDrawer } from './ChangelogDrawer';

type View = 'inbox' | 'urgent' | 'external' | 'meetings' | 'reviews' | 'dimensions' | 'suspension' | 'approvals' | 'acceptance' | 'objectives' | 'purpose' | 'budget' | 'planning' | 'orgchart' | 'packs';
/** A link is only a screen address and grants nothing — the server decides the list again. */
const LINKABLE_VIEWS: readonly View[] = ['inbox', 'urgent', 'external'];
const initialView = (): View => {
  const v = new URLSearchParams(window.location.search).get('view');
  return v && (LINKABLE_VIEWS as readonly string[]).includes(v) ? v as View : 'inbox';
};

function countOf(w: { total: number | null } | undefined, rows: readonly unknown[] | undefined, cap: number): number | string {
  if (w && w.total !== null) return w.total;
  const n = rows?.length ?? 0;
  return n >= cap ? `${n}+` : n;
}
const shows = (n: number | string): boolean => typeof n === 'string' || n > 0;

function NavRail({ view, setView, me, onLogout, onOpenChangelog }: { view: View; setView: (v: View) => void; me: Me; onLogout: () => void; onOpenChangelog: () => void }) {
  // The badge uses the total the server counted (totals.open) — counting rows would miss open messages pushed outside the window.
  const canReadInbox = capOf(me, 'messages:read', 'admin:read');
  const { data: inboxData } = useQuery<{ totals?: { open: number }; window?: { total: number | null } }>({
    queryKey: ['my-inbox', me.sub, 'badge'], queryFn: () => apiJson(`/api/inbox/${encodeURIComponent(me.sub)}?open=1&limit=1`), enabled: canReadInbox, ...LIVE_QUERY,
  });
  const inboxCount = canReadInbox ? (inboxData?.totals?.open ?? inboxData?.window?.total ?? 0) : 0;
  // Writes without a push are covered by LIVE_QUERY's periodic refetch. The three lists have no cap, so the row count is the total.
  const canRatify = govCapOf(me, 'canon:ratify');
  const { data: chData } = useQuery<{ rows: unknown[] }>({ queryKey: ['challenges'], queryFn: () => apiJson('/api/challenges'), ...LIVE_QUERY });
  const { data: pendData } = useQuery<{ rows: unknown[] }>({ queryKey: ['pending-canon'], queryFn: () => apiJson('/api/canon/pending'), enabled: canRatify, ...LIVE_QUERY });
  const { data: revQData } = useQuery<{ queue: unknown[] }>({ queryKey: ['canon-review-queue'], queryFn: () => apiJson('/api/canon/review-queue'), ...LIVE_QUERY });
  const reviewCount = (chData?.rows?.length ?? 0) + (canRatify ? (pendData?.rows?.length ?? 0) : 0) + (revQData?.queue?.length ?? 0);
  const { data: dimData } = useQuery<{ rows: unknown[] }>({ queryKey: ['dimensions', 'awaiting_veto'], queryFn: () => apiJson('/api/dimensions?status=awaiting_veto'), ...LIVE_QUERY });
  // The list holds at most the latest 100, so count with requests_window.total, not the length.
  const { data: suspData } = useQuery<{ requests: unknown[]; requests_window?: { total: number | null } }>({ queryKey: ['suspension-review'], queryFn: () => apiJson('/api/agents/suspension-review'), ...LIVE_QUERY });
  // The list has a cap (default 50), so rows.length stops at 50 — use window.total.
  const { data: urgentData } = useQuery<{ rows: unknown[]; window?: { total: number | null } }>({ queryKey: ['urgent-reports', 'open'], queryFn: () => apiJson('/api/urgent-reports?state=open'), ...LIVE_QUERY });
  const urgentCount = countOf(urgentData?.window, urgentData?.rows, 50);
  const dimCount = dimData?.rows?.length ?? 0;
  const suspCount = countOf(suspData?.requests_window, suspData?.requests, 100);
  const canMutate = govCapOf(me, 'reality:mutate');
  const { data: apprData } = useQuery<{ resolutions: { status: string }[] }>({ queryKey: ['resolutions', 'pending'], queryFn: () => apiJson('/api/resolutions/pending'), enabled: canMutate, ...LIVE_QUERY });
  const apprCount = canMutate ? (apprData?.resolutions?.filter(r => r.status === 'pending').length ?? 0) : 0;
  // Without this badge an item waiting for acceptance appears in no list — it is neither claimable nor done.
  const canAccept = capOf(me, 'task:complete', 'admin:read');
  const { data: acceptData } = useQuery<{ rows: unknown[]; window?: { total: number | null } }>({ queryKey: ['tasks-awaiting-acceptance'], queryFn: () => apiJson('/api/tasks/awaiting-acceptance'), enabled: canAccept, ...LIVE_QUERY });
  const acceptCount = canAccept ? countOf(acceptData?.window, acceptData?.rows, 100) : 0;
  // The route also returns rejected and withdrawn proposals (the proposer reads the reason) — the badge counts only those awaiting a decision (proposed).
  const { data: objProp } = useQuery<{ proposals: Array<{ status?: string }> }>({ queryKey: ['planning-obj-proposals'], queryFn: () => apiJson('/api/planning/objectives/proposals'), ...LIVE_QUERY });
  const { data: krProp } = useQuery<{ proposals: Array<{ review_status?: string }> }>({ queryKey: ['planning-kr-proposals'], queryFn: () => apiJson('/api/planning/krs/proposals'), ...LIVE_QUERY });
  // The deciding capability uses the authority axis only (admin:* does not pass).
  const canDecideKR = govCapOf(me, 'okr:write', 'okr:ratify');
  const { data: claimData } = useQuery<{ claims: unknown[] }>({ queryKey: ['kr-claims-open'], queryFn: () => apiJson('/api/planning/kr-claims/open'), enabled: canDecideKR, ...LIVE_QUERY });
  const planningCount = (objProp?.proposals ?? []).filter(p => p.status === 'proposed').length
    + (krProp?.proposals ?? []).filter(k => k.review_status === 'proposed').length
    + (canDecideKR ? (claimData?.claims?.length ?? 0) : 0);
  // Both apply and decide use the authority axis (admin:* does not pass) — without the badge, items another founder applied would not show.
  const canPacks = govCapOf(me, 'mission:write', 'okr:write');
  const { data: packApps } = useQuery<{ applications: Array<{ pending?: number }> }>({ queryKey: ['packs', 'applications'], queryFn: () => apiJson('/api/pack-applications'), enabled: canPacks, ...LIVE_QUERY });
  const packCount = canPacks ? (packApps?.applications ?? []).reduce((n, a) => n + (a.pending ?? 0), 0) : 0;

  const item = (v: View, icon: React.ReactNode, label: string, extra?: React.ReactNode) => {
    const active = view === v;
    return (
      <div
        onClick={() => setView(v)}
        style={{
          display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', margin: '2px 8px',
          borderRadius: 6, cursor: 'pointer', fontSize: 14,
          color: active ? uiTokens.ink : uiTokens.inkSubtle,
          background: active ? 'rgba(94,106,210,0.12)' : 'transparent',
          fontWeight: active ? 600 : 400,
        }}
      >
        <span style={{ fontSize: 16, color: active ? uiTokens.primaryHover : uiTokens.inkSubtle }}>{icon}</span>
        <span style={{ flex: 1 }}>{label}</span>
        {extra}
      </div>
    );
  };
  return (
    <div style={{ width: 200, flexShrink: 0, height: '100%', display: 'flex', flexDirection: 'column', borderRight: `1px solid ${uiTokens.hairline}`, background: uiTokens.surface1 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '18px 16px 12px' }}>
        <div style={{ width: 18, height: 18, borderRadius: 4, background: uiTokens.primary }} />
        <span style={{ fontWeight: 600, fontSize: 15, color: uiTokens.ink }}>sedeon</span>
      </div>
      {me.org && (
        <div style={{ padding: '0 12px 10px' }}>
          <Tag icon={<TeamOutlined />} style={{ background: 'rgba(94,106,210,0.10)', borderColor: uiTokens.primary, color: uiTokens.primaryHover, fontSize: 12 }}>{me.org}</Tag>
        </div>
      )}
      <div style={{ flex: 1 }}>
        {item('inbox', <InboxOutlined />, 'Inbox', inboxCount > 0 ? <Badge count={inboxCount} size="small" overflowCount={999} /> : undefined)}
        {item('urgent', <AlertOutlined />, 'Urgent', shows(urgentCount) ? <Badge count={urgentCount} size="small" overflowCount={999} /> : undefined)}
        {item('external', <ApiOutlined />, 'External')}
        {item('orgchart', <ApartmentOutlined />, 'Org Chart')}
        {item('objectives', <AimOutlined />, 'Objectives')}
        {item('purpose', <DashboardOutlined />, 'Operations')}
        {item('budget', <WalletOutlined />, 'Budget')}
        {item('planning', <SolutionOutlined />, 'Planning', planningCount > 0 ? <Badge count={planningCount} size="small" /> : undefined)}
        {canPacks && item('packs', <AppstoreOutlined />, 'Packs', packCount > 0 ? <Badge count={packCount} size="small" /> : undefined)}
        {canAccept && item('acceptance', <CheckSquareOutlined />, 'Acceptance', shows(acceptCount) ? <Badge count={acceptCount} size="small" overflowCount={999} /> : undefined)}
        {item('meetings', <TeamOutlined />, 'Meetings')}
        {item('reviews', <AuditOutlined />, 'Reviews', reviewCount > 0 ? <Badge count={reviewCount} size="small" /> : undefined)}
        {item('dimensions', <ExperimentOutlined />, 'Dimensions', dimCount > 0 ? <Badge count={dimCount} size="small" /> : undefined)}
        {item('suspension', <StopOutlined />, 'Suspension', shows(suspCount) ? <Badge count={suspCount} size="small" overflowCount={999} /> : undefined)}
        {canMutate && item('approvals', <SafetyCertificateOutlined />, 'Approvals', apprCount > 0 ? <Badge count={apprCount} size="small" /> : undefined)}
        <div
          onClick={onOpenChangelog}
          style={{
            display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', margin: '2px 8px',
            borderRadius: 6, cursor: 'pointer', fontSize: 14, color: uiTokens.inkSubtle,
          }}
        >
          <span style={{ fontSize: 16, color: uiTokens.inkSubtle }}><ClockCircleOutlined /></span>
          Recent changes
        </div>
      </div>
      <div style={{ borderTop: `1px solid ${uiTokens.hairline}`, padding: '10px 14px', display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ flex: 1, fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12, color: uiTokens.inkSubtle, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{me.sub}</span>
        <Tooltip title="Log out"><LogoutOutlined style={{ cursor: 'pointer', color: uiTokens.inkSubtle }} onClick={onLogout} /></Tooltip>
      </div>
    </div>
  );
}

export function App() {
  const [token, setTok] = useState<string | null>(getToken());
  const [view, setView] = useState<View>(initialView);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [urgentFocus, setUrgentFocus] = useState<string | null>(null);
  const openUrgent = (id: string) => { setUrgentFocus(id); setView('urgent'); };

  useOrgWS();
  const { sinceTs, dismiss } = useLastSeen();

  const { data: me, isLoading, isError } = useQuery<Me>({
    queryKey: ['me', token],
    queryFn: fetchMe,
    enabled: !!token,
  });

  if (token && isLoading) {
    return <div style={{ height: '100%', display: 'grid', placeItems: 'center', background: uiTokens.canvas }}><Spin /></div>;
  }
  if (!token || isError || !me) {
    return <Login onLoggedIn={() => setTok(getToken())} />;
  }

  const logout = () => { clearToken(); setTok(null); };

  return (
    <div style={{ display: 'flex', height: '100%', background: uiTokens.canvas }}>
      <NavRail view={view} setView={setView} me={me} onLogout={logout} onOpenChangelog={() => setChangelogOpen(true)} />
      <div style={{ flex: 1, minWidth: 0, height: '100%', overflow: 'auto' }}>
        {view === 'inbox'
          ? <MyInbox me={me} onLogout={logout} onOpenUrgent={openUrgent} />
          : view === 'urgent'
            ? <UrgentPage me={me} focus={urgentFocus} />
          : view === 'external'
            ? <ExternalPage me={me} />
          : view === 'orgchart'
            ? <OrgChartPage me={me} />
            : view === 'objectives'
              ? <ObjectivesPage me={me} />
              : view === 'purpose'
              ? <PurposeViewsPage me={me} />
              : view === 'budget'
              ? <BudgetPage me={me} />
              : view === 'planning'
              ? <PlanningPage me={me} />
              : view === 'packs'
              ? <PacksPage me={me} />
              : view === 'acceptance'
              ? <AcceptancePage me={me} />
              : view === 'meetings'
                ? <MeetingsPage me={me} />
                : view === 'reviews'
                  ? <ReviewsPage me={me} />
                  : view === 'dimensions'
                    ? <DimensionsPage me={me} />
                    : view === 'suspension'
                      ? <SuspensionPage me={me} />
                    : <ApprovalsPage me={me} />}
      </div>
      <ChangelogDrawer
        autoSince={sinceTs}
        manualOpen={changelogOpen}
        onAutoClose={dismiss}
        onManualClose={() => setChangelogOpen(false)}
      />
    </div>
  );
}
