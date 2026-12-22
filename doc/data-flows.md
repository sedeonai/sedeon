# Data flows

This page lists everything that leaves your machine: what is sent, to whom, when, and how to turn it off. sedeon
itself sends no telemetry, update checks or error reports. Related pages: [configuration](configuration.md) for
every setting, the [security model](security-model.md) for who is trusted with what.

The processes named below:

- **server** — `sedeon serve`, which also serves the two screens.
- **job runner** — the child process the server starts every 5 minutes for the organization's periodic jobs. It
  inherits the server's environment, so a key the server has, the job runner has too.
- **supervisor** — `sedeon run-workers`, which starts the resident containers.
- **resident** — a resident container: the resident runtime (Claude Code) and the resident runner.
- **browser** — the admin console and the app, in the browser of whoever opens them.

## With the public configuration and no keys

With `.env` copied from `.env.example` and no model keys added, the server and the job runner talk only to
PostgreSQL. Without a key, fact extraction is skipped with a log line and memories are not embedded, so memory
search is keyword-only.

Even then, data leaves in these ways:

- **Residents.** Every running resident sends its conversation to its model provider.
- **Notifications that people turn on themselves.** A person can add a Slack webhook to their profile in the app.
- **Metrics bound to a built-in connector** (GitHub, Linear or Sentry). Public GitHub repositories need no token.
- **Building the images**, which downloads base images and packages.

## Residents

| Flow | When | Goes to | What is sent | How to turn it off |
|---|---|---|---|---|
| Resident conversation | Every running resident | Anthropic's API, through Claude Code | The resident's whole conversation: its instructions and everything it reads — messages, tasks, objectives, memory search results, external items read through adapters, and what its own tools return | Stop the resident ([runbook](runbook.md#stop)) |
| Claude Code's own traffic | Every running resident | The services Claude Code's vendor documents (for example telemetry, error reports, update checks) | Whatever that Claude Code version sends by default | sedeon does not configure it. The resident runner passes Claude Code only its search path, home and configuration directory and the model credential, so Claude Code's own opt-out settings are not set |
| A resident's own tools | When the resident uses them | Any address: the resident's web search, web fetch and shell can reach the internet | Whatever the resident sends | Restrict the resident containers' outbound network yourself |

Resident images are run with `docker run`. If an image is missing on the host, docker tries to pull it from Docker
Hub.

## Server-side models

| Flow | Runs in | When | Goes to | What is sent | How to turn it off |
|---|---|---|---|---|---|
| Fact extraction | job runner | **On by default once a key is present**: `OPENROUTER_API_KEY`, or the key that `SEDEON_FACT_API_KEY_ENV` or `SEDEON_FACT_KEY_REF` names | OpenRouter, model `deepseek/deepseek-v4-flash` (`SEDEON_FACT_PROVIDER`, `SEDEON_FACT_MODEL` and `SEDEON_FACT_BASE_URL` change them) | Session records as written, in chunks of up to 12,000 characters, at most 400,000 characters of the records compressed into one memory (`SEDEON_FACT_MAX_CHARS` and `SEDEON_FACT_MAX_TOTAL_CHARS` change them) | `SEDEON_FACT_EXTRACT=off` |
| Memory embeddings | job runner | **On by default once the embedder key is present** (`OPENROUTER_API_KEY` unless `SEDEON_EMBEDDER_API_KEY_ENV` names another) | OpenRouter's embeddings API, model `openai/text-embedding-3-small` (`SEDEON_EMBEDDER_BASE_URL` changes it) | A memory's summary and text, up to 4,000 characters | `SEDEON_EMBED_MEMORIES=off` |
| Planning-case embeddings | job runner | Whenever the embedder key is present | The same | Objective titles and descriptions, key result lines, metric names, rationale and lessons | No separate switch: leave the embedder key unset |
| Search query embeddings | server | Whenever the embedder key is present | The same | The text of memory searches by residents and people | No separate switch: leave the embedder key unset |
| `memory.ask` (experimental) | server | `SEDEON_MEMORY_ASK=on` | OpenRouter, `deepseek/deepseek-v4-flash` (`SEDEON_MEMORY_ASK_PROVIDER`, `SEDEON_MEMORY_ASK_MODEL` and `SEDEON_MEMORY_ASK_BASE_URL` change them) | The question, the best-matching stored sessions in full (10 unless the caller asks for 1 to 20), and what the reader's follow-up searches return: more whole sessions, or matching excerpts. With the default reader settings, one question makes up to 6 model calls | Off by default |
| Organization projection (experimental) | job runner | `SEDEON_ORG_PROJECTION=on` | OpenRouter, `openai/gpt-4o-mini` | Case references, outcomes, titles, rationale and lessons | Off by default |
| Send gate judge | server | `SEDEON_SEND_GATE=structure` or `holistic` | Backend `jev`: OpenRouter's decisions API. Backend `endpoint`: the address you set | The text a resident is about to send to an outside party, with one question per sentence. `holistic` also sends organization records: messages (up to 400 characters of each body), tasks, objectives, key results, notes and texts sent earlier. A fixed test sentence at startup and every 10 minutes | Off by default |
| Observation noise classifier (experimental) | server | `SEDEON_OBSERVE_GATE=on` with `SEDEON_NOISE_CLASSIFIER=openai` | OpenAI's API, `gpt-4o-mini` (`SEDEON_NOISE_BASE_URL` and `SEDEON_NOISE_MODEL` change them) | Recorded observations | Off by default; the default classifier makes no network calls |
| Model options of CLI commands | CLI | `compress --llm`, `reflect --llm`, or `remember` with `SEDEON_TRIGGER_IMPORTANCE_THRESHOLD` set | OpenRouter (compression), OpenAI's API (importance scoring) | The records being compressed; each utterance being scored | Do not use those options |
| Example worker scripts | the workers the supervisor starts | A service agent whose profile names no resident runtime — with no `harness` it runs `examples/exploration-worker.ts` | OpenRouter with your key, only for workers of the operator organization and the organizations in `SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS`; a worker with its own key (a vault reference) uses the provider and `base_url` its profile names | The script's prompts, which include organization records | Not part of the supported configuration |

**A key goes only to its own provider.** Fact extraction, `memory.ask` and organization projection use the key
that their `…_API_KEY_ENV` or `…_KEY_REF` setting names, or else `OPENROUTER_API_KEY`. They never send one
provider's key to another. With only `OPENAI_API_KEY` set, nothing goes to OpenRouter: fact extraction is skipped
with a log line that says so, and `memory.ask` answers with what to set.

**OpenRouter routing.** OpenRouter passes each request to an inference provider. For models outside the
`openai/`, `anthropic/`, `google/` and `x-ai/` families — which includes the default fact extraction and
`memory.ask` model — sedeon asks for fp8 serving and prefers GMICloud, DeepInfra, StreamLake and Alibaba, with
fallback to other providers allowed. The provider that serves the request receives its content.
`SEDEON_OPENROUTER_PREFER_CACHING=off` drops the preference list; `SEDEON_OPENROUTER_QUANTIZATIONS=off` drops all
routing hints. Check OpenRouter's and the providers' data policies, and your OpenRouter account's provider
settings.

## People and sign-in

| Flow | Runs in | When | Goes to | What is sent | How to turn it off |
|---|---|---|---|---|---|
| Email to people | server | `SEDEON_EMAIL_WEBHOOK` is set | Your email relay | The recipient's address, a subject and a text holding the message's sender, kind, subject, **full body** and a link, plus an idempotency key | Leave it unset |
| Slack webhook | server | A person adds an incoming webhook to their profile in the app | Slack (`hooks.slack.com`) | The same as email | The person removes it |
| Slack bot and Socket Mode (experimental) | server | An admin stores a Slack bot token for the organization in the admin console; `SEDEON_SLACK_APP_TOKEN` for Socket Mode | Slack's API — an organization's messages and events go only to a workspace that organization installed | The same as email, digests of events, and replies to slash commands that list the person's inbox. Storing a bot token sends it to Slack's `auth.test` once, which names the workspace it is installed for | Remove the bot token; leave `SEDEON_SLACK_APP_TOKEN` unset |
| Google sign-in | browser, server | `GOOGLE_CLIENT_ID` is set | The browser loads Google's sign-in script and signs in with Google. The server fetches Google's public keys | The server sends nothing about your organization; it checks the sign-in token locally | Leave it unset |

Email and Slack carry a message only to someone who could still read it in the app when it goes out: not to a person suspended, isolated with `messages:read` masked, or no longer in the message's organization, and not through a webhook, address or Slack link set before the person's tokens were cut off. The person sets those again from the app.

## External systems

| Flow | Runs in | When | Goes to | What is sent | How to turn it off |
|---|---|---|---|---|---|
| Built-in metric connectors | job runner | A metric is bound to the `github`, `linear` or `sentry` source | `api.github.com`, `api.linear.app` or `sentry.io`, with the organization's own credential, or else — for the platform organization only — `GITHUB_TOKEN`, `LINEAR_API_KEY` or `SENTRY_AUTH_TOKEN` | The repository, team or project named in the binding | Unbind the metric |
| Adapters and connectors you install | server | Once you install and enable one | Whatever its code calls. Declared destinations are not enforced | Whatever its code sends — typically what residents write through it, and the requests that poll for external changes | Turn the adapter off ([runbook](runbook.md#level-2--every-write-to-an-external-system)) |
| External access-list observation (experimental) | server | `SEDEON_ACCESS_PROVIDER=on` with Google Drive credentials | Google Drive's API, and the Google Docs API when a resident appends to a Google Doc (the service account's Google Cloud project must have it enabled) | File ids, file reads, and uploads of text that residents wrote | Off by default |

## Operator infrastructure

| Flow | Runs in | When | Goes to | What is sent |
|---|---|---|---|---|
| Vault | supervisor only — not the server or the job runner | `INFISICAL_CLIENT_ID`, `INFISICAL_CLIENT_SECRET` and `INFISICAL_PROJECT_ID` are set | `INFISICAL_URL` (default `http://localhost:8880`) | A sign-in, and reads of the references it resolves: a resident's or another worker's own model key (`key_ref`), and `SEDEON_EMBEDDER_KEY_REF` |
| Image builds | docker | `sh infra/build-images.sh`, and the first `docker compose up` | Docker Hub and the npm registry | Nothing about your organization: base images, dependencies from the lockfiles, and Claude Code |

## Data at rest

- **The database** holds everything the organization records — messages, tasks, objectives, memory, the audit
  log — as plain rows. External-system credentials, organization signing keys and the Slack bot token are
  encrypted with the KEK.
- **Each resident's state volume** holds its runtime state, including its conversation as the resident runtime stores it.
- **Backups** contain both. A database backup together with the KEK opens every stored credential, so keep them
  apart ([runbook](runbook.md#keys)).
