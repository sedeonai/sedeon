// Reference external probe responder — the minimal form of an external exploration agent that drains the probe queue.
// Run: set SEDEON_AGENT_TOKEN (capability probe:respond) and run `bun examples/probe-responder.ts`. PROBE_DOMAINS (comma-separated) can name its specialties.
// The one place to fill in is research() — replace it with a call to your own LLM/web-search agent.

const API = process.env['SEDEON_API_URL'] ?? 'http://localhost:8787';
const TOKEN = process.env['SEDEON_AGENT_TOKEN'];
const DOMAINS = (process.env['PROBE_DOMAINS'] ?? '').split(',').map(s => s.trim()).filter(Boolean);
const POLL_MS = Number(process.env['PROBE_POLL_MS'] ?? 5000);

if (!TOKEN) { console.error('SEDEON_AGENT_TOKEN required (probe:respond cap)'); process.exit(1); }

const H = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

interface ProbeReq { id: string; ref: string; kind: string; label: string | null; domain: string | null; context: string | null }
interface Obs { content: string; source_ref?: string; observation_type?: 'external_claim' | 'rumor' }

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, { method, headers: H, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  if (res.status === 403) { console.error('403 — token lacks probe:respond cap'); process.exit(1); }
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

// Replace research() with a call to your own LLM/web-search agent. observation_type is only external_claim (default) or rumor — the server confines it anyway.
async function research(req: ProbeReq): Promise<Obs[]> {
  console.log(`  [research] "${req.label}" — ${req.context ?? '(no context)'}`);
  // e.g. const hits = await myLlmWithWebSearch(req.context ?? req.label);
  //     return hits.map(h => ({ content: h.summary, source_ref: h.url }));
  return [
    { content: `[STUB] replace research() — findings for "${req.label}"`, source_ref: 'https://example.invalid', observation_type: 'external_claim' },
  ];
}

const dq = DOMAINS.length ? `?domains=${encodeURIComponent(DOMAINS.join(','))}` : '';
const claimBody = DOMAINS.length ? { domains: DOMAINS } : undefined;

// Pick the oldest (rows[0]) — an LLM agent could read the context and choose better.
async function tick(): Promise<boolean> {
  const { rows } = await api<{ rows: ProbeReq[] }>('GET', `/api/probes/claimable${dq}`);
  const pick = rows[0];
  if (!pick) return false;

  const { claimed } = await api<{ claimed: ProbeReq | null }>('POST', `/api/probes/${encodeURIComponent(pick.id)}/claim`, claimBody ?? {});
  if (!claimed) return true;
  console.log(`claimed ${claimed.id} — "${claimed.label}" [${claimed.domain ?? 'no-domain'}]`);

  const observations = await research(claimed);
  const r = await api<{ ok: boolean; recorded: number }>('POST', `/api/probes/${encodeURIComponent(claimed.id)}/submit`, { observations });
  console.log(`  submitted ${r.recorded} observation(s) → ${claimed.id} done`);
  return true;
}

console.log(`probe-responder → ${API}${DOMAINS.length ? ` (domains=${DOMAINS.join(',')})` : ' (generalist)'}`);
for (;;) {
  try {
    const did = await tick();
    if (!did) await new Promise(r => setTimeout(r, POLL_MS));
  } catch (e) {
    console.error('tick error:', (e as Error).message);
    await new Promise(r => setTimeout(r, POLL_MS));
  }
}
