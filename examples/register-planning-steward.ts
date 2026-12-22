// Register the Planning Steward — puts identity plus behavior (execution_profile) in the agent registry. Issuing the token and starting the worker are separate.
// Run: bun examples/register-planning-steward.ts [org_id]   (no org = global)
// The token carries only planning:review + memory:read — not okr:write (never-endorse is guaranteed by the capability).

import { openDb } from '../src/db.ts';
import { registerAgent, getAgent } from '../src/principals.ts';

const org_id = process.argv[2];

// If system_prompt (the L2 Curator View) is omitted, the worker default is used.
const execution_profile = {
  harness: 'planning-steward',
  caps: ['planning:review', 'memory:read'],
  provider: 'openrouter',
  model: 'openai/gpt-4o-mini',
  // No key_ref: the operator's OPENROUTER_API_KEY, in the operator's organizations only — or a vault reference in the agent's own drawer.
  // L2 Curator View (optional) — this org's Planning Style. Omitted, the worker default applies. Example (regulated-industry view):
  // system_prompt: 'You are the Planning Steward for a regulated organization. Prioritize measurable, auditable outcomes; flag any objective that cannot be independently verified. Be strict about goodhart and missing_kr.',
};

const sql = openDb();
await registerAgent(sql, {
  agent_id: 'agent:planning-steward',
  kind: 'service',
  display_name: 'Planning Steward',
  owner: 'org',
  purpose: 'standing Planning Curator — advisory review of Objective/KR proposals (non-binding; never endorses)',
  execution_profile,
  ...(org_id ? { org_id } : {}),
  created_by: 'system:seed',
});

const row = await getAgent(sql, 'agent:planning-steward');
console.log('registered:', JSON.stringify({ agent_id: row?.agent_id, kind: row?.kind, org_id: row?.org_id, execution_profile: row?.execution_profile }, null, 2));
console.log('\nnext: issue token(planning:review,memory:read — NOT okr:write) + run examples/planning-steward.ts — see header runbook.');
await sql.end();
