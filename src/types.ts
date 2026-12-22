export type MemoryType =
  | 'core'
  | 'episodic'
  | 'semantic'
  | 'procedural'
  | 'resource'
  | 'kv';

export type TmtLevel =
  | 'raw'
  | 'session'
  | 'daily'
  | 'weekly'
  | 'persona';

export type StorageTier = 'db_only' | 'db_tracked';

export type EventKind =
  | 'utterance'
  | 'tool_call'
  | 'observation'
  | 'message_in'
  | 'message_out';

export interface EventRow {
  id: string;
  ts: number;
  recorded_at: number;
  agent_id: string;
  user_id: string;
  session_id: string | null;
  kind: EventKind;
  content: string;
  content_hash: string;
  meta_json: string | null;
  importance: number | null;
}

export type JobKind =
  | 'consolidate_session'
  | 'consolidate_observations'
  | 'cluster_sweep'
  | 'allocate_exploration'
  | 'exploration_task'
  | 'exploration_proposal'
  | 'consolidate_daily'
  | 'consolidate_weekly'
  | 'invalidate_edges'
  | 'memory_evolve'
  | 'last_accessed_prune'
  | 'process_proposal'
  | 'generate_briefing'
  | 'meeting_deadline'
  | 'generate_minutes'
  | 'suggest_meetings'
  | 'refresh_metrics'
  | 'embed_planning_case'
  | 'embed_memories'
  | 'build_org_projection'
  | 'org_heartbeat'
  | 'watchdog_scan'
  | 'attention_scan'
  | 'attention_triage'
  | 'verify_transactions'
  | 'execute_resolutions';

export type JobState = 'pending' | 'running' | 'done' | 'failed';

export type JobTrigger =
  | 'cron'
  | 'session_end'
  | 'idle'
  | 'manual'
  | 'turn_modulo'
  | 'importance'
  | 'belief_parent'
  | 'observe_adopt'
  | 'event';

export interface JobRow {
  id: string;
  kind: JobKind;
  payload: string;
  state: JobState;
  triggered_by: JobTrigger;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
  /** When the hold of a running job ends unless its worker renews it. */
  lease_until?: number | null;
}

// llm is in the payload so the dedup keys differ, and one session can hold both variants — the later one is a no-op because compress() skips an already compressed session.
// Safe only with a single worker (two running at once could compress the same session twice).
export interface ConsolidateSessionPayload {
  user_id: string;
  agent_id: string;
  session_id: string;
  llm?: boolean;
}

// Payload of a reserved kind with no handler — product code does not enqueue it yet.
export interface ConsolidateDailyPayload { user_id: string; date: string; }
export interface ConsolidateWeeklyPayload { user_id: string; week: string; }
export interface InvalidateEdgesPayload { memory_id: string; }
export interface MemoryEvolvePayload { memory_id: string; }
export interface LastAccessedPrunePayload { user_id: string; older_than_ms: number; }

export interface ProcessProposalPayload {
  message_id: string;
  reversible?: boolean;
}
export interface GenerateBriefingPayload {
  user_id: string;
  agent_id: string;
  since?: number;
}

export interface MeetingDeadlinePayload { meeting_id: string; }
export interface GenerateMinutesPayload {
  meeting_id: string;
  decided_belief_ids?: string[];
  action_items?: Array<{ to_agent: string; text: string }>;
}
export interface SuggestMeetingsPayload { threshold?: number; }
export interface RefreshMetricsPayload { org_id: string; }
export interface EmbedPlanningCasePayload { org_id: string; }
export interface BuildOrgProjectionPayload {
  org_id: string;
  /** The handler does not read it — the server counts failed jobs with the same hash and applies the retry cap. */
  source_hash?: string;
}
export interface OrgHeartbeatPayload { org_id: string; }
export interface WatchdogScanPayload { org_id: string; }
export interface AttentionScanPayload { org_id: string; }
export interface AttentionTriagePayload { org_id: string; }

export type JobPayloadByKind = {
  consolidate_session: ConsolidateSessionPayload;
  consolidate_daily: ConsolidateDailyPayload;
  consolidate_weekly: ConsolidateWeeklyPayload;
  invalidate_edges: InvalidateEdgesPayload;
  memory_evolve: MemoryEvolvePayload;
  last_accessed_prune: LastAccessedPrunePayload;
  process_proposal: ProcessProposalPayload;
  generate_briefing: GenerateBriefingPayload;
  meeting_deadline: MeetingDeadlinePayload;
  generate_minutes: GenerateMinutesPayload;
  suggest_meetings: SuggestMeetingsPayload;
  refresh_metrics: RefreshMetricsPayload;
  embed_planning_case: EmbedPlanningCasePayload;
  embed_memories: { org_id: string };
  build_org_projection: BuildOrgProjectionPayload;
  org_heartbeat: OrgHeartbeatPayload;
  watchdog_scan: WatchdogScanPayload;
  attention_scan: AttentionScanPayload;
  attention_triage: AttentionTriagePayload;
};

export type SpeechAct =
  | 'INFORM'
  | 'ASK'
  | 'PROPOSE'
  | 'REQUEST'
  | 'COMMIT'
  | 'DECIDE'
  | 'REPORT'
  | 'ESCALATE';

export interface MessageRow {
  id: string;
  ts: number;
  from_agent: string;
  to_agent: string;
  cc_agents: string[];
  speech_act: SpeechAct;
  subject: string | null;
  payload: unknown;
  reply_to: string | null;
  default_action_at: number | null;
  acked_at: number | null;
  scope: string;
}

export interface RunJobsResult {
  claimed: number;
  done: number;
  failed: number;
  errors: Array<{ job_id: string; kind: JobKind; error: string }>;
}

export interface RememberOpts {
  user_id: string;
  org_id?: string;
  agent_id: string;
  session_id?: string;
  kind?: EventKind;
  meta?: Record<string, unknown>;
  ts?: number;
  trigger?: {
    turn_modulo?: number;
    importance?: {
      threshold: number;
      scorer: import('./scorer.ts').Scorer;
      llm_consolidate?: boolean;
    };
    observe?: {
      classifier: import('./noise.ts').NoiseClassifier;
    };
  };
}

export interface ConsolidateObservationsPayload {
  user_id: string;
  org_id?: string;
  agent_id: string;
  parent_id: string;
}

export interface RecallOpts {
  user_id: string;
  org_id?: string;
  /** A visibility filter (what I wrote + what has no owner) — passing it to an org read creates a silo per resident, so they cannot see memories others left. */
  agent_id?: string;
  query: string;
  limit?: number;
  type?: MemoryType;
  tmt_level?: TmtLevel;
  /** What we knew at that time (epoch ms) — rewinds by valid_at and invalid_at, not created_at (when compression ran).
   *  A memory imported with a past ts has a past valid_at too and answers "what had happened by then", so it does not suit audit use. */
  as_of?: number;
  include_raw?: boolean;
  hybrid?: boolean;
  vector_k?: number;
  fts_k?: number;
  embedder?: import('./embedder.ts').Embedder;
  kind?: 'fact' | 'belief';
  unit?: 'passage' | 'fact';
  include_facts?: boolean;
  holder?: string;
  include_beliefs?: boolean;
  order_by_confidence?: boolean;
  // Only when present does the read gate apply (belief permission, source ACL, confidentiality) — when absent it is seen as an internal call and nothing is filtered.
  // Paths that take a user request must pass it.
  viewer_agent_id?: string;
  sees_confidential?: boolean;
  recency_weight?: number;
  rerank?: boolean | import('./rerank.ts').RerankOpts;
  rerank_candidates?: number;
  /** Candidate pool passed to the reranker (default max(limit*2, 20)) — the cap is fts_k + vector_k, so raise those too for it to actually grow. */
  recall_pool?: number;
  fts_mode?: 'strict' | 'relaxed';
  fts_max_df?: number;
  /** Re-rank the hybrid pool with the KG — needs hybrid search and kg_extractor (recall throws without them). */
  fk_pagerank?: boolean;
  fk_boost_weight?: number;
  fk_damping?: number;
  fk_use_idf?: boolean;
  fk_top_k_expand?: number;
  kg_extractor?: import('./kg-extractor.ts').KgExtractor;
}

export interface RecalledMemory {
  id: string;
  topic_summary: string;
  compiled_truth: string | null;
  raw_dialogue: string | null;
  type: MemoryType;
  tmt_level: TmtLevel;
  /** For facts and passages, the time the conversation happened; for beliefs, the record time — not the storage time (created_at). */
  valid_at: number;
  occurred_start: number | null;
  occurred_end: number | null;
  source_event_ids: string[];
  fts_rank: number;
  fts_snippet: string;
  /** The time reality was observed — an axis deliberately separate from the record time (valid_at), present only on beliefs, so mostly null. */
  observed_at: number | null;
  kind: 'fact' | 'belief';
  holder: string | null;
  confidence: number | null;
}

export interface CompressOpts {
  user_id: string;
  org_id?: string;
  agent_id?: string;
  session_id?: string;
  tmt_target?: TmtLevel;
  llm?: boolean;
  compressor?: import('./compressor.ts').Compressor;
  // Each session holds one PG connection, so do not set it larger than the connection pool size.
  concurrency?: number;
  extract_facts?: boolean;
  fact_overlap_turns?: number;
  fact_extractor?: {
    provider: string; model: string;
    config: { apiKey: string; baseUrl?: string };
    providerRouting?: Record<string, unknown>;
  };
  source_resources?: string[];
}

export interface CompressResult {
  sessions_processed: number;
  memories_created: number;
  events_consumed: number;
}

export interface BeliefOpts {
  user_id: string;
  org_id?: string;
  holder: string;
  parent_id: string;
  content: string;
  confidence: number;      // 0~1 self-confidence — not used for recall ranking (sorts only when order_by_confidence is given).
  agent_id?: string;
  type?: MemoryType;
  tmt_level?: TmtLevel;
  meta?: Record<string, unknown>;
  ts?: number;
  capability_token?: string;
  verify_public_key?: import('jose').CryptoKey | Uint8Array;
  // If true, team read is off and only the holder and those given access by grantBeliefRead can read it.
  is_private_default?: boolean;
  belief_kind?: 'REALITY_STATE' | 'OKR_MEASUREMENT' | 'SOCIAL_STATE' | 'RESOURCE_STATE';
  observed_at?: number;
  source_resources?: string[];
  // A derivation for declassification — does not supersede the original, and uses source_resources as is, without merging the previous belief's source restriction.
  derived_from?: string;
}
