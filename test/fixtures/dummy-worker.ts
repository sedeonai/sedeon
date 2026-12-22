// Dummy worker without an LLM — it only pings liveness and sleeps (a smoke fixture the supervisor starts as a child process).
export {};   // keep it a module — so the top-level await passes the type check
const API = process.env['SEDEON_API_URL'] ?? 'http://localhost:8787';
const TOKEN = process.env['SEDEON_AGENT_TOKEN'];
const H = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
console.error(`dummy-worker → ${API}`);
for (;;) {
  try { await fetch(`${API}/api/agents/liveness`, { method: 'POST', headers: H, body: '{}' }); } catch { /* best-effort */ }
  await new Promise((r) => setTimeout(r, 2000));
}
