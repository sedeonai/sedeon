// The webhook must attach to the same belief as polling for the merge policy to fire — IGNORE_DUPLICATE needs an observation_id, IGNORE_STALE needs observed_at to be issue.updated_at.
import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { createHmac } from 'node:crypto';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { verifyGithubSignature, observationFromIssueEvent, handleGithubWebhook } from '../src/github-webhook.ts';
import { reviseRealityBelief, currentRealityBelief, type RealityObservation } from '../src/reality-belief.ts';

afterAll(async () => { await closeTestDb(); });

const SECRET = 'whsec_test';
const sign = (body: string) => 'sha256=' + createHmac('sha256', SECRET).update(body).digest('hex');

const issuePayload = (opts: { state: string; updated_at: string; number?: number }) => ({
  action: opts.state === 'closed' ? 'closed' : 'opened',
  repository: { full_name: 'owner/gwork' },
  issue: { number: opts.number ?? 4, state: opts.state, updated_at: opts.updated_at },
});

describe('GitHub webhook — signature verification', () => {
  test('only a correct HMAC passes (a one-byte change in the body fails)', () => {
    const body = JSON.stringify(issuePayload({ state: 'open', updated_at: '2026-07-27T00:00:00Z' }));
    expect(verifyGithubSignature(body, sign(body), SECRET)).toBe(true);
    expect(verifyGithubSignature(body + ' ', sign(body), SECRET)).toBe(false);
    expect(verifyGithubSignature(body, sign(body), 'other_secret')).toBe(false);
  });

  test('missing signature, malformed signature and missing secret are all rejected (no throw even when lengths differ)', () => {
    const body = '{}';
    expect(verifyGithubSignature(body, null, SECRET)).toBe(false);
    expect(verifyGithubSignature(body, 'sha1=deadbeef', SECRET)).toBe(false);
    expect(verifyGithubSignature(body, 'sha256=short', SECRET)).toBe(false);
    expect(verifyGithubSignature(body, sign(body), '')).toBe(false);
  });
});

describe('GitHub webhook — Observation assembly', () => {
  test('entity_ref has the same format as polling (realityEntityRef) — otherwise multi-source does not work', () => {
    const obs = observationFromIssueEvent('issues', issuePayload({ state: 'open', updated_at: '2026-07-27T00:00:00Z' }), 'd-1');
    expect(obs?.entity_ref).toBe('github:owner/gwork#4');
    expect(obs?.field).toBe('state');
    expect(obs?.source).toBe('webhook:github');
  });

  test('observation_id = delivery id, observed_at = issue.updated_at (not the receipt time)', () => {
    const obs = observationFromIssueEvent('issues', issuePayload({ state: 'closed', updated_at: '2026-07-27T01:23:45Z' }), 'delivery-abc');
    expect(obs?.observation_id).toBe('delivery-abc');
    expect(obs?.observed_at).toBe(Date.parse('2026-07-27T01:23:45Z'));
    // Had the receipt time been used, a redelivery would always count as "newest" and IGNORE_STALE would never fire.
    expect(obs!.observed_at).toBeLessThan(Date.now());
  });

  test('events other than issues, and payloads with missing fields, do not reach a belief', () => {
    expect(observationFromIssueEvent('push', issuePayload({ state: 'open', updated_at: '2026-07-27T00:00:00Z' }), 'd')).toBeNull();
    expect(observationFromIssueEvent('issues', { repository: {}, issue: {} }, 'd')).toBeNull();
    expect(observationFromIssueEvent('issues', null, 'd')).toBeNull();
  });

  test('an issue event without a readable updated_at is not an observation — the receive time would look newest', async () => {
    const noTime = { repository: { full_name: 'acme/app' }, issue: { number: 4, state: 'open' } };
    expect(observationFromIssueEvent('issues', noTime, 'd')).toBeNull();
    expect(observationFromIssueEvent('issues', issuePayload({ state: 'open', updated_at: 'yesterday' }), 'd')).toBeNull();
    const sql = await openTestDb();
    expect(await handleGithubWebhook(sql, { event: 'issues', delivery: 'd9', payload: noTime, org_id: 'org:ghwh-d9' })).toEqual({ ok: true, reason: 'bad_payload' });
  });
});

describe('GitHub webhook — belief-layer integration (multi-source)', () => {
  const ORG = 'org:ghwh';
  beforeEach(async () => { await openTestDb(); });

  test('a webhook observation revises the belief (even without an action — the holder is the organization)', async () => {
    const sql = await openTestDb();
    const r = await handleGithubWebhook(sql, {
      event: 'issues', delivery: 'd-1', org_id: ORG, ts: 10_000,
      payload: issuePayload({ state: 'open', updated_at: '2026-07-27T00:00:00Z' }),
    });
    expect(r).toMatchObject({ ok: true, reason: 'revised', decision: 'ACCEPT', entity_ref: 'github:owner/gwork#4' });
    expect((await currentRealityBelief(sql, ORG, 'github:owner/gwork#4'))?.observed).toBe('open');
  });

  test('redelivery of the same delivery → IGNORE_DUPLICATE (absorbs at-least-once delivery); a path polling alone never reaches', async () => {
    const sql = await openTestDb();
    const p = issuePayload({ state: 'open', updated_at: '2026-07-27T00:00:00Z' });
    const first = await handleGithubWebhook(sql, { event: 'issues', delivery: 'dup-1', org_id: ORG, payload: p, ts: 10_000 });
    const again = await handleGithubWebhook(sql, { event: 'issues', delivery: 'dup-1', org_id: ORG, payload: p, ts: 20_000 });
    expect(first.decision).toBe('ACCEPT');
    expect(again.decision).toBe('IGNORE_DUPLICATE');

    const rows = await sql<Array<{ decision: string }>>`
      SELECT meta_json->>'decision' AS decision FROM audit_log
       WHERE org_id = ${ORG} AND op = 'BELIEF_REVISION' AND meta_json->>'decision' = 'IGNORE_DUPLICATE'`;
    expect(rows.length).toBe(1);
  });

  test('a late-arriving webhook → IGNORE_STALE (does not roll the current model back)', async () => {
    const sql = await openTestDb();
    await handleGithubWebhook(sql, {
      event: 'issues', delivery: 'd-late-2', org_id: ORG, ts: 20_000,
      payload: issuePayload({ state: 'closed', updated_at: '2026-07-27T02:00:00Z' }),
    });
    const late = await handleGithubWebhook(sql, {
      event: 'issues', delivery: 'd-late-1', org_id: ORG, ts: 30_000,                   // received later, but
      payload: issuePayload({ state: 'open', updated_at: '2026-07-27T01:00:00Z' }),     // the real-world time is in the past
    });
    expect(late.decision).toBe('IGNORE_STALE');
    expect((await currentRealityBelief(sql, ORG, 'github:owner/gwork#4'))?.observed).toBe('closed');
  });

  test('polling and the webhook attach to the *same* belief = multi-source holds', async () => {
    const sql = await openTestDb();
    const ref = 'github:owner/gwork#4';
    const polled: RealityObservation = {
      entity_ref: ref, field: 'state', value: 'open',
      observed_at: Date.parse('2026-07-27T00:00:00Z'), source: 'action:github', confidence: 0.9,
    };
    await reviseRealityBelief(sql, ORG, polled, { ts: 10_000 });
    const wh = await handleGithubWebhook(sql, {
      event: 'issues', delivery: 'd-9', org_id: ORG, ts: 20_000,
      payload: issuePayload({ state: 'closed', updated_at: '2026-07-27T03:00:00Z' }),
    });
    expect(wh.decision).toBe('ACCEPT');

    // There must be one belief chain — if the anchor splits, there are two beliefs, not multi-source (merge policy is powerless).
    const anchors = await sql<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM memories
       WHERE org_id = ${ORG} AND kind = 'fact' AND meta_json->'reality'->>'entity_ref' = ${ref}`;
    expect(anchors[0]!.n).toBe(1);
    expect((await currentRealityBelief(sql, ORG, ref))?.observed).toBe('closed');

    const stalePoll = await reviseRealityBelief(sql, ORG, { ...polled, observed_at: Date.parse('2026-07-27T02:00:00Z') }, { ts: 30_000 });
    expect(stalePoll.decision).toBe('IGNORE_STALE');
    expect((await currentRealityBelief(sql, ORG, ref))?.observed).toBe('closed');
  });

  test('with no org configured no belief is created — the event is still handled as received', async () => {
    const sql = await openTestDb();
    const r = await handleGithubWebhook(sql, {
      event: 'issues', delivery: 'd-10', org_id: null,
      payload: issuePayload({ state: 'open', updated_at: '2026-07-27T00:00:00Z' }),
    });
    expect(r).toMatchObject({ ok: true, reason: 'no_org' });
    const n = await sql<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM memories WHERE kind = 'belief' AND belief_kind = 'REALITY_STATE'`;
    expect(n[0]!.n).toBe(0);
  });
});
