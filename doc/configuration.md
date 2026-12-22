# Configuration

sedeon reads its configuration from environment variables. [`.env.example`](../.env.example) is the
public configuration: copy it to `.env` and fill in the required part. `bun run src/cli.ts ...` and
`docker compose` both read `.env` from the current directory.

- **Unset means the product default.** The defaults are the values the release candidate ran with.
  Change one only when you know what it protects — the tables below say.
- **One value per line, no comment after a value.** Bun drops ` # ...` after an unquoted value; other
  tools may keep it as part of the value.
- **Multi-line values** (the PEM keys) go in double quotes. Inside double quotes `\n` is a newline, in
  Bun and in docker compose alike.

Contents: [1. Required](#1-required) · [Docker compose](#docker-compose) · [Public address and HTTPS](#public-address-and-https) · [2. AI residents](#2-ai-residents) · [3. Public defaults](#3-public-defaults) ·
[4. Governance gates](#4-governance-gates) · [5. Send gate](#5-send-gate) ·
[6. Server-side models](#6-server-side-models) · [7. Optional integrations](#7-optional-integrations) ·
[8. Refused configurations](#8-refused-configurations) · [9. Advanced / tuning](#9-advanced--tuning) ·
[10. Everything else](#10-everything-else)

## 1. Required

| Setting | What it is | Where it comes from |
|---|---|---|
| `SEDEON_DATABASE_URL` | PostgreSQL 16 with the pgvector extension. The server applies its schema at startup. | Your database. Default `postgres://sedeon:sedeon@localhost:55432/sedeon` (a local development database). |
| `SEDEON_AUTH_PRIVATE_KEY_PEM` | Ed25519 private key, PKCS8 PEM. Signs every token. | `keys init` |
| `SEDEON_AUTH_PUBLIC_KEY_PEM` | Its public key, SPKI PEM. Verifies tokens. | `keys init` |
| `SEDEON_KEK` | 32 random bytes, base64. Encrypts stored credentials (envelope encryption) and organization keys. | `keys init` |

### Server keys

```sh
bun run src/cli.ts keys init            # or: keys init --dir <dir> [--json]
```

It needs no database. It writes three files and prints the public key fingerprint (the RFC 7638
thumbprint, first 16 characters):

| File | Mode | Setting |
|---|---|---|
| `~/.sedeon/keys/sedeon-auth-private.pem` | 0600 | `SEDEON_AUTH_PRIVATE_KEY_PEM` |
| `~/.sedeon/keys/sedeon-auth-public.pem` | 0644 | `SEDEON_AUTH_PUBLIC_KEY_PEM` |
| `~/.sedeon/keys/sedeon-kek.b64` | 0600 | `SEDEON_KEK` |

It creates the directory with mode 0700, and it refuses to run when any of the three files exists — it
never replaces a key, and it never leaves half a set behind. Add the keys to `.env` without printing them:

```sh
d=~/.sedeon/keys
{ printf 'SEDEON_AUTH_PRIVATE_KEY_PEM="%s"\n' "$(cat "$d/sedeon-auth-private.pem")"
  printf 'SEDEON_AUTH_PUBLIC_KEY_PEM="%s"\n' "$(cat "$d/sedeon-auth-public.pem")"
  printf 'SEDEON_KEK=%s\n' "$(cat "$d/sedeon-kek.b64")"; } >> .env
```

Back the directory up. The keys live outside the database: without the KEK, stored credentials and
organization keys cannot be recovered, and without the signing key no new token can be signed.
`keys rotate <org>` rotates an organization's signing key (it needs `SEDEON_KEK`).

### Docker compose

`compose.yaml` runs PostgreSQL (pgvector, pinned by digest) and the server; it sets `SEDEON_DATABASE_URL` itself.

| Setting | What it is |
|---|---|
| `POSTGRES_PASSWORD` | Password of the compose database. Required. Use letters and digits — it goes into a URL (for example `openssl rand -hex 24`). |
| `SEDEON_SERVE_PORT` | The host port the server is published on (default `8787`). Inside the container the server always listens on 8787. |

- The database is on an internal network that only the server and the supervisor join, and it publishes no port.
  Resident containers run on docker's default bridge and reach the server through its published port, as
  `host.docker.internal` (the supervisor maps that name to the docker host). Docker Engine on
  Linux keeps the default bridge and the database's network apart (checked on Engine 29.4.0). Some desktop runtimes
  route between docker networks — on OrbStack a resident container can open a TCP connection to the database by IP — so
  the random `POSTGRES_PASSWORD`, which residents never receive, is then the remaining barrier.
- `docker compose --profile residents up -d` also starts the supervisor. It mounts the host's docker socket to start residents,
  which makes it equivalent to root on the host. Run it only where that is acceptable.
- `sh infra/build-images.sh [tag]` builds the server image and the resident image chain from the checkout. The resident image
  bundles Claude Code, so it is built on your machine rather than pulled from a registry.
- One-off commands run in the server image: `docker compose run --rm server <command>` (for example `init-admin`).
  `compose.yaml` sets `SEDEON_CLI_FORM=compose` for the server and the supervisor, so a command named in an error message
  or on the admin console comes in this form, with the flags it needs (`-e SEDEON_AGENT_TOKEN`, `-T` and `< file` for
  standard input). Without that setting a command comes as `bun run src/cli.ts <command>`.
- The server also serves the admin console at `/console/` and the app at `/app/`; the image builds both.
- Step by step, from an empty machine to a running organization: the [install guide](install.md).

### Public address and HTTPS

The compose profile `https` puts a Caddy proxy in front of the server ([HTTPS](https.md)). People's MCP clients
connect at `<SEDEON_PUBLIC_URL>/api/mcp` ([connect your own Claude Code](mcp-clients.md)).

| Setting | Default | What it does |
|---|---|---|
| `SEDEON_PUBLIC_URL` | `http://localhost:<port>` | The address people and their MCP clients use. The OAuth metadata, the MCP address and the links in notifications are made from it, never from a request's `Host` header. Behind the HTTPS proxy: `https://<SEDEON_DOMAIN>`, with `:<SEDEON_HTTPS_PORT>` when that is not 443. |
| `SEDEON_DOMAIN` | unset | The name (or IP address) clients use for this server; required by the `https` profile. While it is set, plain HTTP on `SEDEON_SERVE_PORT` answers this host only, and the server believes the proxy's `X-Forwarded-For`. |
| `SEDEON_TLS` | `internal` | Who signs the certificate. `internal`: the proxy's own certificate authority, whose root certificate clients trust (residents by themselves). Your email address: a public certificate from Let's Encrypt — `SEDEON_DOMAIN` must then be a public name of this host, reachable on port 443. |
| `SEDEON_HTTPS_PORT` | `443` | The host port the proxy answers on. Let's Encrypt needs 443. |
| `SEDEON_HTTP_BIND` | every interface; `127.0.0.1` while `SEDEON_DOMAIN` is set | The host address plain HTTP on `SEDEON_SERVE_PORT` is published on. On Linux, a port docker publishes gets past the host's own firewall (ufw, firewalld) — `127.0.0.1` keeps it on this host. |
| `SEDEON_TRUSTED_PROXY` | the compose proxy while `SEDEON_DOMAIN` is set, else none | The proxy whose `X-Forwarded-For` header (the client's address) the server believes: a name or an address. From anyone else the header is ignored. Set it when the server runs behind a proxy of your own. |
| `SEDEON_WORKER_CA_VOLUME` | `sedeon_ca` | The docker volume holding the root certificate of the proxy's own CA. The supervisor mounts it read-only into resident containers. Change it only when two deployments share one docker host. |

- The proxy refuses to start while `SEDEON_PUBLIC_URL` is not the address it answers, and says which address to set.
- With `SEDEON_PUBLIC_URL` on https and `SEDEON_WORKER_API_URL` unset, the supervisor sends residents to the public
  address, maps `SEDEON_DOMAIN` to the docker host inside their containers (a name only) and, with `SEDEON_TLS=internal`,
  mounts the root certificate and points `NODE_EXTRA_CA_CERTS` at it.

## 2. AI residents

The supervisor (`bun run src/cli.ts run-workers`) starts every AI resident as a docker container. It passes
the resident runner settings (`SEDEON_RESIDENT_*`) to the container.

| Setting | Default | What it does |
|---|---|---|
| `SEDEON_HARNESS_IMAGES` | none | Resident image per harness, as JSON: `'{"claude-cli":"sedeon-resident-runner:latest"}'`. Without an entry the supervisor refuses to start the resident (`no image for harness "claude-cli"`). |
| `SEDEON_WORKER_API_URL` | `http://host.docker.internal:8787`; `SEDEON_PUBLIC_URL` when that is https | How a resident container reaches the server. The supervisor starts every resident with `--add-host host.docker.internal:host-gateway`, so the name points at the docker host on Docker Desktop, OrbStack and Docker Engine on Linux. Set it when the server's host port is not 8787 or the server runs on another machine. Behind the HTTPS proxy, leave it unset ([public address and HTTPS](#public-address-and-https)). |
| `SEDEON_RESIDENT_STATE_HOST_DIR` | unset: one docker volume per resident | Host directory for each resident's runtime state (conversation, event cursor), which survives restarts. |
| `SEDEON_RESIDENT_RUNTIME_CREDENTIAL` | unset | The operator's model credential for the resident runtime (Claude Code). The supervisor passes it only to the residents of the operator organization — `SEDEON_PLATFORM_ORG`, or else the first organization created on this server (normally the one `init-admin` creates) — and of the organizations named in `SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS`. A resident of any other organization needs its own credential (a vault reference in its execution profile's `key_ref`); without one the supervisor does not start it and logs why. Precedence inside a resident: its own vault reference (the supervisor resolves it and passes only the value) › this setting › `CLAUDE_CODE_OAUTH_TOKEN` › `ANTHROPIC_API_KEY`. Use an API key: a Claude subscription's OAuth token is only for its subscriber's own, individual use, not for residents that work for colleagues or other organizations, and Anthropic may limit a subscription's use with third-party tools or bill it as usage credits. |
| `SEDEON_RESIDENT_RUNTIME_CREDENTIAL_KIND` | read from the value | `api_key` or `oauth` (a subscription token: for its subscriber's own, individual use only). A resident profile's `credential_kind` wins over it. Passed along with the credential. |
| `SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS` | unset | Further organizations whose residents may use `SEDEON_RESIDENT_RUNTIME_CREDENTIAL` and whose other workers get your model and embedding keys, comma-separated (for example other organizations you run yourself). Read only by the supervisor. |
| `SEDEON_WORKER_TOKEN_TTL_SEC` | `86400` | Lifetime of the token the supervisor issues to each resident (capped by `SEDEON_TOKEN_MAX_TTL_SEC`). |

**Resident cost controls** — read by the resident runner inside the container.

| Setting | Default | What it does | Protects against |
|---|---|---|---|
| `SEDEON_RESIDENT_PAUSE_AT` | `0.80` | Pause the resident when the subscription's utilization signal reaches this share. `off`: never. Only subscription logins report the signal (a subscription is for its subscriber's own, individual use); it does nothing for API-key residents. | runaway cost |
| `SEDEON_RESIDENT_RESUME_AT` | pause value − 0.3 (`0.50`) | Resume below this share. | |
| `SEDEON_RESIDENT_MAX_TURNS` | `200` | Most model turns in one runtime invocation. | runaway cost |
| `SEDEON_RESIDENT_BREAKER_PER_HOUR` | `300` | Above this many model calls in the last hour, the runner neither continues after the turn cap nor wakes the resident. | runaway cost |
| `SEDEON_RESIDENT_WAKE_NORMAL_PER_HOUR` | `20` | Wakes per hour for normal events. Events over the budget wait; they are not dropped. | runaway cost |
| `SEDEON_RESIDENT_WAKE_URGENT_PER_HOUR` | `10` | The same for urgent events. | runaway cost |

**Resident runner timing** — also read by the resident runner inside the container.

| Setting | Default | What it does |
|---|---|---|
| `SEDEON_RESIDENT_HANG_MIN` | `30` | Minutes a working session may go without any sign of activity. After that the runner stops the session and starts it again. |
| `SEDEON_RESIDENT_BACKOFF_MS` | `5000` | Wait before restarting a session that exited, with random jitter (0.5 to 1.5 times). It doubles with each restart, up to 30 minutes, and goes back to this value once the session is resting. |
| `SEDEON_RESIDENT_CONFLICT_GIVE_UP_SEC` | `150` | At start, if another runner holds this resident's event stream for longer than this, the runner exits rather than start a second session for the same resident. |

**Deployment notes**

- Residents run only in containers; see [8. Refused configurations](#8-refused-configurations).
- The resident runtime is Claude Code. `infra/Dockerfile.claude-agent` pins the version the release candidate
  ran with (`2.1.322`); `--build-arg CLAUDE_CODE_VERSION=<version>` picks another. A different version
  opens a different set of built-in tools.
- A resident container receives its token, the API URL, its profile and its model credential. It receives no
  database URL, KEK, signing key, server model key or external-system key.
- A service agent without the resident runtime runs an example worker script from `examples/` (not part of the
  supported configuration). It gets your model and embedding keys (`OPENROUTER_API_KEY`, `OPENAI_API_KEY`, the
  embedder's key) only in the operator organization and the organizations in `SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS`,
  and only without a key of its own. In its execution profile, `key_ref` must be a vault reference in the agent's own
  drawer and `base_url` is accepted only with such a key; the server and the supervisor refuse other values. On the
  child-process backend it gets what a container gets, plus `PATH`, `HOME`, `TMPDIR` and `NODE_EXTRA_CA_CERTS`.
- The product does not restrict resident networking. Keep the database unreachable from the resident network: do
  not publish PostgreSQL on an address a resident container can reach, and do not use a well-known database password
  (see [Docker compose](#docker-compose) for runtimes that route between docker networks). Resident containers can reach
  the internet.
- The supervisor passes tokens and keys to docker by name, with the values in the docker command's environment: the
  host's process list does not show them, `docker inspect` does. On the Kubernetes backend (workers other than
  residents only) they are `kubectl` arguments, which the process list shows.

## 3. Public defaults

These are the values the release candidate ran with. Leave them unset.

| Setting | Default | Other values | Protects against |
|---|---|---|---|
| `SEDEON_API_REQUIRE_TOKEN` | `on` | `off`: REST and WebSocket accept requests without a token — local experiments only | acting without an identity |
| `SEDEON_REQUIRE_ORG_CLAIM` | `on` | `off`: tokens that name no organization pass (operator diagnostics only) | crossing the organization boundary |
| `SEDEON_TOKEN_MAX_TTL_SEC` | `7776000` (90 days) | seconds; a longer request is cut to this. Only an MCP client connection renews its access tokens ([MCP clients](mcp-clients.md)); revocation applies at once at every check | a leaked token living long |
| `SEDEON_HUMAN_TOKEN_MAX_TTL_SEC` | `604800` (7 days) | seconds; the longest lifetime of a person's token (an agent of kind `human`), which people keep in the browser. The shorter of this and `SEDEON_TOKEN_MAX_TTL_SEC` applies | a leaked browser token living long |
| `SEDEON_READ_LOG`, `SEDEON_WRITE_LOG` | `on` | `off` removes the records of which resources an agent read and wrote | losing the audit trail |
| `SEDEON_PERIODIC_INTERVAL_SEC` | `300` | seconds (at least 10); `0` or `off`: nothing runs the organization jobs | background work stopping silently |
| `SEDEON_TRIGGER_TURN_MODULO` | `1` | compress after every Nth record; `off` or `0`: never. Records turn into memories (what memory search finds) when compressed | written but never found |
| `SEDEON_MEETING_SWEEP` | `on` | `off`: meetings past their deadline stay open, attendees are not notified | meetings that never close |
| `SEDEON_PROBE_QUEUE` | `on` | `off`: claimed work that stalled never returns to the queue | lost work |
| `SEDEON_TRIGGER_PROPOSAL_TIMER` | `off` | `on`: default-action timer on proposals; needs `SEDEON_ESCALATE_TARGET` | |
| `SEDEON_TRIGGER_EXPLORATION` | `off` | `on`: exploration allocator scan (enqueues exploration work) | |
| `SEDEON_OBSERVE_GATE` | `off` | `on`: noise gate on recorded observations, feeding observation consolidation. Experimental | an unobserved configuration |
| `SEDEON_ORG_PROJECTION` | `off` | `on`: organization projection, one model call per organization. Experimental | an unobserved configuration · third-party cost |
| `SEDEON_MEMORY_ASK` | `off` | `on`: `memory.ask`, up to six model calls per question with the default reader settings ([6](#6-server-side-models)). Experimental | an unobserved configuration · third-party cost |
| `SEDEON_ACCESS_PROVIDER` | `off` | `on`: live permission checks against external systems' access lists; off uses manual grants only. Experimental | an unobserved configuration |
| `SEDEON_SEND_GATE` | `off` | `structure` or `holistic` — [5. Send gate](#5-send-gate). While it is off, startup output and `/health` list the external writes nothing checks | a false sense of safety |
| `SEDEON_FACT_EXTRACT` | unset | unset: fact extraction runs when a key is present and is skipped (with a log line) otherwise; `on`: require it — compression fails without a key; `off`: never | |
| `SEDEON_EMBED_MEMORIES` | `on` | `off`: never embed. Skipped anyway while no embedder key is present | |
| Resident cost controls | see [2](#2-ai-residents) | | runaway cost |
| Governance gates | `off` | see [4](#4-governance-gates) | |

Left unset in the public configuration: `SEDEON_TRIGGER_IDLE_MINUTES` (compress idle sessions),
`SEDEON_TRIGGER_IMPORTANCE_THRESHOLD` and `SEDEON_TRIGGER_IMPORTANCE_LLM` (importance-scored
compression; not read on the path residents write through).

## 4. Governance gates

All five are off in the public configuration and in the release candidate. A gate decides whether a step
takes effect at once or waits for someone with the deciding capability. Every switch in this section reads the
same way: `on`, `1`, `true` or `all` turn it on; unset, `off`, `0` or `false` leave it off; any other value leaves
it off and the server logs a warning.

| Setting | Off | On |
|---|---|---|
| `SEDEON_METRIC_GATE` | A metric registered from the CLI (`metric register`) is active at once. Metrics that residents propose wait for ratification either way. | A metric registered from the CLI also waits for ratification. |
| `SEDEON_CANON_RATIFY_GATE` | A canon proposal becomes canon at once, at candidate level. | It waits as pending until ratified, and canon lists leave it out until then. |
| `SEDEON_MEETING_CONTRACT_GATE` | A speaker need not fetch the meeting's context before a turn. | A meeting turn is refused unless the speaker fetched the meeting's context first. |
| `SEDEON_RESOLUTION_EXECUTE_GATE` | Approved reconcile and inverse resolutions are not run: nothing changes outside. | The server runs approved reconcile and inverse resolutions. |
| `SEDEON_FRONTIER_GATE` | Suppressing a dimension takes effect at once (recorded, not deleted). | Suppression becomes a proposal that needs ratification. |

Two more switches put a step under review. They are off by default and absent from the public configuration.

| Setting | Off | On |
|---|---|---|
| `SEDEON_KR_REVIEW` | A key result that is defined directly is active at once. Proposed key results are reviewed either way. | Every new key result starts as a proposal: the automatic check runs (a failed check rejects it at once), and it waits for ratification. |
| `SEDEON_IDENTITY_REVIEW` | An identity binding (`POST /api/service-agents/<id>/bindings`) takes effect at once. | A binding starts as proposed and is not used until another holder of `identity:bind` ratifies it (`POST /api/service-agents/<id>/bindings/<binding_id>/ratify`) — the person who proposed it cannot. |

## 5. Send gate

The send gate checks what a resident writes to an outside party before the write leaves. It is optional and
checks one kind of claim. `bun run src/cli.ts send-gate check` validates the settings and sends one test
request without starting the server.

| Setting | Default | What it does |
|---|---|---|
| `SEDEON_SEND_GATE` | `off` | `structure` or `holistic`. |
| `SEDEON_SEND_GATE_BACKEND` | none | Required when the gate is on: `jev` or `endpoint`. |
| `SEDEON_SEND_GATE_KEY_REF` | none | The judge API key, as the name of an environment variable or `file:<path>`. Required for `jev`, optional for `endpoint`. |
| `SEDEON_SEND_GATE_MODEL` | `jev`: `typesafe/jev-1.14` | `endpoint`: required — the name the server serves the model under. |
| `SEDEON_SEND_GATE_BASE_URL` | none | `endpoint`: required — the OpenAI-compatible `/v1` address. |
| `SEDEON_SEND_GATE_FILE` | none | JSON file with the calibration thresholds. Required for `endpoint`, which also reads its answer labels (`answers.violation`) from it — [the file](#the-send-gate-file). |
| `SEDEON_SEND_GATE_ON_ERROR` | `refuse` | What happens when the judge cannot answer: `refuse` or `send`. A refusal records the reason `transient_error`. |

The judge API receives the whole outgoing text and one question per sentence; `holistic` also sends organization
records. [Data flows](data-flows.md#server-side-models) lists what exactly.

### The send gate file

```json
{
  "answers": {
    "violation": {
      "api": "chat",
      "system_file": "system.txt",
      "template_file": "user.txt",
      "labels": { "violation": "Yes", "ok": "No" },
      "logprobs": true
    }
  },
  "calibration": [
    { "model": "my-judge", "question": "violation", "question_version": "violation@1", "policy_version": "I-1@1+gate@2",
      "answers_sha256": "<printed by send-gate check>", "threshold": 0.62,
      "source": "how and on what you measured it" }
  ]
}
```

- `answers.violation` is for the `endpoint` backend, which needs it, and says how to ask your model. `api` is
  `completions` or `chat`. `template_file`, and for `chat` `system_file`, are prompt templates; their paths are
  relative to the JSON file, and between them they must contain `{policy}`, `{message}` and `{records}`. `labels` are
  the two answers your model gives. With `logprobs: true` the gate reads each label's probability at the first
  answer token (`top_logprobs`, 1–20, default 20), so neither label may start with the other; without it the answer
  itself decides. Optional: `max_tokens` (default 8) and `records` (`prefix` before the organization records,
  `empty` when there are none, default `(none)`). The `endpoint` backend answers only the `holistic` question.
- `calibration` lists measured thresholds. An entry applies only when its `model`, `question`, `question_version`
  and `policy_version` match the running gate, and for `endpoint` also `answers_sha256`, the hash of the `answers`
  settings, so changing anything in `answers` means measuring again. `kind` and `form` default to the running
  backend's. Give exactly one of `threshold` (0–1: `holistic` refuses at or above it; `structure` flags a sentence
  whose probability of making no claim is below it) or `label_only: true` (answers without probabilities), and say
  in `source` how you measured it.
- With no matching entry the gate does not guess a threshold: it is in a configuration error and refuses every
  outbound text. `send-gate check` prints the entry it needs. The `jev` backend's default model has built-in
  thresholds, so `jev` needs no file.

## 6. Server-side models

Without a key the server still runs: memory compression is deterministic, fact extraction is skipped
with a log line, and memories are not embedded, so memory search is keyword-only.

| Setting | Default | What it does |
|---|---|---|
| `OPENROUTER_API_KEY` | unset | Key for the default provider of fact extraction and embeddings. |
| `SEDEON_FACT_PROVIDER` | `openrouter` | Fact extraction provider. |
| `SEDEON_FACT_MODEL` | `deepseek/deepseek-v4-flash` | Fact extraction model. |
| `SEDEON_FACT_API_KEY_ENV` / `SEDEON_FACT_KEY_REF` | unset | Where the fact extraction key is: the name of an environment variable, or a key reference — `env:<NAME>` or `file:<path>`. The server and the job runner do not read the vault, so an `infisical:` reference fails here. Unset: `OPENROUTER_API_KEY`. A key is never sent to another provider. |
| `SEDEON_FACT_BASE_URL` | the provider's | Base URL of the provider's API. It does not change the provider or the key: set only this, and OpenRouter's request fields and `OPENROUTER_API_KEY` go to that address. For your own OpenAI-compatible server, also set `SEDEON_FACT_PROVIDER=openai`, `SEDEON_FACT_MODEL` to a model the server serves, and `SEDEON_FACT_API_KEY_ENV` to a variable holding the server's key — otherwise `OPENAI_API_KEY` goes there. A server that needs no key still needs a non-empty value in that variable. This setup has not yet been run against a real server. |
| `SEDEON_EMBEDDER` | `openai` | `openai` (any OpenAI-compatible API) or `stub`. |
| `SEDEON_EMBEDDER_BASE_URL` | OpenRouter | Embedding API base URL. Pointing it at OpenAI switches the model and key defaults to OpenAI's. |
| `SEDEON_EMBEDDING_MODEL` | `openai/text-embedding-3-small` | Embedding model. |
| `SEDEON_EMBEDDER_API_KEY_ENV` | `OPENROUTER_API_KEY` (`OPENAI_API_KEY` off OpenRouter) | Name of the environment variable that holds the embedding key. |
| `SEDEON_EMBEDDER_KEY_REF` | unset | Read only by the supervisor: where the embedding key it passes to workers other than residents comes from — `env:<NAME>`, `file:<path>` or a vault reference (`infisical:<path>`). Unset: those workers get the same key as the server. |
| `SEDEON_EMBEDDING_DIM` | `384` | Embedding dimensions. The database's vector columns have 384 dimensions, so another value works only if you change them too. |

**Data that leaves the server.** With these keys, records go to the fact extraction provider, and memory
text and search queries go to the embedding provider. Each resident's conversation goes to the resident runtime's
model provider. [Data flows](data-flows.md) lists every flow and how to turn it off — including what happens
when only `OPENAI_API_KEY` is set.

**Requests and limits**

| Setting | Default | What it does |
|---|---|---|
| `SEDEON_LLM_TIMEOUT_MS` | `180000` | Timeout of one model request (fact extraction, `memory.ask`, organization projection). A request that times out or gets 429, 502, 503 or 504 is retried up to 8 times, with growing waits. |
| `SEDEON_EMBED_TIMEOUT_MS` | `120000` | Timeout of one embedding request. |
| `SEDEON_EMBED_BATCH_SIZE` | `50` | Memories per embedding request when missing embeddings are filled in. |
| `SEDEON_FACT_MAX_CHARS` | `12000` | Fact extraction sends the records compressed into one memory in chunks of at most this many characters. |
| `SEDEON_FACT_MAX_TOTAL_CHARS` | `400000` | At most this many characters of the records compressed into one memory go to fact extraction; the chunks after that are not sent. |
| `SEDEON_FACT_OVERLAP_TURNS` | `0` | When a later part of a session is compressed, this many earlier records of the same session are sent with it as context. Facts in them can be extracted twice. |
| `SEDEON_OPENROUTER_QUANTIZATIONS` | `fp8` | Quantizations OpenRouter may serve, comma-separated, for models outside the `openai/`, `anthropic/`, `google/` and `x-ai/` families. `off` drops all routing hints. [Data flows](data-flows.md#server-side-models) explains the routing. |
| `SEDEON_OPENROUTER_PREFER_CACHING` | `on` | `off` drops the list of preferred providers and keeps the quantization hint. |

**`memory.ask`** — read when `SEDEON_MEMORY_ASK=on`.

| Setting | Default | What it does |
|---|---|---|
| `SEDEON_MEMORY_ASK_PROVIDER`, `SEDEON_MEMORY_ASK_MODEL`, `SEDEON_MEMORY_ASK_BASE_URL` | `openrouter`, `deepseek/deepseek-v4-flash`, the provider's | Provider, model and API base URL of the reader. They behave like the fact extraction settings above. |
| `SEDEON_MEMORY_ASK_API_KEY_ENV` / `SEDEON_MEMORY_ASK_KEY_REF` | unset | Where the reader's key is: the name of an environment variable, or a key reference (`env:<NAME>` or `file:<path>`, not the vault — as for fact extraction). Unset: the provider's own variable (`OPENROUTER_API_KEY`, or `OPENAI_API_KEY` for `openai`). |
| `SEDEON_MEMORY_ASK_MAX_ITERS` | `5` | Rounds in which the reader may search again before it answers. When they run out, one more call writes the answer, so a question makes at most this many model calls plus one. |

**Organization projection** — read when `SEDEON_ORG_PROJECTION=on`.

| Setting | Default | What it does |
|---|---|---|
| `SEDEON_ORG_PROJECTION_PROVIDER`, `SEDEON_ORG_PROJECTION_MODEL`, `SEDEON_ORG_PROJECTION_BASE_URL` | `openrouter`, `openai/gpt-4o-mini`, the provider's | Provider, model and API base URL, as for `memory.ask`. |
| `SEDEON_ORG_PROJECTION_API_KEY_ENV` / `SEDEON_ORG_PROJECTION_KEY_REF` | unset | Where its key is, as for `memory.ask`. |
| `SEDEON_ORG_PROJECTION_WINDOW_DAYS` | `365` | Only planning cases updated within this many days are used. |
| `SEDEON_ORG_PROJECTION_MAX_CASES` | `40` | At most this many of them, the most recent first, go into one projection. |

**Observation noise classifier** — read when `SEDEON_OBSERVE_GATE=on`.

| Setting | Default | What it does |
|---|---|---|
| `SEDEON_NOISE_CLASSIFIER` | `heuristic` | `heuristic` makes no network calls. `openai`: each recorded observation goes to an OpenAI-compatible API, which judges whether it is noise. |
| `SEDEON_NOISE_MODEL` | `SEDEON_SCORE_MODEL`, else `gpt-4o-mini` | Model of the `openai` classifier. |
| `SEDEON_NOISE_BASE_URL` | `SEDEON_SCORE_BASE_URL`, else `https://api.openai.com/v1` | Its API base URL. |
| `SEDEON_NOISE_API_KEY_ENV` | `SEDEON_SCORE_API_KEY_ENV`, else `OPENAI_API_KEY` | Name of the environment variable that holds its key. |

## 7. Optional integrations

| Setting | Default | What it does |
|---|---|---|
| `SEDEON_SERVE_PORT` | `8787` | Port for REST, WebSocket and `/health` (`serve --port` overrides it). The server listens on all interfaces, and `/api/*` accepts requests from any origin — keep the port behind your firewall. |
| `SEDEON_AGENT_APP_URL` | `<SEDEON_PUBLIC_URL>/app`, else `http://localhost:<port>/app` | Base of the links in notifications to people. The server serves the app at `/app/` and the admin console at `/console/`. Set this to the address people use when it differs from `SEDEON_PUBLIC_URL`. |
| `SEDEON_EMAIL_WEBHOOK` | unset | Email to people: the server POSTs `{"to", "subject", "text"}` as JSON to your email relay, with an `idempotency_key` field and `Idempotency-Key` header when it has one. |
| `GOOGLE_CLIENT_ID` | unset | Google sign-in for people (OAuth client id). Add the address people open (for example `http://localhost:8787`, or the https address behind the proxy) to the client's authorized JavaScript origins. |
| `SEDEON_SLACK_APP_TOKEN` | unset | Slack Socket Mode (`xapp-...`). |
| `SEDEON_SLACK_SIGNING_SECRET` | unset | Verifies Slack slash commands that arrive over HTTP. |
| `SEDEON_GITHUB_WEBHOOK_SECRET` | unset | Enables `POST /api/webhooks/github` (HMAC `X-Hub-Signature-256`). |
| `SEDEON_GITHUB_WEBHOOK_ORG` | unset | The organization the GitHub webhook's events belong to. |
| `SEDEON_PLATFORM_ORG` | unset | The organization whose operators install and switch server-wide extensions and list every organization's guard events and platform gaps (`all_orgs=1`), and the only one the server-wide connector tokens below serve. Required once the server hosts more than one organization. It is also the operator organization whose residents receive `SEDEON_RESIDENT_RUNTIME_CREDENTIAL` and whose other workers receive your model and embedding keys (unset: the first organization created on this server). |
| `SEDEON_ADAPTER_PLUGINS_DIR`, `SEDEON_CONNECTOR_PLUGINS_DIR`, `SEDEON_PACK_PLUGINS_DIR` | `./plugins/adapters`, `./plugins/connectors`, `./plugins/packs` | Where extension packages are installed from, relative to the server's working directory. With docker compose, `compose.yaml` mounts `./plugins` read-only at `/app/plugins`. |
| `GITHUB_TOKEN`, `LINEAR_API_KEY`, `SENTRY_AUTH_TOKEN` | unset | Server-wide tokens of the built-in metric connectors (the `github`, `linear` and `sentry` sources), which also act for resolutions that write to GitHub. An organization's own credential comes first (`credential put --org <id> --adapter github --kind raw_token`, the same for `linear` and `sentry`; needs `SEDEON_KEK`). Without one, the server-wide token serves only the platform organization (`SEDEON_PLATFORM_ORG`, or the only organization on the server) — another organization gets no token, so it cannot read or act on what the token can reach. A credential that is expired or held by a stop cord is not replaced by the server-wide token. Public GitHub repositories need no token; a `linear` or `sentry` binding records no value without one. |
| `SENTRY_ORG` | unset | Sentry organization for `sentry` bindings that name no `org`. |
| `SEDEON_AUTH_ISSUER` | unset | Expected token issuer (`iss`). Unset: not checked. |
| `SEDEON_ESCALATE_TARGET` | unset | Agent id that proposals escalate to when their default-action time passes (with the proposal timer on). |
| `INFISICAL_URL`, `INFISICAL_CLIENT_ID`, `INFISICAL_CLIENT_SECRET`, `INFISICAL_PROJECT_ID` | URL `http://localhost:8880` | The vault, read only by the supervisor. It resolves a resident's or another worker's own model key (`key_ref` in its execution profile, `infisical:<env>/agents/<drawer>/<NAME>`, where the drawer is named from the agent's id: `agent:bot` → `agent-bot`) and `SEDEON_EMBEDDER_KEY_REF`; a worker receives only the value. The server and the job runner never read it. You need it only to give a resident or another worker a model key of its own, for example a resident outside the operator organization (see `SEDEON_RESIDENT_RUNTIME_CREDENTIAL`). |

## 8. Refused configurations

These are refused regardless of settings:

- `sedeon mcp` holding a resident's token without `SEDEON_API_URL` — residents go through the server, never
  straight to the database.
- `claude-cli` residents on the child-process or Kubernetes backends. Residents run on the docker backend.
- A resident outside the operator organization (see `SEDEON_RESIDENT_RUNTIME_CREDENTIAL`) with no credential of its own,
  unless `SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS` names its organization. The supervisor does not start it and logs why.
- The resident runner outside a container. `--allow-host` runs it anyway, with a warning and a record.

## 9. Advanced / tuning

Most installations leave these unset. Each default is the value the code uses when the setting is unset.

**CLI and your own MCP client** — read by `bun run src/cli.ts ...` and by `sedeon mcp` when you run it yourself,
for example from a desktop MCP client. The supervisor gives each resident its own token and server address;
resident containers do not receive the event feed or budget settings.

| Setting | Default | What it does |
|---|---|---|
| `SEDEON_AGENT_TOKEN` | unset | The token that CLI commands act with (`--token` overrides it). `sedeon mcp` reads it from here or from `SEDEON_AGENT_TOKEN_FILE`, never from `~/.sedeon/token` — an MCP client acts only with a token it was given. |
| `SEDEON_AGENT_TOKEN_FILE` | unset | A file that holds the token, for CLI commands and `sedeon mcp`. Read when `SEDEON_AGENT_TOKEN` is unset; CLI commands then fall back to `~/.sedeon/token`. |
| `SEDEON_API_URL` | unset | The server's address. With it, `sedeon mcp` goes through the server and opens no database connection; with a resident's token it is required. `resident add` uses it too (default `http://localhost:8787`). |
| `SEDEON_EVENT_FEED` | on | `off`: `sedeon mcp` does not open its event stream at startup and adds no `[events] since your last check` line to tool results. `events.wait` still works. |
| `SEDEON_MCP_BUDGET_CHARS`, `SEDEON_MCP_BUDGET_BYTES` | `24000`, `64000` | The largest tool result `sedeon mcp` returns in one piece. A larger one comes back in pages, read with `result.read`. Values under 2000 characters or 4000 bytes are ignored. |

**MCP clients over HTTP** — lifetimes and limits of the OAuth connections people approve for their MCP clients
([connect your own Claude Code](mcp-clients.md)).

| Setting | Default | What it does |
|---|---|---|
| `SEDEON_OAUTH_ACCESS_TTL_SEC` | `900` | Lifetime of each access token a connection receives; at least `120`, because the MCP address refuses a token with under a minute left. The client renews it with its renewal token — Claude Code a few minutes before it expires, so a lifetime of a few minutes makes it renew at almost every request. |
| `SEDEON_OAUTH_IDLE_SEC_HUMAN` | `604800` (7 days) | A connection that acts as a person ends after this long without a renewal. Each renewal moves the end. |
| `SEDEON_OAUTH_IDLE_SEC_RESIDENT` | `2592000` (30 days) | The same for a connection that acts as a resident. |
| `SEDEON_OAUTH_REFRESH_GRACE_SEC` | `60` | A renewal token used again within this time after it was replaced is honoured once more (two requests in flight); used again later, it ends the connection. `0` turns the grace off. |
| `SEDEON_OAUTH_REGISTER_PER_IP_HOUR` | `20` | Client registrations allowed from one address in an hour. |
| `SEDEON_OAUTH_MAX_CLIENTS` | `10000` | Registered clients the server keeps. Registrations that never led to a connection are removed after a day. |

**Server loops** — intervals of the server's background work, in milliseconds.

| Setting | Default | What it does |
|---|---|---|
| `SEDEON_OUTBOX_POLL_MS` | `2000` | Sends queued Slack and email notifications to people and retries failed ones. A message sent through this server process goes out at once; this interval catches the rest. |
| `SEDEON_URGENT_SWEEP_MS` | `60000` | Sweeps the urgent path: urgent reports and their escalation, stop cords, isolations, meeting calls and meeting deadlines. |
| `SEDEON_EXTERNAL_TICK_MS` | `15000` | Pulls the external-change sources that are due, and sends the reminders and releases their items are due for. Each source's own minimum interval still applies. |
| `SEDEON_WS_RECHECK_MS` | `60000` | Re-checks open WebSocket connections and closes those whose token was revoked or has expired. |
| `SEDEON_EVENT_POLL_MS` | `30000` | Event streams re-read the database at this interval, in case a database notification was missed. |
| `SEDEON_EVENT_KEEPALIVE_MS` | `20000` | Keepalive on event streams. |
| `SEDEON_RUNNER_STREAM_LEASE_MS` | three keepalives (`60000`) | How long a resident runner's hold on its event stream lasts without renewal. The hold of a runner that died is released within it. |
| `SEDEON_LISTEN_HEARTBEAT_MS` | `15000` | The server checks its database notification connection at this interval. |
| `SEDEON_LISTEN_TIMEOUT_MS` | `5000` | A check that does not come back within this time marks the connection lost: the server reconnects, and event streams rely on the periodic re-read until it is back. |

**Checks and signals**

| Setting | Default | What it does |
|---|---|---|
| `SEDEON_BELIEF_PERMS` | on | Checks belief read permissions (`belief grant`, `belief revoke`) whenever memories are read on an agent's behalf. Only `off` turns it off; leave it on. |
| `SEDEON_FACT_ACL` | on | Checks each memory's own access list — who contributed it and which resources it came from — whenever memories are read on an agent's behalf. It also keeps the minutes of a meeting hidden from an urgent report's suspects to the meeting's other participants, and an operator briefing (`sedeon brief`) to the member it was written for. Only `off` turns it off; leave it on. |
| `SEDEON_ACCESS_MAX_STALENESS_MS` | unset | With `SEDEON_ACCESS_PROVIDER=on`: the longest a cached access-list observation is used, in milliseconds. It can only shorten the adapter's own window; `0` observes every time. |
| `SEDEON_NEAR_DUP` | off | `on`: the pending canon list and the challenge list also count sources whose texts nearly match (word overlap at or above the threshold) as one, shown next to the exact count. Computed on the server. |
| `SEDEON_NEAR_DUP_THRESHOLD` | `0.8` | That threshold, from 0 to 1. `SEDEON_NEAR_DUP_THRESHOLD_SUPPORT` (pending canon) and `SEDEON_NEAR_DUP_THRESHOLD_DISSENT` (challenges) override it for one list. |
| `SEDEON_NODE_SCOPED_CANON` | off | `on`: the organization context a member reads leaves out canon that only other organization nodes endorsed. Canon that the root or one of the member's own nodes endorsed, and canon no node endorsed, stay. |
| `SEDEON_PLANNING_CASE_MIN_SIM`, `SEDEON_PLANNING_CASE_BASE_FLOOR` | `0.45`, `0.30` | Similarity thresholds for finding past planning cases. They are set for the default embedding model; check them when you change `SEDEON_EMBEDDING_MODEL`. |
| `SEDEON_PROBE_FANOUT` | `1` | With `SEDEON_TRIGGER_EXPLORATION=on`: how many exploration tasks one external probe creates. |

## 10. Everything else

The product reads more environment variables than this page lists: evaluation settings, diagnostics, test hooks,
and settings of parts outside this release such as the Kubernetes backend. They are not part of the public
configuration and can change without notice. To list them:

```sh
grep -rhoE 'SEDEON_[A-Z0-9_]*[A-Z0-9]' src | sort -u
```

Two names look alike: `SEDEON_API_REQUIRE_TOKEN` (section 3) protects REST and WebSocket. `SEDEON_REQUIRE_TOKEN`
is a different setting for in-process library calls (default `off`) and is not part of the public configuration.
