-- The whole file is re-run as one unit on every start — every statement must give the same result when run repeatedly,
-- and if any one fails everything is rolled back, so tables come after the tables their FKs point to.

-- The vector and pg_trgm extensions are created by db.ts before this file runs.

-- Original events — never deleted or edited (only meta_json and the importance mark are added afterwards).
CREATE TABLE IF NOT EXISTS events (
  id              TEXT PRIMARY KEY,
  ts              BIGINT NOT NULL,          -- epoch ms
  recorded_at     BIGINT NOT NULL,
  agent_id        TEXT NOT NULL,
  user_id         TEXT NOT NULL,
  session_id      TEXT,
  kind            TEXT NOT NULL,
  content         TEXT NOT NULL,
  content_hash    TEXT NOT NULL,
  meta_json       JSONB
);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, ts);
CREATE INDEX IF NOT EXISTS idx_events_user_ts ON events(user_id, ts);
CREATE INDEX IF NOT EXISTS idx_events_hash    ON events(content_hash);

CREATE TABLE IF NOT EXISTS memories (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL,
  agent_id           TEXT,
  type               TEXT NOT NULL CHECK (type IN
                       ('core','episodic','semantic','procedural','resource','kv')),
  tmt_level          TEXT NOT NULL CHECK (tmt_level IN
                       ('raw','session','daily','weekly','persona')),
  parent_id          TEXT REFERENCES memories(id),
  topic_summary      TEXT NOT NULL,
  compiled_truth     TEXT,
  raw_dialogue       TEXT,
  content_hash       TEXT NOT NULL,
  keywords_json      JSONB,
  tags_json          JSONB,
  context            TEXT,
  feedback_weight    DOUBLE PRECISION DEFAULT 0.5,
  importance_weight  DOUBLE PRECISION DEFAULT 0.5,
  created_at         BIGINT NOT NULL,
  -- valid_at = when we learned this (the basis of as_of) — created_at is only when compression ran, so it must not be used instead.
  -- Imported memories are the exception and carry their original time · the time the described event happened goes separately in occurred_start/end.
  valid_at           BIGINT NOT NULL,
  invalid_at         BIGINT,
  expired_at         BIGINT,
  last_accessed      BIGINT NOT NULL,
  source_event_ids   JSONB NOT NULL,
  storage_tier       TEXT DEFAULT 'db_only'
                       CHECK (storage_tier IN ('db_only','db_tracked')),
  meta_json          JSONB,
  -- 'english' is changed together with the switch block below and FTS_CONFIG in src/memory.ts — if the query and index configs differ, stems do not match and results are silently empty.
  search_tsv         tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(topic_summary, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(compiled_truth, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(raw_dialogue, '')),  'C')
  ) STORED,
  -- NULL = a row that has not been embedded (backfill fills it when an embedder exists) · 384 must equal SEDEON_EMBEDDING_DIM.
  embedding          vector(384)
);
CREATE INDEX IF NOT EXISTS idx_mem_user_type
  ON memories(user_id, type, tmt_level) WHERE invalid_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_mem_last_accessed
  ON memories(last_accessed) WHERE invalid_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_mem_parent ON memories(parent_id);
CREATE INDEX IF NOT EXISTS idx_mem_session_event
  ON memories(user_id, tmt_level) WHERE invalid_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_mem_context
  ON memories(user_id, tmt_level, context) WHERE invalid_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_mem_search_tsv ON memories USING GIN (search_tsv);
-- Move search_tsv of an old DB to 'english' — a generated column's expression cannot be changed, so it is dropped and recreated (table rewrite); does nothing if already english.
DO $$
DECLARE expr text;
BEGIN
  SELECT generation_expression INTO expr FROM information_schema.columns
   WHERE table_name = 'memories' AND column_name = 'search_tsv';
  IF expr IS NOT NULL AND position('english' in expr) = 0 THEN
    RAISE NOTICE 'memories.search_tsv: simple -> english rebuild (table rewrite)';
    ALTER TABLE memories DROP COLUMN search_tsv;          -- the index goes with it
    ALTER TABLE memories ADD COLUMN search_tsv tsvector GENERATED ALWAYS AS (
      setweight(to_tsvector('english', coalesce(topic_summary, '')), 'A') ||
      setweight(to_tsvector('english', coalesce(compiled_truth, '')), 'B') ||
      setweight(to_tsvector('english', coalesce(raw_dialogue, '')),  'C')
    ) STORED;
    CREATE INDEX idx_mem_search_tsv ON memories USING GIN (search_tsv);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_mem_embedding_hnsw
  ON memories USING hnsw (embedding vector_cosine_ops)
  WHERE embedding IS NOT NULL;

CREATE TABLE IF NOT EXISTS jobs (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  payload      JSONB NOT NULL,
  state        TEXT NOT NULL DEFAULT 'pending'
                 CHECK (state IN ('pending','running','done','failed')),
  triggered_by TEXT NOT NULL,
  created_at   BIGINT NOT NULL,
  started_at   BIGINT,
  finished_at  BIGINT,
  error        TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_pending
  ON jobs(created_at) WHERE state = 'pending';
-- At most one in-progress job per (kind, payload) — payload is JSONB, so differing key order still counts as the same job.
-- The ON CONFLICT … WHERE in src/jobs.ts must match the condition of this index.
CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_idem
  ON jobs(kind, payload) WHERE state IN ('pending','running');

-- CREATE TABLE IF NOT EXISTS does not add columns to an existing table — new columns must also be added with ALTER … ADD COLUMN IF NOT EXISTS so old DBs get them.
ALTER TABLE memories ADD COLUMN IF NOT EXISTS meta_json JSONB;
-- Utterance importance (1~10) — only on scored events; NULL elsewhere.
ALTER TABLE events ADD COLUMN IF NOT EXISTS importance SMALLINT;
CREATE INDEX IF NOT EXISTS idx_events_hash_importance
  ON events(content_hash) WHERE importance IS NOT NULL;

ALTER TABLE memories ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'fact'
  CHECK (kind IN ('fact', 'belief'));
ALTER TABLE memories ADD COLUMN IF NOT EXISTS holder TEXT;       -- filled only for beliefs = whose belief it is
ALTER TABLE memories ADD COLUMN IF NOT EXISTS confidence DOUBLE PRECISION;  -- belief confidence ∈ [0,1]
CREATE INDEX IF NOT EXISTS idx_mem_holder
  ON memories(parent_id, holder) WHERE kind = 'belief' AND invalid_at IS NULL;
-- Written only for beliefs — when a new belief with the same (parent_id, holder) arrives, the previous row points to the new id.
ALTER TABLE memories ADD COLUMN IF NOT EXISTS superseded_by TEXT REFERENCES memories(id);
CREATE INDEX IF NOT EXISTS idx_mem_superseded
  ON memories(superseded_by) WHERE superseded_by IS NOT NULL;

-- NULL = a belief with no kind, updated by the general believe rules — filling it changes that row's update rule, so do not fill it in later.
-- Change the values together with belief_kind in src/types.ts.
ALTER TABLE memories ADD COLUMN IF NOT EXISTS belief_kind TEXT
  CHECK (belief_kind IN ('REALITY_STATE', 'OKR_MEASUREMENT', 'SOCIAL_STATE', 'RESOURCE_STATE'));

-- When reality was observed (epoch ms) — unlike valid_at (when it was recorded), it is the basis for telling late or stale observations apart, and is filled only for REALITY_STATE beliefs.
ALTER TABLE memories ADD COLUMN IF NOT EXISTS observed_at BIGINT;

-- passage = a block of raw session text, fact = one fact extracted from that session (parent_id = the source passage).
ALTER TABLE memories ADD COLUMN IF NOT EXISTS unit TEXT NOT NULL DEFAULT 'passage'
  CHECK (unit IN ('passage', 'fact'));
CREATE INDEX IF NOT EXISTS idx_mem_unit_fact
  ON memories(user_id, unit) WHERE unit = 'fact' AND invalid_at IS NULL;

-- pg_trgm cannot use its index on CJK, so two-character pieces are built by hand — they only narrow candidates and the later ~* decides, so the answer is the same without an index.
-- Values stored in a generated column are not recomputed when this function changes — keep the body producing the same set of pieces so grep does not miss rows.
CREATE OR REPLACE FUNCTION sedeon_bigrams(t text) RETURNS text[] AS $bigrams$
  SELECT CASE WHEN t IS NULL OR length(t) < 2 THEN ARRAY[]::text[]
    ELSE ARRAY(
      SELECT DISTINCT p.c || p.d FROM (
        SELECT u.c, lead(u.c) OVER (ORDER BY u.i) AS d
          FROM unnest(string_to_array(lower(t), NULL)) WITH ORDINALITY AS u(c, i)
      ) p
      WHERE p.d IS NOT NULL AND p.c !~ '\s' AND p.d !~ '\s')
  END
$bigrams$ LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE;

-- Pieces of the label, the summary and the raw text, the same text as search_tsv. recall, the memory-list filter and the meeting-topic ranking search Korean, Japanese and Chinese by them,
-- and a label or summary written by the compressor often uses words the raw text does not. grep narrows its candidates with them before matching the body —
-- the pieces of a wider text include every piece of the body, so the narrowing still drops nothing. Changed together with the two switch blocks below.
-- concat_ws is STABLE so it cannot be used in a generated column — only || and COALESCE are used (topic_summary is NOT NULL).
ALTER TABLE memories ADD COLUMN IF NOT EXISTS search_bigrams text[]
  GENERATED ALWAYS AS (sedeon_bigrams(topic_summary || COALESCE(E'\n' || compiled_truth, '') || COALESCE(E'\n' || raw_dialogue, ''))) STORED;
CREATE INDEX IF NOT EXISTS idx_mem_bigrams ON memories USING gin (search_bigrams);

-- grep body expression — must match, character for character, GREP_BODY_SQL in src/context.ts, search_script, idx_mem_body_trgm and the switch block below, or the index is not used.
-- A writing system, not a language — kana must be checked before han so Japanese does not fall into han, and han alone does not settle Chinese or Japanese.
-- A generated column — memories is written from several places, and filling it at the writers would miss one.
ALTER TABLE memories ADD COLUMN IF NOT EXISTS search_script TEXT
  GENERATED ALWAYS AS (
    CASE
      WHEN COALESCE(raw_dialogue, topic_summary || COALESCE(E'\n' || compiled_truth, '')) IS NULL THEN NULL
      WHEN COALESCE(raw_dialogue, topic_summary || COALESCE(E'\n' || compiled_truth, '')) ~ '[\u3040-\u30ff]' THEN 'kana'
      WHEN COALESCE(raw_dialogue, topic_summary || COALESCE(E'\n' || compiled_truth, '')) ~ '[\uac00-\ud7a3]' THEN 'hangul'
      WHEN COALESCE(raw_dialogue, topic_summary || COALESCE(E'\n' || compiled_truth, '')) ~ '[\u4e00-\u9fff]' THEN 'han'
      WHEN COALESCE(raw_dialogue, topic_summary || COALESCE(E'\n' || compiled_truth, '')) ~ '[A-Za-z]' THEN 'latin'
      ELSE 'other'
    END
  ) STORED;
CREATE INDEX IF NOT EXISTS idx_mem_script ON memories(user_id, search_script) WHERE invalid_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_mem_body_trgm
  ON memories USING GIN ((COALESCE(raw_dialogue, topic_summary || COALESCE(E'\n' || compiled_truth, ''))) gin_trgm_ops)
  WHERE invalid_at IS NULL;
-- Change the grep body expression of an old DB — a generated column's expression cannot be changed, so it is dropped and recreated (table rewrite); does nothing if it already covers compiled_truth.
DO $grep_body$
DECLARE expr text;
BEGIN
  SELECT generation_expression INTO expr FROM information_schema.columns
   WHERE table_name = 'memories' AND column_name = 'search_bigrams';
  IF expr IS NOT NULL AND position('compiled_truth' in expr) = 0 THEN
    RAISE NOTICE 'memories grep body now covers compiled_truth (table rewrite)';
    DROP INDEX IF EXISTS idx_mem_body_trgm;
    ALTER TABLE memories DROP COLUMN search_bigrams;      -- idx_mem_bigrams goes with it
    ALTER TABLE memories DROP COLUMN search_script;       -- idx_mem_script goes with it
    ALTER TABLE memories ADD COLUMN search_bigrams text[]
      GENERATED ALWAYS AS (sedeon_bigrams(topic_summary || COALESCE(E'\n' || compiled_truth, '') || COALESCE(E'\n' || raw_dialogue, ''))) STORED;
    ALTER TABLE memories ADD COLUMN search_script TEXT
      GENERATED ALWAYS AS (
        CASE
          WHEN COALESCE(raw_dialogue, topic_summary || COALESCE(E'\n' || compiled_truth, '')) IS NULL THEN NULL
          WHEN COALESCE(raw_dialogue, topic_summary || COALESCE(E'\n' || compiled_truth, '')) ~ '[\u3040-\u30ff]' THEN 'kana'
          WHEN COALESCE(raw_dialogue, topic_summary || COALESCE(E'\n' || compiled_truth, '')) ~ '[\uac00-\ud7a3]' THEN 'hangul'
          WHEN COALESCE(raw_dialogue, topic_summary || COALESCE(E'\n' || compiled_truth, '')) ~ '[\u4e00-\u9fff]' THEN 'han'
          WHEN COALESCE(raw_dialogue, topic_summary || COALESCE(E'\n' || compiled_truth, '')) ~ '[A-Za-z]' THEN 'latin'
          ELSE 'other'
        END
      ) STORED;
    CREATE INDEX idx_mem_bigrams ON memories USING gin (search_bigrams);
    CREATE INDEX idx_mem_script ON memories(user_id, search_script) WHERE invalid_at IS NULL;
    CREATE INDEX idx_mem_body_trgm ON memories USING GIN ((COALESCE(raw_dialogue, topic_summary || COALESCE(E'\n' || compiled_truth, ''))) gin_trgm_ops)
      WHERE invalid_at IS NULL;
  END IF;
END $grep_body$;
-- Widen the pieces of an old DB from the grep body to the label, the summary and the raw text — dropped and recreated (table rewrite); does nothing if they already hold all three.
DO $bigram_text$
DECLARE expr text;
BEGIN
  SELECT generation_expression INTO expr FROM information_schema.columns
   WHERE table_name = 'memories' AND column_name = 'search_bigrams';
  IF expr IS NOT NULL AND position('|| raw_dialogue' in expr) = 0 THEN
    RAISE NOTICE 'memories.search_bigrams now holds the label and the summary as well as the raw text (table rewrite)';
    ALTER TABLE memories DROP COLUMN search_bigrams;      -- idx_mem_bigrams goes with it
    ALTER TABLE memories ADD COLUMN search_bigrams text[]
      GENERATED ALWAYS AS (sedeon_bigrams(topic_summary || COALESCE(E'\n' || compiled_truth, '') || COALESCE(E'\n' || raw_dialogue, ''))) STORED;
    CREATE INDEX idx_mem_bigrams ON memories USING gin (search_bigrams);
  END IF;
END $bigram_text$;

-- When the described event actually happened — a different axis from created_at (stored) and valid_at (learned); mostly NULL, and never invented when unknown.
ALTER TABLE memories ADD COLUMN IF NOT EXISTS occurred_start BIGINT;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS occurred_end   BIGINT;
CREATE INDEX IF NOT EXISTS idx_mem_occurred
  ON memories(user_id, occurred_start) WHERE occurred_start IS NOT NULL AND invalid_at IS NULL;

CREATE TABLE IF NOT EXISTS memory_perms (
  memory_id                TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
  contributor_agents_json  JSONB NOT NULL,
  source_resources_json    JSONB NOT NULL,
  isolation_scope          TEXT NOT NULL DEFAULT 'shared'
                             CHECK (isolation_scope IN ('shared','isolated'))
);

-- Written once — a derived memory copies its parent's source and contributor restrictions when created, so editing in place leaves the copy stale and leaks it with fewer restrictions.
-- Lowering is declassification; raising usually means creating a new memory · who can see it is computed at read time, not stored in this table.
CREATE OR REPLACE FUNCTION sedeon_memory_perms_write_once() RETURNS trigger AS $wo$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.memory_id IS DISTINCT FROM OLD.memory_id
       OR NEW.contributor_agents_json IS DISTINCT FROM OLD.contributor_agents_json
       OR NEW.source_resources_json IS DISTINCT FROM OLD.source_resources_json
       OR NEW.isolation_scope IS DISTINCT FROM OLD.isolation_scope THEN
      RAISE EXCEPTION 'memory_perms are write-once (memory %): derive a new memory instead — declassify lowers, supersede raises', OLD.memory_id
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM memories WHERE id = OLD.memory_id) THEN
    RAISE EXCEPTION 'memory_perms are write-once (memory %): removing the restriction of a live memory lowers it in place', OLD.memory_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END
$wo$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS memory_perms_write_once ON memory_perms;
CREATE TRIGGER memory_perms_write_once BEFORE UPDATE OR DELETE ON memory_perms
  FOR EACH ROW EXECUTE FUNCTION sedeon_memory_perms_write_once();

-- Grants are never overwritten — revocation fills revoked_at and granting again makes a new row, so the permission at any point in time can be traced back.
CREATE TABLE IF NOT EXISTS user_agent_grants (
  user_id    TEXT NOT NULL,
  agent_id   TEXT NOT NULL,
  granted_at BIGINT NOT NULL,
  revoked_at BIGINT,
  PRIMARY KEY (user_id, agent_id, granted_at)
);
CREATE INDEX IF NOT EXISTS idx_uag_active
  ON user_agent_grants(user_id, agent_id, granted_at)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS agent_resource_grants (
  agent_id    TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  granted_at  BIGINT NOT NULL,
  revoked_at  BIGINT,
  PRIMARY KEY (agent_id, resource_id, granted_at)
);
CREATE INDEX IF NOT EXISTS idx_arg_active
  ON agent_resource_grants(agent_id, resource_id, granted_at)
  WHERE revoked_at IS NULL;

-- Only appends the vendor's original ACL (snapshot) per resource — revocation detection compares consecutive snapshots.
CREATE TABLE IF NOT EXISTS access_observations (
  id          TEXT PRIMARY KEY,
  provider    TEXT NOT NULL,
  resource_id TEXT NOT NULL,        -- ResourceRef.raw ("provider:type:id")
  snapshot    JSONB,
  observed_at BIGINT NOT NULL,
  source      TEXT,
  confidence  DOUBLE PRECISION,
  created_at  BIGINT NOT NULL
);
-- Migrate an old DB — replace the per-principal subject · allow columns with a per-resource snapshot.
ALTER TABLE access_observations ADD COLUMN IF NOT EXISTS snapshot JSONB;
ALTER TABLE access_observations DROP COLUMN IF EXISTS subject;
ALTER TABLE access_observations DROP COLUMN IF EXISTS allow;
ALTER TABLE access_observations ADD COLUMN IF NOT EXISTS org_id TEXT;   -- the tenant of the credential used for the observation — using another tenant's observation would borrow that credential, so it is always filtered together
CREATE INDEX IF NOT EXISTS idx_access_obs_latest
  ON access_observations(provider, resource_id, org_id, observed_at DESC);

CREATE TABLE IF NOT EXISTS agents (
  agent_id     TEXT PRIMARY KEY,
  display_name TEXT,
  kind         TEXT NOT NULL DEFAULT 'service' CHECK (kind IN ('human','service','system','external')),
  owner        TEXT,             -- the accountable principal only; not used in permission computation
  purpose      TEXT,
  -- NULL = a principal the runner does not start (a human · deterministic actor) — the value is a spec read by the external runner.
  execution_profile JSONB,
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  org_id       TEXT,
  created_by   TEXT,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL
);
ALTER TABLE agents ADD COLUMN IF NOT EXISTS execution_profile JSONB;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS standing     BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS backend      TEXT;    -- NULL = the default backend chosen from kind
ALTER TABLE agents ADD COLUMN IF NOT EXISTS last_seen_at BIGINT;
-- A resident's container, state volume and vault drawer are named from its id with every other character made '-' (runtimeName, and
-- lowercased for the vault) — two ids with one such name would share them, so only one of them is registered.
CREATE UNIQUE INDEX IF NOT EXISTS uq_agents_runtime_name ON agents (lower(regexp_replace(agent_id, '[^A-Za-z0-9_.-]', '-', 'g')));

-- resolve sees only active — with SEDEON_IDENTITY_REVIEW=on it starts as proposed and is not used before approval.
CREATE TABLE IF NOT EXISTS identity_bindings (
  id         TEXT PRIMARY KEY,
  agent_id   TEXT NOT NULL,
  provider   TEXT NOT NULL,
  subject    TEXT NOT NULL,     -- vendor identity(email / account id)
  purpose    TEXT NOT NULL DEFAULT 'resource_access' CHECK (purpose IN ('authentication','resource_access')),
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('proposed','active','revoked')),
  bound_by   TEXT,
  reason     TEXT,
  bound_at   BIGINT NOT NULL,
  revoked_at BIGINT,
  org_id     TEXT
);
CREATE INDEX IF NOT EXISTS idx_identity_bindings_resolve
  ON identity_bindings(agent_id, provider, purpose, status);

-- Drop the table left in old DBs — execution_tasks replaces it.
DROP TABLE IF EXISTS exploration_tasks CASCADE;
DROP TABLE IF EXISTS probe_requests CASCADE;

CREATE TABLE IF NOT EXISTS connector_packages (
  kind         TEXT PRIMARY KEY,
  module       TEXT NOT NULL,             -- module file inside the plugins directory (allowlist, no path escape)
  version      TEXT,
  enabled      BOOLEAN NOT NULL DEFAULT TRUE,
  installed_by TEXT,
  installed_at BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS adapter_packages (
  provider     TEXT PRIMARY KEY,
  module       TEXT NOT NULL,             -- module file inside plugins/adapters (no path escape)
  version      TEXT,
  enabled      BOOLEAN NOT NULL DEFAULT TRUE,
  installed_by TEXT,
  installed_at BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL
);

-- One installed version = one row, append-only — the only column that may change is security_status (trigger below), and a reinstall that rolls back is also a new row.
-- The CHECK values are a copy of the vocabulary in src/extension-manifest.ts — change them together.
CREATE TABLE IF NOT EXISTS extension_installs (
  id                  TEXT PRIMARY KEY,
  kind                TEXT NOT NULL CHECK (kind IN ('adapter','connector','pack')),
  name                TEXT NOT NULL,                   -- registration key = manifest.name (adapter namespace · connector kind · pack name)
  package_id          TEXT NOT NULL,                   -- 'official/<n>' | 'community/<publisher>/<n>' | 'local/<n>' (local is added by the install process, not by the manifest)
  version             TEXT NOT NULL,                   -- manifest.version — installing different bytes under the same (package_id, version) is refused
  package_dir         TEXT NOT NULL,                   -- relative path inside an allowed directory
  entry               TEXT,
  content_sha256      TEXT NOT NULL,                   -- canonical directory hash (excluding signature.jws — a format reproducible from a shell)
  manifest_sha256     TEXT NOT NULL,
  manifest_raw        TEXT NOT NULL,                   -- the hashed raw bytes — parsing happens from here (no JSONB copy is kept)
  files               JSONB NOT NULL,                  -- [{path, sha256, bytes}]
  origin_tier         TEXT NOT NULL CHECK (origin_tier IN ('official','community','local')),
  origin_basis        TEXT NOT NULL CHECK (origin_basis IN ('signature','product_pinned_hash','operator_attested','publisher_claimed')),
  reason              TEXT,
  publisher           TEXT,                            -- only the publisher's claim, not a verified value
  signature_status    TEXT NOT NULL CHECK (signature_status IN ('valid','invalid','none')),
  signature_key       TEXT,                            -- signing key fingerprint (RFC 7638) — not a trust verdict
  conformance_status  TEXT NOT NULL CHECK (conformance_status IN ('passed','failed','not_run')),
  security_status     TEXT NOT NULL DEFAULT 'normal' CHECK (security_status IN ('normal','warning','revoked')),
  isolation_status    TEXT CHECK (isolation_status IN ('applied','not_applied')),
  descriptor          JSONB,                           -- connector: a sample of configKeys · freshnessMs · evidence · version the code reported at install time (re-taken and compared on every load)
  approved_writes     JSONB NOT NULL DEFAULT '[]',     -- write tools the operator named explicitly when approving the install [{name, risk, action}]
  approved_downgrades JSONB NOT NULL DEFAULT '[]',     -- tools whose risk dropped from the previous version and that got explicit approval
  replaces_install_id TEXT REFERENCES extension_installs(id),
  installed_by        TEXT NOT NULL,                   -- token sub
  installed_jti       TEXT,                            -- jti of that token — the basis of the operator's statement (refused in open mode)
  installed_at        BIGINT NOT NULL,
  CHECK ((kind = 'pack') = (isolation_status IS NULL)),
  CHECK ((kind = 'pack') = (entry IS NULL)),
  CHECK (split_part(package_id, '/', 1) = origin_tier),
  CHECK (origin_basis <> 'operator_attested' OR (reason IS NOT NULL AND length(trim(reason)) > 0))
);
CREATE INDEX IF NOT EXISTS extension_installs_name_idx ON extension_installs (kind, name, installed_at DESC);
CREATE INDEX IF NOT EXISTS extension_installs_sha_idx ON extension_installs (content_sha256);
CREATE OR REPLACE FUNCTION sedeon_extension_installs_append_only() RETURNS trigger AS $ei$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'extension_installs is append-only (install %): a recorded version cannot be removed', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF (to_jsonb(NEW) - 'security_status') IS DISTINCT FROM (to_jsonb(OLD) - 'security_status') THEN
    RAISE EXCEPTION 'extension_installs is append-only (install %): only security_status may change', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$ei$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS extension_installs_append_only ON extension_installs;
CREATE TRIGGER extension_installs_append_only BEFORE UPDATE OR DELETE ON extension_installs
  FOR EACH ROW EXECUTE FUNCTION sedeon_extension_installs_append_only();
-- Current-version pointer — NULL means a row installed before the ledger, and module · version are a compatibility copy kept so reverting to the old loader still reads them.
ALTER TABLE adapter_packages   ADD COLUMN IF NOT EXISTS install_id TEXT REFERENCES extension_installs(id);
ALTER TABLE connector_packages ADD COLUMN IF NOT EXISTS install_id TEXT REFERENCES extension_installs(id);
-- Packs installed for the whole deployment — installing (pack:install) applies to no organization; applying is done per organization separately (mission:write).
CREATE TABLE IF NOT EXISTS pack_packages (
  name         TEXT PRIMARY KEY,
  install_id   TEXT NOT NULL REFERENCES extension_installs(id),
  enabled      BOOLEAN NOT NULL DEFAULT TRUE,
  installed_by TEXT,
  installed_at BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS execution_tasks (
  id            TEXT PRIMARY KEY,
  org_id        TEXT,
  kind          TEXT NOT NULL,
  ref           TEXT NOT NULL,
  label         TEXT,
  context       TEXT,
  producer      TEXT,
  domain        TEXT,
  required_caps  TEXT[] NOT NULL DEFAULT '{}',
  required_tools TEXT[] NOT NULL DEFAULT '{}',
  required_acl   TEXT[] NOT NULL DEFAULT '{}',
  lane          TEXT,
  mode          TEXT,
  slot          INTEGER NOT NULL DEFAULT 0,
  -- pending → claimed → submitted → done, and reject sends claimed back to pending · submitted = the output exists and the acceptance verdict remains.
  -- Change the values together with ExecutionTaskStatus in src/execqueue.ts.
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','claimed','submitted','done','expired','cancelled')),
  claimed_by    TEXT,
  claimed_at    BIGINT,
  reject_reason TEXT,
  reject_count  INTEGER NOT NULL DEFAULT 0,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL,
  done_at       BIGINT
);
CREATE INDEX IF NOT EXISTS idx_exec_tasks_status ON execution_tasks(org_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_exec_tasks_debt ON execution_tasks(org_id, lane, status, created_at);
-- At most one in-progress task per (org, ref, mode, slot) — a submitted task whose output already exists also counts as in progress.
-- NULL values are distinct in a uniqueness check, so mode is folded with COALESCE.
CREATE UNIQUE INDEX IF NOT EXISTS idx_exec_tasks_active
  ON execution_tasks(org_id, ref, COALESCE(mode, ''), slot) WHERE status IN ('pending','claimed','submitted');

CREATE TABLE IF NOT EXISTS task_incapable_reports (
  id                  TEXT PRIMARY KEY,
  org_id              TEXT,
  task_id             TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  reason              TEXT NOT NULL,
  reported_capability TEXT,                   -- non-authoritative free text — not raised to a requirement and not used in computing whether it can be claimed
  created_at          BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_incapable_task_agent ON task_incapable_reports(task_id, agent_id);
CREATE INDEX IF NOT EXISTS idx_incapable_org ON task_incapable_reports(org_id, created_at DESC);

-- target_id has no FK — the table it points to differs by target_kind.
CREATE TABLE IF NOT EXISTS audit_log (
  id          TEXT PRIMARY KEY,
  ts          BIGINT NOT NULL,
  actor       TEXT NOT NULL,
  op          TEXT NOT NULL    -- the CHECK below has the auto-generated name audit_log_op_check, so the DO block that follows replaces it with the full vocabulary
                CHECK (op IN ('READ','WRITE','DENY','INVALIDATE','GRANT','REVOKE')),
  target_kind TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  reason      TEXT,
  meta_json   JSONB
);
CREATE INDEX IF NOT EXISTS idx_audit_actor_ts ON audit_log(actor, ts);
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_log(target_kind, target_id);

CREATE TABLE IF NOT EXISTS messages (
  id                TEXT PRIMARY KEY,
  ts                BIGINT NOT NULL,
  from_agent        TEXT NOT NULL,
  to_agent          TEXT NOT NULL,
  speech_act        TEXT NOT NULL CHECK (speech_act IN
                      ('INFORM','ASK','PROPOSE','REQUEST','COMMIT','DECIDE','REPORT','ESCALATE')),
  subject           TEXT,
  payload           JSONB,
  reply_to          TEXT REFERENCES messages(id) ON DELETE SET NULL,
  default_action_at BIGINT,
  acked_at          BIGINT,
  scope             TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_msg_to_open
  ON messages(to_agent, ts) WHERE acked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_msg_pending_propose
  ON messages(default_action_at)
  WHERE acked_at IS NULL AND speech_act = 'PROPOSE';

CREATE INDEX IF NOT EXISTS idx_msg_reply_to
  ON messages(reply_to) WHERE reply_to IS NOT NULL;

-- The complete audit op vocabulary — dropped and re-applied on every start, and changed together with AuditOp in src/perms.ts (an op missing here makes INSERT fail the CHECK).
-- One family gets one op and meta.action (or meta.rule · target_kind) tells the specific acts apart — do not add an op per act.
DO $phase_j$
BEGIN
  ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_op_check;
  ALTER TABLE audit_log ADD CONSTRAINT audit_log_op_check
    CHECK (op IN (
      'READ','WRITE','DENY','INVALIDATE','GRANT','REVOKE',
      'TOKEN_ISSUED','TOKEN_REVOKED','TOKEN_VERIFY_FAILED',
      'WS_CONNECT','WS_DISCONNECT','PUSH_SENT',
      'KEY_ROTATED','KEY_PRUNED',
      'MEETING_OPENED','MEETING_CLOSED',
      'DIM_SUPPRESSED','DIM_RESTORED','DIM_SUPPRESS_PROPOSED',
      'HEARTBEAT',
      'WATCHDOG_ALERT',
      'ATTENTION_IGNORED','MEETING_DEADLOCK',
      'MEETING_STARVED',
      'ACTION_CREATED','ACTION_STARTED','ACTION_DONE','ACTION_ABANDONED',
      'RESOLUTION_DECIDED','RESOLUTION_EXECUTED',
      'RESOLUTION_RATIFIED','RESOLUTION_REJECTED','RESOLUTION_INVALIDATED',
      'RESOLUTION_STRANDED',
      'SLA_VIOLATED',
      'BELIEF_REVISION',
      'IDENTITY_BOUND','IDENTITY_RATIFIED','IDENTITY_REVOKED',
      'EXPLORATION_DEBT_HIGH',
      'TASK_REJECTED','TASK_CANCELLED','MEETING_LOOP_CAPPED',
      'FRICTION_DERIVED',
      'TASK_INCAPABLE',
      'TASK_COMPLETED','TASK_SUBMITTED','TASK_REWORK_REQUESTED',
      'TASK_CREATED','TASK_RECLAIMED','TASK_AUTO_COMPLETED','TASK_EXPIRED','PRODUCT_RULE_SERVED','CANON_BLOCK_SERVED',
      'CONNECTOR_INSTALLED','CONNECTOR_ENABLED','CONNECTOR_DISABLED','CONNECTOR_UPDATED',
      'ADAPTER_INSTALLED','ADAPTER_ENABLED','ADAPTER_DISABLED',
      'EXTENSION_INSTALL_REFUSED','EXTENSION_LOAD_REFUSED','EXTENSION_DECLARATION_VIOLATED',
      'PACK_INSTALLED','PACK_ENABLED','PACK_DISABLED','PACK_APPLIED','PACK_ITEM_DECIDED',
      'NEED_IMPLEMENTATION_LINKED','NEED_IMPLEMENTATION_UNLINKED','NEED_RETIRED',
      'NEED_REVIVED','NEED_IMPLEMENTATION_FOLLOWED',
      'AGENT_STANDING_SET','RUNTIME_DEBT_HIGH',
      'BUDGET_OVERSPEND',
      'COST_ANOMALY',
      'CREDENTIAL_PUT','CREDENTIAL_ROTATED','CREDENTIAL_REVOKED',
      'DECLASSIFY_REQUESTED','DECLASSIFY_APPROVED','DECLASSIFY_REJECTED','DECLASSIFY_UNSERVICEABLE',
      'AGENT_SUSPEND_REQUESTED','AGENT_SUSPEND_DISMISSED','AGENT_SUSPENDED','AGENT_RESUMED',
      'PROPOSAL_WITHDRAWN',
      'URGENT_REPORT','STOP_CORD',
      'CAP_SOURCE_CHANGED','TOKEN_CUTOFF',
      'MEMBER_ISOLATION',
      'CONTROL_FAILURE',
      'EXTERNAL_ROUTING',
      'HUMAN_CHANNEL',
      'OAUTH'
    ));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END
$phase_j$;

-- Only adds viewers on top of the default same-tenant read — this table cannot block reading; to block it, turn on is_private_default.
CREATE TABLE IF NOT EXISTS belief_perms (
  belief_memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  viewer_agent_id  TEXT NOT NULL,
  granted_at       BIGINT NOT NULL,
  revoked_at       BIGINT,
  granted_by       TEXT NOT NULL,
  scope            TEXT,
  PRIMARY KEY (belief_memory_id, viewer_agent_id, granted_at)
);

CREATE INDEX IF NOT EXISTS idx_belief_perms_active
  ON belief_perms(belief_memory_id, viewer_agent_id, granted_at)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_belief_perms_viewer
  ON belief_perms(viewer_agent_id, granted_at)
  WHERE revoked_at IS NULL;

-- If true, even within the same tenant an explicit grant is needed to read.
ALTER TABLE memories ADD COLUMN IF NOT EXISTS is_private_default boolean NOT NULL DEFAULT false;

ALTER TABLE messages ADD COLUMN IF NOT EXISTS cc_agents TEXT[] NOT NULL DEFAULT '{}';

-- Ack per cc recipient — messages.acked_at belongs to the primary recipient (to_agent), so writing a cc's ack there would also clear the primary recipient's unacknowledged state.
-- Migrate an old DB — only once, when the table is first created, mark every cc of an already-acked message as acked (otherwise past cc messages revive in everyone's inbox).
-- Only at creation: keyed on an empty table it ran at every start until the first cc ack, marking cc recipients of newly acked messages as done.
DO $$
BEGIN
  IF to_regclass('message_acks') IS NULL THEN
    CREATE TABLE message_acks (
      message_id  TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      agent_id    TEXT NOT NULL,
      acked_at    BIGINT NOT NULL,
      PRIMARY KEY (message_id, agent_id)
    );
    INSERT INTO message_acks (message_id, agent_id, acked_at)
      SELECT m.id, c.agent, m.acked_at FROM messages m CROSS JOIN LATERAL unnest(m.cc_agents) AS c(agent)
       WHERE m.acked_at IS NOT NULL
      ON CONFLICT DO NOTHING;
  END IF;
END $$;


-- webhook_url is a bearer secret stored unencrypted — anyone who reads it can post to the channel.
CREATE TABLE IF NOT EXISTS slack_hooks (
  agent_id    TEXT PRIMARY KEY,
  webhook_url TEXT NOT NULL,
  created_at  BIGINT NOT NULL
);

-- Google only proves the email; this admin-managed table decides which agent_id (and caps) it signs in as,
-- and the minted JWT stays the single source of authority.
CREATE TABLE IF NOT EXISTS oidc_identities (
  email      TEXT PRIMARY KEY,
  agent_id   TEXT NOT NULL,
  caps       TEXT[] NOT NULL DEFAULT '{}',
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_emails (
  agent_id   TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS attachments (
  id           TEXT PRIMARY KEY,
  filename     TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes   BIGINT NOT NULL,
  data         BYTEA NOT NULL,
  uploaded_by  TEXT NOT NULL,
  created_at   BIGINT NOT NULL,
  attached_at  BIGINT           -- when a message or a meeting turn first carried it; an upload that none carries is removed after a day
);
-- An old database gets the column once — then the files its messages and meeting turns already carry count as sent. Keyed on the column, so it runs only that once.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = current_schema() AND table_name = 'attachments' AND column_name = 'attached_at') THEN
    ALTER TABLE attachments ADD COLUMN attached_at BIGINT;
    UPDATE attachments a SET attached_at = a.created_at
     WHERE EXISTS (SELECT 1 FROM messages m WHERE m.payload -> 'attachments' @> jsonb_build_array(jsonb_build_object('id', a.id)));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_attachments_unsent ON attachments(uploaded_by, created_at) WHERE attached_at IS NULL;

CREATE TABLE IF NOT EXISTS orgs (
  id         TEXT PRIMARY KEY,        -- 'org:acme' or a backfilled user_id
  name       TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS org_members (
  org_id    TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  agent_id  TEXT NOT NULL,
  joined_at BIGINT NOT NULL,
  PRIMARY KEY (org_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_org_members_agent ON org_members(agent_id);

CREATE TABLE IF NOT EXISTS organization_nodes (
  id              TEXT PRIMARY KEY,
  trust_domain_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  label           TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'team',
  created_at      BIGINT NOT NULL,
  updated_at      BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_org_nodes_domain ON organization_nodes(trust_domain_id);
ALTER TABLE organization_nodes ADD COLUMN IF NOT EXISTS is_root BOOLEAN NOT NULL DEFAULT FALSE;
CREATE UNIQUE INDEX IF NOT EXISTS uq_org_nodes_root ON organization_nodes(trust_domain_id) WHERE is_root;

-- A relation gets its own table per kind — the FKs at both ends fix which tables it can connect, so the DDL rejects a row that puts an id of orgs where organization_nodes belongs.

-- Parent and child must share a trust_domain — the condition spans rows, so the DDL cannot catch it and the service layer enforces it.
CREATE TABLE IF NOT EXISTS organization_contains (
  parent_node_id TEXT NOT NULL REFERENCES organization_nodes(id) ON DELETE CASCADE,
  child_node_id  TEXT NOT NULL REFERENCES organization_nodes(id) ON DELETE CASCADE,
  created_at     BIGINT NOT NULL,
  PRIMARY KEY (parent_node_id, child_node_id),
  UNIQUE (child_node_id)
);

-- organization_endorses_objective is defined after objectives, which its FK points to.

-- The org_id of large tables deliberately has no FK — this avoids an FK failure mid-migration or an organization-deletion CASCADE sweeping away a large table.
ALTER TABLE events                ADD COLUMN IF NOT EXISTS org_id TEXT;
ALTER TABLE memories              ADD COLUMN IF NOT EXISTS org_id TEXT;
ALTER TABLE messages              ADD COLUMN IF NOT EXISTS org_id TEXT;
ALTER TABLE jobs                  ADD COLUMN IF NOT EXISTS org_id TEXT;
-- When a running job's hold ends unless its worker renews it (src/jobs.ts JOB_LEASE_MS) — a job past it is closed as abandoned.
ALTER TABLE jobs                  ADD COLUMN IF NOT EXISTS lease_until BIGINT;
ALTER TABLE audit_log             ADD COLUMN IF NOT EXISTS org_id TEXT;
ALTER TABLE user_agent_grants     ADD COLUMN IF NOT EXISTS org_id TEXT;
ALTER TABLE agent_resource_grants ADD COLUMN IF NOT EXISTS org_id TEXT;
ALTER TABLE slack_hooks           ADD COLUMN IF NOT EXISTS org_id TEXT;
ALTER TABLE oidc_identities       ADD COLUMN IF NOT EXISTS org_id TEXT;
-- The Google account (sub) of the link's first sign-in — a sign-in from another account with the same address is refused. Removing the link forgets it.
ALTER TABLE oidc_identities       ADD COLUMN IF NOT EXISTS google_sub TEXT;
ALTER TABLE agent_emails          ADD COLUMN IF NOT EXISTS org_id TEXT;

CREATE INDEX IF NOT EXISTS idx_mem_org_user
  ON memories(org_id, user_id, type, tmt_level) WHERE invalid_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_events_org ON events(org_id, ts);
CREATE INDEX IF NOT EXISTS idx_msg_org ON messages(org_id, ts);

-- Migrate an old DB — rows without org_id take user_id as org_id, which keeps the existing isolation.
-- For tables that fill org_id following the agent, an agent belonging to several organizations gets just one of them, arbitrarily.
DO $phase_s$
BEGIN
  UPDATE memories SET org_id = user_id WHERE org_id IS NULL;
  UPDATE events   SET org_id = user_id WHERE org_id IS NULL;
  UPDATE user_agent_grants SET org_id = user_id WHERE org_id IS NULL;

  INSERT INTO orgs (id, name, created_at)
    SELECT DISTINCT org_id, org_id, 0
      FROM (SELECT org_id FROM memories WHERE org_id IS NOT NULL
            UNION SELECT org_id FROM events WHERE org_id IS NOT NULL) u
   ON CONFLICT (id) DO NOTHING;

  -- Membership is not derived from who wrote what. This block runs at every start, and system authors such as agent:okr
  -- and agent:reality write memories, so a member list taken from the writers named them, and it brought back a member
  -- who had been removed. A member is added only by addOrgMember (perms.ts), which records who added it.

  UPDATE messages m SET org_id = (
    SELECT org_id FROM org_members om WHERE om.agent_id = m.from_agent LIMIT 1
  ) WHERE m.org_id IS NULL;

  UPDATE agent_resource_grants g SET org_id = (
    SELECT org_id FROM org_members om WHERE om.agent_id = g.agent_id LIMIT 1
  ) WHERE g.org_id IS NULL;

  UPDATE slack_hooks h SET org_id = (
    SELECT org_id FROM org_members om WHERE om.agent_id = h.agent_id LIMIT 1
  ) WHERE h.org_id IS NULL;
  UPDATE oidc_identities i SET org_id = (
    SELECT org_id FROM org_members om WHERE om.agent_id = i.agent_id LIMIT 1
  ) WHERE i.org_id IS NULL;
  UPDATE agent_emails e SET org_id = (
    SELECT org_id FROM org_members om WHERE om.agent_id = e.agent_id LIMIT 1
  ) WHERE e.org_id IS NULL;
END
$phase_s$;

-- On rotation the new key becomes active, and the old key goes through retiring (verify only) to retired (rejected).
CREATE TABLE IF NOT EXISTS org_keys (
  kid          TEXT PRIMARY KEY,         -- ulid, JWT header kid
  org_id       TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  alg          TEXT NOT NULL DEFAULT 'EdDSA',
  public_pem   TEXT NOT NULL,
  private_enc  TEXT NOT NULL,            -- PKCS8 private key envelope-encrypted with SEDEON_KEK — base64(iv12 ‖ ciphertext ‖ tag16), AES-GCM (256-bit key)
  status       TEXT NOT NULL,
  created_at   BIGINT NOT NULL,
  retiring_at  BIGINT,
  retired_at   BIGINT
);
CREATE INDEX IF NOT EXISTS idx_org_keys_org ON org_keys(org_id, status);

-- Change the CHECK on kind together with CREDENTIAL_KINDS in src/agent-credentials.ts.
CREATE TABLE IF NOT EXISTS agent_credentials (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  agent_id     TEXT,                    -- NULL = a tenant (observer) credential / a value = a resident (robot) credential
  adapter      TEXT NOT NULL,           -- the adapter vocabulary of CredentialProvider.getToken, as is ('google_drive' etc.)
  kind         TEXT NOT NULL CHECK (kind IN ('sa_key','oauth_refresh','raw_token')),
  enc          TEXT NOT NULL,           -- SEDEON_KEK envelope ciphertext (cannot be decrypted from a DB dump alone) — never emitted to logs, audit or errors
  fingerprint  TEXT,                    -- keeps only identity, not the value (to confirm rotation; cannot be reversed)
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  expires_at   BIGINT NOT NULL,         -- required so no credential is without an expiry · once past, it is not resolved
  last_used_at BIGINT,
  created_at   BIGINT NOT NULL,
  created_by   TEXT,
  reason       TEXT,
  revoked_at   BIGINT,
  revoked_by   TEXT,
  rotated_from TEXT
);
-- At most one active credential per scope — NULL values are distinct in a unique index, so the index is split in two.
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_cred_active_org
  ON agent_credentials(org_id, adapter) WHERE status = 'active' AND agent_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_cred_active_resident
  ON agent_credentials(org_id, agent_id, adapter) WHERE status = 'active' AND agent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_agent_cred_lookup
  ON agent_credentials(org_id, adapter, status);

CREATE TABLE IF NOT EXISTS meetings (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  topic        TEXT NOT NULL,
  kind         TEXT NOT NULL,
  convener     TEXT NOT NULL,
  chair        TEXT NOT NULL,
  state        TEXT NOT NULL DEFAULT 'scheduled',
  outcome      TEXT,
  deadline     BIGINT,                -- when the session closes — it closes at this time even without a decision
  max_wait     BIGINT,                -- duration (ms) — the response window for each invitation, and the threshold at which the convener is notified once awaiting has lasted this long
  max_turns    INT,
  turn_count   INT NOT NULL DEFAULT 0,
  spawned_from TEXT,                  -- source — the meeting id if a decision meeting split off from a discussion, or the attention item's ref_id if auto-convened
  awaiting_since BIGINT,
  escalated_at BIGINT,               -- when the convener was notified that awaiting passed max_wait — a mark so it is notified only once
  revealed     BOOLEAN NOT NULL DEFAULT FALSE,  -- until revealed, each participant sees only their own remarks in ideation (a blind round to prevent anchoring)
  created_at   BIGINT NOT NULL,
  closed_at    BIGINT
);
CREATE INDEX IF NOT EXISTS idx_meetings_org ON meetings(org_id, state);
-- For existing DBs (CREATE TABLE IF NOT EXISTS does not add columns)
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS awaiting_since BIGINT;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS escalated_at  BIGINT;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS revealed BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS meeting_participants (
  meeting_id  TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  agent_id    TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'participant',
  criticality TEXT NOT NULL DEFAULT 'optional',
  PRIMARY KEY (meeting_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_meeting_participants_agent ON meeting_participants(agent_id);

-- Only a meeting that closed as decided and recorded the deciding belief has a row — other meetings do not enter.
CREATE TABLE IF NOT EXISTS meeting_decisions (
  meeting_id    TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  org_id        TEXT NOT NULL,
  chair         TEXT NOT NULL,
  decision_type TEXT NOT NULL,              -- holds meetings.kind as is
  decision_refs JSONB NOT NULL,             -- array of belief ids this meeting decided — separate from canon adoption
  participants  JSONB NOT NULL,
  outcome_refs  JSONB,                      -- a place to link outcomes outside the meeting later — NULL when created
  created_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meeting_decisions_chair ON meeting_decisions(chair, decision_type);

-- A message with meeting_id is a turn of the meeting — it is not attached to invitation · call messages.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS meeting_id TEXT;
CREATE INDEX IF NOT EXISTS idx_msg_meeting ON messages(meeting_id, ts) WHERE meeting_id IS NOT NULL;

-- responded_at is the time of the first remark, and the response window counts from invited_at.
-- escalated_at is when the convener was notified of no response (once per participant per meeting).
ALTER TABLE meeting_participants ADD COLUMN IF NOT EXISTS invited_at        BIGINT;
ALTER TABLE meeting_participants ADD COLUMN IF NOT EXISTS invite_message_id TEXT;
ALTER TABLE meeting_participants ADD COLUMN IF NOT EXISTS responded_at      BIGINT;
ALTER TABLE meeting_participants ADD COLUMN IF NOT EXISTS escalated_at      BIGINT;
-- Uniqueness on the message row so the same invitation and the same no-response notice are never created twice (sweep retry · concurrent runs).
CREATE UNIQUE INDEX IF NOT EXISTS uq_msg_meeting_invite
  ON messages ((payload->'meeting_invite'->>'meeting_id'), to_agent, (payload->'meeting_invite'->>'generation'))
  WHERE payload->'meeting_invite' IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_msg_meeting_unresponsive
  ON messages ((payload->'meeting_unresponsive'->>'meeting_id'), (payload->'meeting_unresponsive'->>'agent_id'))
  WHERE payload->'meeting_unresponsive' IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_msg_meeting_call
  ON messages ((payload->'meeting_call'->>'meeting_id'))
  WHERE payload->'meeting_call' IS NOT NULL;
-- Backfill — participants who had already spoken before this column existed. If left empty, the first sweep of an open meeting counts them as unresponsive. Idempotent (fills only NULLs).
UPDATE meeting_participants p
   SET responded_at = t.first_ts
  FROM (SELECT meeting_id, from_agent, min(ts) AS first_ts FROM messages
         WHERE meeting_id IS NOT NULL GROUP BY meeting_id, from_agent) t
 WHERE p.meeting_id = t.meeting_id AND p.agent_id = t.from_agent AND p.responded_at IS NULL;

-- Inbound identity comes only from this allowlist — if absent it is refused (default-deny), and the Slack user_id is used only as a lookup key, not as an identity.
-- Rows are inserted only through an authenticated path such as login + a one-time code (/sedeon link).
CREATE TABLE IF NOT EXISTS slack_users (
  slack_user_id  TEXT PRIMARY KEY,
  slack_team_id  TEXT,
  agent_id       TEXT NOT NULL,
  org_id         TEXT,
  created_at     BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_slack_users_agent ON slack_users(agent_id);

CREATE TABLE IF NOT EXISTS slack_installs (
  slack_team_id  TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL,
  bot_token_enc  TEXT NOT NULL,        -- plaintext is not kept in the DB — an envelope from orgkeys.encryptPrivate (base64 · AES-GCM)
  bot_user_id    TEXT,
  team_name      TEXT,
  created_at     BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_slack_installs_org ON slack_installs(org_id);

-- The basis for telling whether a thread is one we posted — thread_ts can be forged by the sender, so replies in a thread with no mapping are not accepted.
CREATE TABLE IF NOT EXISTS slack_threads (
  channel_id   TEXT NOT NULL,
  thread_ts    TEXT NOT NULL,
  message_id   TEXT NOT NULL,          -- sedeon messages.id
  agent_id     TEXT NOT NULL,          -- the agent that received the notification — accepted only if the binding of the Slack user who replied equals this agent
  org_id       TEXT,
  created_at   BIGINT NOT NULL,
  PRIMARY KEY (channel_id, thread_ts)
);
CREATE INDEX IF NOT EXISTS idx_slack_threads_msg ON slack_threads(message_id);

CREATE TABLE IF NOT EXISTS kg_nodes (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  org_id          TEXT,
  normalized_text TEXT NOT NULL,
  raw_text        TEXT NOT NULL,
  embedding       vector(384),
  doc_freq        INT DEFAULT 1,
  created_at      BIGINT NOT NULL,
  UNIQUE (user_id, normalized_text)
);
CREATE INDEX IF NOT EXISTS idx_kg_nodes_user ON kg_nodes(user_id);
CREATE INDEX IF NOT EXISTS idx_kg_nodes_org  ON kg_nodes(org_id) WHERE org_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kg_nodes_emb
  ON kg_nodes USING hnsw (embedding vector_cosine_ops);

CREATE TABLE IF NOT EXISTS kg_edges (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  org_id      TEXT,
  src_node    TEXT NOT NULL REFERENCES kg_nodes(id) ON DELETE CASCADE,
  dst_node    TEXT NOT NULL REFERENCES kg_nodes(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('relation','synonymy')),
  weight      REAL DEFAULT 1.0,
  predicate   TEXT,                              -- the verb phrase extracted by the LLM for a relation kind
  memory_id   TEXT REFERENCES memories(id) ON DELETE CASCADE,  -- source (NULL for synonymy)
  created_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kg_edges_src    ON kg_edges(user_id, src_node);
CREATE INDEX IF NOT EXISTS idx_kg_edges_dst    ON kg_edges(user_id, dst_node);
CREATE INDEX IF NOT EXISTS idx_kg_edges_memory ON kg_edges(memory_id) WHERE memory_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS kg_memory_nodes (
  memory_id  TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  node_id    TEXT NOT NULL REFERENCES kg_nodes(id) ON DELETE CASCADE,
  weight     REAL DEFAULT 1.0,
  PRIMARY KEY (memory_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_kg_mem_nodes_node ON kg_memory_nodes(node_id);

-- Resolved rows are not deleted either — they are the history of the doctrine being challenged.
CREATE TABLE IF NOT EXISTS anomalies (
  id                            TEXT PRIMARY KEY,
  org_id                        TEXT,
  parent_id                     TEXT NOT NULL,
  canon_id                      TEXT,
  detected_at                   BIGINT NOT NULL,
  updated_at                    BIGINT NOT NULL,
  independent_divergence        INTEGER NOT NULL DEFAULT 0,  -- content independence
  independent_actor_divergence  INTEGER NOT NULL DEFAULT 0,
  divergent_snapshot            JSONB,                       -- [{content_hash, holders, warrant}] — no belief text: each viewer's read gate decides what a list shows
  state                         TEXT NOT NULL DEFAULT 'suspected'
                                  CHECK (state IN ('suspected','charged','resolved')),
  resolution                    TEXT                         -- 'upheld'|'revoked' (state=resolved)
);
CREATE INDEX IF NOT EXISTS idx_anomalies_parent    ON anomalies(parent_id);
CREATE INDEX IF NOT EXISTS idx_anomalies_org_state ON anomalies(org_id, state);
-- At most one active (unresolved) case per canon — a re-charge after resolved is a new case.
CREATE UNIQUE INDEX IF NOT EXISTS idx_anomalies_active_canon
  ON anomalies(canon_id) WHERE state <> 'resolved';

-- seed is a dimension a human entered (starting at observation 0), emergent is a snapshot the sweep takes from a cluster.
CREATE TABLE IF NOT EXISTS candidate_dimensions (
  id                   TEXT PRIMARY KEY,
  org_id               TEXT,
  source               TEXT NOT NULL DEFAULT 'emergent'
                         CHECK (source IN ('seed','emergent')),
  label                TEXT,
  member_ids           JSONB,                       -- emergent: snapshot of belief ids
  independent_actors   INTEGER NOT NULL DEFAULT 0,
  warrant              TEXT,
  warrant_weighted     REAL    NOT NULL DEFAULT 0,
  parents              JSONB,                       -- the distinct parent_id the members hang from
  size                 INTEGER NOT NULL DEFAULT 0,
  created_at           BIGINT NOT NULL,
  updated_at           BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_canddim_org_source ON candidate_dimensions(org_id, source);
CREATE UNIQUE INDEX IF NOT EXISTS idx_canddim_seed_label
  ON candidate_dimensions(org_id, label) WHERE source = 'seed';

-- status is a lifecycle separate from source — the sweep replaces only rows with status = 'emergent', so proposals · vetoes remain.
-- Seed rows are inserted as active, unlike the default.
ALTER TABLE candidate_dimensions ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'emergent'
  CHECK (status IN ('emergent','proposed','awaiting_veto','active','vetoed'));
-- Preventing re-proposal after a veto — the set of member content_hash values of a vetoed dimension. Skip if a new signal is substantively the same.
ALTER TABLE candidate_dimensions ADD COLUMN IF NOT EXISTS vetoed_member_hashes JSONB;
-- An internal factor the allocator multiplies into priority so a deficit alone cannot drag exploration along (defense against ignorance poisoning)
-- (canon dependence · mission link) — 0 drops it from exploit.
ALTER TABLE candidate_dimensions ADD COLUMN IF NOT EXISTS internal_relevance INTEGER NOT NULL DEFAULT 0;
-- A signal to tell a dimension that was never observed (cold) from one whose observation stopped (went-dark) — nothing reads it yet.
ALTER TABLE candidate_dimensions ADD COLUMN IF NOT EXISTS first_observed_at BIGINT;
ALTER TABLE candidate_dimensions ADD COLUMN IF NOT EXISTS last_observed_at  BIGINT;
CREATE INDEX IF NOT EXISTS idx_canddim_status ON candidate_dimensions(org_id, status);
-- Suppression is a tombstone that keeps the row — it records who · when · why so an uncomfortable dimension does not quietly disappear.
-- suppress_pending is a proposal before ratification, so it still stays on the frontier.
ALTER TABLE candidate_dimensions DROP CONSTRAINT IF EXISTS candidate_dimensions_status_check;
ALTER TABLE candidate_dimensions ADD CONSTRAINT candidate_dimensions_status_check
  CHECK (status IN ('emergent','proposed','awaiting_veto','active','vetoed','suppress_pending','suppressed'));
ALTER TABLE candidate_dimensions ADD COLUMN IF NOT EXISTS suppressed_by     TEXT;
ALTER TABLE candidate_dimensions ADD COLUMN IF NOT EXISTS suppressed_at     BIGINT;
ALTER TABLE candidate_dimensions ADD COLUMN IF NOT EXISTS suppress_reason   TEXT;

-- Keeps state over time (first seen · service history) — columns like deficit · overdue are a snapshot of the last scan, and the current value is computed by boundaryScan on demand.
CREATE TABLE IF NOT EXISTS coverage_gaps (
  id                    TEXT PRIMARY KEY,
  org_id                TEXT,
  kind                  TEXT NOT NULL CHECK (kind IN ('canon_parent','dimension')),
  ref                   TEXT NOT NULL,            -- canon parent_id or dimension id
  label                 TEXT,
  observation_count     INTEGER NOT NULL DEFAULT 0,
  deficit               REAL    NOT NULL DEFAULT 0,
  stakes                TEXT,
  volatility            TEXT,
  challenge_vacuum_days INTEGER,                  -- null = no challenge / n/a
  review_interval_days  INTEGER,
  overdue_days          INTEGER NOT NULL DEFAULT 0,
  first_detected_at     BIGINT NOT NULL,
  last_seen_at          BIGINT NOT NULL,          -- last observed in a scan (a prune candidate if absent)
  last_serviced_at      BIGINT,
  times_serviced        INTEGER NOT NULL DEFAULT 0,
  created_at            BIGINT NOT NULL,
  updated_at            BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_coverage_gaps_ref ON coverage_gaps(org_id, kind, ref);
CREATE INDEX IF NOT EXISTS idx_coverage_gaps_org ON coverage_gaps(org_id);

CREATE TABLE IF NOT EXISTS metrics (
  id            TEXT PRIMARY KEY,
  org_id        TEXT,
  name          TEXT NOT NULL,
  unit          TEXT,
  description   TEXT,
  current_value DOUBLE PRECISION,              -- latest observed value (NULL = not observed)
  observed_at   BIGINT,                        -- time current_value was observed
  updated_by    TEXT,                          -- the observing principal. The connector path writes 'source:<kind>'
  source_kind   TEXT,                          -- NULL means no observation source is bound — there is no path for values to arrive
  source_config JSONB,                         -- connector parameters { event_kind, window_days, ... }
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_metrics_name ON metrics(org_id, name);
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS source_kind   TEXT;
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS source_config JSONB;
-- deprecated is a tombstone — metric rows are not deleted. def_* is the belief holding the definition (definition history is a supersede chain).
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS status        TEXT NOT NULL DEFAULT 'active'
  CHECK (status IN ('proposed','active','deprecated'));
ALTER TABLE metrics DROP CONSTRAINT IF EXISTS metrics_status_check;
ALTER TABLE metrics ADD CONSTRAINT metrics_status_check
  CHECK (status IN ('proposed','active','deprecated','rejected'));
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS reject_reason TEXT;
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS rejected_at   BIGINT;
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS rejected_by   TEXT;
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS def_belief_id TEXT REFERENCES memories(id);
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS def_anchor_id TEXT REFERENCES memories(id);

-- producer · verifier are not declared by the proposer — evidence classification decides them and the gate trusts only these values (if the two are equal, it is self-evidence).
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS producer_kind       TEXT;
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS verifier_kind       TEXT;
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS evidence_confidence DOUBLE PRECISION;   -- classification confidence (0..1)
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS evidence_rationale  TEXT;

-- source_class is where the observed value came from (a fact derived from the connector classification), evidence_grade is the grade Authority recognized — usually they match but can diverge, so they are kept separate.
-- A NULL evidence_grade means not yet judged — different from weak.
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS source_class   TEXT
  CHECK (source_class IN ('external','system_derived','self_report'));
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS evidence_grade TEXT
  CHECK (evidence_grade IN ('strong','medium','weak'));
-- The cap is computed by the system and humans cannot write it — evidence_grade is stored only at or below this cap (so a grade cannot be raised just because something matters).
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS evidence_ceiling TEXT
  CHECK (evidence_ceiling IN ('strong','medium','weak'));
-- The grade is not filled here — the derivation rule lives only in code (syncEvidenceClassification). Keeping it in two places makes them drift apart.

-- append-only — rows are never edited or deleted.
CREATE TABLE IF NOT EXISTS metric_observations (
  id          TEXT PRIMARY KEY,
  metric_id   TEXT NOT NULL REFERENCES metrics(id) ON DELETE CASCADE,
  org_id      TEXT,
  value       DOUBLE PRECISION NOT NULL,
  observed_at BIGINT NOT NULL,
  source      TEXT                             -- updated_by as is ('source:<kind>')
);
CREATE INDEX IF NOT EXISTS idx_metric_obs ON metric_observations(metric_id, observed_at);

-- A not_observed row has a NULL value (distinct from 0) — metrics.current_value is left alone, so the last value stays.
-- drift is the change from the previous observation, and NULL if there is no previous one or it was not observed.
ALTER TABLE metric_observations ALTER COLUMN value DROP NOT NULL;
ALTER TABLE metric_observations ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'observed'
  CHECK (status IN ('observed','not_observed'));
ALTER TABLE metric_observations ADD COLUMN IF NOT EXISTS drift DOUBLE PRECISION;
ALTER TABLE metric_observations ADD COLUMN IF NOT EXISTS connector_version TEXT;
-- The installed version of the code that produced the observation — an install row id or 'builtin' (built into the product); NULL means the source is unknown. 'builtin' is a possible value, so no FK is set.
ALTER TABLE metric_observations ADD COLUMN IF NOT EXISTS extension_install_id TEXT;

CREATE TABLE IF NOT EXISTS key_results (
  id            TEXT PRIMARY KEY,
  org_id        TEXT,
  objective_ref TEXT NOT NULL,
  description   TEXT NOT NULL,
  metric_id     TEXT REFERENCES metrics(id) ON DELETE SET NULL,   -- NULL if unresolved
  target        DOUBLE PRECISION,
  direction     TEXT CHECK (direction IN ('increase','decrease','maintain')),
  baseline      DOUBLE PRECISION,              -- progress % reference point (NULL = treated as 0)
  deadline      TEXT,
  status        TEXT NOT NULL DEFAULT 'unresolved' CHECK (status IN ('metric_backed','unresolved')),
  belief_id     TEXT REFERENCES memories(id),    -- the original of the KR definition (current version) — key_results is a projection for progress computation, and the definition history is in the supersede chain
  anchor_id     TEXT REFERENCES memories(id),    -- stable identity fact of the KR (the common parent of the beliefs)
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_key_results_org ON key_results(org_id, objective_ref);
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS belief_id TEXT REFERENCES memories(id);
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS anchor_id TEXT REFERENCES memories(id);

-- kr_type changes only the reaction (whether to send it to a meeting etc.), not the firing threshold — the default committed is the strictest.
-- Only review_status = 'active' counts toward OKR · progress — if the deliberation gate is off, rows go straight in as active.
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS kr_type       TEXT NOT NULL DEFAULT 'committed'
  CHECK (kr_type IN ('committed','aspirational','learning'));
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS review_status TEXT NOT NULL DEFAULT 'active'
  CHECK (review_status IN ('active','proposed','rejected'));

CREATE TABLE IF NOT EXISTS objectives (
  id            TEXT PRIMARY KEY,
  org_id        TEXT,
  objective_ref TEXT NOT NULL,
  title         TEXT NOT NULL,
  description   TEXT,
  quarter       TEXT,
  start_date    TEXT,                           -- 'YYYY-MM-DD' or a quarter notation
  end_date      TEXT,
  status        TEXT NOT NULL DEFAULT 'active'  -- only active is exposed in the preamble
                CHECK (status IN ('draft','proposed','active','closed','archived')),
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL,
  UNIQUE (org_id, objective_ref)
);
CREATE INDEX IF NOT EXISTS idx_objectives_org ON objectives(org_id, status);

ALTER TABLE objectives DROP CONSTRAINT IF EXISTS objectives_status_check;
ALTER TABLE objectives ADD CONSTRAINT objectives_status_check
  CHECK (status IN ('draft','proposed','active','closed','archived','rejected'));
ALTER TABLE objectives ADD COLUMN IF NOT EXISTS supersedes_objective_id TEXT;

-- Advice only and does not change state — severity is not a gate either. State transitions are made only by Authority's endorsement · rejection.
CREATE TABLE IF NOT EXISTS planning_reviews (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  target_kind  TEXT NOT NULL DEFAULT 'objective' CHECK (target_kind IN ('objective','kr')),
  target_id    TEXT NOT NULL,                 -- no FK — advice history remains even if the target is deleted
  author       TEXT NOT NULL,
  severity     TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info','warn','critical')),
  sections     JSONB NOT NULL DEFAULT '[]'::jsonb,   -- [{kind, note}]
  created_at   BIGINT NOT NULL
);

-- If proposed_by is NULL the proposer is unknown (a proposal from before this column existed).
ALTER TABLE objectives ADD COLUMN IF NOT EXISTS proposed_by TEXT;

-- A re-proposal overwrites the same row, so a revision count tells it from the original proposal (0 = original) — otherwise, sending a rejection back to draft loses why it came back.
ALTER TABLE objectives ADD COLUMN IF NOT EXISTS revision INT NOT NULL DEFAULT 0;

-- The rejection reason is also kept on the row — audit_log needs admin:read, so the resident that proposed cannot read it.
ALTER TABLE objectives ADD COLUMN IF NOT EXISTS reject_reason TEXT;
ALTER TABLE objectives ADD COLUMN IF NOT EXISTS rejected_at    BIGINT;
ALTER TABLE objectives ADD COLUMN IF NOT EXISTS rejected_by    TEXT;

ALTER TABLE key_results ADD COLUMN IF NOT EXISTS reject_reason TEXT;
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS rejected_at   BIGINT;
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS rejected_by   TEXT;

ALTER TABLE key_results ADD COLUMN IF NOT EXISTS retire_reason TEXT;
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS retired_at    BIGINT;
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS retired_by    TEXT;
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS superseded_by TEXT;   -- what replaced this (KR id)

-- The CHECK value list is changed in this one place only — the file re-runs on every init, so re-applying a CHECK with fewer values elsewhere would hit rows that have the new values and make the apply fail.
-- withdrawn (the proposer takes it back before a verdict) is a different event from rejected · retired. proposed only means 'waiting for a decision', so no combined state is created.
ALTER TABLE key_results DROP CONSTRAINT IF EXISTS key_results_review_status_check;
ALTER TABLE key_results ADD CONSTRAINT key_results_review_status_check
  CHECK (review_status IN ('active','proposed','rejected','retired','withdrawn'));
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS withdraw_reason TEXT;
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS withdrawn_at    BIGINT;
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS withdrawn_by    TEXT;

-- The reason for a version change lives in the new version — when an old version is auto-withdrawn, the server does not write a sentence into the human reason column (withdraw_reason).
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS supersede_reason TEXT;
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS supersedes       TEXT;   -- the old version this replaced (KR id)
CREATE INDEX IF NOT EXISTS idx_key_results_supersedes ON key_results(supersedes) WHERE supersedes IS NOT NULL;

-- For display, not authority — authority is always checked by token · capability and is not derived from a capability either (it would expose others' permissions).
ALTER TABLE org_members ADD COLUMN IF NOT EXISTS directory_role TEXT;

-- Authority opens a retrospective, but the organization can request one — the request stays as a row, not a message, and does not disappear until it is judged.
CREATE TABLE IF NOT EXISTS objective_review_requests (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  objective_id  TEXT NOT NULL,
  requested_by  TEXT NOT NULL,
  reason        TEXT NOT NULL,
  evidence      JSONB NOT NULL DEFAULT '[]'::jsonb,  -- grounds: events/results [{kind, ref, note}]
  state         TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','accepted','rejected')),
  decided_by    TEXT,
  decided_at    BIGINT,
  reject_reason TEXT,
  review_id     TEXT,                             -- if accepted, the retrospective opened by this request
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_requests_org ON objective_review_requests(org_id, state);
CREATE UNIQUE INDEX IF NOT EXISTS idx_review_requests_one_pending
  ON objective_review_requests(org_id, objective_id) WHERE state = 'pending';

-- Accumulates the versions before a re-proposal overwrites the objectives row (append-only) — no FK, so they remain even if the objective is archived.
CREATE TABLE IF NOT EXISTS objective_revisions (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  objective_id  TEXT NOT NULL,
  revision      INT NOT NULL,              -- the revision this version held (0 = original proposal)
  title         TEXT NOT NULL,
  description   TEXT,
  status        TEXT NOT NULL,             -- status at the time it was replaced: 'proposed' (refined) | 'rejected' (sent back)
  reject_reason TEXT,
  proposed_by   TEXT,
  superseded_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_objective_revisions ON objective_revisions(org_id, objective_id, revision);

ALTER TABLE key_results ADD COLUMN IF NOT EXISTS proposed_by TEXT;

ALTER TABLE metrics ADD COLUMN IF NOT EXISTS proposed_by TEXT;

-- Only marks whether the review is by the proposer themself (does not block) — NULL means unknown, which differs from false.
ALTER TABLE planning_reviews ADD COLUMN IF NOT EXISTS self_review BOOLEAN;
CREATE INDEX IF NOT EXISTS idx_planning_reviews_target ON planning_reviews(org_id, target_kind, target_id);

-- No root id is kept (one more value that could drift) — read flat and link in code.
-- No FK, so replies remain even if the parent is deleted.
ALTER TABLE planning_reviews ADD COLUMN IF NOT EXISTS reply_to TEXT;
CREATE INDEX IF NOT EXISTS idx_planning_reviews_reply ON planning_reviews(reply_to);

-- Roles are split: outcome is set by the system from KR progress when opened, explanation · lessons are written by the owner, and validation by Authority (to prevent self-evidence).
-- A record that is never deleted — no FK, so it remains even if the objective is archived.
CREATE TABLE IF NOT EXISTS objective_reviews (
  id              TEXT PRIMARY KEY,
  org_id          TEXT NOT NULL,
  objective_id    TEXT NOT NULL,
  outcome         TEXT NOT NULL CHECK (outcome IN ('achieved','partial','missed','unmeasured')),
  outcome_detail  JSONB NOT NULL DEFAULT '{}'::jsonb,   -- {avg_progress, kr_total, measurable, achieved, partial, missed, unmeasured}
  -- snapshot at open {observed, coverage[]} — the system always fills coverage (if a missing dimension is invisible, it reads as if everything was seen).
  -- '{}' is an old row from before the brief existed (read as null).
  brief           JSONB NOT NULL DEFAULT '{}'::jsonb,
  explanation     TEXT,
  lessons         JSONB NOT NULL DEFAULT '[]'::jsonb,   -- [string] lessons for the next plan
  authored_by     TEXT,
  validation      TEXT NOT NULL DEFAULT 'pending' CHECK (validation IN ('pending','validated','needs_replan')),
  validated_by    TEXT,
  validated_at    BIGINT,
  created_at      BIGINT NOT NULL,
  updated_at      BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_objective_reviews_obj ON objective_reviews(org_id, objective_id);
-- validation is not edited (it is a fact fixed at that time) — an overturn is layered on top only once, and an overturned confirmation cannot pay off the retrospective debt.
ALTER TABLE objective_reviews ADD COLUMN IF NOT EXISTS reversed_at     BIGINT;
ALTER TABLE objective_reviews ADD COLUMN IF NOT EXISTS reversed_by     TEXT;
ALTER TABLE objective_reviews ADD COLUMN IF NOT EXISTS reversal_reason TEXT;
ALTER TABLE objective_reviews ADD COLUMN IF NOT EXISTS brief JSONB NOT NULL DEFAULT '{}'::jsonb;
-- needs_replan produces a new round row and the previous round is locked — prior_review_id is the needs_replan retrospective it follows.
ALTER TABLE objective_reviews ADD COLUMN IF NOT EXISTS validation_note TEXT;
ALTER TABLE objective_reviews ADD COLUMN IF NOT EXISTS round INT NOT NULL DEFAULT 1;
ALTER TABLE objective_reviews ADD COLUMN IF NOT EXISTS prior_review_id TEXT;

-- This table does not touch objectives.status — executing a supersede decision is done by migration_plans.
-- impact is a snapshot the system takes when opening, argument is the challenger's, decision is written by Authority and locked once set.
CREATE TABLE IF NOT EXISTS objective_challenges (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  objective_id  TEXT NOT NULL,
  -- {direct, rollup, descendant_objectives}
  impact        JSONB NOT NULL DEFAULT '{}'::jsonb,
  argument      TEXT NOT NULL,
  opened_by     TEXT NOT NULL,
  decision      TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending','keep','supersede')),
  decided_by    TEXT,
  decided_at    BIGINT,
  decision_note TEXT,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_objective_challenges_obj ON objective_challenges(org_id, objective_id);

-- Execution ends commitments but does not delete them — an objective is closed, a KR is retired, and to-dos are not auto-cancelled (default continue; cancel is decided one by one).
CREATE TABLE IF NOT EXISTS migration_plans (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  objective_id  TEXT NOT NULL,
  challenge_id  TEXT NOT NULL,
  plan          JSONB NOT NULL DEFAULT '{}'::jsonb,   -- {close_objective, krs[], budget{sunk,release,note}, meetings[], tasks[{kind,id,description,disposition}], descendant_objectives[]}
  status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','rejected','executed')),
  decided_by    TEXT,
  decided_at    BIGINT,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_migration_plans_obj ON migration_plans(org_id, objective_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_migration_plans_challenge ON migration_plans(challenge_id);

-- One row per objective — a projection assembled and upserted from the objective · retrospectives · challenges, so it is not edited directly.
CREATE TABLE IF NOT EXISTS planning_cases (
  id                 TEXT PRIMARY KEY,
  org_id             TEXT NOT NULL,
  objective_id       TEXT NOT NULL,
  objective_ref      TEXT,
  title              TEXT NOT NULL,
  outcome            TEXT NOT NULL,
  context_text       TEXT,
  decision_text      TEXT,
  rationale          TEXT,
  lessons            JSONB NOT NULL DEFAULT '[]'::jsonb,
  failure_repetition INT  NOT NULL DEFAULT 0,       -- number of missed · needs_replan retrospectives of this objective
  embed_text         TEXT,
  embedding          vector(384),                   -- if NULL, the worker backfills it (embedPlanningCases)
  source_review_id   TEXT,
  -- Short text separates poorly on embeddings alone, so keyword matches are blended with the vector results by RRF.
  search_tsv         tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(title,'') || ' ' || coalesce(embed_text,''))) STORED,
  created_at         BIGINT NOT NULL,
  updated_at         BIGINT NOT NULL,
  UNIQUE (org_id, objective_id)
);
CREATE INDEX IF NOT EXISTS idx_planning_cases_org ON planning_cases(org_id);
CREATE INDEX IF NOT EXISTS idx_planning_cases_embedding_hnsw
  ON planning_cases USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS idx_planning_cases_tsv ON planning_cases USING gin(search_tsv);
-- For old DBs — the expression must equal the search_tsv in the CREATE TABLE above.
ALTER TABLE planning_cases ADD COLUMN IF NOT EXISTS search_tsv tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', coalesce(title,'') || ' ' || coalesce(embed_text,''))) STORED;

-- The node's trust_domain and the objective's org_id must be equal — endorseObjective enforces it, not the DB.
CREATE TABLE IF NOT EXISTS organization_endorses_objective (
  organization_node_id TEXT NOT NULL REFERENCES organization_nodes(id) ON DELETE CASCADE,
  objective_id         TEXT NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
  created_at           BIGINT NOT NULL,
  PRIMARY KEY (organization_node_id, objective_id)
);
CREATE INDEX IF NOT EXISTS idx_org_endorses_obj ON organization_endorses_objective(objective_id);

-- Even if the evidence is refuted, the endorsement edge stays (evidence and endorsement are separate) — it is removed only when the endorsement is revoked.
CREATE TABLE IF NOT EXISTS organization_endorses_belief (
  organization_node_id TEXT NOT NULL REFERENCES organization_nodes(id) ON DELETE CASCADE,
  memory_id            TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  created_at           BIGINT NOT NULL,
  PRIMARY KEY (organization_node_id, memory_id)
);
CREATE INDEX IF NOT EXISTS idx_org_endorses_belief ON organization_endorses_belief(memory_id);

-- What links a KR to an objective is objective_id — objective_ref remains only as a human-readable label.
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS objective_id TEXT REFERENCES objectives(id);
CREATE INDEX IF NOT EXISTS idx_key_results_objective ON key_results(objective_id);

-- Create an objectives row for each old objective_ref — a (org_id, objective_ref) conflict is skipped, so it gives the same result even with random ids and repeated runs.
INSERT INTO objectives (id, org_id, objective_ref, title, status, created_at, updated_at)
SELECT 'obj_' || gen_random_uuid(),
       org_id, objective_ref, objective_ref, 'active',
       min(created_at), min(created_at)
  FROM key_results
 WHERE org_id IS NOT NULL AND objective_ref IS NOT NULL
 GROUP BY org_id, objective_ref
    ON CONFLICT (org_id, objective_ref) DO NOTHING;

-- Fill objective_id of old KRs — rows already correct are left alone, so repeated runs give the same result.
UPDATE key_results kr
   SET objective_id = o.id
  FROM objectives o
 WHERE o.org_id = kr.org_id AND o.objective_ref = kr.objective_ref
   AND kr.objective_id IS DISTINCT FROM o.id;

CREATE TABLE IF NOT EXISTS attention_items (
  id          TEXT PRIMARY KEY,
  org_id      TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('OFF_TRACK','SOURCE_STALE','WATCHDOG','NEW_PROPOSAL','BELIEF_CHALLENGE')),
  ref_kind    TEXT,
  ref_id      TEXT NOT NULL DEFAULT '',  -- part of the idempotency key, so '' instead of NULL — NULLs are distinct in a unique index and duplicates would pile up
  score       DOUBLE PRECISION NOT NULL DEFAULT 0,
  state       TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','triaged','consumed','ignored','closed')),
  consumer    TEXT CHECK (consumer IN ('meeting','briefing','ask_agent','active_source','ignore')),
  first_seen  BIGINT NOT NULL,
  last_seen   BIGINT NOT NULL,
  meta_json   JSONB NOT NULL DEFAULT '{}',
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attention_org_state ON attention_items(org_id, state);
CREATE UNIQUE INDEX IF NOT EXISTS uq_attention_open ON attention_items(org_id, type, ref_id) WHERE state = 'open';
-- The same (org, type, ref_id) is one issue until closed, so uniqueness is applied to all rows that are not closed — when detected again, it is reopened instead of a new row.
ALTER TABLE attention_items DROP CONSTRAINT IF EXISTS attention_items_state_check;
ALTER TABLE attention_items ADD CONSTRAINT attention_items_state_check
  CHECK (state IN ('open','triaged','consumed','ignored','closed'));
DROP INDEX IF EXISTS uq_attention_open;
CREATE UNIQUE INDEX IF NOT EXISTS uq_attention_active ON attention_items(org_id, type, ref_id) WHERE state <> 'closed';
-- Add a new type to this list and change it together with AttentionType in TS — appending another DROP · ADD at the end of the file would quietly override this list.
ALTER TABLE attention_items DROP CONSTRAINT IF EXISTS attention_items_type_check;
ALTER TABLE attention_items ADD CONSTRAINT attention_items_type_check
  CHECK (type IN ('OFF_TRACK','SOURCE_STALE','WATCHDOG','NEW_PROPOSAL','BELIEF_CHALLENGE','STALE_ACTION','REALITY_TXN','REVIEW_REQUIRED','DECLASSIFY_REQUEST','CAPABILITY_GAP'));

-- meeting_pending = a meeting on the same ref is open so it is deferred (retry), meeting_capped = convened up to the cap and still unresolved so no more are convened,
-- processing = a REALITY_TXN awaiting resolution execution so it is not convened again — these are events with different meanings, so the values are split.
ALTER TABLE attention_items DROP CONSTRAINT IF EXISTS attention_items_consumer_check;
ALTER TABLE attention_items ADD CONSTRAINT attention_items_consumer_check
  CHECK (consumer IN ('meeting','meeting_pending','meeting_capped','processing','briefing','ask_agent','active_source','ignore',
                      -- 'briefing' is no longer created but old rows remain, so it is not removed (removing it would make ADD CONSTRAINT fail on old rows).
                      'planning','acceptance','operator','unassigned'));

CREATE TABLE IF NOT EXISTS action_items (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  source_kind  TEXT,
  source_id    TEXT,                      -- meeting_id / belief_id
  description  TEXT NOT NULL,
  owner        TEXT,
  status       TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','in_progress','done','abandoned')),
  created_at   BIGINT NOT NULL,
  started_at   BIGINT,
  completed_at BIGINT,
  due_at       BIGINT,                    -- optional (if absent, stale is judged by age from created_at)
  meta_json    JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_action_items_org_status ON action_items(org_id, status);

CREATE TABLE IF NOT EXISTS actions (
  id             TEXT PRIMARY KEY,
  org_id         TEXT,
  adapter        TEXT NOT NULL,
  action_kind    TEXT NOT NULL,
  params         JSONB NOT NULL,
  expected       JSONB NOT NULL,           -- the ExpectedObservation fixed before invoke (e.g. {field:'state', equals:'open'})
  status         TEXT NOT NULL DEFAULT 'pending'
                   -- unknown means the result could not be observed (the write may have happened), failed means it was observed and differs from the expectation.
                   -- abandoned means the decision accepted the incident and closed it.
                   CHECK (status IN ('pending','verifying','verified','failed','unknown','compensated','abandoned')),
  receipt        JSONB,
  correlation_id TEXT,
  intent_id      TEXT,                     -- shared by several attempts at the same intent — what closes is the intent, and failed attempt rows remain as history
  inverts        TEXT,
  attempts       INT NOT NULL DEFAULT 0,   -- number of times verify was attempted (not the number of attempt rows of the same intent)
  created_by     TEXT,
  created_at     BIGINT NOT NULL,
  invoked_at     BIGINT,
  verified_at    BIGINT,
  last_error     TEXT
);

-- The decision a meeting made on an external-write event (REALITY_TXN) — abandon changes only internal state and runs automatically,
-- while reconcile · inverse change the outside, so they run only after approval (approved).
CREATE TABLE IF NOT EXISTS resolution_decisions (
  id               TEXT PRIMARY KEY,
  org_id           TEXT NOT NULL,
  meeting_id       TEXT,
  intent_id        TEXT NOT NULL,
  target_action_id TEXT,                       -- the action reconcile · inverse pointed at — abandon covers the whole intent, so NULL
  resolution       TEXT NOT NULL CHECK (resolution IN ('abandon','reconcile','inverse')),
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','executed','cancelled')),
  decided_by       TEXT,
  created_at       BIGINT NOT NULL,
  executed_at      BIGINT,
  meta_json        JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_resolution_pending ON resolution_decisions(org_id, status) WHERE status = 'pending';

-- Change the status values together with ResolutionStatus in resolutions.ts — this CHECK overrides the one in the CREATE above.
ALTER TABLE resolution_decisions DROP CONSTRAINT IF EXISTS resolution_decisions_status_check;
ALTER TABLE resolution_decisions ADD CONSTRAINT resolution_decisions_status_check
  CHECK (status IN ('pending','approved','executed','invalidated','cancelled'));
ALTER TABLE resolution_decisions ADD COLUMN IF NOT EXISTS approved_by    TEXT;
ALTER TABLE resolution_decisions ADD COLUMN IF NOT EXISTS approved_at    BIGINT;
ALTER TABLE resolution_decisions ADD COLUMN IF NOT EXISTS self_ratified  BOOLEAN NOT NULL DEFAULT FALSE;  -- true if the decider (decided_by) also ratified — only recorded, not blocked
CREATE INDEX IF NOT EXISTS idx_resolution_approved ON resolution_decisions(org_id, status) WHERE status = 'approved';
CREATE INDEX IF NOT EXISTS idx_actions_org_status ON actions(org_id, status);
-- Migrate an old DB (same result when repeated) — change the status values together with the CHECK in the CREATE above and ActionStatus in transactions.ts.
ALTER TABLE actions DROP CONSTRAINT IF EXISTS actions_status_check;
ALTER TABLE actions ADD CONSTRAINT actions_status_check
  CHECK (status IN ('pending','verifying','verified','failed','unknown','compensated','abandoned'));
ALTER TABLE actions ADD COLUMN IF NOT EXISTS inverts TEXT;
ALTER TABLE actions ADD COLUMN IF NOT EXISTS intent_id TEXT;
CREATE INDEX IF NOT EXISTS idx_actions_intent ON actions(org_id, intent_id);

-- A projection of observation activity (how recently it was confirmed · how many failures in a row) — kept apart from the belief and not mixed into it.
-- Written only by verifyTransaction (both success and failure).
CREATE TABLE IF NOT EXISTS verification_projection (
  org_id               TEXT NOT NULL,
  entity_ref           TEXT NOT NULL,
  field                TEXT NOT NULL,
  last_success_at      BIGINT,                 -- when observation last succeeded — raised even if the value is unchanged (the freshness basis)
  last_value           TEXT,                   -- for display — the believed value is in the belief
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_failure_at      BIGINT,
  last_outcome         TEXT CHECK (last_outcome IN ('success','failure')),
  updated_at           BIGINT NOT NULL,
  PRIMARY KEY (org_id, entity_ref, field)
);

-- A record of each verdict the Disclosure Gate gave whenever it let a belief out — the Risk Engine computes signals from these rows, so they are never edited or deleted (append-only).
CREATE TABLE IF NOT EXISTS disclosure_observations (
  id                   BIGSERIAL PRIMARY KEY,
  ts                   BIGINT NOT NULL,
  actor                TEXT NOT NULL,
  channel              TEXT NOT NULL,
  receiver_agent_id    TEXT,                      -- one row per recipient (a release to several makes several rows)
  reference_memory_ids JSONB NOT NULL,
  reference_confidence DOUBLE PRECISION NOT NULL, -- Structural/Eliminated=1.0, Opaque=0
  decision             TEXT NOT NULL CHECK (decision IN ('allow','deny','eliminate')),
  denied_json          JSONB,                     -- {memory_id, reason}[] on deny/eliminate
  org_id               TEXT
);
CREATE INDEX IF NOT EXISTS idx_disclosure_obs_ts ON disclosure_observations(ts);
-- Add eliminate to the CHECK of old DBs (same result when repeated).
-- eliminate = released with only the restricted material removed · deny = nothing released.
DO $disclosure_g2$
BEGIN
  ALTER TABLE disclosure_observations DROP CONSTRAINT IF EXISTS disclosure_observations_decision_check;
  ALTER TABLE disclosure_observations ADD CONSTRAINT disclosure_observations_decision_check
    CHECK (decision IN ('allow','deny','eliminate'));
END
$disclosure_g2$;
-- Free-generated text cannot be judged deterministically, so it is recorded rather than blocked — it keeps which message it was and the contract version in force then.
ALTER TABLE disclosure_observations ADD COLUMN IF NOT EXISTS message_id TEXT;
ALTER TABLE disclosure_observations ADD COLUMN IF NOT EXISTS contract_version TEXT;
-- So the Risk Engine can count risk per conversation — meeting_id for a meeting, NULL (global) for messages · briefings.
ALTER TABLE disclosure_observations ADD COLUMN IF NOT EXISTS conversation_id TEXT;

-- Only exposure events that could ground a canon promotion are accumulated (append-only) — scores are not stored; the reader computes them.
CREATE TABLE IF NOT EXISTS canon_exposure_events (
  id        TEXT PRIMARY KEY,
  org_id    TEXT,
  canon_id  TEXT NOT NULL,
  event     TEXT NOT NULL,   -- USED_BY_DECISION | REALITY_CONFIRMED | CHALLENGE_OPENED | CHALLENGE_UPHELD
  source    TEXT,
  ts        BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS canon_exposure_canon_idx ON canon_exposure_events (canon_id);

-- execution_purpose tells whether a NULL objective_id is normal (work that is not an OBJECTIVE) or an omission (OBJECTIVE).
ALTER TABLE execution_tasks ADD COLUMN IF NOT EXISTS objective_id TEXT REFERENCES objectives(id) ON DELETE SET NULL;
ALTER TABLE execution_tasks ADD COLUMN IF NOT EXISTS execution_purpose TEXT
  CHECK (execution_purpose IS NULL OR execution_purpose IN ('OBJECTIVE','INCIDENT','EXPLORATION','MAINTENANCE'));
ALTER TABLE action_items ADD COLUMN IF NOT EXISTS objective_id TEXT REFERENCES objectives(id) ON DELETE SET NULL;
ALTER TABLE action_items ADD COLUMN IF NOT EXISTS execution_purpose TEXT
  CHECK (execution_purpose IS NULL OR execution_purpose IN ('OBJECTIVE','INCIDENT','EXPLORATION','MAINTENANCE'));
ALTER TABLE actions ADD COLUMN IF NOT EXISTS objective_id TEXT REFERENCES objectives(id) ON DELETE SET NULL;
ALTER TABLE actions ADD COLUMN IF NOT EXISTS execution_purpose TEXT
  CHECK (execution_purpose IS NULL OR execution_purpose IN ('OBJECTIVE','INCIDENT','EXPLORATION','MAINTENANCE'));
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS primary_objective_id TEXT REFERENCES objectives(id) ON DELETE SET NULL;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS execution_purpose TEXT
  CHECK (execution_purpose IS NULL OR execution_purpose IN ('OBJECTIVE','INCIDENT','EXPLORATION','MAINTENANCE'));
CREATE INDEX IF NOT EXISTS idx_exec_tasks_objective  ON execution_tasks(objective_id) WHERE objective_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_action_items_objective ON action_items(objective_id)   WHERE objective_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_actions_objective      ON actions(objective_id)        WHERE objective_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_meetings_objective     ON meetings(primary_objective_id) WHERE primary_objective_id IS NOT NULL;

-- The relation of an objective to its higher purpose (what it is for) — the ROI rollup follows only this relation. Cycles · links to another organization cannot be blocked by a CHECK, so alignObjective blocks them.
CREATE TABLE IF NOT EXISTS objective_aligns_to (
  child_objective_id  TEXT NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
  parent_objective_id TEXT NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
  created_at          BIGINT NOT NULL,
  PRIMARY KEY (child_objective_id, parent_objective_id),
  CHECK (child_objective_id <> parent_objective_id)
);
CREATE INDEX IF NOT EXISTS idx_obj_aligns_parent ON objective_aligns_to(parent_objective_id);
-- The primary key leads with child_objective_id, so a separate index on it only cost writes.
DROP INDEX IF EXISTS idx_obj_aligns_child;
-- Remove the old DB's 'one parent per child' constraint — an objective can contribute to several parents (DAG).
ALTER TABLE objective_aligns_to DROP CONSTRAINT IF EXISTS objective_aligns_to_child_objective_id_key;

-- Objective lineage (which objective it continued from) — mixing it with aligns_to (what it is for) would make the ROI rollup follow lineage.
-- The rows of one round are the whole declaration of that round (picking the latest round per pair cannot express a withdrawal). Rows of old rounds are not deleted and have no FK.
CREATE TABLE IF NOT EXISTS objective_derivations (
  org_id              TEXT NOT NULL,
  child_objective_id  TEXT NOT NULL,
  source_objective_id TEXT NOT NULL,
  revision            INT NOT NULL,          -- the proposal revision of the child that declared this set (objectives.revision)
  derivation_note     TEXT NOT NULL,
  declared_by         TEXT,                  -- the actor that actually submitted this set — objectives.proposed_by does not change on re-proposal, so it cannot be used instead
  created_at          BIGINT NOT NULL,       -- server time — the basis for checking whether the source already existed at this time
  PRIMARY KEY (child_objective_id, revision, source_objective_id),
  CHECK (child_objective_id <> source_objective_id),
  CHECK (length(btrim(derivation_note)) > 0)
);
CREATE INDEX IF NOT EXISTS idx_obj_deriv_source ON objective_derivations(source_objective_id);
-- The three axes are separate: execution_state (was the work done) · outcome_state (was the intended outcome met) · outcome_basis (the grounds of that verdict) — completed is not satisfied.
-- outcome_state is changed only by a decision, and a resident's claim accumulates only as evidence — these columns are a projection of kr_outcome_events.
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS execution_state TEXT NOT NULL DEFAULT 'not_started';
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS outcome_state   TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS outcome_basis   TEXT;
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS outcome_decided_by TEXT;
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS outcome_decided_at BIGINT;
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS outcome_note    TEXT;
ALTER TABLE key_results DROP CONSTRAINT IF EXISTS key_results_execution_state_check;
ALTER TABLE key_results ADD CONSTRAINT key_results_execution_state_check CHECK (execution_state IN ('not_started','in_progress','completed'));
ALTER TABLE key_results DROP CONSTRAINT IF EXISTS key_results_outcome_state_check;
ALTER TABLE key_results ADD CONSTRAINT key_results_outcome_state_check CHECK (outcome_state IN ('unknown','satisfied','not_satisfied'));
ALTER TABLE key_results DROP CONSTRAINT IF EXISTS key_results_outcome_basis_check;
ALTER TABLE key_results ADD CONSTRAINT key_results_outcome_basis_check CHECK (
  (outcome_state = 'unknown' AND outcome_basis IS NULL)
  OR (outcome_state <> 'unknown' AND outcome_basis IN ('system_derived','authority','external_evidence','self_report')));
CREATE TABLE IF NOT EXISTS kr_outcome_events (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  kr_id         TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('execution','claim','decision')),
  value         TEXT NOT NULL,         -- execution: not_started|in_progress|completed · claim/decision: satisfied|not_satisfied (unknown for decision only)
  basis         TEXT,                  -- claim: evidence_kind(self_report|external_evidence) · decision: outcome_basis
  evidence_ref  TEXT,
  claim_id      TEXT,
  demoted_from  TEXT,                  -- the original basis of a claim demoted from external_evidence because the resource was written by the organization
  note          TEXT,
  actor         TEXT NOT NULL,
  created_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kr_outcome_events ON kr_outcome_events(org_id, kr_id, created_at);
-- A new verdict on a KR that already has one must point at the previous verdict's id — the previous verdict is not silently overwritten, and its row is not deleted either.
ALTER TABLE kr_outcome_events ADD COLUMN IF NOT EXISTS supersedes TEXT;
-- The measured outcome and Authority's verdict are kept apart — something can be unmeasured and still judged satisfied, so they are not merged into one value.
ALTER TABLE objective_reviews ADD COLUMN IF NOT EXISTS judged_outcome TEXT;

-- The canon original is left as is and only attached annotations accumulate — an annotation does not change the original's grade or binding force.
-- No FK, so the annotation history remains even if the canon is revoked.
CREATE TABLE IF NOT EXISTS canon_annotations (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  canon_id     TEXT NOT NULL,
  note         TEXT NOT NULL CHECK (length(btrim(note)) > 0),
  annotated_by TEXT NOT NULL,
  source_ref   TEXT,
  created_at   BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_canon_annotations ON canon_annotations(org_id, canon_id, created_at);
-- NULL = never declared. If it has a value, the rows of that round are the current lineage (zero rows = an explicit withdrawal).
ALTER TABLE objectives ADD COLUMN IF NOT EXISTS derivation_revision INT;
ALTER TABLE objectives          ADD COLUMN IF NOT EXISTS mission_rationale TEXT;
ALTER TABLE objective_revisions ADD COLUMN IF NOT EXISTS mission_rationale TEXT;

-- Membership is M:N — whether a member belongs to that node's organization is checked by the service layer (isOrgMember), not the DB.
CREATE TABLE IF NOT EXISTS organization_node_members (
  organization_node_id TEXT NOT NULL REFERENCES organization_nodes(id) ON DELETE CASCADE,
  agent_id             TEXT NOT NULL,
  created_at           BIGINT NOT NULL,
  PRIMARY KEY (organization_node_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_node_members_agent ON organization_node_members(agent_id);

-- The ledger is a fact that is never deleted — balance · ROI are computed as sums and not stored.
-- Cost is not converted into a single currency — each node × currency has its own account.
CREATE TABLE IF NOT EXISTS budget_accounts (
  id             TEXT PRIMARY KEY,
  org_node_id    TEXT NOT NULL REFERENCES organization_nodes(id) ON DELETE CASCADE,
  currency_type  TEXT NOT NULL,                     -- no CHECK, but normalizeCurrency aligns it to CANONICAL_CURRENCIES of currency.ts when written
  created_at     BIGINT NOT NULL,
  UNIQUE (org_node_id, currency_type)
);
CREATE TABLE IF NOT EXISTS budget_ledger_entries (
  id            TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL REFERENCES budget_accounts(id) ON DELETE CASCADE,
  execution_id  TEXT,                               -- filled only for SPEND (NULL for ALLOCATE · ADJUST) — it points at several kinds of execution, so there is no FK
  entry_type    TEXT NOT NULL CHECK (entry_type IN ('ALLOCATE','SPEND','ADJUST')),
  amount        DOUBLE PRECISION NOT NULL,          -- in the account's currency unit · balance = ALLOCATE + ADJUST − SPEND — ALLOCATE is + when it comes in and − when it goes out, and SPEND records the amount spent as +
  -- Meeting cost is coordination, task · action is execution, allocation · injection is NULL — ROI counts without coordination, and the budget counts everything.
  cost_category TEXT CHECK (cost_category IS NULL OR cost_category IN ('coordination','execution')),
  reported_by   TEXT NOT NULL DEFAULT 'system' CHECK (reported_by IN ('agent','provider','system')),   -- agent = the resident's own report · provider = the provider's billing — recorded separately on the same execution and cross-checked
  objective_id  TEXT,                               -- the execution's objective copied over (filled for coordination too) — read by the objective cost rollup
  contributor_agent TEXT,
  execution_purpose TEXT,                            -- the execution's purpose copied over — only OBJECTIVE enters the ROI denominator, and everything enters the budget
  created_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_account   ON budget_ledger_entries(account_id);
CREATE INDEX IF NOT EXISTS idx_ledger_execution ON budget_ledger_entries(execution_id) WHERE execution_id IS NOT NULL;

-- Cost is attributed not to the executor but to the objective's responsible node (primary_owner_node_id — one of the nodes that endorsed, checked by the service).
-- commissioning_node_id is fixed at creation · claim — if the responsible node changes later, past cost does not move.
ALTER TABLE objectives      ADD COLUMN IF NOT EXISTS primary_owner_node_id TEXT REFERENCES organization_nodes(id) ON DELETE SET NULL;
ALTER TABLE execution_tasks ADD COLUMN IF NOT EXISTS commissioning_node_id TEXT REFERENCES organization_nodes(id) ON DELETE SET NULL;
ALTER TABLE action_items    ADD COLUMN IF NOT EXISTS commissioning_node_id TEXT REFERENCES organization_nodes(id) ON DELETE SET NULL;
ALTER TABLE actions         ADD COLUMN IF NOT EXISTS commissioning_node_id TEXT REFERENCES organization_nodes(id) ON DELETE SET NULL;
ALTER TABLE meetings        ADD COLUMN IF NOT EXISTS commissioning_node_id TEXT REFERENCES organization_nodes(id) ON DELETE SET NULL;

-- Add columns to an old DB (CREATE TABLE IF NOT EXISTS does not add columns).
ALTER TABLE budget_ledger_entries ADD COLUMN IF NOT EXISTS cost_category TEXT;
ALTER TABLE budget_ledger_entries ADD COLUMN IF NOT EXISTS reported_by TEXT NOT NULL DEFAULT 'system';
-- An old database gets the CHECKs a new one has, under the names PostgreSQL gives them there. NOT VALID: rows written before
-- are not re-checked (the code checked them), so a start never fails on old data.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'budget_ledger_entries'::regclass
                  AND conname = 'budget_ledger_entries_cost_category_check') THEN
    ALTER TABLE budget_ledger_entries ADD CONSTRAINT budget_ledger_entries_cost_category_check
      CHECK (cost_category IS NULL OR cost_category IN ('coordination','execution')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'budget_ledger_entries'::regclass
                  AND conname = 'budget_ledger_entries_reported_by_check') THEN
    ALTER TABLE budget_ledger_entries ADD CONSTRAINT budget_ledger_entries_reported_by_check
      CHECK (reported_by IN ('agent','provider','system')) NOT VALID;
  END IF;
END $$;
ALTER TABLE budget_ledger_entries ADD COLUMN IF NOT EXISTS objective_id TEXT;
CREATE INDEX IF NOT EXISTS idx_ledger_objective ON budget_ledger_entries(objective_id) WHERE objective_id IS NOT NULL;
ALTER TABLE budget_ledger_entries ADD COLUMN IF NOT EXISTS contributor_agent TEXT;
ALTER TABLE budget_ledger_entries ADD COLUMN IF NOT EXISTS execution_purpose TEXT;

-- The organization's decision tendencies read out of planning_cases by an LLM — a cache, not a belief, so it is rebuilt if deleted.
CREATE TABLE IF NOT EXISTS org_projections (
  org_id       TEXT NOT NULL,
  kind         TEXT NOT NULL,
  source_hash  TEXT NOT NULL,                 -- the hash of the planning_cases that produced this result — if it differs from the current hash it is stale (not invalidated by time · count)
  patterns     JSONB NOT NULL DEFAULT '[]'::jsonb,   -- OrgPattern[] — statement + support[]/counter[](case ref)
  case_count   INT  NOT NULL DEFAULT 0,
  window_days  INT  NOT NULL,
  window_from  BIGINT,                        -- updated_at of the oldest case in the sample
  window_to    BIGINT,                        -- updated_at of the most recent case
  model        TEXT,
  built_at     BIGINT NOT NULL,
  PRIMARY KEY (org_id, kind)
);

-- Submission (submitted) is the worker's event and completion (done) is the acceptor's verdict — submitted is not counted as complete.
-- rework goes back to claimed with no separate status. Change the status values together with ExecutionTaskStatus in execqueue.ts.
ALTER TABLE execution_tasks DROP CONSTRAINT IF EXISTS execution_tasks_status_check;
ALTER TABLE execution_tasks ADD CONSTRAINT execution_tasks_status_check
  CHECK (status IN ('pending','claimed','submitted','done','expired','cancelled'));
ALTER TABLE execution_tasks ADD COLUMN IF NOT EXISTS cancelled_at BIGINT;
ALTER TABLE execution_tasks ADD COLUMN IF NOT EXISTS cancelled_by TEXT;
ALTER TABLE execution_tasks ADD COLUMN IF NOT EXISTS cancel_reason TEXT;
ALTER TABLE execution_tasks ADD COLUMN IF NOT EXISTS submitted_at BIGINT;
ALTER TABLE execution_tasks ADD COLUMN IF NOT EXISTS submitted_by TEXT;
-- The full output lives only here — the output in the audit meta is a copy truncated to 500 characters, so verdicts · the console read this column.
ALTER TABLE execution_tasks ADD COLUMN IF NOT EXISTS submitted_output TEXT;
-- The index condition changed, so the old index is dropped and recreated — IF NOT EXISTS does not fix the condition of an existing index.
DROP INDEX IF EXISTS idx_exec_tasks_active;
CREATE UNIQUE INDEX IF NOT EXISTS idx_exec_tasks_active
  ON execution_tasks(org_id, ref, COALESCE(mode, ''), slot) WHERE status IN ('pending','claimed','submitted');
-- History of acceptance verdicts (append-only) — task.status keeps only the last state. self_accepted is only recorded, not blocked (permission is decided by the capability).
CREATE TABLE IF NOT EXISTS task_acceptances (
  id            TEXT PRIMARY KEY,
  org_id        TEXT,
  task_id       TEXT NOT NULL REFERENCES execution_tasks(id) ON DELETE CASCADE,
  decision      TEXT NOT NULL CHECK (decision IN ('accepted','rework')),
  actor         TEXT NOT NULL,
  submitted_by  TEXT,                    -- the submitter at the time of the verdict, copied over
  self_accepted BOOLEAN,
  note          TEXT,                    -- required for rework (checked by code, not the DB)
  created_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_acceptances_task ON task_acceptances(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_task_acceptances_org  ON task_acceptances(org_id, created_at);
-- quotes is a list of substrings of the output's original text (a verdict is refused if one is not in the text) · keep is what to preserve while fixing — both are used only for rework.
ALTER TABLE task_acceptances ADD COLUMN IF NOT EXISTS quotes JSONB;
ALTER TABLE task_acceptances ADD COLUMN IF NOT EXISTS keep   TEXT;

-- An observation that a resident actually obtained a resource's content at some point — only an upper bound on the provenance that can be claimed, not causation.
-- via: content = read the resource body directly · memory = read memory tagged with that resource, through the ACL.
CREATE TABLE IF NOT EXISTS resource_reads (
  id          TEXT PRIMARY KEY,
  org_id      TEXT,                  -- tenant id (the same value as user_id in other tables) — may be absent
  agent_id    TEXT NOT NULL,
  resource_id TEXT NOT NULL,         -- "provider:type:id" or an abstract label ('res:<name>')
  via         TEXT NOT NULL CHECK (via IN ('content','memory')),
  memory_id   TEXT,                  -- filled only when via='memory'
  site        TEXT,                  -- the path read (recall · rest · briefing · disclose · robot) — for an adapter tool, that tool's name
  read_at     BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_resource_reads_agent ON resource_reads(org_id, agent_id, read_at DESC);
CREATE INDEX IF NOT EXISTS idx_resource_reads_res   ON resource_reads(resource_id, read_at DESC);
-- id of the install row of the code that produced this read · 'builtin' (built in) · NULL (a record from before this column)
ALTER TABLE resource_reads ADD COLUMN IF NOT EXISTS extension_install_id TEXT;

-- The organization's write record — if present it is grounds that the organization made the resource, but its absence does not imply the resource is external.
-- Written by the core (invokeAdapterTool), not the adapter, so an adapter cannot hide its own writes.
CREATE TABLE IF NOT EXISTS resource_writes (
  id          TEXT PRIMARY KEY,
  org_id      TEXT,
  agent_id    TEXT NOT NULL,
  resource_id TEXT NOT NULL,         -- "provider:type:id"
  kind        TEXT NOT NULL CHECK (kind IN ('create','append','update')),
  site        TEXT,                  -- which tool wrote it (tool name)
  written_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_resource_writes_agent ON resource_writes(org_id, agent_id, written_at DESC);
CREATE INDEX IF NOT EXISTS idx_resource_writes_res   ON resource_writes(resource_id, written_at DESC);
-- id of the install row of the code that produced this write · 'builtin' (built in) · NULL (a record from before this column)
ALTER TABLE resource_writes ADD COLUMN IF NOT EXISTS extension_install_id TEXT;
-- outbound = the tool's declaration at write time: true a tool that sends text out · false a tool with no outgoing text · NULL unknown (a row from before the gate · a tool with no declaration).
ALTER TABLE resource_writes ADD COLUMN IF NOT EXISTS outbound BOOLEAN;
ALTER TABLE resource_writes ADD COLUMN IF NOT EXISTS gate_decision_id TEXT;

CREATE TABLE IF NOT EXISTS declassify_requests (
  id             TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL,
  belief_memory_id TEXT NOT NULL,
  to_resources   JSONB NOT NULL,          -- the relaxed ℛ(m) being requested. It must be a subset of the original
  req_key        TEXT NOT NULL,           -- sha256(belief ‖ sorted to_resources) — to block duplicate requests
  requested_by   TEXT NOT NULL,
  reason         TEXT NOT NULL,
  state          TEXT NOT NULL DEFAULT 'pending'
                 CHECK (state IN ('pending','approved','rejected','withdrawn')),
  decided_by     TEXT,
  decided_at     BIGINT,
  reject_reason  TEXT,
  derived_belief_id TEXT,                 -- if approved, the derived belief newly created, leaving the original as is
  created_at     BIGINT NOT NULL,
  updated_at     BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_declassify_req_pending
  ON declassify_requests(org_id, req_key) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS idx_declassify_req_open
  ON declassify_requests(org_id, state, created_at);

-- A record (lower bound) of residents seen presenting a capability, not a roster of holders — read 0 as 'never seen', not 'none'.
-- No roster is kept because the capability's original is the token, so a DB copy would drift.
CREATE TABLE IF NOT EXISTS cap_sightings (
  org_id      TEXT NOT NULL,
  agent_id    TEXT NOT NULL,
  cap         TEXT NOT NULL,
  first_seen  BIGINT NOT NULL,
  last_seen   BIGINT NOT NULL,
  PRIMARY KEY (org_id, agent_id, cap)
);
CREATE INDEX IF NOT EXISTS idx_cap_sightings_cap ON cap_sightings(org_id, cap, last_seen DESC);

-- The ledger cannot be erased, so a wrong record is corrected only by ADJUST — that is why ADJUST requires a reason (the write function checks it).
ALTER TABLE budget_ledger_entries ADD COLUMN IF NOT EXISTS reason TEXT;

-- A suspension review request raised by someone — not merged with the Risk Engine's signal (computed from disclosure_observations, no table).
-- Neither a request nor a signal suspends automatically — a review and a decision come first.
CREATE TABLE IF NOT EXISTS agent_suspension_requests (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  agent_id      TEXT NOT NULL,
  requested_by  TEXT NOT NULL,
  reason        TEXT NOT NULL,
  evidence      JSONB NOT NULL DEFAULT '[]'::jsonb,   -- [{kind, ref, note}]
  state         TEXT NOT NULL DEFAULT 'pending'
                CHECK (state IN ('pending','actioned','dismissed','withdrawn')),
  decided_by    TEXT,
  decided_at    BIGINT,
  decision_note TEXT,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_suspend_req_pending
  ON agent_suspension_requests(org_id, agent_id) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS idx_suspend_req_open
  ON agent_suspension_requests(org_id, state, created_at);

-- The organization raises to the operator a capability the platform lacks (tool · field · route) and tracks it until resolution is confirmed — handling is the operator's (admin) job, not the organization's.
CREATE TABLE IF NOT EXISTS platform_gaps (
  id                 TEXT PRIMARY KEY,
  org_id             TEXT NOT NULL,
  filed_by           TEXT NOT NULL,
  blocked_capability TEXT NOT NULL,
  missing_kind       TEXT NOT NULL CHECK (missing_kind IN ('tool','field','route','other')),
  missing            TEXT NOT NULL,
  evidence           TEXT NOT NULL,
  tried              TEXT NOT NULL,
  blocks             TEXT NOT NULL,
  content_hash       TEXT NOT NULL,          -- blocks the same resident from resubmitting the same content (live gaps only — the code checks it, not a unique index)
  related_gap_id     TEXT,
  relation           TEXT CHECK (relation IN ('re_review','distinct_from')),
  relation_note      TEXT,
  state              TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','triaged','resolved','verified','reopened','withdrawn')),
  -- Classification and disposition are separate — 'not a gap' and 'a gap we will not fix' are different information.
  classification     TEXT CHECK (classification IN ('authority_can_do','org_can_do','duplicate','platform_gap','indeterminate')),
  disposition        TEXT CHECK (disposition IN ('accepted','wont_fix')),
  triage_note        TEXT, triaged_by TEXT, triaged_at BIGINT,
  resolution_note    TEXT, resolved_by TEXT, resolved_at BIGINT,
  verify_note        TEXT, verified_by TEXT, verified_at BIGINT,
  created_at         BIGINT NOT NULL,
  updated_at         BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_platform_gaps_org ON platform_gaps(org_id, state, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_platform_gaps_hash ON platform_gaps(org_id, filed_by, content_hash);
CREATE TABLE IF NOT EXISTS platform_gap_corroborations (
  gap_id     TEXT NOT NULL REFERENCES platform_gaps(id) ON DELETE CASCADE,
  agent_id   TEXT NOT NULL,
  evidence   TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (gap_id, agent_id)
);


-- One row when the response size guard split a response into pages (paged) or could not (failed), or when a resident read on (read) or picked parts to read (query).
CREATE TABLE IF NOT EXISTS mcp_guard_events (
  id         TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL,
  agent_id   TEXT NOT NULL,
  tool       TEXT NOT NULL,
  event      TEXT NOT NULL CHECK (event IN ('paged','failed','read','query')),
  chars      INTEGER NOT NULL,
  bytes      INTEGER NOT NULL,
  root_id    TEXT NOT NULL,
  page       INTEGER NOT NULL,
  done       BOOLEAN NOT NULL,
  note       TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_guard_events_org ON mcp_guard_events(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mcp_guard_events_root ON mcp_guard_events(root_id);

-- Installing (operator) · applying (mission:write) · deciding an item (okr:write) are different permissions. pack_application_items keeps no state — state is read only from metrics.status · pack_candidates.state.
-- pack_decisions holds only candidate (need) decisions — metric decisions are left by the metric lifecycle functions.
CREATE TABLE IF NOT EXISTS pack_applications (
  id          TEXT PRIMARY KEY,
  org_id      TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  install_id  TEXT NOT NULL REFERENCES extension_installs(id),
  path        TEXT NOT NULL CHECK (path IN ('genesis','adoption')),
  applied_by  TEXT NOT NULL,                                     -- token sub
  applied_jti TEXT,
  applied_at  BIGINT NOT NULL,
  UNIQUE (org_id, install_id)
);
CREATE TABLE IF NOT EXISTS pack_application_items (
  id             TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES pack_applications(id) ON DELETE CASCADE,
  org_id         TEXT NOT NULL,
  layer          TEXT NOT NULL CHECK (layer IN ('metric','need')),
  item_id        TEXT NOT NULL,
  item_hash      TEXT NOT NULL,                                  -- sha256 of the canonical JSON — if the same item appears in a new version, the earlier decision carries over
  draft_json     JSONB NOT NULL,
  target_kind    TEXT NOT NULL CHECK (target_kind IN ('metric','candidate')),
  target_id      TEXT,                                           -- NULL before materialization (the idempotent follow-up step fills it)
  classified_as  TEXT NOT NULL CHECK (classified_as IN ('new','identical_proposed','identical_active','identical_rejected','differs','deprecated','carried')),
  carried_from   TEXT,                                           -- the earlier decision carried over (pack_decisions.id)
  created_at     BIGINT NOT NULL,
  UNIQUE (application_id, layer, item_id),
  CHECK ((layer = 'metric') = (target_kind = 'metric'))
);
CREATE INDEX IF NOT EXISTS idx_pack_items_target ON pack_application_items(target_kind, target_id);
-- carried_open = an undecided · deferred candidate carried to the new version in the same state · prior_decision_id = the earlier closing decision of an item being asked again.
ALTER TABLE pack_application_items ADD COLUMN IF NOT EXISTS prior_decision_id TEXT;
ALTER TABLE pack_application_items DROP CONSTRAINT IF EXISTS pack_application_items_classified_as_check;
ALTER TABLE pack_application_items ADD CONSTRAINT pack_application_items_classified_as_check
  CHECK (classified_as IN ('new','identical_proposed','identical_active','identical_rejected','differs','deprecated','carried','carried_open'));
CREATE TABLE IF NOT EXISTS pack_candidates (
  id             TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES pack_applications(id) ON DELETE CASCADE,
  org_id         TEXT NOT NULL,
  item_id        TEXT NOT NULL,
  item_hash      TEXT NOT NULL,
  proposed       JSONB NOT NULL,
  state          TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','deferred','accepted','modified','rejected','superseded')),
  created_at     BIGINT NOT NULL,
  updated_at     BIGINT NOT NULL,
  UNIQUE (application_id, item_id)
);
-- Ratification record (append-only) — not used to evaluate a pack by adoption rate.
CREATE TABLE IF NOT EXISTS pack_decisions (
  id            TEXT PRIMARY KEY,
  candidate_id  TEXT NOT NULL REFERENCES pack_candidates(id) ON DELETE RESTRICT,
  org_id        TEXT NOT NULL,
  decision      TEXT NOT NULL CHECK (decision IN ('accept','modify','reject','defer')),
  rule_id       TEXT CHECK (rule_id IS NULL OR rule_id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  reason        TEXT,
  before_json   JSONB NOT NULL,
  after_json    JSONB,
  existing_json JSONB,
  effects       JSONB NOT NULL DEFAULT '{}',
  decided_by    TEXT NOT NULL,                                   -- token sub
  decided_via   TEXT NOT NULL CHECK (decided_via IN ('product','fixture')),
  decided_jti   TEXT,
  decided_at    BIGINT NOT NULL,
  CHECK ((decided_via = 'fixture') = (decided_by LIKE 'system:%')),   -- a fixture decision is not left as a human identity
  CHECK (decision = 'accept' OR (reason IS NOT NULL AND length(trim(reason)) > 0)),
  CHECK ((decision IN ('accept','modify')) = (after_json IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS org_needs (
  id          TEXT PRIMARY KEY,
  org_id      TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  need_key    TEXT NOT NULL,                                     -- 'pack:<lineage name>#<item_id>' — an opaque key: do not split it to read the source, read it from the install version of the decision that made this need
  statement   TEXT NOT NULL,
  rationale   TEXT,
  direction   TEXT NOT NULL CHECK (direction IN ('acquired','produced')),
  examples    JSONB NOT NULL DEFAULT '[]',                       -- for display (not optional)
  decision_id TEXT REFERENCES pack_decisions(id),
  accepted_by TEXT NOT NULL,
  accepted_at BIGINT NOT NULL,
  retired_by  TEXT,
  retired_at  BIGINT,
  retire_reason TEXT,
  UNIQUE (org_id, need_key)
);
CREATE TABLE IF NOT EXISTS org_need_implementations (
  id            TEXT PRIMARY KEY,
  need_id       TEXT NOT NULL REFERENCES org_needs(id) ON DELETE CASCADE,
  org_id        TEXT NOT NULL,
  impl_kind     TEXT NOT NULL CHECK (impl_kind IN ('adapter','connector')),
  impl_name     TEXT NOT NULL,
  package_id    TEXT,                                            -- package_id at the time of linking (for the record) — version comparison is done by install_id
  linked_by     TEXT NOT NULL,
  linked_at     BIGINT NOT NULL,
  unlinked_by   TEXT,
  unlinked_at   BIGINT,
  unlink_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_org_need_impl_active ON org_need_implementations(need_id, impl_kind, impl_name) WHERE unlinked_at IS NULL;
-- The install version at the time of linking (install row id · 'builtin') — if it differs from the current version, it counts as secured only when the declared tool tables are the same.
-- NULL is an old link that does not know the version, so it counts as the closed side (not secured).
ALTER TABLE org_need_implementations ADD COLUMN IF NOT EXISTS install_id TEXT;
-- The pack template a KR relied on — template_use NULL = not declared · 'none' = stated that none was used.
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS template_install_id TEXT;
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS template_id TEXT;
ALTER TABLE key_results ADD COLUMN IF NOT EXISTS template_use TEXT;
ALTER TABLE key_results DROP CONSTRAINT IF EXISTS key_results_template_use_check;
ALTER TABLE key_results ADD CONSTRAINT key_results_template_use_check CHECK (template_use IS NULL OR template_use IN ('used','modified','none'));

-- One verdict just before a tool that writes to an external party runs = one row (none if the gate is off) — a refused text is kept nowhere else, so the text that was judged is kept here.
-- pass only means the handler was called (write success is seen through resource_writes.gate_decision_id) · pass_unchecked = could not be judged because of a transient failure but was let through unchecked per the operator setting (on_error=send).
CREATE TABLE IF NOT EXISTS gate_decisions (
  id              TEXT PRIMARY KEY,
  org_id          TEXT,
  agent_id        TEXT,
  tool            TEXT NOT NULL,
  target_ref      TEXT,
  target_resource TEXT,
  mode            TEXT CHECK (mode IN ('structure','holistic')),
  text            TEXT,
  text_sha256     TEXT,
  inputs          JSONB NOT NULL DEFAULT '{}'::jsonb,
  asks            JSONB NOT NULL DEFAULT '[]'::jsonb,
  findings        JSONB,
  decision        TEXT NOT NULL CHECK (decision IN ('pass','refuse','pass_unchecked')),
  reason          TEXT NOT NULL CHECK (reason IN ('ok','claims_unbacked','violation','config_error','transient_error','input_unjudgeable','input_invalid')),
  detail          TEXT,
  created_at      BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gate_decisions_org ON gate_decisions(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_gate_decisions_target ON gate_decisions(org_id, target_resource, created_at DESC);

-- A record that this member's attention is needed now — the DB is the original and notifications only speed things up.
-- consumed = the target left a first action after the claim · expired = the source closed · queue order is fixed by the created_at of the first intent.
CREATE TABLE IF NOT EXISTS wake_intents (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  agent_id      TEXT NOT NULL,
  reason        TEXT NOT NULL CHECK (reason IN ('urgent_report','urgent_invite','call_overdue','escalation')),
  source_kind   TEXT NOT NULL,
  source_id     TEXT NOT NULL,
  dedupe_key    TEXT NOT NULL,
  state         TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','claimed','consumed','expired')),
  created_at    BIGINT NOT NULL,
  claimed_by    TEXT,
  claimed_at    BIGINT,
  lease_until   BIGINT,
  claim_count   INT NOT NULL DEFAULT 0,
  consumed_at   BIGINT,
  expired_at    BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_wake_intents_dedupe ON wake_intents(org_id, agent_id, dedupe_key);
CREATE INDEX IF NOT EXISTS idx_wake_intents_open ON wake_intents(state, created_at) WHERE state IN ('pending','claimed');
-- Mark that the runner deferred because of budget — the status stays pending, so nothing is discarded.
ALTER TABLE wake_intents ADD COLUMN IF NOT EXISTS deferred_at BIGINT;
ALTER TABLE wake_intents ADD COLUMN IF NOT EXISTS defer_count INT NOT NULL DEFAULT 0;
ALTER TABLE wake_intents ADD COLUMN IF NOT EXISTS deferred_by TEXT;
CREATE INDEX IF NOT EXISTS idx_msg_from_ts ON messages(from_agent, ts);

-- One row per message × recipient × channel — external delivery state is separate from the message, so a delivery failure does not roll back the message.
-- idem_key keeps one delivery from becoming two rows and is also sent along for deduplication on the external side · skipped = the recipient has no such channel.
CREATE TABLE IF NOT EXISTS message_outbox (
  id            TEXT PRIMARY KEY,
  message_id    TEXT NOT NULL,
  org_id        TEXT,
  recipient     TEXT NOT NULL,
  channel       TEXT NOT NULL CHECK (channel IN ('slack','email')),
  role          TEXT NOT NULL CHECK (role IN ('to','cc')),
  idem_key      TEXT NOT NULL,
  state         TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sending','sent','skipped','failed')),
  attempts      INT NOT NULL DEFAULT 0,
  next_try_at   BIGINT NOT NULL,
  lease_until   BIGINT,
  last_error    TEXT,
  created_at    BIGINT NOT NULL,
  done_at       BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_message_outbox_idem ON message_outbox(idem_key);
CREATE INDEX IF NOT EXISTS idx_message_outbox_due ON message_outbox(next_try_at) WHERE state IN ('pending','sending');
-- Event rows live in this table too (the risk of renaming the table is greater than the cost of a stale name) — the source is either a message or an event, and event rows are made only for human recipients.
-- urgent usually skips the batching window · cap · notice is a 'why you received this' line written by the server (no external text) · batch_id marks rows sent out together in one delivery.
ALTER TABLE message_outbox ALTER COLUMN message_id DROP NOT NULL;
ALTER TABLE message_outbox ADD COLUMN IF NOT EXISTS event_agent_id TEXT;
ALTER TABLE message_outbox ADD COLUMN IF NOT EXISTS event_seq BIGINT;
ALTER TABLE message_outbox ADD COLUMN IF NOT EXISTS urgent BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE message_outbox ADD COLUMN IF NOT EXISTS notice JSONB;
ALTER TABLE message_outbox ADD COLUMN IF NOT EXISTS skip_reason TEXT;
ALTER TABLE message_outbox ADD COLUMN IF NOT EXISTS batch_id TEXT;
ALTER TABLE message_outbox ADD COLUMN IF NOT EXISTS batch_kind TEXT;
ALTER TABLE message_outbox DROP CONSTRAINT IF EXISTS message_outbox_source_check;
ALTER TABLE message_outbox ADD CONSTRAINT message_outbox_source_check CHECK (
  (message_id IS NOT NULL AND event_agent_id IS NULL AND event_seq IS NULL)
  OR (message_id IS NULL AND event_agent_id IS NOT NULL AND event_seq IS NOT NULL));
ALTER TABLE message_outbox DROP CONSTRAINT IF EXISTS message_outbox_batch_kind_check;
ALTER TABLE message_outbox ADD CONSTRAINT message_outbox_batch_kind_check CHECK (batch_kind IS NULL OR batch_kind IN ('normal','urgent','urgent_merged'));
CREATE INDEX IF NOT EXISTS idx_message_outbox_event_group ON message_outbox(recipient, channel, state) WHERE event_agent_id IS NOT NULL;
-- The batching verdict for one person · one channel is made holding a lock on this row — so several senders do not together exceed the same person's cap.
-- alerted_at is cleared on success (so a consecutive-failure alert does not repeat) · deferred_normal · merged_urgent are cumulative counters.
CREATE TABLE IF NOT EXISTS human_channel_state (
  recipient             TEXT NOT NULL,
  channel               TEXT NOT NULL CHECK (channel IN ('slack','email')),
  consecutive_failures  INT NOT NULL DEFAULT 0,
  alerted_at            BIGINT,
  last_success_at       BIGINT,
  flood_alerted_at      BIGINT,
  deferred_normal       INT NOT NULL DEFAULT 0,
  merged_urgent         INT NOT NULL DEFAULT 0,
  updated_at            BIGINT NOT NULL,
  PRIMARY KEY (recipient, channel)
);

-- State is this row, notification is the message, and the action history is the audit (URGENT_REPORT) as the original — the state of attention_items means a heartbeat classification, so it is not borrowed.
-- A suspect is left out of owners and the first notification (withheld) · acked_by is who actually took it on (merely receiving is not owning) · ref_keys ('kind:id') merge open reports with the same grounds.
CREATE TABLE IF NOT EXISTS urgent_reports (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  reason       TEXT NOT NULL,
  reporters    TEXT[] NOT NULL,
  suspects     TEXT[] NOT NULL DEFAULT '{}',
  refs         JSONB NOT NULL DEFAULT '[]'::jsonb,
  ref_keys     TEXT[] NOT NULL DEFAULT '{}',
  owners       TEXT[] NOT NULL DEFAULT '{}',
  state        TEXT NOT NULL CHECK (state IN ('reported','unassigned','acknowledged','declined','acted','mitigated','resolved','downgraded','withdrawn')),
  acked_by     TEXT,
  acked_at     BIGINT,
  recipients   TEXT[] NOT NULL DEFAULT '{}',
  withheld     TEXT[] NOT NULL DEFAULT '{}',
  notified     TEXT[] NOT NULL DEFAULT '{}',
  disclosed_at BIGINT,
  disclosed_by TEXT,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL,
  closed_at    BIGINT,
  close_note   TEXT
);
-- The predicate is OPEN_URGENT_STATES (src/urgent-reports.ts) — the open-report queries use the index only when they match.
-- The first version listed six of the eight states; IF NOT EXISTS does not change a predicate, so it is dropped by name.
DROP INDEX IF EXISTS idx_urgent_reports_open;
CREATE INDEX IF NOT EXISTS idx_urgent_reports_open_states ON urgent_reports(org_id, created_at)
  WHERE state IN ('reported','unassigned','acknowledged','declined','acted','mitigated','unacknowledged','unresolved');
CREATE INDEX IF NOT EXISTS idx_urgent_reports_refs ON urgent_reports USING GIN (ref_keys);
-- Automatic control-failure report (system:control) — for each (principal, failure kind) one open report accumulates occurrence counts · times, and a failure after it closes is a new report.
-- 'Open' in the unique index means closed_at IS NULL (only the act of closing sets closed_at) — the status list is not kept in two places.
ALTER TABLE urgent_reports ADD COLUMN IF NOT EXISTS control_key TEXT;
ALTER TABLE urgent_reports ADD COLUMN IF NOT EXISTS occurrences INTEGER NOT NULL DEFAULT 1;
ALTER TABLE urgent_reports ADD COLUMN IF NOT EXISTS first_seen_at BIGINT;
ALTER TABLE urgent_reports ADD COLUMN IF NOT EXISTS last_seen_at BIGINT;
ALTER TABLE urgent_reports ADD COLUMN IF NOT EXISTS last_event JSONB;
CREATE UNIQUE INDEX IF NOT EXISTS uq_urgent_reports_control_open ON urgent_reports(org_id, control_key)
  WHERE control_key IS NOT NULL AND closed_at IS NULL;

-- The target is chosen only from the direct targets the server computed from the report's grounds. Enforcement also looks at hold_until — the sweep closes only the record, so a line left active does not block once hold_until has passed.
-- unreviewed = released on reaching the cumulative maximum without review (a time limit, not a safety verdict) · if basis is unchanged, pulling it again is an extension request, not a new line.
CREATE TABLE IF NOT EXISTS stop_cords (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  report_id    TEXT NOT NULL,
  pulled_by    TEXT NOT NULL,
  target_kind  TEXT NOT NULL CHECK (target_kind IN ('task','resource','credential','outbound_target')),
  target_id    TEXT NOT NULL,
  link         JSONB NOT NULL,
  basis        TEXT[] NOT NULL,
  impact       JSONB NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('active','released')),
  release_kind TEXT CHECK (release_kind IN ('expired','unreviewed','early','withdrawn')),
  period_ms    BIGINT NOT NULL,
  hold_until   BIGINT NOT NULL,
  max_until    BIGINT NOT NULL,
  confirmed_by TEXT,
  confirmed_at BIGINT,
  extended     INT NOT NULL DEFAULT 0,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL,
  released_at  BIGINT,
  released_by  TEXT,
  release_note TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_stop_cords_active ON stop_cords(report_id, target_kind, target_id) WHERE state = 'active';
CREATE INDEX IF NOT EXISTS idx_stop_cords_target ON stop_cords(target_kind, target_id) WHERE state = 'active';

-- ladder NULL = no ladder — not applied retroactively to reports · lines opened before this column (so old ones are not escalated all at once right after deployment).
-- The end of the ladder is an open state (unacknowledged · unresolved), so taking it on or acting on it late moves it to that state. Change the state values together with UrgentState in urgent-reports.ts.
ALTER TABLE urgent_reports ADD COLUMN IF NOT EXISTS ladder TEXT;
ALTER TABLE urgent_reports ADD COLUMN IF NOT EXISTS ladder_level INT NOT NULL DEFAULT 0;
ALTER TABLE urgent_reports ADD COLUMN IF NOT EXISTS ladder_next_at BIGINT;
ALTER TABLE urgent_reports ADD COLUMN IF NOT EXISTS ladder_end_at BIGINT;
ALTER TABLE urgent_reports ADD COLUMN IF NOT EXISTS escalated_to TEXT[] NOT NULL DEFAULT '{}';
-- Only the people listed here, among the suspects, read the report (reading is per person) — a suspect added by merging after notification cannot read it until notified separately.
ALTER TABLE urgent_reports ADD COLUMN IF NOT EXISTS disclosed_to TEXT[] NOT NULL DEFAULT '{}';
-- Fill in reports notified before this column — from the suspects of the notification audit, or all suspects if there is none (same result when repeated).
UPDATE urgent_reports u SET disclosed_to = COALESCE((
    SELECT array_agg(DISTINCT s) FROM audit_log a, jsonb_array_elements_text(COALESCE(a.meta_json->'suspects', '[]'::jsonb)) s
     WHERE a.op = 'URGENT_REPORT' AND a.target_kind = 'urgent_report' AND a.target_id = u.id AND a.meta_json->>'action' = 'disclose'), u.suspects)
 WHERE u.disclosed_at IS NOT NULL AND u.disclosed_to = '{}';
ALTER TABLE urgent_reports DROP CONSTRAINT IF EXISTS urgent_reports_state_check;
ALTER TABLE urgent_reports ADD CONSTRAINT urgent_reports_state_check CHECK (state IN
  ('reported','unassigned','acknowledged','declined','acted','mitigated','resolved','downgraded','withdrawn','unacknowledged','unresolved'));
CREATE INDEX IF NOT EXISTS idx_urgent_reports_ladder ON urgent_reports(ladder_next_at)
  WHERE ladder IS NOT NULL AND closed_at IS NULL AND ladder_end_at IS NULL;
ALTER TABLE stop_cords ADD COLUMN IF NOT EXISTS ladder_level INT NOT NULL DEFAULT 0;
ALTER TABLE stop_cords ADD COLUMN IF NOT EXISTS ladder_next_at BIGINT;
ALTER TABLE stop_cords ADD COLUMN IF NOT EXISTS escalated_to TEXT[] NOT NULL DEFAULT '{}';

-- This table is the original of call state (messages are the notification history) — one row per recipient, and any_of only groups those rows under the same id.
-- A late response changes it to responded, but expired_at · the escalation record are not erased.
CREATE TABLE IF NOT EXISTS meeting_calls (
  id                 TEXT PRIMARY KEY,
  org_id             TEXT NOT NULL,
  meeting_id         TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  call_turn_id       TEXT NOT NULL,
  caller             TEXT NOT NULL,
  callee             TEXT NOT NULL,
  any_of             TEXT,
  reply_by           BIGINT,
  state              TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','responded','expired','cancelled')),
  message_id         TEXT,
  responded_by       TEXT,
  responded_at       BIGINT,
  response_turn_id   TEXT,
  expired_at         BIGINT,
  caller_notified_at BIGINT,
  ladder_level       INT NOT NULL DEFAULT 0,
  ladder_next_at     BIGINT,
  ladder_end_at      BIGINT,
  ladder_stopped_by  TEXT,
  escalated_to       TEXT[] NOT NULL DEFAULT '{}',
  cancelled_by       TEXT,
  cancelled_at       BIGINT,
  cancel_note        TEXT,
  replaced_by        TEXT,
  created_at         BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meeting_calls_meeting ON meeting_calls(meeting_id, state);
CREATE INDEX IF NOT EXISTS idx_meeting_calls_due ON meeting_calls(reply_by) WHERE state = 'open';
CREATE INDEX IF NOT EXISTS idx_meeting_calls_ladder ON meeting_calls(ladder_next_at) WHERE ladder_next_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_meeting_calls_message ON meeting_calls(message_id) WHERE message_id IS NOT NULL;
-- Migrate calls from before this table (the to of the remark payload) — with no deadline, and as responded if the recipient spoke after the call (same result when repeated).
INSERT INTO meeting_calls (id, org_id, meeting_id, call_turn_id, caller, callee, reply_by, state, message_id,
                           responded_by, responded_at, response_turn_id, created_at)
SELECT 'legacy:' || t.id || ':' || c.callee, mt.org_id, t.meeting_id, t.id, t.from_agent, c.callee, NULL,
       CASE WHEN r.id IS NOT NULL THEN 'responded' ELSE 'open' END,
       (SELECT m2.id FROM messages m2 WHERE m2.payload->'meeting_call'->>'call_turn_id' = t.id AND m2.to_agent = c.callee LIMIT 1),
       CASE WHEN r.id IS NOT NULL THEN c.callee END, r.ts, r.id, t.ts
  FROM messages t
  JOIN meetings mt ON mt.id = t.meeting_id
  CROSS JOIN LATERAL jsonb_array_elements_text(t.payload->'to') AS c(callee)
  LEFT JOIN LATERAL (SELECT u.id, u.ts FROM messages u
                      WHERE u.meeting_id = t.meeting_id AND u.from_agent = c.callee AND u.ts > t.ts
                      ORDER BY u.ts LIMIT 1) r ON TRUE
 WHERE t.meeting_id IS NOT NULL AND jsonb_typeof(t.payload->'to') = 'array'
   AND NOT EXISTS (SELECT 1 FROM meeting_calls x WHERE x.call_turn_id = t.id)
ON CONFLICT (id) DO NOTHING;

-- Urgent is a mark added on, not a meeting kind (kind is unchanged) · urgent_ref = verified grounds ('kind:id') · deadline_notice_at = when the chair was notified once before the deadline (all meetings).
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS urgent_reason TEXT;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS urgent_ref TEXT;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS urgent_report_id TEXT;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS deadline_notice_at BIGINT;
-- The conclusion and reason written on closing — that they are required when closing as decided is checked by each surface (MCP · REST · web), not the DB.
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS close_summary TEXT;

-- The unit is a capability mask ('*' = suspension) — agents.status = 'suspended' is a projection of an active isolation with mask '*', so the two are kept in step.
-- There is no automatic release. Even after release, the cutoff in subject_token_cutoffs remains, so old tokens stay invalid.
CREATE TABLE IF NOT EXISTS member_isolations (
  id                  TEXT PRIMARY KEY,
  org_id              TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  mask                TEXT[] NOT NULL,
  state               TEXT NOT NULL CHECK (state IN ('active','released')),
  executors           TEXT[] NOT NULL,
  reason              TEXT NOT NULL,
  report_ids          TEXT[] NOT NULL DEFAULT '{}',
  request_id          TEXT,
  deterministic       BOOLEAN NOT NULL DEFAULT FALSE,
  basis_at            BIGINT,
  last_reviewed_at    BIGINT NOT NULL,
  last_reviewed_by    TEXT,
  review_requested_at BIGINT,
  escalated_at        BIGINT,
  decider             TEXT,
  pending_release     JSONB,
  released_by         TEXT,
  released_at         BIGINT,
  release_kind        TEXT CHECK (release_kind IN ('resume','emergency')),
  release_record      JSONB,
  created_at          BIGINT NOT NULL,
  updated_at          BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_member_isolations_active ON member_isolations(agent_id) WHERE state = 'active';
CREATE INDEX IF NOT EXISTS idx_member_isolations_org ON member_isolations(org_id, state, created_at DESC);

-- Every token-verification point that holds the DB (where DB is passed to verifyToken) checks both tables — revocation holds even when the process changes or restarts.
-- subject_token_cutoffs: tokens of that principal issued before the cutoff are invalid even without a record, and the cutoff only moves forward.
CREATE TABLE IF NOT EXISTS token_revocations (
  jti        TEXT NOT NULL,
  iss        TEXT NOT NULL,
  sub        TEXT,
  org_id     TEXT,
  revoked_at BIGINT NOT NULL,
  revoked_by TEXT NOT NULL,
  reason     TEXT,
  PRIMARY KEY (jti, iss)
);
CREATE INDEX IF NOT EXISTS idx_token_revocations_sub ON token_revocations(sub);
CREATE TABLE IF NOT EXISTS subject_token_cutoffs (
  sub        TEXT PRIMARY KEY,
  not_before BIGINT NOT NULL,
  set_by     TEXT NOT NULL,
  set_at     BIGINT NOT NULL,
  reason     TEXT
);

-- Index for list paging · counting queries — for performance, so the answer is the same without it. The expression · condition must equal the query's to be used.
CREATE INDEX IF NOT EXISTS idx_meeting_calls_callee_open ON meeting_calls(callee) WHERE state IN ('open', 'expired');
CREATE INDEX IF NOT EXISTS idx_meetings_org_closed_order
  ON meetings(org_id, (COALESCE(closed_at, created_at)) DESC, id DESC) WHERE state = 'closed';
-- Used by urgentNoticeSuperseded to find a newer urgent notice by recipient · report id — 'system:urgent' in the condition must equal URGENT_SENDER in urgent-reports.ts.
CREATE INDEX IF NOT EXISTS idx_msg_urgent_notice
  ON messages (to_agent, (payload->'urgent_report'->>'id'), ts) WHERE from_agent = 'system:urgent';
CREATE INDEX IF NOT EXISTS idx_audit_org_ts ON audit_log(org_id, ts DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_token_issued
  ON audit_log(org_id, ts DESC, target_id DESC) WHERE op = 'TOKEN_ISSUED' AND target_kind = 'token';
CREATE INDEX IF NOT EXISTS idx_resource_writes_org_at ON resource_writes(org_id, written_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_state_kind ON jobs(state, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_events_task_obs
  ON events ((meta_json->>'execution_task_id'), ts) WHERE kind = 'observation';

-- seq is obtained by incrementing a per-recipient counter row in the same transaction — writers queue on that row, so seq order is commit order (with a global sequence, resuming would skip a small number that committed late).
-- An event carries no content — only kind · source · a line written by the server (no other resident's title · body).
CREATE TABLE IF NOT EXISTS agent_event_counters (
  agent_id  TEXT PRIMARY KEY,
  n         BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_events (
  agent_id      TEXT NOT NULL,
  seq           BIGINT NOT NULL,
  org_id        TEXT,
  kind          TEXT NOT NULL CHECK (kind IN ('message','wake','external')),
  source_kind   TEXT NOT NULL,
  source_id     TEXT NOT NULL,
  group_key     TEXT NOT NULL,             -- grouping key (kind · source · counterpart) — the resident side announces several as one line
  line          TEXT NOT NULL,
  urgent        BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    BIGINT NOT NULL,
  delivered_at  BIGINT,                    -- when first sent over the event stream (for measurement)
  returned_at   BIGINT,                    -- when first returned as an MCP tool result (a server observation — not the model's awareness)
  PRIMARY KEY (agent_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_agent_events_created ON agent_events(created_at);
-- A server-side cursor per consumer — if it reattaches without a number, sending resumes after last_returned_seq.
CREATE TABLE IF NOT EXISTS agent_event_cursors (
  agent_id           TEXT NOT NULL,
  consumer           TEXT NOT NULL,
  last_delivered_seq BIGINT NOT NULL DEFAULT 0,
  last_returned_seq  BIGINT NOT NULL DEFAULT 0,
  updated_at         BIGINT NOT NULL,
  PRIMARY KEY (agent_id, consumer)
);
-- There is one resident runner per resident — the event stream extends the lease on every keepalive and does not release it when closed.
-- A reconnect by the same runner takes it again at once, and that of a dead runner is released when the lease ends.
ALTER TABLE agent_event_cursors ADD COLUMN IF NOT EXISTS stream_holder TEXT;
ALTER TABLE agent_event_cursors ADD COLUMN IF NOT EXISTS stream_lease_until BIGINT;
-- When non-urgent notifications between two principals in the same thread (undirected) exceed the cap in the window, release_at is set — delivery order and sequence are unchanged, and only events.wait does not wake early until then.
ALTER TABLE agent_events ADD COLUMN IF NOT EXISTS thread_key TEXT;
ALTER TABLE agent_events ADD COLUMN IF NOT EXISTS pair_key TEXT;
ALTER TABLE agent_events ADD COLUMN IF NOT EXISTS release_at BIGINT;
CREATE INDEX IF NOT EXISTS idx_agent_events_chain ON agent_events(agent_id, pair_key, thread_key, created_at) WHERE pair_key IS NOT NULL;

-- Sources · items · cursors are keyed by a source-fixed key (organization × package name[ × resident]), not the install id — so owners · cursors do not become orphans when the version is upgraded.
-- No external text is kept — only the item id · kind of change · order key · declared attributes, and the resident reads the body with adapter tools.
ALTER TABLE agent_events DROP CONSTRAINT IF EXISTS agent_events_kind_check;
ALTER TABLE agent_events ADD CONSTRAINT agent_events_kind_check CHECK (kind IN ('message','wake','external'));
-- When an event that was re-checked at delivery and not sent was marked — the row is not deleted and is kept for measurement.
ALTER TABLE agent_events ADD COLUMN IF NOT EXISTS withheld_at BIGINT;
CREATE TABLE IF NOT EXISTS external_sources (
  org_id               TEXT NOT NULL,
  source_key           TEXT NOT NULL,            -- source-fixed key: '<package name>' | '<package name>@<resident>' (resident source)
  provider             TEXT NOT NULL,            -- package name (adapter namespace)
  resident_agent_id    TEXT,                     -- the resident, if it is a resident source
  push_id              TEXT NOT NULL UNIQUE,     -- opaque id of the webhook address (/api/inbound/<push_id>) — the organization · source name is not put in the address
  status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disconnected','removed')),
  status_reason        TEXT,
  mode                 TEXT NOT NULL DEFAULT 'observe' CHECK (mode IN ('observe','live')),   -- observe = receive + routing ledger only (no events · no owner changes)
  binding_objective_id TEXT,
  binding_node_id      TEXT,
  binding_state        TEXT NOT NULL DEFAULT 'none' CHECK (binding_state IN ('none','proposed','confirmed')),
  binding_proposed_by  TEXT,
  binding_proposed_at  BIGINT,
  binding_confirmed_by TEXT,
  binding_confirmed_at BIGINT,
  urgent_rule          JSONB,                    -- organization setting {"attribute": "<enum column>", "values": [...]} — the adapter reports only attributes
  cursor               TEXT,
  cursor_version       INT NOT NULL DEFAULT 1,
  last_order_key       BIGINT,                   -- the largest order key applied from this source (the since of a resync)
  resync               JSONB,                    -- resync in progress {from, progress, started_at, pages, found}
  health               JSONB NOT NULL DEFAULT '{}'::jsonb,
  push_secrets         JSONB NOT NULL DEFAULT '[]'::jsonb,   -- [{id, enc, created_at}] at most two (rotation overlap) · enc = KEK envelope (the value goes nowhere)
  next_pull_at         BIGINT,
  pull_lease_holder    TEXT,
  pull_lease_until     BIGINT,
  install_id           TEXT,                     -- the install version last seen (for audit)
  removed_at           BIGINT,
  created_at           BIGINT NOT NULL,
  updated_at           BIGINT NOT NULL,
  PRIMARY KEY (org_id, source_key)
);
CREATE TABLE IF NOT EXISTS external_items (
  org_id            TEXT NOT NULL,
  source_key        TEXT NOT NULL,
  item_id           TEXT NOT NULL,
  first_seen_at     BIGINT NOT NULL,
  last_order_key    BIGINT NOT NULL,
  last_change_key   TEXT NOT NULL,
  last_kind         TEXT NOT NULL,
  last_change_at    BIGINT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','gone')),
  status_at         BIGINT NOT NULL,
  archived_at       BIGINT,                      -- source removed (removed) — read-only history · owner frozen · no events (state is unchanged — reinstalling reconnects it)
  attributes        JSONB NOT NULL DEFAULT '{}'::jsonb,
  attr_keys         JSONB NOT NULL DEFAULT '{}'::jsonb,   -- for each attribute, the order key of the change that supplied its value — converges even if a change carrying only some attributes arrives out of order (the larger per-attribute key wins)
  deadline_at       BIGINT,
  deadline_set_at   BIGINT,                      -- when the current deadline value was first seen — if it is touched after that, no deadline notice is raised
  owner_agent_id    TEXT,
  owner_since       BIGINT,
  owner_how         TEXT,                        -- take | hand_off | external_assignment | resident_source
  owner_rev         INT NOT NULL DEFAULT 0,      -- owner CAS
  last_acted_by     TEXT,
  last_acted_at     BIGINT,
  first_notified_at BIGINT,                      -- when an item with no owner was first notified (the basis of rediscovery · cleared on touch · owner · done)
  last_notified_at  BIGINT,
  rediscovery_stage INT NOT NULL DEFAULT 0,      -- 0 · 1 node re-notification · 2 Accountable notification
  rediscovery_at    BIGINT,
  deadline_alerts   JSONB NOT NULL DEFAULT '{}'::jsonb,   -- {"<deadline_at>": ["due_soon","overdue"]} — once each per deadline value
  next_check_at     BIGINT,                      -- when to look again at rediscovery · deadline · automatic release (the state is re-read when it fires)
  PRIMARY KEY (org_id, source_key, item_id)
);
CREATE INDEX IF NOT EXISTS idx_external_items_check ON external_items(next_check_at) WHERE next_check_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_external_items_owner ON external_items(org_id, owner_agent_id) WHERE owner_agent_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS external_changes (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  source_key   TEXT NOT NULL,
  item_id      TEXT NOT NULL,
  kind         TEXT NOT NULL,
  occurred_at  BIGINT,
  order_key    BIGINT NOT NULL,
  change_key   TEXT NOT NULL,
  attributes   JSONB NOT NULL DEFAULT '{}'::jsonb,
  urgent       BOOLEAN NOT NULL DEFAULT FALSE,
  via          TEXT NOT NULL CHECK (via IN ('pull','push','resync')),
  install_id   TEXT,
  received_at  BIGINT NOT NULL,
  disposition  TEXT NOT NULL CHECK (disposition IN ('applied','stale','order_conflict','backfill','archived')),
  route        JSONB,                            -- routing ledger {rule, recipients, withheld, coalesced, observe}
  UNIQUE (org_id, source_key, change_key)
);
CREATE INDEX IF NOT EXISTS idx_external_changes_item ON external_changes(org_id, source_key, item_id, received_at);
CREATE INDEX IF NOT EXISTS idx_external_changes_recv ON external_changes(org_id, source_key, received_at);
CREATE TABLE IF NOT EXISTS external_owner_history (
  id          TEXT PRIMARY KEY,
  org_id      TEXT NOT NULL,
  source_key  TEXT NOT NULL,
  item_id     TEXT NOT NULL,
  from_agent  TEXT,
  to_agent    TEXT,
  how         TEXT NOT NULL,
  actor       TEXT NOT NULL,
  rev         INT NOT NULL,
  t           BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_external_owner_history_item ON external_owner_history(org_id, source_key, item_id, t);
CREATE TABLE IF NOT EXISTS external_push_deliveries (
  org_id       TEXT NOT NULL,
  source_key   TEXT NOT NULL,
  delivery_id  TEXT NOT NULL,
  received_at  BIGINT NOT NULL,
  PRIMARY KEY (org_id, source_key, delivery_id)
);
CREATE TABLE IF NOT EXISTS external_org_settings (
  org_id      TEXT PRIMARY KEY,
  settings    JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by  TEXT,
  updated_at  BIGINT NOT NULL
);

-- MCP client connections (src/oauth.ts). A registered client holds nothing; a grant exists only after a person consented,
-- and every access token of a grant is an ordinary signed token (issueToken) that names the grant — ending the grant stops them at once.
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id     TEXT PRIMARY KEY,
  client_name   TEXT,                 -- written by the client itself (shown as self-reported)
  redirect_uris TEXT[] NOT NULL,      -- loopback http (any port) or https only
  registered_at BIGINT NOT NULL,
  registered_ip TEXT,
  last_used_at  BIGINT                -- NULL = never reached a consent screen (removed after a day)
);
-- An authorization waiting for consent, then its one-time code (only a hash is kept).
CREATE TABLE IF NOT EXISTS oauth_requests (
  id              TEXT PRIMARY KEY,   -- random, carried in the consent screen's address
  client_id       TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  redirect_uri    TEXT NOT NULL,
  state           TEXT,
  scope           TEXT,
  resource        TEXT,
  code_challenge  TEXT NOT NULL,      -- PKCE S256
  created_at      BIGINT NOT NULL,
  expires_at      BIGINT NOT NULL,
  decided_at      BIGINT,
  decided_by      TEXT,
  grant_id        TEXT,
  code_hash       TEXT UNIQUE,
  code_expires_at BIGINT,
  code_used_at    BIGINT
);
CREATE INDEX IF NOT EXISTS idx_oauth_requests_created ON oauth_requests(created_at);
-- A connection: who the tokens act as (subject), who consented (approver — the subject itself, or a member who may issue its tokens),
-- the caps allowed at consent (each token carries their intersection with the subject's current cap source), and a sliding expiry.
CREATE TABLE IF NOT EXISTS oauth_grants (
  id            TEXT PRIMARY KEY,
  client_id     TEXT NOT NULL,
  client_name   TEXT,
  subject       TEXT NOT NULL,
  org_id        TEXT NOT NULL,
  approver      TEXT NOT NULL,
  approver_jti  TEXT,                 -- the token the approver consented with
  caps          TEXT[] NOT NULL,
  created_at    BIGINT NOT NULL,
  last_used_at  BIGINT NOT NULL,
  expires_at    BIGINT NOT NULL,      -- last use + the idle limit (a person 7 days, a resident 30 days by default)
  not_after     BIGINT,               -- a fixed end: the approving token's expiry, when nothing could renew the subject's access otherwise (src/oauth.ts)
  ended_at      BIGINT,
  ended_by      TEXT,
  end_reason    TEXT
);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_subject ON oauth_grants(subject);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_approver ON oauth_grants(approver);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_org ON oauth_grants(org_id);
-- Refresh tokens rotate on every use; a used one coming back after the grace period ends the grant (only hashes are kept).
CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
  token_hash  TEXT PRIMARY KEY,
  grant_id    TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  created_at  BIGINT NOT NULL,
  rotated_at  BIGINT
);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_grant ON oauth_refresh_tokens(grant_id);
