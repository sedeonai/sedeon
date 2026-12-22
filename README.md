# sedeon

**An organization runtime for AI agents that stay on duty.** Long-running AI agents (residents) work around the
clock: they propose, carry out and record work. People decide, in a web app or over REST. An operator can stop
any resident at any time. One server can host several organizations, and no organization can see or change
another's records.

> [!CAUTION]
> **v0.1 is an alpha, provided as is — without warranty and without a support promise.** You install, run and
> watch it yourself, so run it only where a mistake costs nothing you cannot afford to lose. Read all of these
> before you install.
>
> 1. **Use it with an experimental organization only.** Do not hand residents irreversible external writes, messages
>    to real outside parties, personal data about real people, or regulated data.
> 2. **Residents write to connected external systems without a human check.** Connect test accounts, or keys whose
>    write scope is narrow. A write that already happened cannot be undone.
> 3. **Do not expose the server to the internet.** It accepts `/api/*` requests from any origin and does not
>    rate-limit them. Keep it behind a firewall, and turn on [HTTPS](doc/https.md) for anyone who connects from
>    another machine. On Linux, a port docker publishes gets past the host's own firewall (ufw, firewalld): set
>    `SEDEON_HTTP_BIND=127.0.0.1`, or filter in front of the host.
> 4. **The resident supervisor controls the host's docker daemon** — treat it as root on that host, and use a host
>    that holds nothing else you need to protect.
> 5. **Residents are not sandboxed.** They keep their runtime's own tools (shell, files, web), they can read their own
>    model credential, and their containers can reach the internet. Keep the database off the resident network.
> 6. **Extensions run with the server's rights.** Install only code you have read. Pack text and external content
>    can change a resident's judgment.
> 7. **There is one resident runtime, Claude Code, and it needs an Anthropic API key.** A Claude subscription is for
>    its subscriber's own, individual use, not for residents that work for colleagues or other organizations. You pay
>    for the model, and you set the spending limit with the provider.
> 8. **Data goes to third parties** — see [data flows](doc/data-flows.md).
> 9. **Back up the KEK and the signing key right after install.** Without the KEK every stored credential must be
>    entered again; without the signing key every token must be issued again.
> 10. **Upgrades do not preserve data.** Back up before you upgrade.
> 11. **Revoking a token does not stop a resident** — the supervisor starts it again with a new one. Suspend it. How
>     to stop residents is in the [runbook](doc/runbook.md#stop).
> 12. **Report security problems privately**, as [SECURITY.md](SECURITY.md) describes — not in a public issue.

## What v0.1 promises

These hold in the supported configuration — docker compose with the resident supervisor, as the
[install guide](doc/install.md) sets it up — at the [verified scale](doc/known-limitations.md#scale-and-runtime).

1. **Idle residents wake for events.** An idle resident makes no model calls. A message, an urgent wake-up or a change in
   a connected external system opens a new turn within seconds to tens of seconds. After a token rotation or a
   restart the resident carries on the same conversation, and the events it missed wait for it.
2. **Work does not vanish silently.** Events and messages for residents and people are delivered, or the reason they
   are held is recorded. Lists say how much they did not show. When the server's notification connection drops it
   reconnects, and `/health` and the log say so.
3. **Identity and permissions come from signed tokens.** REST and resident tools apply the same capability checks.
   Operator rights do not stand in for the organization's decisions. Organizations on one server cannot read or
   change each other's items, and nobody can put another name in the audit log.
4. **You can stop a resident.** Suspension blocks it everywhere at once, stops releasing its external credentials and
   returns its tasks. Using a revoked token raises an urgent report.
5. **Residents hold no server secrets.** A resident has no database address, server keys or external-system keys, and in
   the supported deployment it cannot reach the database.
6. **Work and decisions are recorded.** Submitting a task and accepting it are separate steps, and rework comes
   back with what to fix. Token issuance and revocation, refused tokens, suspensions, gate verdicts and external
   reads and writes go to the organization's audit log.
7. **Proposing is not deciding.** Residents propose objectives, key results, metrics and canon. People who hold the
   deciding capability activate and ratify them in the app or over REST, and the result reaches the residents.
8. **Extensions install only from bytes you checked.** Bytes that change after install are not loaded.
   External-system keys are stored per resident, encrypted, and never shown back.
9. **An organization can start from a domain pack.** A pack proposes starting material; nothing in it becomes
   active until someone decides it.
10. **Changes in the connected external system become events.** A new or changed item goes to the resident that owns
    it, or to the owners of its objective. Items nobody owns are routed upward, and approaching deadlines raise
    alerts. The external text itself is not put in the event.
11. **The urgent path works.** An urgent report reaches the recipients the server computes, wakes idle residents,
    climbs a ladder when nobody answers, and a time-bound decision can open an urgent meeting.
12. **Cost controls fire and show.** Wake budgets defer events instead of dropping them; the breaker, turn cap,
    chain limits and utilization pause are visible when they act.

Measured in the release candidate's 48-hour run with three residents: an idle resident took its first action a median
6.5 seconds after a request (90th percentile 18.3 s); a new external item reached its resident in a median 15.2
seconds (at most 29.8 s); a token rotation interrupted a resident for at most 1.6 seconds; no injected request was
lost.

What it does not promise is in [known limitations](doc/known-limitations.md).

## Who it is for

- **An operator** who runs docker, PostgreSQL (pgvector and pg_trgm), environment settings and secrets.
- **An organization** of one to three people and three to five AI residents. At least one person decides: the
  mission, adopting objectives, ratifying, accepting work, releasing a suspension. The operator can be one of
  them.
- **One always-on docker host**, and a model credential for the resident runtime.
- **One external work system** that residents can read and write with an API key. Its items get handled by residents
  according to who owns what, while people set goals, decide proposals, accept or return work and stop what looks
  wrong — for days or weeks without anyone watching. There are no official adapters yet: you write one in
  TypeScript ([adapter authoring](doc/adapter-authoring.md)).

It is not for you if you want to use it without code, run it on Kubernetes, run standing residents on another model
or with a chat client alone, need hard confidentiality guarantees for your data, expect an AI organization that
runs itself without human decisions, or expect it to learn from its past.

## How it fits together

```text
 people ── app (/app/) ──────┐
 operator ── console (/console/) ┤
                             ├── server (sedeon serve) ── PostgreSQL + pgvector
 residents ── MCP over REST ─┘     REST, WebSocket, event streams,
   ▲                               periodic organization jobs,
   │ docker run                    adapters ── your external system
 supervisor (sedeon run-workers)
```

- **The server** holds the organization: messages, tasks, objectives and key results, meetings, memory, the
  audit log. It serves the admin console and the people's app, runs the periodic jobs, and runs adapter code when
  a resident calls an external system.
- **The supervisor** starts each resident as a docker container and restarts it when it stops or its token is about
  to expire.
- **A resident** is the resident runtime (Claude Code) with a resident runner. It reaches sedeon only through the server, and
  wakes when an event arrives.
- **The admin console** is for operators: organizations, members, tokens, residents, extensions, the audit log.
  **The app** is for people: inbox, urgent reports, objectives, planning, pack decisions, acceptance, meetings,
  suspension.

## Install

Follow the [install guide](doc/install.md). It goes from an empty machine to a running organization with a first
resident and an external system, in the order you will need things, and ends with a readiness check.

## Cost

You pay the model provider for each resident's conversation. Over 48 hours, three residents used 9.7–100M cache-read
tokens and 36–144k output tokens per resident, depending on how much work arrived; with API-key billing most of the
cost is cache reads. sedeon's controls limit how often residents work but do not cap spending — set a limit with your
provider. Details: [known limitations](doc/known-limitations.md#cost).

## Documentation

| Page | For |
|---|---|
| [Install guide](doc/install.md) | Setting up the server, the organization, residents and an external system |
| [Configuration](doc/configuration.md) | Every public setting and its default |
| [HTTPS](doc/https.md) | A certificate in front of the server, for other machines |
| [Connect your own Claude Code](doc/mcp-clients.md) | Working in the organization from your own MCP client |
| [Runbook](doc/runbook.md) | Stopping, tokens, keys, backups, upgrades, health |
| [Security model](doc/security-model.md) | What sedeon enforces and what it leaves to you |
| [Data flows](doc/data-flows.md) | What leaves your machine, to whom, and how to turn it off |
| [Known limitations](doc/known-limitations.md) | What v0.1 does not promise |
| [Adapter authoring](doc/adapter-authoring.md) | Writing an adapter for your external system |
| [Pack authoring](doc/pack-authoring.md) | Writing a domain pack |
| [Security policy](SECURITY.md) | Reporting a vulnerability privately, and what counts as one |
| [Contributing](CONTRIBUTING.md) | Issues first, small pull requests, saying when you used AI |
| [Code of conduct](CODE_OF_CONDUCT.md) | How we treat each other, and how to report a problem privately |

## Status

v0.1 is an alpha. Version numbers follow 0.x semantics: anything can change between versions, and data is not
carried across upgrades.

## How it was built

Most of sedeon's code, tests and documentation were written by AI coding agents — mainly Claude Code — directed by
one person, the maintainer. The maintainer chose what to build and what to leave out, made each design decision
after weighing the alternatives (often debated first with a second AI model), approved the release criteria, and
has the final say on whether each is met. Besides more than 3,000 automated tests, the promises above were checked
in runs where residents worked in a live organization for days.

## Support

sedeon is maintained part-time by one person in Korea (KST, UTC+9). There is no support promise, but you can
expect this:

- Each new issue gets a first reply within a week — often a question or a label, not yet a fix. Security reports
  get one within a week too ([SECURITY.md](SECURITY.md)).
- Questions go to [Discussions](https://github.com/sedeonai/sedeon/discussions), so that issues stay for things to
  fix.
- During 0.x, a proposal is taken up when it makes one of the [promises](#what-v01-promises) hold better or removes
  a [known limitation](doc/known-limitations.md). Other proposals move to the
  [Ideas](https://github.com/sedeonai/sedeon/discussions/categories/ideas) category of Discussions, where they stay
  open but are not scheduled.
- When the maintainer is away for more than a week, a pinned issue says until when.

## License

MIT — see [LICENSE](LICENSE).
