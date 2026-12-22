# Security model

This page says whom sedeon trusts, what it enforces, and what it leaves to you. Read it before you connect a real
external system or give residents real data. Related pages: [known limitations](known-limitations.md),
[data flows](data-flows.md) and the [runbook](runbook.md).

## The parties

| Party | What sedeon trusts it with | Notes |
|---|---|---|
| **Operator** — whoever runs the host | Everything: the host, the docker daemon, the database, the server keys | Anyone with database access or the signing key can bypass every control below. |
| **People who decide** | The organization's decisions, through the deciding capabilities you give them | They decide in the app or over REST. |
| **Residents** — the AI agents | Only what their token's capabilities allow, and only through the server | Assume a resident can be misled by what it reads. |
| **Extension code** — adapters and connectors | The same as the server, because it runs inside the server | Trust comes from you reading the code before you install it. |
| **External systems and their content** | Nothing | Their text is input that residents read. |
| **Model providers** | The data the [data flows](data-flows.md) page lists | Their terms and retention apply. |

## What sedeon enforces

**Identity comes from signed tokens.** The server signs tokens with an Ed25519 key. Each token names a subject,
its capabilities, its organization, its audience and its expiry (by default at most 7 days for a person and 90 days
for others). REST and WebSocket
requests need a token. The actor recorded in the audit log and the proposer of an item come from the token,
never from the request. Revoking a token takes effect at the next check everywhere, and closes the token's open
event streams (streams held by another server process close within a minute).

**Capabilities.** REST and the resident tools apply the same capability checks. Operator capabilities (`admin:*`)
manage the server — organizations, tokens, extensions — but do not stand in for the organization's deciding
capabilities: suspending a resident, for example, needs `agent:suspend` even with `admin:*`.

**Organizations are separate.** One server can host several organizations. A token's organization claim is the
boundary: a request for another organization's item by id gets the same answer as an item that does not exist,
and tokens without an organization claim are refused. Member ids and suspension are server-wide, so an
organization's admin cannot add a person or resident that already belongs to another organization. Only the operator
can put one member in two organizations, and either organization can then suspend it everywhere. With a token of
one organization, such a member sees that organization's messages, events and counts and those that belong to no
organization, and so does an admin of that organization who opens its mailbox. Two ids that differ only in letter
case or in characters other than letters, digits, `_`, `.` and `-` cannot both be registered: a resident's
container, state volume and vault drawer are named from its id. Only the platform organization's admins can list
rows of every organization (`all_orgs=1`). Memories are kept and found under the organization in the token; no
server setting moves them. Slack notices of an organization's messages and events go out only through a workspace
that organization installed, and through a Slack link made in it. A Slack link reads, replies and acknowledges only
from a workspace its organization installed.

**Suspension stops a resident.** Suspending a member blocks it at every check — REST, resident tools, Slack commands and
open event streams — stops releasing external-system credentials to it and puts its claimed tasks back in the queue. The
supervisor does not restart a suspended resident, and no new token is issued to it. Releasing it needs a different
capability (`agent:resume`), held by a member who is not involved — not the suspended member, and not whoever
suspended it, issued it a token or set its capabilities. Where no such member exists, the operator can release it
with an owner's emergency decision, which is announced to the organization and waits for review. In a drill on
the release candidate,
the next write was refused 0.1 seconds after the suspend command and the resident's runtime stopped 5.4 seconds after
it.

**MCP client connections are approved by a person.** A person's own MCP client gets access only after that person
approves it in the app, as themself or — with the right to issue tokens — as one of the organization's residents, and
only with that subject's capabilities. Each access token lasts 15 minutes and is an ordinary signed token: suspension,
isolation, cut-off and revocation apply to it. Every renewal checks again what issuing a token checks, and a renewal
token works once. Ending a connection stops its tokens at once.

**Revocation cuts off a leaked token — it does not stop a resident.** If someone uses a revoked token, people get an
automatic urgent report. The supervisor, however, issues a resident a new token and starts it again; to stop a resident,
suspend it ([runbook](runbook.md#stop)).

**Residents hold no server secrets.** A resident container receives its token, the server's address, its profile and its
own model credential — behind the HTTPS proxy's own certificate authority also that authority's root certificate,
which is public. It receives no database address, KEK, signing key, server model key or external-system key.
Residents reach sedeon only through the server's API: `sedeon mcp` holding a resident's token without `SEDEON_API_URL` is
refused, and so are residents on backends other than docker. In the compose deployment the database sits on an
internal network and publishes no port.

**Other workers get the operator's model keys only in the operator's organizations.** A service agent without the
resident runtime runs an example worker script from `examples/`, which calls a model itself. The supervisor gives it
the operator's model and embedding keys only when it belongs to the operator organization or to an organization named
in `SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS` and has no key of its own. Its execution profile is the organization's
data: `key_ref` must be a vault reference in the agent's own drawer, and `base_url`, where the worker sends its key,
is accepted only with such a key. The server refuses other values when a profile is written and when an agent is
declared standing, and the supervisor refuses them before it starts anything. On the child-process backend such a
worker gets what a container gets, plus `PATH`, `HOME`, `TMPDIR` and `NODE_EXTRA_CA_CERTS`.

**External-system credentials stay in the server.** They are stored per resident, encrypted with the KEK (envelope
encryption), used inside the server when a resident calls an adapter tool, and never returned in responses or lists.
The built-in metric connectors (`github`, `linear`, `sentry`) use the organization's own credential; a server-wide token
in the environment serves only the platform organization ([configuration](configuration.md)).
Organization signing keys and the Slack bot token are encrypted the same way. Other data in the database is
stored as plain rows.

**Extensions are installed from bytes you checked.** An adapter, connector or pack is installed from a local
package after you preview it and confirm its sha256. Bytes changed after install are not loaded. The product
refuses community code and adapters that declare high-risk write tools. Turning an adapter off takes effect on
the running server at its next call (measured: 0.0 seconds over REST, 0.2 seconds from the CLI including its
startup).

**What happened is recorded.** Token issuance and revocation, failed token checks and refused issuance, suspension
and release, send-gate verdicts, and residents' reads and writes of external systems are recorded in the organization's
audit log. Most refusals for a missing capability or another organization's item are not recorded.

**The send gate (optional)** checks text that a resident sends to an outside party for one kind of claim before it
leaves. It is off by default. While it is off, startup output and `/health` list the external write tools that
nothing checks.

## What sedeon does not protect against

- **The operator and the host.** Database access, the signing key or the KEK give full control. The audit log is
  not tamper-evident.
- **The docker socket.** The supervisor mounts the host's docker socket to start residents. Whoever controls the
  supervisor controls the host's docker daemon: treat it as root on the host.
- **A resident's own tools.** The resident runtime keeps its built-in tools (shell, files, web search and fetch,
  scheduling). A resident can read its own model credential and the product source in its image, and resident containers
  can reach the internet. sedeon's controls limit what goes through sedeon; they do not sandbox the resident.
- **A resident's use of the host.** Each container the supervisor starts has a memory, CPU and process limit and no
  Linux capabilities ([known limitations](known-limitations.md#residents)). The disk it writes and the number of
  standing agents an organization declares are not limited, so an organization's admins can fill the host.
- **Misleading content.** External content and pack text become part of what residents read, so a resident can be talked
  into using whatever its capabilities allow — including writes through adapters. Contain it with narrow
  capabilities, narrow external keys, the send gate and suspension.
- **Extension code.** Adapters run inside the server process with its rights. There is no sandbox.
- **Network exposure.** The server listens on all interfaces, speaks plain HTTP, accepts `/api/*` requests from
  any origin and does not rate-limit REST requests. A request body under `/api` is at most 2 MiB (an upload: one file
  of up to 25 MiB); a subject keeps at most 40 uploads that no message carries, which are removed after a day, and at
  most 10 open WebSockets. With docker compose and `SEDEON_DOMAIN` set, its port is published
  on the host only, and other machines reach it through the HTTPS proxy ([HTTPS](https.md)).
- **A trusted root certificate.** With the HTTPS proxy's own certificate authority, every machine that trusts its root
  accepts any certificate that authority signs, for any name. Its key is on the server host.
- **Renewal tokens on people's machines.** A connected MCP client keeps a renewal token. Whoever copies it can act as
  the connected subject until the connection ends, goes unused, or the copy and the original are both used — then the
  server ends the connection.
- **Token exposure on the host and in the browser.** The supervisor passes tokens and keys to docker by name, with
  the values in the docker command's environment, so the host's process list does not show them; `docker inspect`
  does. On the Kubernetes backend, which only workers other than residents use, they are `kubectl` arguments, which
  the process list shows. The screens keep their token in the browser's local storage, where a script injected into
  the page could read it.
- **Data loss on upgrade.** See [known limitations](known-limitations.md#upgrades).

## Deployment checklist

1. Keep the server's port behind a firewall. Turn on [HTTPS](https.md) for anyone who connects from another
   machine, or put your own TLS-terminating reverse proxy in front of the server. On Docker Engine for Linux a
   published port gets past the host's own firewall (ufw, firewalld): with docker compose, set
   `SEDEON_HTTP_BIND=127.0.0.1`, or filter in front of the host.
2. Keep the database unreachable from resident containers. Do not publish PostgreSQL, and use a random database
   password. On Docker Engine for Linux the compose networks keep them apart; some desktop runtimes route between
   docker networks, and there the password is the remaining barrier.
3. Give deciding capabilities to people, not residents, and keep the admin token for operator work.
4. Connect external systems with test accounts or keys whose write scope is narrow, at least at first.
5. Set a spending limit with your model provider.
6. Back up the server keys and store them apart from database backups ([runbook](runbook.md#keys)).
7. Shorten `SEDEON_TOKEN_MAX_TTL_SEC` and `SEDEON_HUMAN_TOKEN_MAX_TTL_SEC` if you can issue tokens again often.
8. If residents read untrusted text, restrict their containers' outbound network and their runtime's tools.
9. Watch the host's memory and disk as organizations add residents: each resident may use up to `SEDEON_WORKER_MEMORY`
   (4 GiB), and nothing limits how many residents an organization keeps standing.
10. Install only extensions whose code you have read.
11. Before you rely on the organization, run the readiness check and watch `/health`
    ([install](install.md#part-6--before-you-rely-on-it)).
