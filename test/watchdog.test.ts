import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now, setClock } from '../src/db.ts';
import { makeWatchdogScanHandler } from '../src/handlers.ts';
import { scanForFailures, scanForMeetingDeadlocks, scanStrandedApprovals, DEFAULT_FAILED_WINDOW_MS, DEFAULT_STUCK_MS } from '../src/watchdog.ts';
import { queryAudit } from '../src/perms.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:wd';

async function seedJob(sql: Awaited<ReturnType<typeof openTestDb>>, j: {
  id: string; org_id?: string; state: string; started_at?: number | null;
  finished_at?: number | null; error?: string | null; kind?: string;
}) {
  await sql`
    INSERT INTO jobs (id, kind, payload, state, triggered_by, created_at, started_at, finished_at, error)
    VALUES (${j.id}, ${j.kind ?? 'refresh_metrics'},
            ${sql.json(j.org_id ? { org_id: j.org_id } : {})},
            ${j.state}, 'cron', ${now()},
            ${j.started_at ?? null}, ${j.finished_at ?? null}, ${j.error ?? null})
  `;
}

describe('Watchdog (visibility only)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('a recent failed job is surfaced through audit(WATCHDOG_ALERT), error included', async () => {
    const sql = await openTestDb();
    await seedJob(sql, { id: 'j-fail', org_id: ORG, state: 'failed', finished_at: now(), error: 'boom' });
    await makeWatchdogScanHandler()(sql, { org_id: ORG });

    const alerts = (await queryAudit(sql, { op: 'WATCHDOG_ALERT' })).filter(a => a.target_id === ORG);
    expect(alerts.length).toBe(1);
    expect(alerts[0]!.actor).toBe('system:watchdog');
    const meta = alerts[0]!.meta_json as { failed: Array<{ id: string; error: string }>; stuck: unknown[] };
    expect(meta.failed.length).toBe(1);
    expect(meta.failed[0]!.id).toBe('j-fail');
    expect(meta.failed[0]!.error).toBe('boom');
  });

  test('stays silent when nothing failed or is stuck — writes no audit', async () => {
    const sql = await openTestDb();
    await seedJob(sql, { id: 'j-done', org_id: ORG, state: 'done', finished_at: now() });
    await makeWatchdogScanHandler()(sql, { org_id: ORG });

    const alerts = (await queryAudit(sql, { op: 'WATCHDOG_ALERT' })).filter(a => a.target_id === ORG);
    expect(alerts.length).toBe(0);
  });

  test('a job that has been running too long is detected as stuck', async () => {
    const sql = await openTestDb();
    await seedJob(sql, { id: 'j-stuck', org_id: ORG, state: 'running', started_at: now() - DEFAULT_STUCK_MS - 60_000 });
    await makeWatchdogScanHandler()(sql, { org_id: ORG });

    const alerts = (await queryAudit(sql, { op: 'WATCHDOG_ALERT' })).filter(a => a.target_id === ORG);
    expect(alerts.length).toBe(1);
    const meta = alerts[0]!.meta_json as { stuck: Array<{ id: string }> };
    expect(meta.stuck.map(s => s.id)).toContain('j-stuck');
  });

  test('old failed jobs outside the window are ignored (noise reduction)', async () => {
    const sql = await openTestDb();
    await seedJob(sql, { id: 'j-old', org_id: ORG, state: 'failed', finished_at: now() - DEFAULT_FAILED_WINDOW_MS - 60_000, error: 'stale' });
    const f = await scanForFailures(sql, ORG);
    expect(f.failed.length).toBe(0);

    await makeWatchdogScanHandler()(sql, { org_id: ORG });
    const alerts = (await queryAudit(sql, { op: 'WATCHDOG_ALERT' })).filter(a => a.target_id === ORG);
    expect(alerts.length).toBe(0);
  });

  test('failed jobs of another org are not seen (org isolation)', async () => {
    const sql = await openTestDb();
    await seedJob(sql, { id: 'j-other', org_id: 'org:other', state: 'failed', finished_at: now(), error: 'not mine' });
    const f = await scanForFailures(sql, ORG);
    expect(f.failed.length).toBe(0);
  });

  test('a malformed payload throws', async () => {
    const sql = await openTestDb();
    await expect(makeWatchdogScanHandler()(sql, {})).rejects.toThrow(/watchdog_scan payload invalid/);
  });

  async function seedMeeting(sql: Awaited<ReturnType<typeof openTestDb>>, id: string, state: string, deadline: number | null) {
    await sql`INSERT INTO meetings (id, org_id, topic, kind, convener, chair, state, deadline, turn_count, created_at)
              VALUES (${id}, ${ORG}, ${'topic ' + id}, 'decision', 'agent:c', 'agent:c', ${state}, ${deadline}, 0, ${now()})`;
  }

  test('a meeting still OPEN past its deadline → MEETING_DEADLOCK audit (surfaces Layer2 neglect)', async () => {
    const sql = await openTestDb();
    await seedMeeting(sql, 'mtg-stuck', 'in_session', now() - 60_000);
    await seedMeeting(sql, 'mtg-fresh', 'in_session', now() + 600_000);
    await seedMeeting(sql, 'mtg-done', 'adjourned', now() - 60_000);

    const found = await scanForMeetingDeadlocks(sql, ORG);
    expect(found.map(m => m.id)).toEqual(['mtg-stuck']);

    await makeWatchdogScanHandler()(sql, { org_id: ORG });
    const alerts = await queryAudit(sql, { op: 'MEETING_DEADLOCK', target_id: 'mtg-stuck' });
    expect(alerts.length).toBe(1);
  });

  test('a deadlock is surfaced only once (no duplicate audit — does not flood on every tick)', async () => {
    const sql = await openTestDb();
    await seedMeeting(sql, 'mtg-stuck', 'in_session', now() - 60_000);
    await makeWatchdogScanHandler()(sql, { org_id: ORG });
    await makeWatchdogScanHandler()(sql, { org_id: ORG });
    const alerts = await queryAudit(sql, { op: 'MEETING_DEADLOCK', target_id: 'mtg-stuck' });
    expect(alerts.length).toBe(1);
  });

  async function seedStranded(
    sql: Awaited<ReturnType<typeof openTestDb>>,
    o: { intent: string; resId: string; status?: string; consumer?: string; aiState?: string; firstSeen?: number },
  ) {
    const fs = o.firstSeen ?? now();
    await sql`INSERT INTO attention_items (id, org_id, type, ref_kind, ref_id, score, state, consumer, first_seen, last_seen, created_at, updated_at)
              VALUES (${'ai-' + o.resId}, ${ORG}, 'REALITY_TXN', 'intent', ${o.intent}, 0.9,
                      ${o.aiState ?? 'consumed'}, ${o.consumer ?? 'processing'}, ${fs}, ${fs}, ${fs}, ${fs})`;
    await sql`INSERT INTO resolution_decisions (id, org_id, meeting_id, intent_id, target_action_id, resolution, status, decided_by, created_at)
              VALUES (${o.resId}, ${ORG}, NULL, ${o.intent}, NULL, 'reconcile', ${o.status ?? 'pending'}, 'agent:alice', ${fs})`;
  }

  test('an incident stranded on pending approval (processing & consumed + pending reconcile) → RESOLUTION_STRANDED', async () => {
    const sql = await openTestDb();
    await seedStranded(sql, { intent: 'intent:s1', resId: 'rd-s1', firstSeen: now() - 5_000 });
    const found = await scanStrandedApprovals(sql, ORG);
    expect(found.length).toBe(1);
    expect(found[0]!.intent_id).toBe('intent:s1');
    expect(found[0]!.age_ms).toBeGreaterThanOrEqual(5_000);

    await makeWatchdogScanHandler()(sql, { org_id: ORG });
    const alerts = await queryAudit(sql, { op: 'RESOLUTION_STRANDED', target_id: 'rd-s1' });
    expect(alerts.length).toBe(1);
    expect((alerts[0]!.meta_json as { intent_id: string }).intent_id).toBe('intent:s1');
  });

  test('a stranded resolution is surfaced only once (no duplicates — visibility once; escalation is a separate step)', async () => {
    const sql = await openTestDb();
    await seedStranded(sql, { intent: 'intent:s2', resId: 'rd-s2' });
    await makeWatchdogScanHandler()(sql, { org_id: ORG });
    await makeWatchdogScanHandler()(sql, { org_id: ORG });
    const alerts = await queryAudit(sql, { op: 'RESOLUTION_STRANDED', target_id: 'rd-s2' });
    expect(alerts.length).toBe(1);
  });

  test('an executed resolution / open incident is not stranded (false-green narrowed exactly)', async () => {
    const sql = await openTestDb();
    await seedStranded(sql, { intent: 'intent:done', resId: 'rd-done', status: 'executed' });
    await seedStranded(sql, { intent: 'intent:open', resId: 'rd-open', aiState: 'open', consumer: 'meeting' });
    const found = await scanStrandedApprovals(sql, ORG);
    expect(found.length).toBe(0);
  });

  test('as a stranded resolution ages, it is re-surfaced at a higher escalation level (no flooding, no forced approval)', async () => {
    process.env['SEDEON_APPROVAL_ESCALATION_MS'] = '1000';
    const base = 1_900_000_000_000;
    let simNow = base;
    setClock({ now: () => simNow });
    try {
      const sql = await openTestDb();
      await seedStranded(sql, { intent: 'intent:esc', resId: 'rd-esc', firstSeen: base });

      simNow = base + 1_500;
      await makeWatchdogScanHandler()(sql, { org_id: ORG });
      simNow = base + 1_700;
      await makeWatchdogScanHandler()(sql, { org_id: ORG });
      simNow = base + 2_500;
      await makeWatchdogScanHandler()(sql, { org_id: ORG });

      const alerts = await queryAudit(sql, { op: 'RESOLUTION_STRANDED', target_id: 'rd-esc' });
      const levels = alerts.map(a => Number((a.meta_json as { level: number }).level)).sort();
      expect(levels).toEqual([1, 2]);
    } finally {
      setClock(null);
      delete process.env['SEDEON_APPROVAL_ESCALATION_MS'];
    }
  });
});
