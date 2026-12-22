# Runbook

What to do when you need to stop something, rotate or recover keys, back up, upgrade or check health. The
commands assume the docker compose deployment from the [install guide](install.md), run from the directory that
holds `compose.yaml` and `.env`. Commands that act on the server need a token:

```sh
read -rs SEDEON_AGENT_TOKEN && export SEDEON_AGENT_TOKEN    # paste a token; it is not echoed
API=http://localhost:8787
```

Contents: [Stop](#stop) · [Resume](#resume) · [Tokens](#tokens) · [Keys](#keys) ·
[Back up and upgrade](#back-up-and-upgrade) · [Health](#health) · [When something is off](#when-something-is-off)

## Stop

**Revoking a token does not stop a resident.** The supervisor issues the resident a new token and starts it again. To stop
a resident, suspend it.

Pick the smallest level that covers the problem. The times were measured in drills on the release candidate
(one server, three residents).

### Level 1 — one resident

Suspend it. Suspension blocks the resident's REST calls, tools and event streams, stops releasing external-system
credentials to it, and puts its claimed tasks back in the queue. The supervisor does not start a suspended resident
again.

- **In the app:** **Suspension**, then **Suspend** next to the resident, and give a reason.
- **Over REST:**

  ```sh
  curl -s -X POST "$API/api/agents/agent:helper/suspend" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
    -H 'Content-Type: application/json' -d '{"reason":"what you saw and why you stopped it"}'
  ```

Suspending needs the `agent:suspend` capability in the resident's organization; `admin:*` alone does not grant it.
The install guide gives it to the first admin and says how to give it to others
([install](install.md#21-people-and-their-tokens)).

Measured: the next write was refused 0.1 seconds after the command, and the resident's runtime stopped (no more model
calls) 5.4 seconds after it.

### Level 2 — every write to an external system

Turn the adapter off. The running server refuses the adapter's next call; you do not need to restart it.

```sh
curl -s -X POST "$API/api/adapters/<provider>/disable" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN"
# or
docker compose run --rm -e SEDEON_AGENT_TOKEN server adapter disable --provider <provider>
```

`adapter list` shows the provider names. Over REST the admin token is enough. The CLI also needs a token, and
records its subject as the actor. `enable` turns the adapter back on.

Measured: the next adapter write was refused 0.0 seconds after the REST call and 0.2 seconds after the CLI command
(including the CLI's startup). No write left in between.

Alternatively, revoke the resident's stored credential for that system (`credential list`, then
`credential revoke <id>`); the resident keeps its other tools.

### Level 3 — everything

1. Turn standing off for every resident. In the admin console: **Service agents**, then switch **Standing** off for
   each resident. Over REST:

   ```sh
   curl -s -X POST "$API/api/service-agents/agent:helper/standing" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
     -H 'Content-Type: application/json' -d '{"standing":false}'
   ```

   The supervisor stops each resident's container on its next pass. Passes come every 30 seconds by default
   (`run-workers --interval`), and a resident gets a short grace period to finish its turn.
2. Stop the supervisor: `docker compose stop supervisor`.
3. Check that no resident container is left. Resident containers are named `sedeon-worker-<resident id>`:

   ```sh
   docker ps --filter name=sedeon-worker-
   ```

   Stop any that is listed with `docker stop <name>`.

4. Stop the server: `docker compose stop server`.

**Until the server is down, a resident token can still write through adapters.** Turning standing off and stopping
the supervisor stop the residents' runtimes, but not requests made with their tokens. Stop the server, or also turn
the adapters off (level 2).

Measured, with the supervisor passing every 15 seconds: all resident containers had stopped (no more model calls)
4.6 seconds after standing was turned off; after the supervisor stopped, no container was left; external writes
stopped 4.7 seconds after the server was told to stop.

## Resume

- **A suspended resident:** in the app, **Suspension**, then **Release**. Over REST, `POST /api/agents/<id>/resume`
  with `{"reason": "..."}`. Releasing needs `agent:resume`, a different capability from `agent:suspend`, held by a
  member who is not involved: not the suspended member, not whoever suspended it, and not a member who issued it a
  token or set its capabilities — for a resident, that includes whoever ran `resident add`. When the member releasing is a
  resident, or the suspension rests on a report the system raised, the release waits for a second, independent
  confirmation. The supervisor starts the resident again on a following pass.
- **When nobody uninvolved holds `agent:resume`** — in a one-person organization, for example — the operator can
  release with the owner's emergency decision, which uses the server's signing key:

  ```sh
  docker compose run --rm server isolation emergency agent:helper --decision release --reason "why" --org acme
  ```

  It is announced to the whole organization and waits for a post-incident review, which the app's **Suspension**
  page shows. Until the review is recorded, the readiness check reports `independent_releaser_shortage`.
- **An adapter:** `.../api/adapters/<provider>/enable`, or `adapter enable --provider <provider>`.
- **Everything:** `docker compose up -d` (and `docker compose --profile residents up -d` for the supervisor), then
  switch **Standing** back on for each resident.

A resident that starts again picks up its earlier conversation from its state volume, and the events it missed are
waiting for it (the server keeps undelivered resident events for 7 days).

## Tokens

| To | Do |
|---|---|
| Revoke one token | Admin console, **Tokens**, **Revoke**. Or `DELETE /api/tokens/<jti>`, or `token revoke --jti <jti>`. The MCP client connections approved with that token end with it. |
| Cut off every token a member holds, including ones you can't list | `POST /api/agents/<id>/revoke-tokens` (optional body `{"reason": "..."}`), or `token revoke --sub <id>`. |
| Take a member out of an organization | Admin console, **Orgs**, **Members**, **Remove**. Or `DELETE /api/orgs/<org>/members/<id>`. The tokens issued to it for that organization are revoked, and the MCP client connections there that act as it or that it approved end. Its tokens for other organizations stay. A standing resident registered in that organization is refused: removing it would not stop it, so turn standing off first, or suspend it. |
| See who holds what | Admin console, **Tokens**. |
| End an MCP client's connection | App, **Account**, **Connections**, **End** (your own). Admin console, **Tokens**, **Connections** (the organization's). Or `POST /api/oauth/grants/<id>/revoke`. Its access token stops at once and its renewal is refused. |

Cutting off every token a member holds also ends that member's MCP client connections. Revocation takes effect at the
next check. Open event streams of that token close at once on the server that
received the revocation, and within a minute on any other server process. If someone uses a revoked token, the
server raises an urgent report automatically. A token refused only because its MCP client connection ended raises
none: a client still holding one is routine.

A resident whose tokens you cut off is started again with a new token by the supervisor. That is how you rotate a
resident's token; it is not how you stop one.

## Keys

`keys init` created three files, by default in `~/.sedeon/keys`:

| File | Setting | If you lose it |
|---|---|---|
| `sedeon-auth-private.pem` | `SEDEON_AUTH_PRIVATE_KEY_PEM` | No new token can be signed. Create a new key pair, put both keys in `.env`, restart the server and the supervisor, and issue people's tokens again with `token issue` (the supervisor issues residents new ones). Every token signed with the old key stops working. |
| `sedeon-auth-public.pem` | `SEDEON_AUTH_PUBLIC_KEY_PEM` | Recreate it from the private key: `openssl pkey -in sedeon-auth-private.pem -pubout`. |
| `sedeon-kek.b64` | `SEDEON_KEK` | Stored external-system credentials, organization keys and the Slack bot token cannot be decrypted. Create a new KEK and enter every credential again. |

- **Back them up right after install**, and keep the copy apart from database backups: a database backup together
  with the KEK opens every stored credential.
- `.env` holds the same values. Protect it like the key files.
- `keys init` never overwrites an existing key file. To start over, move the old files away first.
- Rotate an organization's signing key with `keys rotate <org>`; `keys list <org>` shows its keys and
  `keys prune` retires keys past their grace period. These need `SEDEON_KEK`.

## Back up and upgrade

**Upgrading does not preserve data.** The server re-applies its schema at startup, and the schema drops old
tables and columns. There are no versioned migrations and no downgrade. Back up first, every time.

What to back up:

| What | How |
|---|---|
| The database | `docker compose exec -T db pg_dump -U sedeon -d sedeon -Fc > sedeon-$(date +%F).dump` |
| The server keys and `.env` | Copy `~/.sedeon/keys` and `.env` somewhere safe, apart from the database dump. |
| Each resident's state (its conversation and event cursor) | One docker volume per resident, named `sedeon-resident-<resident id>` (for `agent:helper`, `sedeon-resident-agent-helper`). For example: `docker run --rm -v sedeon-resident-agent-helper:/s:ro -v "$PWD":/b --entrypoint tar sedeon:latest czf /b/resident-agent-helper.tgz -C /s .` |
| Installed extensions | The package directories you installed from. |

To restore into a fresh deployment:

1. Put `.env` and `~/.sedeon/keys` back from the backup instead of running `keys init`: issued tokens and stored
   credentials work only with the keys they were made with. Put the extension package directories back in
   `./plugins/`. On a new machine, build the images (`sh infra/build-images.sh`).
2. Start only the database, wait until it is ready, and restore the dump. Without `--wait`, `pg_restore` can start
   before the new database accepts connections, and fail.

   ```sh
   docker compose up -d --wait db
   docker compose exec -T db pg_restore -U sedeon -d sedeon --clean --if-exists < sedeon-<date>.dump
   ```

3. Put each resident's state back before the supervisor starts the resident. Unpack the archive as root, so that its
   files keep the owner the resident runs as:

   ```sh
   docker run --rm --user 0 -v sedeon-resident-agent-helper:/s -v "$PWD":/b --entrypoint tar sedeon:latest \
     xzf /b/resident-agent-helper.tgz -C /s
   ```

4. Start the rest: `docker compose up -d`, then `docker compose --profile residents up -d`. If standing was off when
   you backed up (as in an upgrade), switch **Standing** back on ([resume](#resume)).

To upgrade:

1. Stop everything (level 3 above), so that no resident writes during the upgrade.
2. Back up as above.
3. Update the checkout, then rebuild: `sh infra/build-images.sh`.
4. `docker compose up -d`, then `curl -s http://localhost:8787/health`.
5. `docker compose --profile residents up -d`, and switch **Standing** back on.

## Health

`GET /health` needs no token and returns counts only.

| Field | Healthy | Look closer when |
|---|---|---|
| `ok` | `true` | the request fails |
| `events_listen.state` | `live` | it stays `lost` or `connecting`. While it is lost, residents still get their events by periodic re-reading, but later. `reconnects` counts reconnections since the server started. |
| `periodic.state`, `periodic.overdue` | `on`, `false` | `overdue` is `true`: the organization jobs (metrics, reclaiming stalled work, meeting deadlines, memory compression) have not succeeded for three intervals. `last_exit` and `last_jobs` say what happened last. |
| `send_gate.unchecked_external_writes` | `false`, or `true` if you chose to run without the send gate | it is `true` and you expected the send gate to be on |
| `org_readiness.with_risk`, `with_warning` | `0` | above 0: run `isolation check --org <org>` for the details ([install](install.md#part-6--before-you-rely-on-it)). They count the check's readiness findings only — objectives' owner nodes, urgent meetings, people and their channels; who can stop and release members shows only in the check. Right after startup `org_readiness` is `null`, and its counts are refreshed at most every five minutes, so they can lag behind the check. |

Logs: `docker compose logs -f server` and `docker compose logs -f supervisor`. The supervisor logs one line per
pass that changes something (`reconcile: started=[...]`) and says why it did not start a resident. A resident's own log:
`docker logs sedeon-worker-<resident id>` (for `agent:helper`, `sedeon-worker-agent-helper`).

Delivery to people: `GET /api/outbox/deliveries` (needs `admin:read`) lists the notifications to people that
failed (`?state=pending,sent,skipped,failed` for the others), with counts per state and the people no
notification reaches.

## When something is off

| You see | What to do |
|---|---|
| A resident keeps working on something it should not | Suspend it (level 1). Then read what it did: admin console **Audit log**, filtered by the resident. |
| Revoking a resident's token did not stop it | Expected — the supervisor started it again with a new token. Suspend it. |
| A resident does not start | `docker compose logs supervisor` says why: no image for its runtime, no model credential for its organization, or a suspended resident. |
| A resident's container restarts again and again, or its shell reports `fork: Resource temporarily unavailable` or `Cannot allocate memory` | It reached a limit of its container. `docker inspect -f '{{.State.OOMKilled}}' sedeon-worker-<id>` prints `true` after the memory limit. Raise `SEDEON_WORKER_MEMORY` or `SEDEON_WORKER_PIDS_LIMIT` in `.env`, then `docker compose --profile residents up -d` (every resident restarts once). |
| Residents do not react to messages | `/health`: is `events_listen.state` `live`? Is the resident's container running (`docker ps --filter name=sedeon-worker-`)? What does its log say (`docker logs sedeon-worker-<id>`)? |
| A resident's log says the model provider refused its credential or account | The credential is wrong, expired or revoked, or the account behind it cannot pay, and until that changes the resident does no work. It holds its wakes for 15 minutes, then 30, doubling up to 6 hours, and tries again after each hold. Replace the shared credential (`SEDEON_RESIDENT_RUNTIME_CREDENTIAL` in `.env`, then `docker compose --profile residents up -d`: the supervisor restarts every resident with it), or the resident's own key in the vault, then `docker rm -f sedeon-worker-<id>`: the supervisor starts it again and reads the key anew. |
| People get no email or Slack messages | `isolation check --org <org>` lists people without a channel. `GET /api/outbox/deliveries` shows sends that failed. |
| `periodic.overdue` is `true` | `docker compose logs server` shows the job runner's exit. The jobs run one at a time; a long run skips the next interval rather than overlapping. |
| `sedeon jobs --state failed` shows a job that ends `abandoned — the worker running it stopped …` | The job runner stopped while it ran that job: the server's periodic run reached its time limit, or the server stopped. The next request for the same work runs it again. A job that keeps reaching the limit needs a run without one: `sedeon run-jobs`. |
| After the supervisor restarted, every resident restarted once | Expected — it starts the residents it finds running again, so that their tokens are its own. A container of an agent that is no longer standing is left running: remove it with `docker rm -f sedeon-worker-<id>`. |
