# Install guide

This guide goes from an empty machine to a running organization: the server, the people who decide, objectives
and who owns them, AI residents, an external system, notifications to people, and a check before you rely on it. It
uses one machine and docker compose. Every setting is described in [configuration.md](configuration.md); what to
do later, when you need to stop something or back up, is in the [runbook](runbook.md).

Read the warnings at the top of the [README](../README.md) and the [known limitations](known-limitations.md)
first.

Contents: [What you need](#what-you-need) · [Part 1 — Install the server](#part-1--install-the-server) ·
[Part 2 — Start the organization](#part-2--start-the-organization) · [Part 3 — Attach residents](#part-3--attach-residents) ·
[Part 4 — Connect an external system](#part-4--connect-an-external-system) ·
[Part 5 — Reach people](#part-5--reach-people) · [Part 6 — Before you rely on it](#part-6--before-you-rely-on-it) ·
[Stop or remove](#stop-or-remove) · [When something is off](#when-something-is-off)

## What you need

- A machine that stays on, with Docker and Compose v2. Docker Engine on Linux keeps the residents' network apart from
  the database's; see [configuration](configuration.md#docker-compose) for desktop runtimes.
- Bun on the host, only to create the server keys (`keys init` needs no database).
- The compose file brings PostgreSQL 16 with pgvector. To use your own database instead: PostgreSQL (the tests run on 16)
  with the `vector` (pgvector 0.8 or later) and `pg_trgm` extensions. With pgvector before 0.8 search still works, but vector search can
  return fewer results than asked for when an organization's memories are a small part of the table.
- `curl`.
- A model credential for the resident runtime (Claude Code): an Anthropic API key from the Claude Console. If the
  Console first asks where your code runs when you create a key, pick the choice that gives you a key to copy — the
  residents read it from `.env` — not one of the setups without a key. Set a spending limit with Anthropic. A Claude
  subscription is for its subscriber's own, individual use: Anthropic's terms do not let you make your account
  available to others, so residents that work for colleagues or for other organizations need an API key. Anthropic
  may also limit a subscription's use with third-party tools like this one, or bill that use as usage credits.

The examples use `acme` as the organization id, `user:admin` as your id and `agent:helper` as the first resident.
Replace them with your own.

## Part 1 — Install the server

### 1.1 Configure

```sh
cp .env.example .env
```

In `.env`, set `POSTGRES_PASSWORD` to letters and digits (for example the output of `openssl rand -hex 24`).

Create the server keys once and add them to `.env` without printing them. The first command installs the CLI's
dependencies on the host; `keys init` needs no database:

```sh
bun install --frozen-lockfile
bun run src/cli.ts keys init
d=~/.sedeon/keys
{ printf 'SEDEON_AUTH_PRIVATE_KEY_PEM="%s"\n' "$(cat "$d/sedeon-auth-private.pem")"
  printf 'SEDEON_AUTH_PUBLIC_KEY_PEM="%s"\n' "$(cat "$d/sedeon-auth-public.pem")"
  printf 'SEDEON_KEK=%s\n' "$(cat "$d/sedeon-kek.b64")"; } >> .env
```

**Back up `~/.sedeon/keys` now**, and keep the copy apart from database backups. Without the KEK, stored
credentials cannot be decrypted; without the signing key, every token has to be issued again
([runbook](runbook.md#keys)).

### 1.2 Start the server

```sh
docker compose up -d
curl -s http://localhost:8787/health
```

The first `up` builds the server image, which also contains the admin console and the app. When the server is
ready, `/health` answers with `"ok":true`, `events_listen.state` `live` and `periodic.state` `on`. Right after
`up`, `curl` can print nothing while the server is still starting; run it again after a few seconds.

### 1.3 Reach it from other machines (optional)

The server speaks plain HTTP. For people on other machines — their browsers and their own Claude Code — turn on the
compose profile `https`: a proxy with a certificate in front of the server ([HTTPS](https.md)). Residents follow by
themselves. Then each person can connect their own Claude Code to the organization
([connect your own Claude Code](mcp-clients.md)).

## Part 2 — Start the organization

Every request carries a signed token. A token names a subject, its capabilities and its organization. Operator
capabilities (`admin:*`) manage the server; they do not stand in for the organization's decisions, which need
deciding capabilities: `mission:write` (the mission, packs), `okr:write` (objectives, nodes, metrics),
`okr:ratify` (key results), `task:complete` (accepting work), `agent:suspend` and `agent:resume` (stopping and
releasing members), `meeting:convene` (urgent meetings), and others.

### 2.1 People and their tokens

**Create the first admin and the organization.** The first admin's token carries the operator capabilities
(`admin:*`), reading and sending, and the deciding capabilities, including the ones for stopping and releasing
residents and for urgent meetings. Only a holder of `agent:suspend` or `agent:resume` can give it to someone else,
so the first person gets them here.

```sh
docker compose run --rm server init-admin --agent user:admin --org acme
```

- It prints an admin token and when it expires. Treat it like a password.
- The token lasts a week, which is also the longest a person's token can last by default
  (`SEDEON_HUMAN_TOKEN_MAX_TTL_SEC`). `--ttl <seconds>` sets another lifetime within that limit.
- The token's capabilities are `admin:*`, `messages:read`, `messages:send`, `memory:read`, `mission:write`,
  `okr:write`, `okr:ratify`, `canon:propose`, `canon:promote`, `canon:ratify`, `canon:revoke`, `task:complete`,
  `task:cancel`, `dimension:veto`, `reality:mutate`, `agent:suspend`, `agent:resume` and `meeting:convene`.
  `--caps a,b` replaces the list; quote it, so that `admin:*` reaches the command as written.
- The organization created here is the server's first, which makes it the operator organization: its residents may
  use the operator's shared resident credential (Part 3), and its operators install extensions. Set
  `SEDEON_PLATFORM_ORG` once the server hosts more than one organization.

`docker compose run` gives the one-off container a terminal. The commands in this guide that read a file on standard
input or whose output is kept in a variable pass `-T` to turn that off; when you run the others from a script or
anywhere else without a terminal, add `-T` to them as well (`docker compose run --rm -T server …`).

Keep the token in your shell for the commands that follow:

```sh
read -rs SEDEON_AGENT_TOKEN && export SEDEON_AGENT_TOKEN    # paste the admin token; it is not echoed
API=http://localhost:8787
```

**You are registered as a person.** `init-admin` also registers the id as a person, so urgent reports have
someone to reach. Its *cap source* — what tokens that other members issue to you may carry, and what the readiness
check (Part 6) counts — holds the token's default capabilities except `admin:*`. The same list is what your own
Claude Code carries when you connect it as yourself ([MCP clients](mcp-clients.md)): `admin:*` never passes on. To
change a person's name or cap source later, register them again with their whole list. A registration without
`"kind"` keeps the kind the id already has.

```sh
curl -s -X POST "$API/api/service-agents" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
  -H 'Content-Type: application/json' -d '{
    "agent_id": "user:admin", "kind": "human", "display_name": "Your Name",
    "execution_profile": {"caps": ["messages:read", "messages:send", "memory:read",
      "mission:write", "okr:write", "okr:ratify", "canon:propose", "canon:promote", "canon:ratify", "canon:revoke",
      "task:complete", "task:cancel", "dimension:veto", "reality:mutate",
      "agent:suspend", "agent:resume", "meeting:convene"]}}'
```

**Issue yourself a token for the app.** The admin token carries every operator capability, and the screens keep
their token in the browser's local storage. For everyday use in the app, issue a token without `admin:*` (this
one lasts 7 days, the longest for a person; issue a new one when it expires):

```sh
docker compose run --rm server token issue --sub user:admin --org acme --ttl 604800 --aud rest \
  --caps 'messages:read,messages:send,memory:read,mission:write,okr:write,okr:ratify,canon:propose,canon:promote,canon:ratify,canon:revoke,task:complete,task:cancel,dimension:veto,reality:mutate,agent:suspend,agent:resume,meeting:convene'
```

It prints the token, and on the next line its id (`jti`) and expiry.

**Add the other people who decide** (optional). In the admin console, open **Agents**, then **Onboard agent**,
and choose **Person**. Give the person an id (lowercase, without a prefix), their capabilities and a governance
role, and tick the option to issue a token. The wizard registers the person, adds them to your organization and
issues their token; hand it over privately. Ids are server-wide: an id that another organization on the server
already uses is refused with `already in use`, so pick another. Only the operator can add someone who already
belongs to another organization (`docker compose run --rm server org member add <org> <id>`); either
organization can then suspend them, and the suspension applies on the whole server.

The wizard's **CEO** role includes `agent:suspend` and `agent:resume`, for a person and for an automated worker
alike, so onboarding a CEO with the first admin's token makes a second holder — the readiness check asks for two,
because a release has to come from a member who did not set the suspended member's capabilities. Only a holder can
give these two: an admin whose token lacks them is warned in the wizard, and the server refuses the CEO
registration. A resident CEO can suspend other members; a release by a resident waits for a second, independent
approval ([runbook](runbook.md)). To give the two to anyone else, register them again with the call above, using
their id and their whole capability list with the two added, then issue them a new token that carries them (admin
console, **Tokens**).

To let people sign in with Google instead of pasting a token, see [Part 5](#part-5--reach-people).

### 2.2 Open the screens

- `http://localhost:8787/console/` is the admin console, for operators: organizations, members, tokens, residents,
  extensions and the audit log. Paste the admin token.
- `http://localhost:8787/app/` is the app, for people: inbox, urgent reports, objectives, planning, packs,
  acceptance, meetings and suspension. Paste your app token.

`http://localhost:8787/` links to both screens and to `/health`.

### 2.3 Set the mission

In the app, the inbox shows **Set company mission / OKRs**. Open it, write the mission and choose **Save mission**.
Over REST:

```sh
curl -s -X PUT "$API/api/org/mission" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
  -H 'Content-Type: application/json' -d '{"content": "What the organization is for, in a few sentences."}'
```

### 2.4 Objectives and who owns them

Residents see only **active** objectives. Give every active objective a *primary owner node* — a group in the
organization chart — with at least one active member: the owner node's members are among the recipients of urgent
reports about that objective.

1. **Create a node.** In the app, **Org Chart**, then **New node**: a label such as `Product`, and **Create**.
   Over REST:

   ```sh
   curl -s -X POST "$API/api/org-nodes" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
     -H 'Content-Type: application/json' -d '{"label": "Product"}'
   ```

   The answer holds the node's `id`.
2. **Create an objective.** In the app, **Objectives**, then fill in **New objective** (a short key such as `O1`
   and a title). An objective you enter yourself is active at once. Over REST:

   ```sh
   curl -s -X POST "$API/api/objectives" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
     -H 'Content-Type: application/json' -d '{"objective_ref": "O1", "title": "Ship the first release"}'
   ```

   The answer holds the objective's `id`. `GET /api/objectives` and `GET /api/org-nodes` list both later.
3. **Let the node endorse the objective.** In the app, **Org Chart**: on the node, pick the objective under
   **Assign an objective…** and choose **endorse**. Over REST:

   ```sh
   curl -s -X POST "$API/api/org-nodes/endorse" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
     -H 'Content-Type: application/json' -d '{"node_id": "<node-id>", "objective_id": "<objective-id>"}'
   ```

4. **Make the node the objective's primary owner** (REST only; the node must have endorsed the objective):

   ```sh
   curl -s -X POST "$API/api/org-nodes/set-primary-owner" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
     -H 'Content-Type: application/json' -d '{"objective_id": "<objective-id>", "node_id": "<node-id>"}'
   ```

5. **Put members in the node** (REST only). Add yourself now and the residents in Part 3; a member must already belong
   to the organization:

   ```sh
   curl -s -X POST "$API/api/org-nodes/<node-id>/members" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
     -H 'Content-Type: application/json' -d '{"agent_id": "user:admin"}'
   ```

Key results come from proposals: residents propose them, and so can people, in **Planning**. Someone with `okr:ratify`
or `okr:write` ratifies a proposal there before it becomes active.

### 2.5 Start from a domain pack (optional)

A domain pack proposes starting material — objectives, key results, metrics and roles — that the organization then
decides item by item. Nothing in a pack becomes active until someone decides it. No pack is installed by default.
`examples/work-items/work_queue/` is a small example pack that goes with the example adapter of
[Part 4](#part-4--connect-an-external-system); to write your own, see [pack authoring](pack-authoring.md).

1. **Put the pack where the server sees it.** Create `./plugins/packs/` next to `compose.yaml` and put the pack's
   directory in it, for example `./plugins/packs/my-pack/`:

   ```sh
   mkdir -p plugins/packs
   cp -R path/to/my-pack plugins/packs/
   ```

   For the example pack, copy `examples/work-items/work_queue` and use `work_queue` where the commands below say
   `my-pack`. `compose.yaml` mounts `./plugins` read-only into the server container, and one-off
   `docker compose run` commands see it too, so there is nothing to restart.
2. **Preview and install it.** Installing needs the `pack:install` capability exactly — `admin:*` does not count —
   so issue a short-lived token for it:

   ```sh
   docker compose run --rm server pack preview --package my-pack
   EXT_TOKEN=$(docker compose run --rm -T server token issue --sub user:admin --org acme --ttl 3600 --aud rest \
     --caps pack:install,adapter:install)
   SEDEON_AGENT_TOKEN="$EXT_TOKEN" docker compose run --rm -e SEDEON_AGENT_TOKEN server \
     pack install --package my-pack --sha256 <expect_sha256 from the preview> --reason "why you install it"
   ```

   The preview shows what the pack contains; give its `install_request.expect_sha256` to `--sha256`. Install
   refuses bytes that differ from the hash you give. The admin console's **Packs** page previews and installs the
   same way, with a token that holds `pack:install`.
3. **Apply it and decide.** Applying needs `mission:write` and deciding needs `okr:write`. In the app, **Packs**,
   then **Apply**. Then decide each proposed item: a metric is ratified, modified or rejected (**Ratify**,
   **Modify**, **Reject**); a need is accepted, modified, deferred or rejected (**Accept**, **Modify**, **Defer**,
   **Reject**). Every choice but **Ratify** opens a form: write the reason — optional only for **Accept** — and
   choose **Record**.

   Over REST, apply it:

   ```sh
   curl -s -X POST "$API/api/packs/my-pack/apply" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
     -H 'Content-Type: application/json' -d '{"path": "adoption"}'
   ```

   The `path` is only recorded — `adoption` brings the pack into a running organization, `genesis` starts an empty
   one; the items are the same. The answer holds the `application_id` and the `items`, each with its `layer`
   (`metric` or `need`) and its `target_id`. `GET /api/pack-applications/<application-id>/items` lists them again
   with their state: a metric in `proposed` or a need in `pending` waits for your decision. Decide each by its
   `target_id`. A metric:

   ```sh
   curl -s -X POST "$API/api/metrics/<target-id>/ratify" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN"
   ```

   or `POST /api/metrics/<target-id>/reject` with `{"reason": "…"}`. A need:

   ```sh
   curl -s -X POST "$API/api/pack-candidates/<target-id>/decide" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
     -H 'Content-Type: application/json' -d '{"decision": "accept", "reason": "why you accept it"}'
   ```

   `decision` is `accept`, `defer`, `reject` or `modify`. Every one but `accept` needs a `reason`, and `modify` also
   takes the need as you adopt it, in `after`; the app's form is easier for that.

## Part 3 — Attach residents

A resident is an AI agent that works in your organization: the resident runtime (Claude Code) with a resident runner, in its
own docker container. The supervisor starts and restarts the containers.

### 3.1 Build the resident image

```sh
sh infra/build-images.sh
```

It builds the server image and the resident image chain from the checkout. The resident image bundles Claude Code, so it
is built on your machine and not pulled from a registry.

### 3.2 Give residents a model credential

Edit `.env`, keeping each value on its own line:

- `SEDEON_HARNESS_IMAGES='{"claude-cli":"sedeon-resident-runner:latest"}'` is already in `.env.example`.
- Set `SEDEON_RESIDENT_RUNTIME_CREDENTIAL` to your API key. In `.env.example` its line is commented out: remove the
  `#` and put the key after `=`, or add the line without showing the key, as with the server keys in
  [1.1](#11-configure), for example from a file that holds only the key:
  `printf 'SEDEON_RESIDENT_RUNTIME_CREDENTIAL=%s\n' "$(cat anthropic-key.txt)" >> .env`. Whether it is an API key or
  an OAuth token is read from the value; a subscription's OAuth token is only for your own, individual use
  ([what you need](#what-you-need)). Set `SEDEON_RESIDENT_RUNTIME_CREDENTIAL_KIND` only if that guess is wrong.

The supervisor passes this credential only to the residents of the operator organization and of the organizations you
list in `SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS`. A resident of any other organization needs its own credential: give it
with `resident add --key-ref infisical:<path>`, a reference into the vault that the supervisor resolves
([configuration](configuration.md#7-optional-integrations)). Without a credential the supervisor does not start
the resident, and it logs why.

### 3.3 Add a resident

`resident add` talks to the server's REST API; your identity and organization come from the token. It needs a token
with `admin:write`, such as the admin token.

```sh
docker compose run --rm -e SEDEON_AGENT_TOKEN -e SEDEON_API_URL=http://server:8787 server \
  resident add agent:helper --role Helper --prompt "You keep the team's release notes current."
```

It registers the resident with the resident runtime and the default capabilities (reading and writing memory, reading and
sending messages, proposing and reviewing plans, claiming and creating tasks), adds it to your organization's
directory and declares it standing. `--caps a,b` replaces the capabilities. Running it again updates the same resident,
changing only what you pass. For a longer prompt, mount a file — `-v "$PWD/helper.md:/helper.md:ro"` — and pass
`--prompt-file /helper.md`. Resident ids start with `agent:`.

Give residents proposing and working capabilities, not deciding ones: what keeps residents from making the organization's
decisions is how you assign capabilities ([known limitations](known-limitations.md#decisions)).

### 3.4 Put the resident in its node

```sh
curl -s -X POST "$API/api/org-nodes/<node-id>/members" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
  -H 'Content-Type: application/json' -d '{"agent_id": "agent:helper"}'
```

A resident in a node sees the objectives its node works on. Urgent reports about those objectives reach it.

### 3.5 Start the supervisor

```sh
docker compose --profile residents up -d
docker compose logs -f supervisor
```

The log names the organizations whose residents get the shared credential, then reports
`reconcile: started=[agent:helper]`.

The supervisor holds the host's docker socket to start residents, which is equivalent to root on the host. Run it only
where that is acceptable.

### 3.6 Talk to the resident

In the app, choose **New message**, pick `agent:helper` in **To** and send. The resident is told at once and works on
the message in its own turn; its replies arrive in your inbox.

## Part 4 — Connect an external system

Residents read and write your external system — an issue tracker, a ticket queue — through an *adapter*: TypeScript
code that runs inside the server with the server's rights. No adapter is installed by default. To try the whole
path first, use the example in `examples/work-items/`: a mock work-item system, an adapter for it and a small pack,
with a [walkthrough](../examples/work-items/README.md) of this part with real values. For your own system, write an
adapter ([adapter authoring](adapter-authoring.md)) or use one whose code you have read. Start with a test account
or a key whose write scope is narrow: residents write without a human check.

### 4.1 Install the adapter

1. Put the package's directory in `./plugins/adapters/` (for example `./plugins/adapters/tracker/`). The server
   sees it through the same mount as packs ([step 2.5](#25-start-from-a-domain-pack-optional)).
2. Preview it, then install it with a token that holds `adapter:install` exactly (the `EXT_TOKEN` from step 2.5,
   or issue one the same way):

   ```sh
   docker compose run --rm server adapter preview --package tracker
   SEDEON_AGENT_TOKEN="$EXT_TOKEN" docker compose run --rm -e SEDEON_AGENT_TOKEN server \
     adapter install --package tracker --sha256 <expect_sha256 from the preview> --reason "why you install it"
   ```

   The preview lists the adapter's tools with their declared risk and the addresses they call, and its change
   source if it has one. The server does not enforce those addresses, so read the code before you approve it. Give
   its `install_request.expect_sha256` to `--sha256`. Write tools that the adapter declares need your explicit
   approval at install (`--approve-writes <tool,tool>`); the product refuses community code and high-risk write
   tools.
3. Restart the server so it loads the adapter: `docker compose restart server`. `adapter list` shows the provider
   name to use below.

### 4.2 Give each resident its key

External-system keys are stored per resident, encrypted with the KEK, and never shown back. In the admin console,
open **Service agents**, then the resident, and use the credential form. From the CLI, pass the key on standard input
so it does not appear in the process list:

```sh
docker compose run --rm -T -e SEDEON_AGENT_TOKEN server credential put --org acme --adapter tracker \
  --kind raw_token --agent agent:helper --expires-days 90 < tracker-key.txt
rm tracker-key.txt
```

A running resident sees new tools and keys after it restarts. Restart it by stopping its container; the supervisor
starts it again on its next pass, with the same conversation:

```sh
docker stop sedeon-worker-agent-helper
```

### 4.3 Turn changes in the external system into events

If the adapter declares a change source, new and changed items can wake the resident that owns them. A source starts
in *observe* mode: it records changes without waking anyone, until you bind it to an objective and switch it to
*live*.

1. Create the source (the admin token is enough):

   ```sh
   curl -s -X POST "$API/api/external/sources" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
     -H 'Content-Type: application/json' -d '{"provider": "tracker"}'
   ```

   A source that reads with one resident's key takes `"resident": "agent:helper"` as well; the answer says which kind
   the adapter declares. It holds the source's key, used below.
2. An organization-wide source reads with its own key, stored for the subject `system:inbound:<provider>`:

   ```sh
   docker compose run --rm -T -e SEDEON_AGENT_TOKEN server credential put --org acme --adapter tracker \
     --kind raw_token --agent system:inbound:tracker --expires-days 90 < intake-key.txt
   ```

3. Bind it to an objective. The operator proposes, and someone with `okr:write` confirms — in the app,
   **External**, **Propose binding** and **Confirm binding**, or over REST:

   ```sh
   curl -s -X POST "$API/api/external/sources/<source-key>/binding/propose" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
     -H 'Content-Type: application/json' -d '{"objective_id": "<objective-id>"}'
   curl -s -X POST "$API/api/external/sources/<source-key>/binding/confirm" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN"
   ```

4. Switch it to live:

   ```sh
   curl -s -X POST "$API/api/external/sources/<source-key>/mode" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
     -H 'Content-Type: application/json' -d '{"mode": "live"}'
   ```

The server polls every 15 seconds, and each source waits at least 60 seconds between pulls by default. A new or
changed item goes to the resident that owns it, or to the owner node of the bound objective; the external text itself
is not put in the event. If the adapter reports who made each change, the member who made it is not told: link
each resident to the account it uses in that system (`POST /api/service-agents/<resident>/bindings` with
`{"provider", "subject", "purpose": "resource_access"}`), or the resident gets events about its own writes.
The app's **External** page lists the sources and the open items that nobody has taken or that you took, and lets
people take or release an item. A person sees a source's items only with an identity binding for that system
([Part 5](#part-5--reach-people)).

## Part 5 — Reach people

Messages to people always appear in their inbox in the app. To reach people outside the app as well:

- **Email.** Set `SEDEON_EMAIL_WEBHOOK` in `.env` to your email relay's address and recreate the server
  (`docker compose up -d`). The server POSTs each notification as JSON to that address. Each person then adds their
  address in the app: open the inbox, choose their own id, then **Profile**.
- **Slack.** Each person pastes a Slack incoming-webhook URL in their **Profile**.
- **Google sign-in.** Set `GOOGLE_CLIENT_ID` and add the address people open to the OAuth client's authorized
  JavaScript origins. Link each person's Google address to their id with `POST /api/oidc/identities`
  (`{"email", "agent_id", "caps"}`; needs `admin:write`). The caps listed there are what their sign-in token
  carries. A link signs the person in to the organization of the token that made it, and only members of that
  organization can be linked. An address is linked once per server: if another organization already links it,
  the request is refused (409) until that organization removes it. `GET` and `DELETE` on the same path list and
  remove your organization's links. Sign-in takes Gmail and Google Workspace addresses only: for any other address
  Google cannot vouch that it still belongs to the person. The first sign-in ties the link to that Google account;
  a later sign-in with the same address from another Google account is refused until the link is removed and added
  again. Whoever signs in with a linked address lands in the organization that linked it, with no step where they
  accept the link — link only addresses your own people gave you.
- **External items.** A person gets notices about a system's items, and sees them on the **External** page, only
  with an identity binding for that system: in the admin console, **Service agents**, the person, then **Bindings**
  (or `POST /api/service-agents/<id>/bindings` with `{"provider", "subject", "purpose": "resource_access"}`).

New-task notifications are batched over 5 minutes; urgent ones go at once. A person's **Profile** shows the last
delivery for each channel, and `GET /api/outbox/deliveries` (needs `admin:read`) lists failed sends. Email and
Slack delivery were not part of the verified release ([known limitations](known-limitations.md#not-verified-yet)).

## Part 6 — Before you rely on it

1. **Run the readiness check.** It shows whether the organization's shape lets urgent reports and stop decisions
   reach someone. It changes nothing.

   ```sh
   docker compose run --rm server isolation check --org acme
   ```

   | Finding | Meaning | What to do |
   |---|---|---|
   | `no_human_owner` | No registered person in the organization | Register people ([2.1](#21-people-and-their-tokens)) |
   | `no_suspend_holder`, `no_resume_holder` | Nobody can stop or release a member | Give `agent:suspend` and `agent:resume` to people ([2.1](#21-people-and-their-tokens)) |
   | `single_suspend_holder`, `single_resume_holder` | Only one member can | Give them to a second person |
   | `no_independent_releaser` | For the listed members, nobody outside those involved — the member itself, whoever issued it a token, whoever set its capabilities — can release a suspension | Give `agent:resume` to a person who did not register those members or issue their tokens |
   | `independent_releaser_shortage` | The owner's emergency decision was used and waits for its post-incident review | Record the review in the app's **Suspension** page ([runbook](runbook.md#resume)) |
   | `objective_without_owner_node`, `objective_owner_node_empty` | An active objective has no owner node, or one without active members | [2.4](#24-objectives-and-who-owns-them) |
   | `no_convene_authority` | Nobody can open an urgent meeting | Give `meeting:convene` to a person |
   | `human_recipient_without_channel` | A person has neither email nor Slack | [Part 5](#part-5--reach-people), or accept that they see urgent notices only in the app |
   | `model_family_unknown` (info) | Residents declare no model, so a release by a resident of the same model family cannot be flagged | Pass `--model` to `resident add` if you want it checked |

   An organization of one person cannot clear every finding: one person cannot be two holders, or independent of
   the residents they registered. A fresh one-person organization set up as above reports `no_independent_releaser`,
   `single_suspend_holder`, `single_resume_holder` and `human_recipient_without_channel`, and lists its resident
   under `model_family_unknown`. That is a choice you can make; the check makes it visible, and the
   [runbook](runbook.md#resume) says how such an organization releases a suspension.
2. **Watch `/health`.** For every organization, `org_readiness` counts the check's readiness findings: objectives'
   owner nodes, urgent meetings, and people and their channels. Who can stop and release members shows only in the
   check. It is `null` right after the server starts and is refreshed at most every five minutes, so it can lag
   behind the check. The other fields are explained in the [runbook](runbook.md#health).
3. **Stop a resident once, on purpose.** Suspend `agent:helper` in the app (**Suspension**) and check that it stops.
   Then release it: as a second person who holds `agent:resume` and did not register the resident, or — in a one-person
   organization — with the owner's emergency decision ([runbook](runbook.md#resume)). Read the
   [runbook's stop levels](runbook.md#stop) before you need them.
4. **Back up** the keys, `.env` and the database ([runbook](runbook.md#back-up-and-upgrade)).
5. **Decide about the send gate.** It checks text that residents send to outside parties for one kind of claim. While
   it is off, startup output and `/health` list the external write tools nothing checks
   ([configuration](configuration.md#5-send-gate)).

## Stop or remove

Residents run in containers that the supervisor starts with docker, outside compose, so `docker compose stop` and
`down` leave them running. Give compose the same `--profile` flags you started with, so that the supervisor and the
proxy are included. Give it the same compose files too: if you added one, as the
[work-item example](../examples/work-items/README.md#1-start-the-mock-system) does with `COMPOSE_FILE`, set it the same
way in the shell you use here; otherwise `down -v` leaves that file's containers and volumes, and the network they
still use.

**Stop for a while.** Nothing is deleted.

1. Stop the supervisor first, so that it starts no resident again:

   ```sh
   docker compose stop supervisor
   ```

2. Stop each resident container. They are named `sedeon-worker-<resident id>`:

   ```sh
   docker ps --filter name=sedeon-worker-
   docker stop sedeon-worker-agent-helper
   ```

3. Stop the rest:

   ```sh
   docker compose --profile residents stop
   ```

To start again, run the same `up` as before. The supervisor starts every resident whose standing is on.

**Remove the installation.** This deletes the database and the residents' state. Back up first if you may want them
again ([runbook](runbook.md#back-up-and-upgrade)).

1. Stop the supervisor, then remove each resident container and its state volume, `sedeon-resident-<resident id>`.
   Compose did not create them, so `down -v` does not remove them, and while a resident container exists, `down -v`
   cannot remove the volume with the proxy's root certificate either.

   ```sh
   docker compose stop supervisor
   docker ps -a --filter name=sedeon-worker-
   docker rm -f sedeon-worker-agent-helper
   docker volume ls --filter name=sedeon-resident-
   docker volume rm sedeon-resident-agent-helper
   ```

2. Remove the containers, the network and the volumes compose made: the database and, with HTTPS, the proxy's
   certificates and root certificate. If you added a compose file, set `COMPOSE_FILE` first, as at the start of this
   section.

   ```sh
   docker compose --profile residents --profile https down -v
   ```

3. Left on the host: `.env`, `~/.sedeon/keys`, the images you built or pulled, and this folder. Delete them when you no
   longer need them.

## When something is off

| You see | What to do |
|---|---|
| A request answers `missing capability … (admin:* does not grant org authority)` | The step needs a deciding capability. Use your app token, or check the caps you gave `init-admin`. |
| The admin token stopped working | It expired: `init-admin`'s token lasts a week, `token issue` gives an hour unless `--ttl` says otherwise, and a person's token never lasts longer than a week by default (`SEDEON_HUMAN_TOKEN_MAX_TTL_SEC`). Issue a new one: `docker compose run --rm server token issue --sub user:admin --org acme --ttl 604800 --aud rest --caps '…'`. |
| `resident add`: `cannot reach the server` | In the one-off container `localhost` is not the server. Pass `-e SEDEON_API_URL=http://server:8787`. |
| `resident add`: `needs admin:write` | Use the admin token, or a token that has `admin:write` in your organization. |
| `pack install` or `adapter install`: `needs cap … (strict — admin:* does not pass)` | Issue a token with `pack:install` or `adapter:install` ([2.5](#25-start-from-a-domain-pack-optional)). |
| `plugins dir … not found` | There is no folder for that kind of package yet. Create `./plugins/packs/`, `./plugins/adapters/` or `./plugins/connectors/` next to `compose.yaml` and put the package's directory in it ([2.5](#25-start-from-a-domain-pack-optional)). |
| Supervisor: `… is not this server's operator organization …` | Give that resident its own credential (`--key-ref`), or list its organization in `SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS`. |
| A resident does not use the adapter's tools | Restart the resident after installing the adapter or storing its key ([4.2](#42-give-each-resident-its-key)). |
| A screen answers `… is not built on this server` | You are running from a checkout, not the image. Build the screens with `cd web && bun install && bun run build`, and the same in `agent-web`. |
| Links in notifications point to the wrong address | Set `SEDEON_AGENT_APP_URL` to the address people use, for example when the host port is not 8787. Give `SEDEON_WORKER_API_URL` the same port. |
| `docker compose down -v` reports `Resource is still in use` for a volume | A resident container still uses it. Remove the resident containers first ([Stop or remove](#stop-or-remove)). |
