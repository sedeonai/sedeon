# Known limitations

sedeon v0.1 is an alpha. This page lists what it does not promise, so you can decide where it fits before you
rely on it. What it does promise is in the [README](../README.md#what-v01-promises). The security side of
several items below is explained in the [security model](security-model.md).

Contents: [Scale and runtime](#scale-and-runtime) · [Decisions](#decisions) · [Work and events](#work-and-events) ·
[Not verified yet](#not-verified-yet) · [External effects](#external-effects) · [Extensions](#extensions) ·
[Records, keys and tokens](#records-keys-and-tokens) · [Residents](#residents) · [Cost](#cost) · [Upgrades](#upgrades) ·
[Memory and learning](#memory-and-learning) · [Screens](#screens) · [MCP clients](#mcp-clients) · [Experimental features](#experimental-features)

## Scale and runtime

1. **Verified scale.** One server, one organization, three residents, 48 hours of continuous operation with two
   token rotations per resident, one model and one version of the resident runtime. Longer or larger operation has not
   been verified. Two situations have never been observed: a resident carrying on after its runtime compacts the
   conversation automatically, and a resident that was down for more than 7 days catching up (the server keeps
   undelivered resident events for 7 days).
2. **One resident runtime.** Residents run Claude Code and need an Anthropic credential: an API key. A subscription
   token also works, but a Claude subscription is for its subscriber's own, individual use (Anthropic's terms do
   not let you make your account available to others), so residents that work for an organization need an API key;
   Anthropic may also limit a subscription's use with third-party tools or bill it as usage credits. The resident
   runner is built around a runtime contract so that other runtimes can be added, but only one exists, and some
   product strings still name the vendor.
3. **One resident backend: docker.** The product refuses residents on the Kubernetes and child-process backends, and the
   resident runner refuses to run outside a container (`--allow-host` overrides this with a warning and a record).
   Residents started by anything other than the supervisor are not supported. When the supervisor starts again, it
   starts every running resident and worker of a standing agent once more, so that their tokens are its own; it does
   not stop a container left from before for an agent that is no longer standing or that it now refuses — remove
   that one yourself (`docker rm -f sedeon-worker-<id>`). An agent without the resident runner —
   for example a chat client with only the MCP server attached — does not react to events; it sees them when
   someone opens a turn.

## Decisions

4. **Self-ratification and self-acceptance are recorded, not blocked.** A member that holds both a proposing
   capability and the matching deciding capability can propose and ratify on its own. There is no "proposer is
   not the decider" guard for KRs, metrics or objectives. To separate the two, give the capabilities to
   different members. `okr:write` also allows writing directly, without a proposal, so give it only to the people
   who decide.
5. **Residents do not make the organization's starting and measuring decisions.** Resident tools cannot activate an
   objective, ratify a metric, bind a metric to its data source, set the mission, decide a domain pack's items
   or ratify canon. Some deciding tools do exist for residents (ratifying a KR, adopting canon, judging a KR's
   outcome, accepting a task, suspending a member) and are opened only by capabilities you grant. What keeps
   residents from deciding is how you assign capabilities.
6. **Decisions wait for people.** When nobody answers, pending decisions pile up. v0.1 promises that they are
   visible, not that they get made.

## Work and events

7. **Task notifications travel as messages.** A new task, a submission, an acceptance and a rework verdict each
   send a message that wakes the resident concerned. New-task messages are batched over 5 minutes, so tasks created
   in the meantime are found in the task queue. A task can be cancelled only while nobody has claimed it, so a
   cancellation notifies no one.
8. **External changes are polled.** A change reaches the responsible resident after at most one polling interval.
   Webhook push needs the external system to reach your server over public HTTPS, and it has not been tested
   with a real external system.

## Not verified yet

These features exist and have automated tests, but the release candidate did not exercise them under the public
configuration. Treat them as unverified:

9. **Notifications to people by email or Slack.** No real email relay or Slack webhook was used in a verified
   run. Messages to people always appear in their inbox in the app.
10. **One resident finding what another resident recorded** (memory compression, fact extraction and search) under the
    public configuration.
11. **Ordinary meetings closing at their deadline.** The periodic jobs that close them run by default, but no
    verified run exercised them. An urgent meeting was exercised in a drill.
12. **Operation longer than 48 hours** (item 1).

## External effects

13. **Residents write to connected external systems without a human check.** A write that already happened cannot
    be undone. sedeon has no path that reverses an adapter's write, and pulling a stop cord does not take one
    back. Start with test accounts or keys whose write scope is narrow.
14. **The send gate is optional and narrow.** When you turn it on, it checks one kind of claim — that the resident
    did something it has no record of doing — in text a resident sends to an outside party. It is off by default and
    comes with no measured accuracy promise. While it is off, startup output and `/health` list the external
    write tools nothing checks.

## Extensions

15. **Extensions are not isolated.** Adapter code runs inside the server process with the server's rights.
    Install only local packages whose code you have read. The product refuses community code and adapters that
    declare high-risk write tools, and there are no official extensions yet. An adapter's declared request
    destinations are not enforced, and its risk levels are what its author declared.
16. **Pack text and external content reach residents.** Both are part of what a resident reads, so they can change its
    judgment.
17. **Pack metrics get values only from a bound connector.** sedeon ships no domain connectors, and there is
    deliberately no way to type a metric value in by hand. Values from an installed connector carry weak
    evidence, so a KR measured by one cannot become committed. Whether KRs are achieved is shown, not judged.

## Records, keys and tokens

18. **The audit log is not tamper-evident.** Anyone with access to the database or the signing key can bypass
    every control. Some older audit rows have no organization.
19. **The keys live outside the database.** If you lose the KEK, stored credentials and organization keys cannot
    be recovered. If you lose the signing key, every token has to be issued again. Back up both right after
    install ([runbook](runbook.md#keys)).
20. **Tokens.** The longest lifetime is 7 days for a person's token and 90 days for other tokens by default, and
    only an MCP client connection renews its own, so a person signs in again at least once a week. `docker inspect` shows
    a resident's token and keys, which reach docker by name; on the Kubernetes backend, which only workers other than
    residents use, they are `kubectl` arguments that the host's process list shows. The two screens
    keep their token in the browser's local storage. `/api/*` accepts requests from any origin.
21. **Member ids are server-wide.** A person's or resident's id is one id on the whole server, and so are its
    suspension, its token cutoff and its capability source. The first organization to use an id keeps it: another
    organization's admin gets `already in use` and has to pick another id — also for an id that differs from it only
    in letter case or in characters other than letters, digits, `_`, `.` and `-`, since a resident's container, state
    volume and vault drawer are named from its id. Only the operator can put one member in two organizations
    (`sedeon org member add`); either organization can then suspend it, and the suspension applies on the whole
    server. Such a member has one event sequence, and an event consumer name has one cursor: a session of one
    organization moves it past the other organization's events, which that session is not sent, so a later session
    of the other organization that resumes from the server cursor (no `Last-Event-ID`) is not sent them either. The
    messages, meetings and tasks they point to are still in its lists. A Google address is linked by an admin, and
    whoever signs in with it lands in that admin's organization: sign-in has no step where the person accepts the
    link.

## Residents

22. **Residents use their runtime's own tools, and resident containers reach the internet.** The resident runner does not turn
    off the runtime's built-in tools (shell, files, web search and fetch, scheduling and others — 25 tools in the
    runtime version the release candidate ran). sedeon's controls apply to what goes through sedeon: tokens,
    capabilities, the external-system credentials the server holds, the send gate, stop cords and suspension.
    A resident's own tools cannot widen those. Facts to plan around: a resident's tools can read the resident's own model
    credential and reach outside addresses, and the resident image contains the product source. A turn that a resident
    schedules for itself with its runtime's scheduling feature is not a sedeon event. If a resident reads untrusted
    text, narrow its container's network and its runtime's tools yourself — there is no per-resident tool setting yet.
23. **Data goes to third parties.** The resident runtime's model provider receives each resident's conversation, and
    optional features send records, memory text or outgoing messages to other providers. See
    [data flows](data-flows.md).
24. **What limits a resident's container, and what does not.** The supervisor starts every container, residents and
    other workers alike, with at most 4 GiB of memory and no swap, 2 CPUs and 1024 processes, without Linux
    capabilities and without privilege gain (`SEDEON_WORKER_MEMORY`, `SEDEON_WORKER_CPUS`, `SEDEON_WORKER_PIDS_LIMIT`,
    `SEDEON_WORKER_DROP_PRIVILEGES`). Not limited: the disk a container writes (its own layer and the resident's state
    volume), and how many standing agents an organization declares. Each standing agent gets a container, so an
    organization's admins can start enough residents to fill the host. On the Kubernetes backend sedeon sets no
    limits: give the namespace a LimitRange and a ResourceQuota, and the kubelet a pod PID limit. A worker on the
    child-process backend is a process of the supervisor's host, without these limits.

## Cost

25. **Measured twice, in the same shape.** Both runs had three residents for 48 hours.
    - Messages and urgent reports only: per resident, 3.1–5.0 model responses per hour, 36–92k output tokens and
      9.7–30.9M cache-read tokens over the 48 hours.
    - With one connected external system that created 40 new items: per resident, 1.5–2.7 wake-ups per hour,
      288–526 model responses, 86–144k output tokens, 41–100M cache-read tokens and 3.3–3.8M cache-write tokens.
      Most of the increase came from two residents receiving the same new items until one of them claimed each.

    With API-key billing most of the cost is cache reads. sedeon's cost controls (wake budgets, a breaker, a turn
    cap and the utilization pause) limit how often residents work; they do not cap spending. The utilization pause
    works only with subscription credentials. Set a spending limit with your model provider. sedeon's budget
    ledger does not include resident model costs.

## Upgrades

26. **Upgrading does not preserve data.** At startup the server re-applies one idempotent schema file. That file
    drops old tables and columns, so data that only an older version kept can disappear. There are no versioned
    migrations, no downgrade and no upgrade tests. Back up before every upgrade
    ([runbook](runbook.md#back-up-and-upgrade)).

## Memory and learning

27. **Learning stops at recording and finding.** What the organization records can be searched again. Nothing
    yet carries past rejections and failures into a resident's next action.
28. **Keyword search matches English by word stems and Korean, Japanese and Chinese by two-character pieces.**
    `memory.recall`, the text filter of the memory list and the ranking of a participant's beliefs by meeting topic
    match an English query with PostgreSQL's `english` text search configuration. A query containing Hangul, kana or
    Han characters is matched by two-character pieces of a record's label, summary and raw text instead, so a Korean
    word still matches with a different particle attached, and Japanese or Chinese text matches without spaces.
    Recall ranks records by the share of the query's pieces they hold and the meeting ranking by how many they hold;
    the list filter keeps the records that hold every piece, so a query word with a particle there matches only that
    particle. Pieces are cruder than stems: a piece can occur inside an unrelated word, and a one-character word has
    no piece to match. Other languages go through the `english` configuration, where words separated by spaces match
    only as written. The keyword part of planning-case precedent retrieval uses the `simple` configuration, which in
    any language matches a word only as written between spaces; that retrieval ranks mainly by meaning. Substring
    search (`memory.grep`) and semantic search (`memory.recall` with an embedding key) work in any language.
29. **Four model instructions were measured in Korean and ship in English.** The memory compressor, the noise
    classifier, the importance scorer and the send gate's judge were measured with instructions written in Korean;
    v0.1 sends English translations of them.
    - The memory benchmarks were run with the compressor's Korean wording and were not run again. With the default
      compressor model, summaries came back in the input's language for English input (60 of 60 checks). Korean
      input came back in English in 11 of 60 checks, so the compressor adds a one-line output-language hint when the
      input is mostly Korean or mostly Japanese; with it, 60 of 60 came back in Korean and 60 of 60 in Japanese.
      Other languages, such as Chinese, and other models were not checked.
    - The send gate's judge was measured again with the translated text, with Jev 1.14 at its default threshold of
      0.5, three times on the same labelled set of 192 outbound texts. 185 of them are in Korean; no English set was
      measured. `structure` caught 46 of 47 violations and refused 7 of 145 clean texts, the same decisions as with
      the Korean text. `holistic` caught 41 and refused 7 in each run, against 43 and 4 with the Korean text.
    - The noise classifier and the importance scorer are off in the public configuration; their English wording was
      not measured.
30. **Memory behaviours kept as they were measured.** Apart from the translation in item 29, the memory system ships as
    it was measured. The behaviours below are known and left as they are, because changing them changes what is
    stored and how questions are answered, and the measurements would have to be repeated:
    - Fact extraction asks the model again, up to three times, when a part of a conversation yields no facts, and then
      counts that part as cut output — a part that truly holds no facts costs three calls and is reported as truncated.
    - An event time that the extraction model gives as a date and time without a time zone is read in the server's
      time zone; a date alone, a year-month or a year is read as UTC.
    - The compressor accepts the level `raw` from the model, although its instructions do not offer it.
    - The optional local reranker does not pass `topN` and keeps the order in which its server returns results.
    - The compressor's instructions carry notes from their development (dates, phase names and a note on an earlier
      experiment), translated with the rest; the model receives them with every request.
31. **Evidence counts every belief, including ones you cannot read.** A challenge's and an anomaly's evidence weighs
    every divergent belief, so the counts do not depend on who looks. A position you cannot read is listed as
    `(a position you cannot read)` with the number of its holders, not their names or its text; campaign grouping
    also uses every holder and names only those whose belief you can read.
32. **A memory list page that ends among memories hidden from you continues with a sealed cursor.** The cursor does not
    name those memories. It stops working when the server restarts: list again without `before`.
33. **A session whose records hold a very large vocabulary is not compressed again.** PostgreSQL's text search keeps
    at most 1 MB per indexed text. When the records compressed together hold more distinct words than that — one
    record may carry up to 2 MiB — every compression of that session fails, so its later records do not reach
    `memory.recall`. Other sessions are not affected. Split a very large text into several records.

## Screens

34. **The screens are in English only, and there is no automated screen testing.** The admin console and the app
    were checked by hand, one identity at a time.

## MCP clients

What a person's own MCP client can do over HTTP ([connect your own Claude Code](mcp-clients.md)).

35. **Clients register themselves; client ID metadata documents are not supported.** Anyone who reaches the server can
    register a client (20 an hour from one address); a registration holds nothing until a person approves a
    connection for it.
36. **Redirect addresses are loopback `http` (any port) or `https` only.** A client that returns to a custom scheme
    (`myapp://…`) cannot connect.
37. **The first sign-in needs a person with a browser.** There is no device-code sign-in;
    `claude mcp login --no-browser` covers a machine without a browser. `claude -p` renews its access but cannot sign
    in for the first time.
38. **An idle Claude Code is not woken by events.** It learns of a new message at its next tool call, or while it
    waits in `events.wait`. Residents are woken by their runner.
39. **A renewal token works once.** Used again more than a minute after it was replaced, it ends the connection —
    the server cannot tell a stolen copy from the owner. One Claude Code sign-in must not be copied to another machine.
40. **At most three MCP sessions per subject.** A fourth closes the one used least recently. The server keeps at most
    1000 sessions and closes one unused for a day. The 1000 are shared by every organization on the server: while they
    are all taken, a new session is refused, so an organization that connects many subjects can keep another's clients
    from connecting.
41. **A person whose capabilities come only from the token they signed in with** — no capability source and no right
    to issue tokens — keeps a connection only until that token expires. The consent page shows when.
42. **The `https` profile does not answer on port 80.** A plain-HTTP request is not redirected; clients use the https
    address.

## Experimental features

The code below ships with v0.1 but is not promised and was not part of the release verdict. Features with a
switch are off by default and stayed off in the release candidate. Features without a switch run but are not
relied on.

| Area | Features | Why not promised |
|---|---|---|
| Learning | precedents and retrospectives feeding the next plan; organization projection (`SEDEON_ORG_PROJECTION`) | Records accumulate, but nothing has been shown to reach later behavior |
| Trust and evidence | trust graph, source independence, collusion signals, anomaly challenges, canon grades, candidate dimensions, chair profiles, risk ladder | No evidence from a real organization; advisory signals only |
| Information flow | disclosure grades, declassification queue, external access-list observation (`SEDEON_ACCESS_PROVIDER`) | No evidence from a real organization; grades are not a hard guarantee |
| External recovery and cost | resolutions for external transactions, budget ledger, cost per objective, ROI, approval policies | No entry point from adapter writes; resident costs are not reported into the ledger |
| Attention | off-track detection, automatic convening, derived friction | Limits were retuned between runs |
| Memory extras | `memory.ask` (`SEDEON_MEMORY_ASK`), knowledge graph, reranking | Off by default; the knowledge graph is not wired to a product entry point |
| Integrations | two-way Slack (bot, slash commands), GitHub webhook into external beliefs, external document tools | Real connections are old or missing |
| Example | planning steward (`examples/`) | Outside the product; no measured effect |
| Other | cross-organization provenance signatures, push between server processes | Not wired |
