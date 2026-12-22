import type { DB } from './db.ts';
import { compress, writeBriefingEpisode } from './memory.ts';
import { consolidateObservations } from './observe.ts';
import { recordCandidateDimensions } from './cluster.ts';
import { runRealityScout } from './scout.ts';
import { allocateExploration, enqueueExplorationPlan } from './allocator.ts';
import { recordCoverageGaps, markGapServiced } from './boundary.ts';
import { registerHandler, enqueueJob } from './jobs.ts';
import { sendMessage, ackMessage, getMessage, reversibilityInputFor, proposalEscalated, noticeOrg } from './messages.ts';
import type { ReversibilityClassifier } from './messages.ts';
import { countedWindow, windowNote } from './list-window.ts';
import { audit, queryAudit } from './perms.ts';
import { now } from './db.ts';
import type {
  ConsolidateSessionPayload,
  ConsolidateObservationsPayload,
  ProcessProposalPayload,
  GenerateBriefingPayload,
  MeetingDeadlinePayload,
  GenerateMinutesPayload,
  SuggestMeetingsPayload,
  RefreshMetricsPayload,
  EmbedPlanningCasePayload,
  BuildOrgProjectionPayload,
  OrgHeartbeatPayload,
  WatchdogScanPayload,
  AttentionScanPayload,
  AttentionTriagePayload,
  MessageRow,
  SpeechAct,
} from './types.ts';
import type { Compressor } from './compressor.ts';
import { getMeeting, getTurns, listParticipants, scanForMeetingSuggestions, meetingHiddenFrom } from './meetings.ts';
import { refreshOrgMetrics } from './okr.ts';
import { scanForFailures, scanForMeetingDeadlocks, scanStrandedApprovals, escalationLevel, slaViolated } from './watchdog.ts';
import { scanAttention, triageAttention, loadEscalationPolicy, loadApprovalPolicy } from './attention.ts';
import { createActionItem } from './actions.ts';
import { verifyTransaction } from './transactions.ts';
import { executeResolutions } from './resolutions.ts';

export function makeConsolidateSessionHandler(opts: { compressor?: Compressor } = {}) {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = payload as ConsolidateSessionPayload;
    if (typeof p?.user_id !== 'string' || typeof p?.agent_id !== 'string' ||
        typeof p?.session_id !== 'string') {
      throw new Error(
        `consolidate_session payload invalid: ${JSON.stringify(payload)}`,
      );
    }
    if (p.llm && !opts.compressor) {
      throw new Error(
        `consolidate_session payload.llm=true but no compressor registered`,
      );
    }
    await compress(sql, {
      user_id: p.user_id,
      agent_id: p.agent_id,
      session_id: p.session_id,
      llm: p.llm,
      compressor: p.llm ? opts.compressor : undefined,
    });
  };
}

export function makeConsolidateObservationsHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = payload as ConsolidateObservationsPayload;
    if (typeof p?.user_id !== 'string' || typeof p?.agent_id !== 'string' || typeof p?.parent_id !== 'string') {
      throw new Error(`consolidate_observations payload invalid: ${JSON.stringify(payload)}`);
    }
    await consolidateObservations(sql, {
      user_id: p.user_id,
      ...(p.org_id ? { org_id: p.org_id } : {}),
      agent_id: p.agent_id,
      parent_id: p.parent_id,
    });
  };
}

export function makeClusterSweepHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = (payload ?? {}) as { org_id?: string; threshold?: number; min_cluster_size?: number; limit?: number };
    const clusterOpts = {
      ...(p.org_id ? { org_id: p.org_id } : {}),
      ...(typeof p.threshold === 'number' ? { threshold: p.threshold } : {}),
      ...(typeof p.min_cluster_size === 'number' ? { min_cluster_size: p.min_cluster_size } : {}),
      ...(typeof p.limit === 'number' ? { limit: p.limit } : {}),
    };
    await recordCandidateDimensions(sql, clusterOpts);
    await runRealityScout(sql, clusterOpts);
  };
}

export function makeAllocateExplorationHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = (payload ?? {}) as { org_id?: string; budget?: number };
    const opts = {
      ...(p.org_id ? { org_id: p.org_id } : {}),
      ...(typeof p.budget === 'number' ? { budget: p.budget } : {}),
    };
    await recordCoverageGaps(sql, p.org_id ? { org_id: p.org_id } : {});
    const plan = await allocateExploration(sql, opts);
    await enqueueExplorationPlan(sql, plan, p.org_id ? { org_id: p.org_id } : {});
    if (p.org_id) {
      const { surfaceExplorationDebt } = await import('./exploration.ts');
      await surfaceExplorationDebt(sql, p.org_id);
      const { surfaceRuntimeDebt } = await import('./execution-backend.ts');
      await surfaceRuntimeDebt(sql, p.org_id);
    }
  };
}

export function makeExplorationTaskHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = (payload ?? {}) as { org_id?: string; ref?: string; kind?: string; mode?: string };
    if (p.mode === 'recluster' || p.mode === 'boundary_rescan') {
      await recordCandidateDimensions(sql, { ...(p.org_id ? { org_id: p.org_id } : {}) });
      // Only deterministic mode finishes here — the other modes stay pending until a worker does them and pile up as Debt.
      if (p.ref) {
        const { completeDeterministic } = await import('./exploration.ts');
        await completeDeterministic(sql, { ...(p.org_id ? { org_id: p.org_id } : {}), ref: p.ref, mode: p.mode });
      }
    }
    if (p.ref && p.kind) {
      await markGapServiced(sql, {
        ...(p.org_id ? { org_id: p.org_id } : {}),
        kind: p.kind === 'canon_parent' ? 'canon_parent' : 'dimension', ref: p.ref,
      });
    }
  };
}

/** If reversibility is unknown (not stated · automatic judgement off · judgement failed), treat it as irreversible and escalate to a human — the default action runs only when reversible. */
export function makeProcessProposalHandler(opts: {
  escalate_target: string;
  classifier?: ReversibilityClassifier;
}) {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = payload as ProcessProposalPayload;
    if (typeof p?.message_id !== 'string') {
      throw new Error(`process_proposal payload invalid: ${JSON.stringify(payload)}`);
    }
    const row = await getMessage(sql, { id: p.message_id });
    if (!row) return;
    if (row.acked_at != null) return;
    if (row.speech_act !== 'PROPOSE') {
      throw new Error(`process_proposal: target ${p.message_id} is not PROPOSE (got ${row.speech_act})`);
    }

    let reversible: boolean;
    if (typeof p.reversible === 'boolean') {
      reversible = p.reversible;
    } else if (process.env['SEDEON_AUTO_REVERSIBLE'] === 'on' && opts.classifier) {
      try {
        const text = reversibilityInputFor({ subject: row.subject, payload: row.payload });
        reversible = await opts.classifier(text);
      } catch {
        reversible = false;
      }
    } else {
      reversible = false;
    }

    const dueAt = row.default_action_at != null ? new Date(Number(row.default_action_at)).toISOString() : '(unknown)';
    if (reversible) {
      await ackMessage(sql, { message_id: p.message_id, actor: 'system' });
      // Acking removes it from the recipient's inbox, so notify the recipient and the sender separately.
      // A notification failure is not thrown — it is already acked, so a retry would not get this far.
      try {
        const [o] = await sql<Array<{ org_id: string | null }>>`SELECT org_id FROM messages WHERE id = ${row.id}`;
        const ccSender = row.from_agent !== row.to_agent && !row.from_agent.startsWith('system');
        await sendMessage(sql, {
          from_agent: 'system',
          to_agent: row.to_agent,
          ...(ccSender ? { cc_agents: [row.from_agent] } : {}),
          speech_act: 'INFORM',
          subject: `Default action taken: ${row.subject ?? `proposal ${row.id}`}`,
          payload: {
            body: `Proposal ${row.id} from ${row.from_agent} to ${row.to_agent} reached its default action time (${dueAt}) without a reply. `
              + `It was judged reversible, so it was accepted by default and marked handled — it no longer appears in ${row.to_agent}'s inbox. `
              + `Read it with messages.get ${row.id}.`,
            proposal_default_action: { message_id: row.id, default_action_at: row.default_action_at != null ? Number(row.default_action_at) : null },
          },
          reply_to: row.id,
          scope: row.scope,
          ...(o?.org_id ? { org_id: o.org_id } : {}),
        });
      } catch (e) {
        console.error(`[process_proposal] default action taken on ${row.id}, but the notice failed:`, (e as Error).message);
      }
    } else {
      // The original stays unacknowledged and is picked up again — if already escalated, the same ESCALATE is not sent again.
      const [already] = await sql<Array<{ id: string }>>`SELECT id FROM messages WHERE id = ${row.id} AND ${proposalEscalated(sql)}`;
      if (already) return;
      const [o] = await sql<Array<{ org_id: string | null }>>`SELECT org_id FROM messages WHERE id = ${row.id}`;
      await sendMessage(sql, {
        from_agent: 'system',
        to_agent: opts.escalate_target,
        ...(await noticeOrg(sql, o?.org_id, [opts.escalate_target])),
        speech_act: 'ESCALATE',
        subject: `escalated PROPOSE from ${row.from_agent}`,
        payload: {
          body: `Proposal ${row.id} from ${row.from_agent} to ${row.to_agent} reached its default action time (${dueAt}) without a reply. `
            + 'It was judged irreversible, so it was NOT accepted by default — it waits for a human decision. '
            + `Read it with messages.get ${row.id}.`,
          original_message_id: row.id,
          original_from: row.from_agent,
          original_to: row.to_agent,
          original_subject: row.subject,
          reason: 'irreversible_proposal_expired',
        },
        reply_to: row.id,
        scope: row.scope,
      });
    }
  };
}

const BRIEFING_ATTENTION_LIMIT = 20;
type BriefingMessageRow = MessageRow & { my_acked_at: string | number | null };

export function makeBriefingHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = payload as GenerateBriefingPayload;
    if (typeof p?.user_id !== 'string' || typeof p?.agent_id !== 'string') {
      throw new Error(`generate_briefing payload invalid: ${JSON.stringify(payload)}`);
    }
    const tNow = now();
    const since = p.since ?? tNow - 24 * 3600_000;

    // An ack is per recipient — for a row received via cc, use the viewer's own entry in message_acks (acked_at is the primary recipient's).
    const rows = await sql<BriefingMessageRow[]>`
      SELECT id, ts, from_agent, to_agent, cc_agents, speech_act, subject, payload,
             reply_to, default_action_at, acked_at, scope,
             CASE WHEN to_agent = ${p.agent_id} THEN acked_at
                  ELSE (SELECT a.acked_at FROM message_acks a WHERE a.message_id = messages.id AND a.agent_id = ${p.agent_id})
             END AS my_acked_at
      FROM messages
      WHERE (to_agent = ${p.agent_id} OR ${p.agent_id} = ANY(cc_agents))
        AND (org_id = ${p.user_id} OR org_id IS NULL)
        AND ts >= ${since}
        AND ts <= ${tNow}
      ORDER BY ts ASC, id ASC
    `;
    // Attention must be included even without messages, so read it before the 'end if neither exists' check below.
    // Here p.user_id is the tenant (org) id — the same value as attention_items.org_id.
    const attnWhere = () => sql`org_id = ${p.user_id} AND consumer IN ('briefing', 'planning', 'acceptance', 'operator', 'unassigned') AND state NOT IN ('closed', 'ignored')`;
    const attn = await sql<Array<{ type: string; ref_kind: string | null; ref_id: string; score: number; first_seen: string | number; meta_json: Record<string, unknown> }>>`
      SELECT type, ref_kind, ref_id, score, first_seen, meta_json
        FROM attention_items
       WHERE ${attnWhere()}
       ORDER BY score DESC, id ASC LIMIT ${BRIEFING_ATTENTION_LIMIT}`;
    // The header line carries the total counted with the same WHERE, not the truncated list's length — new items score low and are always on the truncated side.
    const [attnCount] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM attention_items WHERE ${attnWhere()}`;
    const attnWindow = countedWindow(attn.length, Math.max(Number(attnCount?.n ?? 0), attn.length), BRIEFING_ATTENTION_LIMIT, 'highest score first');
    if (rows.length === 0 && attn.length === 0) return;

    const allBeliefIds = new Set<string>();
    for (const r of rows) {
      const pl = r.payload as Record<string, unknown> | null;
      const ids = pl?.['belief_ids'];
      if (Array.isArray(ids)) {
        for (const x of ids) {
          if (typeof x === 'string') allBeliefIds.add(x);
        }
      }
    }
    const allowedBeliefs = new Map<string, { topic: string; holder: string | null; confidence: number | null }>();
    if (allBeliefIds.size > 0) {
      const bidArr = Array.from(allBeliefIds);
      // The recipient's grade is not known here (it is in their token), so a confidential belief is left out; a belief the recipient
      // cannot read (another member's private belief) is left out too — the briefing would otherwise carry its text to them.
      const candidates = await sql<Array<{ id: string; topic_summary: string; holder: string | null; confidence: number | null }>>`
        SELECT id, topic_summary, holder, confidence FROM memories
        WHERE id = ANY(${bidArr}) AND user_id = ${p.user_id} AND invalid_at IS NULL
          AND COALESCE(meta_json->>'confidential', '') <> 'true'
      `;
      const { beliefPermsEnabled } = await import('./visibility.ts');
      const { canReadBelief } = await import('./perms.ts');
      const mrows: Array<(typeof candidates)[number]> = [];
      for (const m of candidates) {
        if (beliefPermsEnabled() && !(await canReadBelief(sql, { belief_memory_id: m.id, viewer_agent_id: p.agent_id, viewer_user_id: p.user_id, t: tNow })).allowed) continue;
        mrows.push(m);
      }
      // Filter again with the recipient's clearance right before delivery — a belief revoked after it passed at send time does not go into the text.
      const { stripUndisclosable, receiverDisclosureLevel, redactTopicAtLevel } = await import('./disclosure.ts');
      const strip = await stripUndisclosable(sql, {
        memory_ids: mrows.map((m) => m.id), receiver_agent_ids: [p.agent_id],
        channel: 'briefing', actor: 'system:briefing', t: tNow, observe: true,
      });
      const disclosable = new Set(strip.allowed);
      const level = await receiverDisclosureLevel(sql, p.agent_id, { t: tNow });
      { const { warnReceiver } = await import('./risk.ts'); await warnReceiver(sql, { receiver_agent: p.agent_id, t: tNow }); }
      for (const m of mrows) {
        if (!disclosable.has(m.id)) continue;
        const topic = redactTopicAtLevel(m.topic_summary, level);
        if (topic === null) continue;
        allowedBeliefs.set(m.id, {
          topic,
          holder: m.holder,
          confidence: m.confidence != null ? Number(m.confidence) : null,
        });
      }
    }

    const dateStr = new Date(tNow).toISOString().slice(0, 10);
    const byAct = new Map<SpeechAct, BriefingMessageRow[]>();
    for (const r of rows) {
      const arr = byAct.get(r.speech_act) ?? [];
      arr.push(r);
      byAct.set(r.speech_act, arr);
    }
    const lines: string[] = [];
    const ccCount = rows.filter(r => r.to_agent !== p.agent_id).length;
    lines.push(`# Daily Briefing for ${p.agent_id} (${dateStr})`);
    lines.push(`Period: ${new Date(since).toISOString()} ~ ${new Date(tNow).toISOString()}`);
    lines.push(`Messages: ${rows.length} (to you ${rows.length - ccCount} · cc ${ccCount})`);
    lines.push('');
    const ACT_ORDER: SpeechAct[] = ['DECIDE','PROPOSE','REQUEST','COMMIT','ASK','INFORM','REPORT','ESCALATE'];
    for (const act of ACT_ORDER) {
      const list = byAct.get(act);
      if (!list || list.length === 0) continue;
      lines.push(`## ${act} (${list.length})`);
      for (const m of list) {
        const tsStr = new Date(Number(m.ts)).toISOString();
        const head = `- [${m.from_agent} → ${m.to_agent}${m.to_agent !== p.agent_id ? ' (cc: you)' : ''} ${tsStr}]` +
                     (m.subject ? ` ${m.subject}` : '') +
                     (m.my_acked_at != null ? ' *(acked)*' : '');
        lines.push(head);
        const pl = m.payload as Record<string, unknown> | null;
        const ids = pl?.['belief_ids'];
        if (Array.isArray(ids)) {
          for (const x of ids) {
            if (typeof x !== 'string') continue;
            const b = allowedBeliefs.get(x);
            if (!b) continue;
            const conf = b.confidence != null ? ` (confidence=${b.confidence})` : '';
            const holder = b.holder ? ` holder=${b.holder}` : '';
            lines.push(`  - belief: ${b.topic}${holder}${conf}`);
          }
        }
      }
      lines.push('');
    }

    // Do not change state (so it can be evaluated again) — instead write the age, so items that repeat without resolving are visible.
    // Do not include belief bodies — these lines do not pass through the clearance filtering above.
    if (attn.length > 0) {
      lines.push(`## Needs attention — ${windowNote(attnWindow, 'item(s)', attnWindow.more ? 'lower-score items are not listed here — scores rise with age' : undefined)}`);
      lines.push('These items are not on a meeting agenda now — some close elsewhere (adoption, ratification), and some get a meeting called as they age.');
      for (const a of attn) {
        const days = Math.floor((tNow - Number(a.first_seen)) / 86_400_000);
        const age = days >= 1 ? ` · ${days}d old` : '';
        const m = a.meta_json;
        // The title field differs per type (description · title · task_label) — looking at only one prints a raw ULID.
        const str = (k: string): string | null => typeof m[k] === 'string' && (m[k] as string).trim() ? (m[k] as string) : null;
        const clip = (s: string, n: number): string => s.length > n ? `${s.slice(0, n)}…` : s;
        const desc = str('description') ?? str('title') ?? str('task_label') ?? str('task_ref') ?? a.ref_id;
        const gap = a.type === 'CAPABILITY_GAP'
          ? ` — returned (${str('agent_id') ?? '?'}): ${clip(str('reason') ?? 'no reason given', 160)}`
            + `${str('reported_capability') ? ` [lacking: ${clip(str('reported_capability')!, 80)}]` : ''} (task ${a.ref_id})` : '';
        const krType = typeof m['kr_type'] === 'string' ? ` [${m['kr_type'] as string}]` : '';
        const prog = typeof m['progress'] === 'number' ? ` progress=${Math.round((m['progress'] as number) * 100)}%` : '';
        const ref = typeof m['objective_ref'] === 'string' ? ` (${m['objective_ref'] as string})` : '';
        lines.push(`- ${a.type}${krType} ${desc}${gap}${ref}${prog} (score=${a.score.toFixed(2)}${age})`);
      }
      lines.push('');
    }

    const markdown = lines.join('\n');

    // Written for one member: it carries their messages and what they were cleared to read, so only they read it (a source they alone are granted).
    const { grantAgentResource, inboxResource } = await import('./perms.ts');
    const audience = inboxResource(p.agent_id);
    await grantAgentResource(sql, { agent_id: p.agent_id, resource_id: audience, actor: 'system:briefing', ts: tNow });
    const memId = await writeBriefingEpisode(sql, {
      user_id: p.user_id,
      agent_id: p.agent_id,
      markdown,
      ts: tNow,
      extra_sources: [audience],
      meta: { period_since: since, message_count: rows.length, cc_message_count: ccCount, belief_count: allowedBeliefs.size,
        attention_count: attnWindow.total ?? attn.length, attention_shown: attn.length },
      derived_from: [...allowedBeliefs.keys()],   // inherits the disclosure restriction of the cited beliefs
    });

    await audit(sql, {
      actor: p.agent_id,
      op: 'WRITE',
      target_kind: 'memory',
      target_id: memId,
      ts: tNow,
      org_id: p.user_id,
      meta: { kind: 'briefing', period_since: since, message_count: rows.length },
    });
  };
}

export function makeMeetingDeadlineHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = payload as MeetingDeadlinePayload;
    if (typeof p?.meeting_id !== 'string') throw new Error(`meeting_deadline payload invalid: ${JSON.stringify(payload)}`);
    const m = await getMeeting(sql, p.meeting_id);
    if (!m || m.state === 'closed') return;
    await sendMessage(sql, {
      from_agent: 'system', to_agent: m.chair, speech_act: 'ESCALATE',
      scope: `meeting:${m.id}`, subject: `Meeting deadline reached: ${m.topic}`,
      // Mention only what the chair can actually call — adjourn exists only in REST, and there is no extension.
      // meeting_deadline_reached is the key that clears this notification from the queue when the meeting closes (meetingNoticeResolved).
      payload: {
        body: `Meeting ${m.id} (${m.topic}) reached its deadline. Close it with meeting.close — the speaking budget and deadline cannot be extended; if it reached no conclusion, open a new meeting.`,
        meeting_id: m.id, prompt: 'close (the speaking budget and deadline cannot be extended — if there is no conclusion, open a new meeting)',
        meeting_deadline_reached: { meeting_id: m.id },
      },
      org_id: m.org_id,
    });
  };
}

export function makeGenerateMinutesHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = payload as GenerateMinutesPayload;
    if (typeof p?.meeting_id !== 'string') throw new Error(`generate_minutes payload invalid: ${JSON.stringify(payload)}`);
    const m = await getMeeting(sql, p.meeting_id);
    if (!m) throw new Error(`generate_minutes: meeting '${p.meeting_id}' not found`);
    const tNow = now();

    const turns = await getTurns(sql, m.id);
    const parts = await listParticipants(sql, m.id);
    const lines: string[] = [];
    lines.push(`# Meeting minutes — ${m.topic}`);
    lines.push(`kind: ${m.kind} · chair: ${m.chair} · outcome: ${m.outcome ?? '(open)'}`);
    lines.push('');
    lines.push('## Conclusion');
    if (m.close_summary) {
      lines.push(m.close_summary);
    } else {
      const [closedEv] = await sql<Array<{ meta_json: Record<string, unknown> | null }>>`
        SELECT meta_json FROM audit_log WHERE op = 'MEETING_CLOSED' AND target_id = ${m.id} ORDER BY ts DESC LIMIT 1`;
      lines.push(closedEv?.meta_json?.['closed_by_sweep']
        ? '(none recorded — the sweep closed the meeting at its deadline; the chair did not close it)'
        : '(none recorded when the meeting was closed)');
    }
    lines.push('');
    lines.push(`participants: ${parts.map(x => x.agent_id).join(', ')}`);
    const spoke = parts.filter(x => x.responded_at != null).map(x => x.agent_id);
    lines.push(`spoke: ${spoke.length ? spoke.join(', ') : '(nobody)'}`);
    // The convener is not an invitee, so exclude them from non-responders.
    const silent = parts.filter(x => x.criticality === 'required' && x.agent_id !== m.convener && x.responded_at == null).map(x => x.agent_id);
    if (silent.length) lines.push(`no response (required): ${silent.join(', ')}`);
    const silentOpt = parts.filter(x => x.criticality === 'optional' && x.agent_id !== m.convener && x.responded_at == null).map(x => x.agent_id);
    if (silentOpt.length) lines.push(`no response (optional): ${silentOpt.join(', ')}`);
    if (p.decided_belief_ids?.length) lines.push(`decided beliefs: ${p.decided_belief_ids.join(', ')}`);
    if (m.urgent_reason) lines.push(`urgent: ${m.urgent_reason}${m.urgent_ref ? ` (evidence ${m.urgent_ref})` : ''}`);
    if (m.deadline != null) lines.push(`deadline: ${new Date(m.deadline).toISOString()}`);
    const openCalls = await sql<Array<{ callee: string; caller: string; reply_by: string | null; ladder_level: number }>>`
      SELECT callee, caller, reply_by, ladder_level FROM meeting_calls WHERE meeting_id = ${m.id} AND state IN ('open','expired') ORDER BY created_at, id`;
    if (openCalls.length) {
      lines.push(`open calls (no answer): ${openCalls.map(c => `${c.callee} (called by ${c.caller}${c.reply_by != null ? `, reply by ${new Date(Number(c.reply_by)).toISOString()}` : ''}${Number(c.ladder_level) > 0 ? `, escalation step ${c.ladder_level}` : ''})`).join('; ')}`);
    }
    lines.push('');
    lines.push('## Transcript');
    for (const t of turns) {
      const text = t.body?.trim() ? t.body : '(no text)';
      const files = t.attachments.length
        ? ` [attachments: ${t.attachments.map(a => `${a.filename} (file ${a.id}, ${a.size_bytes} bytes)`).join('; ')} — download with GET /api/files/<id>]`
        : '';
      lines.push(`- [${t.from_agent}] ${text}${files}`);
    }
    if (p.action_items?.length) {
      lines.push('');
      lines.push('## Action items');
      for (const a of p.action_items) lines.push(`- ${a.to_agent}: ${a.text}`);
    }
    const markdown = lines.join('\n');

    // The minutes are read by the whole organization via recall, so they inherit the restriction of the beliefs the statements cite.
    // Citations are read from disclosure_observations — citations of a meeting that had no recipients are not kept there.
    const cited = await sql<Array<{ id: string }>>`
      SELECT DISTINCT jsonb_array_elements_text(reference_memory_ids) AS id FROM disclosure_observations
       WHERE conversation_id = ${m.id} AND channel = 'meeting'`;
    // A meeting hidden from an urgent report's suspects keeps its minutes to its other participants — the minutes carry every turn and the
    // urgent reason, and an org-wide fact would hand them to the suspects the meeting is hidden from.
    let audience: string[] = [];
    if (m.urgent_report_id) {
      const { grantAgentResource, meetingResource } = await import('./perms.ts');
      const res = meetingResource(m.id);
      for (const x of parts) {
        if (await meetingHiddenFrom(sql, m, x.agent_id)) continue;
        await grantAgentResource(sql, { agent_id: x.agent_id, resource_id: res, actor: 'system:minutes', ts: tNow });
      }
      audience = [res];
    }
    const memId = await writeBriefingEpisode(sql, {
      user_id: m.org_id, org_id: m.org_id, agent_id: m.chair, markdown, ts: tNow,
      topic_summary: `Minutes: ${m.topic}`,
      meta: { kind: 'meeting_minutes', meeting_id: m.id, meeting_kind: m.kind, outcome: m.outcome, turn_count: m.turn_count },
      derived_from: cited.map(r => r.id),
      ...(audience.length ? { extra_sources: audience } : {}),
    });
    await audit(sql, { actor: m.chair, op: 'WRITE', target_kind: 'memory', target_id: memId, ts: tNow, org_id: m.org_id, meta: { kind: 'meeting_minutes', meeting_id: m.id } });

    // Do not promote the decision to canon here — meeting conclusions also include operating rules and simple confirmations, and promoting as is
    // would make them binding rules. Adoption is done separately with canon.adopt.
    if (m.outcome === 'decided' && p.decided_belief_ids?.length) {
      await audit(sql, { actor: m.chair, op: 'WRITE', target_kind: 'meeting', target_id: m.id, ts: tNow, org_id: m.org_id,
        meta: { decided_beliefs: p.decided_belief_ids, note: 'decided — adopting canon is a separate act (canon.adopt)' } });
      await sql`INSERT INTO meeting_decisions
          (meeting_id, org_id, chair, decision_type, decision_refs, participants, outcome_refs, created_at)
        VALUES (${m.id}, ${m.org_id}, ${m.chair}, ${m.kind}, ${sql.json(p.decided_belief_ids)},
                ${sql.json(parts.map((x) => x.agent_id))}, ${null}, ${tNow})
        ON CONFLICT (meeting_id) DO NOTHING`;
    }

    if (p.action_items?.length) {
      for (const a of p.action_items) {
        await createActionItem(sql, {
          org_id: m.org_id, description: a.text, owner: a.to_agent,
          source_kind: 'meeting', source_id: m.id, actor: m.chair, ts: tNow,
          // Inherit the meeting's objective so the action item's cost is charged to that objective.
          ...(m.primary_objective_id ? { objective_id: m.primary_objective_id } : {}),
          ...(m.execution_purpose ? { execution_purpose: m.execution_purpose } : {}),
        });
        await sendMessage(sql, {
          from_agent: m.chair, to_agent: a.to_agent, speech_act: 'REQUEST',
          scope: `meeting:${m.id}`, subject: `Action item from "${m.topic}"`,
          payload: { body: a.text, meeting_id: m.id }, org_id: m.org_id,
        });
      }
    }
  };
}

export function makeSuggestMeetingsHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = (payload ?? {}) as SuggestMeetingsPayload;
    await scanForMeetingSuggestions(sql, { ...(p.threshold != null ? { threshold: p.threshold } : {}) });
  };
}

export function makeEmbedMemoriesHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = payload as { org_id?: string };
    if (typeof p?.org_id !== 'string') throw new Error(`embed_memories payload invalid: ${JSON.stringify(payload)}`);
    const { makeEmbedder } = await import('./embedder.ts');
    const { embedBackfill } = await import('./memory.ts');
    await embedBackfill(sql, { embedder: makeEmbedder(), user_id: p.org_id });
  };
}

export function makeRefreshMetricsHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = payload as RefreshMetricsPayload;
    if (typeof p?.org_id !== 'string') throw new Error(`refresh_metrics payload invalid: ${JSON.stringify(payload)}`);
    await refreshOrgMetrics(sql, p.org_id);
  };
}

export function makeEmbedPlanningCaseHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = payload as EmbedPlanningCasePayload;
    if (typeof p?.org_id !== 'string') throw new Error(`embed_planning_case payload invalid: ${JSON.stringify(payload)}`);
    const { makeEmbedder } = await import('./embedder.ts');
    const { embedPlanningCases } = await import('./planning-cases.ts');
    await embedPlanningCases(sql, makeEmbedder(), { org_id: p.org_id });
  };
}

export type OrgProjector = (p: { system: string; user: string }) => Promise<{ content: string; model?: string }>;

export function makeBuildOrgProjectionHandler(opts: { projector: OrgProjector }) {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = payload as BuildOrgProjectionPayload;
    if (typeof p?.org_id !== 'string') throw new Error(`build_org_projection payload invalid: ${JSON.stringify(payload)}`);
    const { buildProjection } = await import('./org-projection.ts');
    const r = await buildProjection(sql, p.org_id, opts.projector);
    // Too few precedents is not an error — do not throw, only record it; it runs again once more precedents accumulate.
    if (!r.built) console.log(`[org-projection] ${p.org_id}: ${r.reason} (cases=${r.case_count})`);
  };
}

/** Only enqueues child jobs — each handler does the real work, and no business logic belongs here. */
export function makeOrgHeartbeatHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = payload as OrgHeartbeatPayload;
    if (typeof p?.org_id !== 'string') throw new Error(`org_heartbeat payload invalid: ${JSON.stringify(payload)}`);
    const ts = now();

    const emitted: string[] = [];
    const refresh = await enqueueJob(sql, 'refresh_metrics', { org_id: p.org_id }, 'cron');
    if (refresh.created) emitted.push('refresh_metrics');
    // Embedding backfill is enqueued by default — memories are born without an embedding, and the vector side of recall sees only filled ones.
    // If the embedder cannot be built, skip and note it in the audit — so a deployment without credentials does not pile up a failed job every tick.
    let embedSkip: string | null = null;
    if (process.env['SEDEON_EMBED_MEMORIES'] === 'off') {
      embedSkip = 'disabled (SEDEON_EMBED_MEMORIES=off)';
    } else {
      try {
        const { makeEmbedder } = await import('./embedder.ts');
        makeEmbedder();
      } catch (e) { embedSkip = `no embedder: ${(e as Error).message}`; }
    }
    if (embedSkip === null) {
      const embed = await enqueueJob(sql, 'embed_memories', { org_id: p.org_id }, 'cron');
      if (embed.created) emitted.push('embed_memories');
    }
    const watchdog = await enqueueJob(sql, 'watchdog_scan', { org_id: p.org_id }, 'cron');
    if (watchdog.created) emitted.push('watchdog_scan');
    // Enqueue before attention_scan — so the scan also catches a transaction that just became failed or unknown in this tick.
    const verify = await enqueueJob(sql, 'verify_transactions', { org_id: p.org_id }, 'cron');
    if (verify.created) emitted.push('verify_transactions');
    // Must be enqueued before attention_scan — the queue runs in insertion order, so if later, the scan reopens an intent that is about to be abandoned and convenes another meeting.
    const resolve = await enqueueJob(sql, 'execute_resolutions', { org_id: p.org_id }, 'cron');
    if (resolve.created) emitted.push('execute_resolutions');
    const attention = await enqueueJob(sql, 'attention_scan', { org_id: p.org_id }, 'cron');
    if (attention.created) emitted.push('attention_scan');

    await audit(sql, {
      actor: 'system:heartbeat', op: 'HEARTBEAT', target_kind: 'org', target_id: p.org_id,
      reason: 'org heartbeat tick', org_id: p.org_id, ts,
      meta: { emitted, ...(embedSkip ? { embed_memories_skipped: embedSkip } : {}), version: 'v1' },
    });
  };
}

export function makeWatchdogScanHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = payload as WatchdogScanPayload;
    if (typeof p?.org_id !== 'string') throw new Error(`watchdog_scan payload invalid: ${JSON.stringify(payload)}`);
    const ts = now();

    const deadlocks = await scanForMeetingDeadlocks(sql, p.org_id, { ts });
    for (const m of deadlocks) {
      const prior = await queryAudit(sql, { op: 'MEETING_DEADLOCK', target_id: m.id, limit: 1 });
      if (prior.length > 0) continue;
      await audit(sql, {
        actor: 'system:watchdog', op: 'MEETING_DEADLOCK', target_kind: 'meeting', target_id: m.id,
        reason: 'meeting past deadline still in session', org_id: p.org_id, ts,
        meta: { topic: m.topic, deadline: m.deadline },
      });
    }

    // A decision stalled awaiting approval is only surfaced, not approved — the watchdog has no approval capability.
    const escPolicy = await loadEscalationPolicy(sql, p.org_id);
    const apprPolicy = await loadApprovalPolicy(sql, p.org_id);
    const stranded = await scanStrandedApprovals(sql, p.org_id, { ts });
    for (const s of stranded) {
      const level = escalationLevel(s.age_ms, escPolicy);
      const priors = await queryAudit(sql, { op: 'RESOLUTION_STRANDED', target_id: s.resolution_id, limit: 50 });
      const maxLevel = priors.reduce((m, a) => Math.max(m, Number((a.meta_json as { level?: number })?.level ?? 0)), -1);
      if (priors.length === 0 || level > maxLevel) {
        await audit(sql, {
          actor: 'system:watchdog', op: 'RESOLUTION_STRANDED', target_kind: 'resolution', target_id: s.resolution_id,
          reason: level > 0
            ? `approval escalated (L${level}): ${s.resolution} pending ${Math.round(s.age_ms / 1000)}s, intent ${s.intent_id} still parked`
            : `approval stranded: ${s.resolution} pending, intent ${s.intent_id} parked in processing`,
          org_id: p.org_id, ts,
          meta: { intent_id: s.intent_id, incident_id: s.incident_id, resolution: s.resolution, age_ms: s.age_ms, level },
        });
      }
      if (slaViolated(s.age_ms, apprPolicy.approval_timeout_ms)) {
        const slaPrior = await queryAudit(sql, { op: 'SLA_VIOLATED', target_id: s.resolution_id, limit: 1 });
        if (slaPrior.length === 0) {
          await audit(sql, {
            actor: 'system:watchdog', op: 'SLA_VIOLATED', target_kind: 'resolution', target_id: s.resolution_id,
            reason: `approval SLA violated: ${s.resolution} pending ${Math.round(s.age_ms / 1000)}s > timeout ${Math.round(apprPolicy.approval_timeout_ms / 1000)}s, intent ${s.intent_id}`,
            org_id: p.org_id, ts,
            meta: { intent_id: s.intent_id, incident_id: s.incident_id, resolution: s.resolution, age_ms: s.age_ms, approval_timeout_ms: apprPolicy.approval_timeout_ms },
          });
        }
      }
    }

    // Put it before the early return of the failure check below — placed after, it would never run in a healthy organization with no failed jobs.
    const { sweepDerivedFriction } = await import('./friction.ts');
    await sweepDerivedFriction(sql, p.org_id, { nowTs: ts });

    const f = await scanForFailures(sql, p.org_id, { ts });
    if (f.failed.length === 0 && f.stuck.length === 0) return;

    await audit(sql, {
      actor: 'system:watchdog', op: 'WATCHDOG_ALERT', target_kind: 'org', target_id: p.org_id,
      reason: `watchdog: ${f.failed.length} failed, ${f.stuck.length} stuck`, org_id: p.org_id, ts,
      meta: {
        failed: f.failed.map(j => ({ id: j.id, kind: j.kind, error: j.error })),
        stuck: f.stuck.map(j => ({ id: j.id, kind: j.kind })),
      },
    });
  };
}

export function makeAttentionScanHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = payload as AttentionScanPayload;
    if (typeof p?.org_id !== 'string') throw new Error(`attention_scan payload invalid: ${JSON.stringify(payload)}`);
    await scanAttention(sql, p.org_id);
    await enqueueJob(sql, 'attention_triage', { org_id: p.org_id }, 'cron');
  };
}

export function makeAttentionTriageHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = payload as AttentionTriagePayload;
    if (typeof p?.org_id !== 'string') throw new Error(`attention_triage payload invalid: ${JSON.stringify(payload)}`);
    const r = await triageAttention(sql, p.org_id);
    // Record the number deferred — if dropped, the meeting cap becomes a silent ignore.
    if (r.deferred > 0) console.log(`[attention] ${p.org_id}: ${r.deferred} meeting(s) deferred — open auto-convened meetings at cap (${r.to_meeting} convened this beat)`);
  };
}

export function registerDefaultHandlers(opts: {
  compressor?: Compressor;
  escalate_target?: string;
  projector?: OrgProjector;
} = {}): void {
  registerHandler('consolidate_session', makeConsolidateSessionHandler(opts));
  registerHandler('consolidate_observations', makeConsolidateObservationsHandler());
  registerHandler('cluster_sweep', makeClusterSweepHandler());
  registerHandler('allocate_exploration', makeAllocateExplorationHandler());
  registerHandler('exploration_task', makeExplorationTaskHandler());
  const escalateTarget = opts.escalate_target ?? process.env['SEDEON_ESCALATE_TARGET'];
  if (escalateTarget) {
    registerHandler('process_proposal', makeProcessProposalHandler({
      escalate_target: escalateTarget,
    }));
  }
  registerHandler('generate_briefing', makeBriefingHandler());
  registerHandler('meeting_deadline', makeMeetingDeadlineHandler());
  registerHandler('generate_minutes', makeGenerateMinutesHandler());
  registerHandler('suggest_meetings', makeSuggestMeetingsHandler());
  registerHandler('refresh_metrics', makeRefreshMetricsHandler());
  registerHandler('embed_memories', makeEmbedMemoriesHandler());
  registerHandler('embed_planning_case', makeEmbedPlanningCaseHandler());
  // If there is no projector, do not register — better to remain an unregistered job visible to the watchdog than to quietly produce an empty result.
  if (opts.projector) registerHandler('build_org_projection', makeBuildOrgProjectionHandler({ projector: opts.projector }));
  registerHandler('org_heartbeat', makeOrgHeartbeatHandler());
  registerHandler('watchdog_scan', makeWatchdogScanHandler());
  registerHandler('attention_scan', makeAttentionScanHandler());
  registerHandler('attention_triage', makeAttentionTriageHandler());
  registerHandler('verify_transactions', makeVerifyTransactionsHandler());
  registerHandler('execute_resolutions', makeExecuteResolutionsHandler());
}

export function makeVerifyTransactionsHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = payload as { org_id?: string };
    if (typeof p?.org_id !== 'string') throw new Error(`verify_transactions payload invalid: ${JSON.stringify(payload)}`);
    // Recheck unknown too — once reality is observed again it returns to known.
    const rows = await sql<Array<{ id: string }>>`
      SELECT id FROM actions WHERE org_id = ${p.org_id} AND status IN ('verifying', 'unknown')
    `;
    for (const r of rows) await verifyTransaction(sql, r.id);
  };
}

export function makeExecuteResolutionsHandler() {
  return async (sql: DB, payload: unknown): Promise<void> => {
    const p = payload as { org_id?: string };
    if (typeof p?.org_id !== 'string') throw new Error(`execute_resolutions payload invalid: ${JSON.stringify(payload)}`);
    await executeResolutions(sql, p.org_id);
  };
}
