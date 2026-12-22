import { useState } from 'react';
import {
  Modal, Steps, Form, Input, InputNumber, Select, Button, Typography, App as AntApp,
  Card, Space, Tag, Alert, Result, Descriptions,
} from 'antd';
import {
  CopyOutlined, UserOutlined, RobotOutlined, GlobalOutlined,
  ExclamationCircleOutlined, CheckCircleFilled, KeyOutlined, ClockCircleOutlined,
} from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiJson } from '../auth';
import { uiTokens } from '../theme';
import { useCliPrefix, cliLine, type CliPrefix } from '../cli';

export type AgentType = 'human' | 'llm' | 'external';

interface TypeMeta {
  label: string;
  icon: React.ReactNode;
  description: string;
  prefix: string;
  suffixHint: string;
  defaultSuffix: string;
  defaultCaps: string[];
  defaultTtlSec: number;
  nextSteps: (cli: CliPrefix | null, org: string | null, created: { agentId: string; caps: string[]; ttlSec: number }) => React.ReactNode[];
}

const codeBlock = (text: string): React.ReactNode => (
  <pre style={{
    background: uiTokens.surface3,
    border: `1px solid ${uiTokens.hairline}`,
    padding: '8px 10px',
    margin: '6px 0 0',
    borderRadius: 6,
    fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace",
    fontSize: 11,
    color: uiTokens.inkMuted,
    overflowX: 'auto',
    whiteSpace: 'pre',
  }}>
    {text}
  </pre>
);

const TYPES: Record<AgentType, TypeMeta> = {
  human: {
    label: 'Person',
    icon: <UserOutlined />,
    description: 'A member of the company (CEO, PM, engineer, …). The agent_id is usually their name. They use the mailbox in the agent app (agent-web). Governance permissions come from the role below.',
    prefix: '',
    suffixHint: 'lowercase name',
    defaultSuffix: 'alice',
    defaultCaps: ['messages:read', 'messages:send', 'memory:read'],
    defaultTtlSec: 86400,
    nextSteps: () => [
      <span key="1">
        <b>This person signs in to the agent app (agent-web)</b>: copy the token above →
        open agent-web → paste it on the sign-in screen (or use Google sign-in).
        They then use their inbox, sending and profile with their own permissions.
      </span>,
      <span key="2">
        Grant <code>admin:read</code> and the like separately, only to people who need
        the admin console (audit, operations) — it is not in the member defaults (least privilege).
      </span>,
      <span key="3">
        When someone leaves or changes teams, revoke the grant by clicking its active chip
        on the Grants matrix (retroactive — views of past points in time stay as they were).
      </span>,
    ],
  },
  llm: {
    label: 'Standalone LLM agent',
    icon: <RobotOutlined />,
    description: 'An automated worker (for example a PM agent). Its token lives in the server environment. An identity separate from any person.',
    prefix: 'agent:',
    suffixHint: 'role',
    defaultSuffix: 'pat',
    defaultCaps: ['memory:write', 'messages:send', 'memory:read'],
    defaultTtlSec: 86400,
    nextSteps: (cli, org, created) => [
      <span key="1">
        Set the token in the environment of <b>the server or worker that runs this agent</b>.
        Example (shell):
        {codeBlock('export SEDEON_AGENT_TOKEN="eyJhbGciOi..."  # paste the token above')}
        Or set the same variable in systemd, Docker or a .env file.
      </span>,
      <span key="2">
        The sedeon CLI on that server picks the token up by itself, and the token decides
        who is acting. Example — the PM agent sends an ASK to Erin:
        {codeBlock(cliLine(cli, 'send --to agent:erin \\\n  --act ASK --subject "feasibility?" --scope work', { caller: true }))}
        A cron job or worker runs commands like this on a schedule or on events.
      </span>,
      <span key="3">
        Before the TTL runs out, issue a new token and swap it into the server environment (one restart):
        {codeBlock(cliLine(cli, `token issue --sub ${created.agentId}${org ? ` --org ${org}` : ''} \\\n  --caps ${created.caps.join(',')} --ttl ${created.ttlSec}`))}
        Then replace the old one with export SEDEON_AGENT_TOKEN="..." using the printed token.
      </span>,
    ],
  },
  external: {
    label: 'External partner',
    icon: <GlobalOutlined />,
    description: 'An accountant, PR agency, consultant and so on. Usually read-only with a short TTL.',
    prefix: 'ext:',
    suffixHint: 'partner-name',
    defaultSuffix: 'audit-q4',
    defaultCaps: ['memory:read'],
    defaultTtlSec: 604800,
    nextSteps: (cli, org, created) => [
      <span key="1">
        <b>Send the token to the partner over a private channel</b> — email, a Slack DM, an
        encrypted messenger. <b>Never in a public place (a public Slack channel, a GitHub PR, …)</b>.
        The partner uses the token with the admin UI or calls the API from their own systems.
      </span>,
      <span key="2">
        For the partner to also see *beliefs*, an explicit grant is needed (beliefs are
        hidden from outsiders by default). Memories page → the{' '}
        <b>"Share"</b> button on that belief's row → enter the agent_id above as the viewer agent.
      </span>,
      <span key="3">
        When the engagement ends, two steps:
        {codeBlock([
          '# 1) revoke the token now (Revoke on the Tokens page, or the CLI)',
          cliLine(cli, 'token revoke --jti <jti>', { caller: true }),
          '# 2) revoke the grant (click the active chip on the Grants matrix, or the CLI)',
          cliLine(cli, `revoke-grant --org ${org ?? '<org>'} --agent ${created.agentId}`, { caller: true }),
        ].join('\n'))}
      </span>,
    ],
  },
};

// ':' is forbidden — it blocks prefix bypass.
const SUFFIX_RE = /^[a-zA-Z0-9_-]+$/;

// Technical capabilities only — governance capabilities are given only through the roles below, so a Member cannot hand-pick mission:write.
const CAPS_OPTIONS = [
  'admin:read', 'admin:write', 'admin:*',
  'memory:read', 'memory:write',
  'messages:read', 'messages:send',
  // Proposals, reviews and tasks are labor, not governance authority, so they sit with the technical capabilities (endorsement and ratification come from roles).
  'planning:propose', 'planning:review',
  'task:claim', 'task:create',
  'meeting:convene',
  'grant:write', 'token:write',
];

// Only internal residents (holding a role) read confidential governance; an external partner (no role) cannot.
const ROLE_CAPS: Record<string, string[]> = {
  // Governance capabilities are checked strictly, so even admin:* does not pass — keep this in step with the server's init-admin list. If one is missing, nobody can use that route.
  // test/onboarding-caps.test.ts checks that every cap init-admin gives is offered here or listed with the reason it is not.
  CEO: ['mission:write', 'okr:write', 'okr:ratify', 'canon:promote', 'canon:ratify', 'canon:revoke',
    'task:complete', 'task:cancel', 'dimension:veto', 'reality:mutate', 'agent:suspend', 'agent:resume',
    'governance:confidential', 'belief:share'],
  'C-suite': ['okr:write', 'canon:promote', 'task:complete', 'governance:confidential', 'belief:share'],
  // No canon:propose — canon:promote, held by both roles above, passes every gate that reads it.
  Member: ['governance:confidential'],
};

// Only a holder can add these to a cap source (GRANT_GUARDED_CAPS in src/cap-source.ts; test/onboarding-caps.test.ts checks the lists match).
const GRANT_GUARDED = ['agent:suspend', 'agent:resume'];

function effectiveCaps(caps: string[], govRole: string | null): string[] {
  return Array.from(new Set([...caps, ...(govRole ? ROLE_CAPS[govRole]! : [])]));
}

const REGISTRY_KIND: Record<AgentType, 'human' | 'service' | 'external'> = { human: 'human', llm: 'service', external: 'external' };

// The server mints a token for another subject only within that subject's cap source (the profile); union with what the profile already declares so onboarding never removes caps.
async function declareCapSource(agent_id: string, type: AgentType, caps: string[]): Promise<void> {
  const { rows } = await apiJson<{ rows: Array<{ agent_id: string; execution_profile: Record<string, unknown> | null }> }>('/api/service-agents');
  const existing = rows.find(r => r.agent_id === agent_id)?.execution_profile ?? {};
  const prev = Array.isArray(existing['caps']) ? (existing['caps'] as unknown[]).filter((c): c is string => typeof c === 'string') : [];
  await apiJson('/api/service-agents', {
    method: 'POST',
    body: { agent_id, kind: REGISTRY_KIND[type], execution_profile: { ...existing, caps: Array.from(new Set([...prev, ...caps])) } },
  });
}

interface State {
  type: AgentType | null;
  agent_suffix: string;
  issueToken: boolean;
  caps: string[];
  govRole: string | null;
  ttl_sec: number;
  issued: { token: string; jti: string } | null;
  granted: boolean;
}

const INITIAL: State = {
  type: null, agent_suffix: '',
  issueToken: true, caps: [], govRole: null, ttl_sec: 86400,
  issued: null, granted: false,
};

function fullAgentId(type: AgentType | null, suffix: string): string {
  if (!type) return '';
  return TYPES[type].prefix + suffix;
}

function ChoiceCard({
  selected, onClick, icon, title, description, suffix,
}: {
  selected: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  title: string;
  description: string;
  suffix?: React.ReactNode;
}) {
  return (
    <Card
      hoverable
      onClick={onClick}
      style={{
        borderColor: selected ? uiTokens.primary : uiTokens.hairline,
        borderWidth: selected ? 2 : 1,
        background: selected ? uiTokens.surface2 : uiTokens.surface1,
        transition: 'border-color 120ms, background 120ms',
      }}
      bodyStyle={{ padding: '12px 16px' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <span style={{
          fontSize: 18,
          color: selected ? uiTokens.primary : uiTokens.inkSubtle,
        }}>
          {icon}
        </span>
        <div style={{ flex: 1 }}>
          <div style={{
            fontSize: 14,
            fontWeight: selected ? 600 : 500,
            color: selected ? uiTokens.ink : uiTokens.inkMuted,
          }}>
            {title}
          </div>
          <div style={{ fontSize: 12, color: uiTokens.inkSubtle }}>{description}</div>
        </div>
        {suffix}
        {selected && (
          <CheckCircleFilled style={{
            fontSize: 18,
            color: uiTokens.primary,
            flexShrink: 0,
          }} />
        )}
      </div>
    </Card>
  );
}

export function OnboardingWizard({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();
  const [step, setStep] = useState(0);
  const [state, setState] = useState<State>(INITIAL);
  const [confirming, setConfirming] = useState(false);
  const cli = useCliPrefix();

  // An org-scoped admin issues tokens only inside its own organization — without org the server refuses the mint.
  const { data: me } = useQuery<{ sub: string; caps: string[]; org: string | null }>({
    queryKey: ['me'],
    queryFn: () => apiJson('/api/me'),
    retry: false,
  });
  const org = me?.org ?? null;
  const agent_id = fullAgentId(state.type, state.agent_suffix);
  const suffixValid = state.agent_suffix !== '' && SUFFIX_RE.test(state.agent_suffix);
  const typeMeta = state.type ? TYPES[state.type] : null;
  const completed = state.granted;
  // The server refuses a cap source that adds a guarded cap the caller does not hold — say so before anything is written.
  const unheld = me && state.issueToken
    ? effectiveCaps(state.caps, state.govRole).filter(c => GRANT_GUARDED.includes(c) && !me.caps.includes(c))
    : [];

  // Nothing is written to the DB before confirmation.
  async function onConfirm() {
    if (!state.type) return;
    setConfirming(true);
    try {
      await apiJson('/api/grants/uag', {
        method: 'POST',
        body: { agent_id },
      });
      let issued: { token: string; jti: string } | null = null;
      if (state.issueToken) {
        const caps = effectiveCaps(state.caps, state.govRole);
        let stage = 'declaring the cap source';
        try {
          await declareCapSource(agent_id, state.type, caps);
          // The server mints an org-scoped token only for a member of that org — join first.
          if (org) {
            stage = `adding ${agent_id} to ${org}`;
            await apiJson(`/api/orgs/${encodeURIComponent(org)}/members`, { method: 'POST', body: { agent_id } });
          }
          stage = 'issuing the token';
          issued = await apiJson<{ token: string; jti: string }>('/api/tokens', {
            method: 'POST',
            body: { sub: agent_id, caps, ttl_sec: state.ttl_sec, ...(org ? { org } : {}) },
          });
        } catch (err) {
          message.warning(`grant created, but ${stage} failed: ${(err as Error).message}`);
        }
      }
      setState(s => ({ ...s, granted: true, issued }));
      qc.invalidateQueries({ queryKey: ['grants'] });
      qc.invalidateQueries({ queryKey: ['agents'] });
      qc.invalidateQueries({ queryKey: ['audit'] });
      if (issued) qc.invalidateQueries({ queryKey: ['tokens'] });
      if (org && state.issueToken) qc.invalidateQueries({ queryKey: ['org-members', org] });
    } catch (err) {
      message.error(`onboarding failed: ${(err as Error).message}`);
    } finally {
      setConfirming(false);
    }
  }

  function close() {
    setStep(0);
    setState(INITIAL);
    setConfirming(false);
    onClose();
  }

  function onCancel() {
    if (!completed) { close(); return; }
    close();
  }

  function onModalClose() {
    if (state.type && !completed && (state.agent_suffix || state.caps.length > 0)) {
      modal.confirm({
        title: 'Discard onboarding?',
        icon: <ExclamationCircleOutlined />,
        content: 'Nothing has been saved yet. Cancel will discard your input.',
        okText: 'Discard',
        okButtonProps: { danger: true },
        cancelText: 'Keep editing',
        onOk: () => close(),
      });
      return;
    }
    onCancel();
  }

  return (
    <Modal title="Onboard agent" open={open} onCancel={onModalClose} footer={null} width={680} destroyOnClose>
      <Steps
        current={step}
        size="small"
        style={{ marginBottom: 24 }}
        items={[
          { title: 'Type' },
          { title: 'Identity' },
          { title: 'Token' },
          { title: completed ? 'Done' : 'Review' },
        ]}
      />

      {step === 0 && (
        <div>
          <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
            What kind of agent are you onboarding?
          </Typography.Paragraph>
          <Space direction="vertical" style={{ width: '100%' }}>
            {(['human', 'llm', 'external'] as const).map(t => (
              <ChoiceCard
                key={t}
                selected={state.type === t}
                onClick={() => {
                  const meta = TYPES[t];
                  setState(s => ({
                    ...s,
                    type: t,
                    agent_suffix: meta.defaultSuffix,
                    caps: meta.defaultCaps,
                    govRole: null,  // role is internal-only (human/llm); clear on type change
                    ttl_sec: meta.defaultTtlSec,
                  }));
                }}
                icon={TYPES[t].icon}
                title={TYPES[t].label}
                description={TYPES[t].description}
                suffix={TYPES[t].prefix && (
                  <Tag style={{ background: uiTokens.surface3, fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", marginRight: 4 }}>
                    {TYPES[t].prefix}*
                  </Tag>
                )}
              />
            ))}
          </Space>
          <div style={{ marginTop: 16, textAlign: 'right' }}>
            <Button type="primary" disabled={!state.type} onClick={() => setStep(1)}>Next</Button>
          </div>
        </div>
      )}

      {step === 1 && typeMeta && (
        <div>
          <Alert
            type="info"
            showIcon
            message={`Type: ${typeMeta.label}`}
            description={typeMeta.description}
            style={{ marginBottom: 16, background: uiTokens.surface2, borderColor: uiTokens.hairline }}
          />
          <Form layout="vertical" onFinish={() => setStep(2)}>
            {org && (
              <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
                Organization: <code>{org}</code> — the grant is kept under the organization your sign-in belongs to.
              </Typography.Paragraph>
            )}
            <Form.Item
              label={`Agent ID  (prefix locked by type)`}
              required
              validateStatus={state.agent_suffix && !suffixValid ? 'error' : undefined}
              help={
                state.agent_suffix && !suffixValid
                  ? "alphanumeric, '-', '_' only — ':' is forbidden (the prefix carries that)"
                  : `Full ID will be: ${typeMeta.prefix}${state.agent_suffix || '<' + typeMeta.suffixHint + '>'}`
              }
            >
              <Input
                value={state.agent_suffix}
                onChange={(e) => setState(s => ({ ...s, agent_suffix: e.target.value.trim() }))}
                placeholder={typeMeta.defaultSuffix}
                addonBefore={typeMeta.prefix ? <span style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace" }}>{typeMeta.prefix}</span> : undefined}
                style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace" }}
                maxLength={64}
              />
            </Form.Item>
            <div style={{ textAlign: 'right' }}>
              <Space>
                <Button onClick={() => setStep(0)}>Back</Button>
                <Button
                  type="primary"
                  htmlType="submit"
                  disabled={!suffixValid}
                >
                  Next
                </Button>
              </Space>
            </div>
          </Form>
        </div>
      )}

      {step === 2 && typeMeta && (
        <div>
          <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>
            Issue a JWT token for this agent? You can also issue one later via the Tokens page or <code>{cliLine(cli, 'token issue')}</code>.
            (Nothing will be saved until you Confirm in the Review step.)
          </Typography.Paragraph>
          <Form layout="vertical" onFinish={() => setStep(3)}>
            <Form.Item label="Choose">
              <Space direction="vertical" style={{ width: '100%' }}>
                <ChoiceCard
                  selected={state.issueToken}
                  onClick={() => setState(s => ({ ...s, issueToken: true }))}
                  icon={<KeyOutlined />}
                  title="Issue token now"
                  description="Create a JWT immediately after Confirm. Shown once for copy."
                />
                <ChoiceCard
                  selected={!state.issueToken}
                  onClick={() => setState(s => ({ ...s, issueToken: false }))}
                  icon={<ClockCircleOutlined />}
                  title="Skip — issue later"
                  description={`Just create the grant now. Issue a token later via the Tokens page or the CLI (${cliLine(cli, 'token issue')}).`}
                />
              </Space>
            </Form.Item>

            {state.issueToken && (
              <>
                {state.type !== 'external' && (
                  <Form.Item label="Governance role (optional)" help="Org authority for internal agents (people or LLM workers). Each role grants a fixed cap set — decoupled from admin:*. External partners can't hold a role.">

                    <Space wrap>
                      <Button
                        size="small"
                        type={state.govRole === null ? 'primary' : 'default'}
                        onClick={() => setState(s => ({ ...s, govRole: null }))}
                      >None</Button>
                      {Object.keys(ROLE_CAPS).map(role => (
                        <Button
                          key={role}
                          size="small"
                          type={state.govRole === role ? 'primary' : 'default'}
                          onClick={() => setState(s => ({ ...s, govRole: role }))}
                        >
                          {role}
                        </Button>
                      ))}
                    </Space>
                    {state.govRole && (
                      <div style={{ marginTop: 6 }}>
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>Grants: </Typography.Text>
                        {ROLE_CAPS[state.govRole]!.map(c => <Tag key={c} color="purple" style={{ marginRight: 4 }}>{c}</Tag>)}
                      </div>
                    )}
                    {unheld.length > 0 && (
                      <Alert
                        type="warning"
                        showIcon
                        style={{ marginTop: 8 }}
                        message={`Your token does not carry ${unheld.join(' and ')}`}
                        description="Only a holder can give these, and this role includes them. Ask a holder (the first admin has them) to onboard this member, or pick another role."
                      />
                    )}
                  </Form.Item>
                )}
                <Form.Item label="Capabilities (caps)">
                  <Select
                    mode="multiple"
                    value={state.caps}
                    onChange={(v) => setState(s => ({ ...s, caps: v }))}
                    options={CAPS_OPTIONS.map(c => ({ label: c, value: c }))}
                  />
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    Default for {typeMeta.label}: {typeMeta.defaultCaps.map(c => <Tag key={c} style={{ marginRight: 4 }}>{c}</Tag>)}
                  </Typography.Text>
                </Form.Item>
                <Form.Item label="TTL (seconds)">
                  <InputNumber
                    value={state.ttl_sec}
                    onChange={(v) => setState(s => ({ ...s, ttl_sec: Number(v ?? 3600) }))}
                    min={60} max={604800} step={300}
                    style={{ width: '100%' }}
                  />
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    Default: {Math.round(typeMeta.defaultTtlSec / 3600)} hours
                  </Typography.Text>
                </Form.Item>
              </>
            )}

            <div style={{ textAlign: 'right', marginTop: 16 }}>
              <Space>
                <Button onClick={() => setStep(1)}>Back</Button>
                <Button
                  type="primary"
                  htmlType="submit"
                  disabled={state.issueToken && effectiveCaps(state.caps, state.govRole).length === 0}
                >
                  Next
                </Button>
              </Space>
            </div>
          </Form>
        </div>
      )}

      {step === 3 && typeMeta && (
        completed ? (
          <Result
            status="success"
            title={`Agent onboarded: ${agent_id}`}
            subTitle={
              <Space direction="vertical" style={{ width: '100%' }}>
                <span>
                  {org ? <>Organization <code>{org}</code> now grants <code>{agent_id}</code>.</> : <>The grant to <code>{agent_id}</code> is in place.</>}
                </span>
                {state.issued && org && (
                  <span>
                    <code>{agent_id}</code> is a member of <code>{org}</code>, and the token is scoped to it.
                  </span>
                )}
                {state.issued && (
                  <>
                    <span style={{ display: 'block', marginTop: 8, color: uiTokens.ink }}>
                      Token (shown once — copy now):
                    </span>
                    <Input.TextArea
                      value={state.issued.token}
                      rows={4}
                      readOnly
                      style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 11 }}
                    />
                    <Space>
                      <Button
                        icon={<CopyOutlined />}
                        onClick={async () => {
                          await navigator.clipboard.writeText(state.issued!.token);
                          message.success('copied');
                        }}
                      >
                        Copy
                      </Button>
                      <Typography.Text style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 11, color: uiTokens.inkSubtle }}>
                        jti={state.issued.jti}
                      </Typography.Text>
                    </Space>
                  </>
                )}
                <Alert
                  type="info"
                  showIcon
                  style={{ marginTop: 12, background: uiTokens.surface2, borderColor: uiTokens.hairline, textAlign: 'left' }}
                  message="Next steps"
                  description={
                    <ul style={{ paddingLeft: 20, margin: 0 }}>
                      {typeMeta.nextSteps(cli, org, { agentId: agent_id, caps: effectiveCaps(state.caps, state.govRole), ttlSec: state.ttl_sec })
                        .map((s, i) => <li key={i} style={{ marginTop: 4 }}>{s}</li>)}
                    </ul>
                  }
                />
              </Space>
            }
            extra={<Button type="primary" onClick={close}>Done</Button>}
          />
        ) : (
          <div>
            <Alert
              type="warning"
              showIcon
              message="Preview only — nothing has been created yet"
              description={
                <span>
                  This is what <b>will happen</b> when you click <b>Confirm &amp; onboard</b>.
                  Until then the grant, organization membership, token, and audit_log entries do not exist.
                </span>
              }
              style={{ marginBottom: 16, background: uiTokens.surface2, borderColor: uiTokens.hairlineStrong }}
            />
            <Descriptions
              column={1}
              size="small"
              bordered
              title={<span style={{ color: uiTokens.inkSubtle, fontSize: 13 }}>Will be created on Confirm:</span>}
              styles={{ label: { width: 200, background: uiTokens.surface2 } }}
              items={[
                {
                  key: 'type',
                  label: 'Type',
                  children: <Space><span style={{ color: uiTokens.primary }}>{typeMeta.icon}</span>{typeMeta.label}</Space>,
                },
                {
                  key: 'grant',
                  label: 'Grant (will be created)',
                  children: (
                    <span>
                      <code style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace" }}>{org ?? 'this organization'}</code>
                      {' → '}
                      <code style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", color: uiTokens.primary }}>{agent_id}</code>
                    </span>
                  ),
                },
                ...(state.issueToken && org ? [{
                  key: 'org',
                  label: 'Organization (will join)',
                  children: (
                    <Space direction="vertical" size={2}>
                      <code style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace" }}>{org}</code>
                      <Typography.Text style={{ fontSize: 11, color: uiTokens.inkSubtle }}>
                        Your token is scoped to this organization, so the agent joins it and the token is issued inside it.
                      </Typography.Text>
                    </Space>
                  ),
                }] : []),
                {
                  key: 'token',
                  label: state.issueToken ? 'Token (will be issued)' : 'Token',
                  children: state.issueToken
                    ? (
                      <Space direction="vertical" size={2} style={{ width: '100%' }}>
                        <Space wrap>
                          <Tag>caps: {effectiveCaps(state.caps, state.govRole).join(', ')}</Tag>
                          <Tag>ttl: {state.ttl_sec}s ({Math.round(state.ttl_sec / 3600)}h)</Tag>
                          {org && <Tag>org: {org}</Tag>}
                        </Space>
                        <Typography.Text style={{ fontSize: 11, color: uiTokens.inkSubtle }}>
                          The actual JWT string will appear in the next step after Confirm.
                        </Typography.Text>
                      </Space>
                    )
                    : <Typography.Text type="secondary">skipped (no token will be issued — you can do it later via the Tokens page)</Typography.Text>,
                },
              ]}
            />
            {unheld.length > 0 && (
              <Alert
                type="error"
                showIcon
                style={{ marginTop: 16 }}
                message={`The server will refuse this: only a holder can give ${unheld.join(' and ')}`}
                description="Your token does not carry them. Ask a holder (the first admin has them) to onboard this member, or go back and pick another role."
              />
            )}
            <div style={{ textAlign: 'right', marginTop: 16 }}>
              <Space>
                <Button onClick={() => setStep(2)} disabled={confirming}>Back</Button>
                <Button type="primary" onClick={onConfirm} loading={confirming} disabled={unheld.length > 0}>
                  Confirm &amp; onboard
                </Button>
              </Space>
            </div>
          </div>
        )
      )}
    </Modal>
  );
}
