// Register research-bot — puts identity plus behavior (execution_profile) in the agent registry. Issuing the token and starting the worker are separate.
// Run: bun examples/register-research-bot.ts [org_id]   (no org = global)
// The token carries exploration:respond + memory:read. Then run `bun examples/exploration-worker.ts` with that token.

import { openDb } from '../src/db.ts';
import { registerAgent, getAgent } from '../src/principals.ts';

const org_id = process.argv[2];

// No key in the DB. Without key_ref the supervisor gives the worker the operator's key for its provider (OPENROUTER_API_KEY) — only in the
// operator's organizations. An agent's own key: key_ref = a vault reference in its drawer (infisical:<env>/agents/agent-research-bot/<NAME>);
// only with that may the profile add base_url (a local hermes/ollama).
const execution_profile = {
  persona: 'research-v3',
  harness: 'exploration-worker',
  provider: 'openrouter',          // web grounding works only with openrouter
  model: 'openai/gpt-4o-mini',
  tools: ['web_search'],
  tone: 'skeptical, evidence-first',
};

const sql = openDb();
await registerAgent(sql, {
  agent_id: 'agent:research-bot',
  kind: 'service',
  display_name: 'Research Bot',
  owner: 'org',
  purpose: 'standing baseline explorer — claims ε-floor exploration obligations, web-grounded research',
  execution_profile,
  ...(org_id ? { org_id } : {}),
  created_by: 'system:seed',
});

const row = await getAgent(sql, 'agent:research-bot');
console.log('registered:', JSON.stringify({ agent_id: row?.agent_id, kind: row?.kind, org_id: row?.org_id, execution_profile: row?.execution_profile }, null, 2));
console.log('\nnext: issue token(exploration:respond,memory:read) + run examples/exploration-worker.ts — see header runbook.');
await sql.end();
