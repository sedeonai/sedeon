# Example: connect a work-item system

A small, complete example of connecting an external system, to try before you connect your own. The mock system is
for trying things out only: its keys, its storage and its pages are not meant for real data.

| Path | What it is |
|---|---|
| `server.ts` | A mock work-item system, standing in for an issue tracker or a ticket queue: items, comments, users with read or write keys, an access log and read-only pages. Bun only, no dependencies. |
| `compose.yaml` | Adds the mock to the compose setup as the service `work-items`. |
| `work_items/` | An adapter package for it: four tools and a change source ([its README](work_items/README.md)). |
| `work_queue/` | A small domain pack that pairs with the adapter. Optional ([its README](work_queue/README.md)). |

The walkthrough below is [Part 4 of the install guide](../../doc/install.md#part-4--connect-an-external-system) with
real values. Finish Parts 1 to 3 first: a running server, the organization `acme`, an objective whose owner node
holds the resident `agent:helper`, and, in your shell, `API` and the admin token in `SEDEON_AGENT_TOKEN`
([step 2.1](../../doc/install.md#21-people-and-their-tokens)). Run every command from the repository root. Without a
terminal, as from a script, add `-T` to the `docker compose run` commands that lack it
([step 2.1](../../doc/install.md#21-people-and-their-tokens)).

## 1. Start the mock system

```sh
export COMPOSE_FILE=compose.yaml:examples/work-items/compose.yaml
docker compose up -d work-items
docker compose run --rm -T work-items seed
```

`COMPOSE_FILE` adds this directory's compose file to the project, so every `docker compose` command in this shell,
including the ones from the install guide, sees both files. The seed creates four users and three items:

- `alex` and `sam`, people who file items;
- `helper-bot`, the robot user that the resident acts as;
- `intake`, a robot user that only reads, for the change source.

Open <http://127.0.0.1:8080/> to see the items. The pages are read-only; they show what people and residents wrote.

## 2. Make the keys

```sh
docker compose run --rm -T work-items key add helper-bot --scope write > helper-key.txt
docker compose run --rm -T work-items key add intake --scope read > intake-key.txt
```

Each command prints a new key once; the mock keeps only its hash. A `read` key cannot change anything: the mock
refuses its writes with 403, as a real system with narrow scopes would.

## 3. Install the adapter

Copy the package where the server sees it, preview it, then install it with the token that holds `adapter:install`
(`EXT_TOKEN` from [step 2.5](../../doc/install.md#25-start-from-a-domain-pack-optional); it lasts an hour, so issue
another the same way once it has expired):

```sh
mkdir -p plugins/adapters && cp -R examples/work-items/work_items plugins/adapters/
docker compose run --rm server adapter preview --package work_items
SEDEON_AGENT_TOKEN="$EXT_TOKEN" docker compose run --rm -e SEDEON_AGENT_TOKEN server \
  adapter install --package work_items --sha256 <expect_sha256 from the preview> --reason "try the example" \
  --approve-writes work_items.comment,work_items.set_status
docker compose restart server
```

The preview is JSON. Its `declarations` list the four tools with the descriptions that residents will read and the
addresses each tool calls (`requests`), the two write tools' risk and action, the field that `work_items.comment`
sends out (`outbound`), and the change source with the address it pulls from, `http://work-items:8080`. The server
does not enforce these addresses, so read [the adapter's code](work_items/index.ts) before you approve it and check
that it calls only them: it runs inside the server with the server's rights. For `--sha256`, use
`install_request.expect_sha256` from the preview.

## 4. Give the resident its key

```sh
docker compose run --rm -T -e SEDEON_AGENT_TOKEN server credential put --org acme --adapter work_items \
  --kind raw_token --agent agent:helper --expires-days 90 < helper-key.txt
rm helper-key.txt
curl -s -X POST "$API/api/service-agents/agent:helper/bindings" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
  -H 'Content-Type: application/json' -d '{"provider": "work_items", "subject": "helper-bot", "purpose": "resource_access"}'
docker stop sedeon-worker-agent-helper
```

The resident sees the four tools after it restarts; the supervisor starts it again on its next pass. A resident without a
key sees none of them.

The binding links the resident to `helper-bot`, the user it acts as in the mock (`subject` is the user name there). The
change source reports who made each change, so the server knows which changes the resident made and does not send them
back to it as events; without the link, the resident gets events about its own comments. Items assigned to
`helper-bot` also go straight to the resident.

## 5. Turn changes into events

Create the source, give it the read key, bind it to the objective and switch it to live:

```sh
curl -s -X POST "$API/api/external/sources" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
  -H 'Content-Type: application/json' -d '{"provider": "work_items"}'
docker compose run --rm -T -e SEDEON_AGENT_TOKEN server credential put --org acme --adapter work_items \
  --kind raw_token --agent system:inbound:work_items --expires-days 90 < intake-key.txt
rm intake-key.txt
curl -s -X POST "$API/api/external/sources/<source-key>/binding/propose" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
  -H 'Content-Type: application/json' -d '{"objective_id": "<objective-id>"}'
curl -s -X POST "$API/api/external/sources/<source-key>/binding/confirm" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN"
curl -s -X POST "$API/api/external/sources/<source-key>/mode" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
  -H 'Content-Type: application/json' -d '{"mode": "live"}'
```

The first answer holds the source key, `work_items`. The server pulls within a minute. If the source is live by
then, as it is when you run these commands one after another, the two open seeded items go at once as events to the
members of the objective's owner node who can read the system: here the resident, which has a key. The item that is
already done is only recorded. A source that is not live yet only records.

## 6. Try it

File an item as a person:

```sh
docker compose run --rm -T work-items item add --as alex --title "The meeting room screen shows no signal" --priority high
```

The server polls every 15 seconds and this source at most every 30 seconds, so within a minute the item reaches the
resident in the owner node of the bound objective as an event. The resident reads it with `work_items.get` and answers
with `work_items.comment`; when it judges the item done, it also changes the status with `work_items.set_status`. What
it does is its own judgment, guided by its prompt: an item it cannot finish from where it works, such as this one, may
get only a comment and stay open. What to look at:

- the item's page, `http://127.0.0.1:8080/items/<id>` with the `WI-…` id that `item add` printed, shows the
  resident's comment, and any status it set, made by `helper-bot`; the list at <http://127.0.0.1:8080/> links to
  every item;
- the mock's access log shows which key made each call: `helper-bot` for the resident's tools, `intake` for the polls.

  ```sh
  docker compose run --rm -T work-items log
  ```

- the app's **External** page shows the source, and the open items that nobody has taken or that you took. A person
  sees a source's items only once linked to an account in that system; link yourself, here to `alex`:

  ```sh
  curl -s -X POST "$API/api/service-agents/user:admin/bindings" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
    -H 'Content-Type: application/json' -d '{"provider": "work_items", "subject": "alex", "purpose": "resource_access"}'
  ```

  From then on, new items that nobody owns reach you as well as the resident. Changes made as `alex` now count as
  yours, so they do not reach you: file the next item as `sam` to see one arrive.

An item assigned to `helper-bot` goes straight to the resident, which step 4 linked to that user, instead of the whole
node. If the assignee is cleared in the mock, the resident no longer owns the item, and that change goes to the whole
node as an item that nobody owns:

```sh
docker compose run --rm -T work-items item add --as sam --title "Renew the team calendar subscription" --assignee helper-bot
docker compose run --rm -T work-items item update <id> --as sam --assignee none
```

`<id>` is the `WI-…` id that `item add` prints.

## 7. The pack (optional)

`work_queue` brings a metric, a key result template, two needs (reading items and updating them) and a role pattern
([its README](work_queue/README.md)). Install it as in
[step 2.5](../../doc/install.md#25-start-from-a-domain-pack-optional):

```sh
mkdir -p plugins/packs && cp -R examples/work-items/work_queue plugins/packs/
docker compose run --rm server pack preview --package work_queue
SEDEON_AGENT_TOKEN="$EXT_TOKEN" docker compose run --rm -e SEDEON_AGENT_TOKEN server \
  pack install --package work_queue --sha256 <expect_sha256 from the preview> --reason "try the example"
```

Then apply it and decide its items as in [step 2.5](../../doc/install.md#25-start-from-a-domain-pack-optional): in
the app (**Packs**, then **Apply**), or over REST:

```sh
curl -s -X POST "$API/api/packs/work_queue/apply" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN" \
  -H 'Content-Type: application/json' -d '{"path": "adoption"}'
```

The metric `open_items` and the two needs come up for you to decide.

## Make it your own

Start from a copy of `work_items/` and read the [adapter authoring guide](../../doc/adapter-authoring.md):

- Name it after your system: the directory, `name`, every tool name and `item_type` share that name.
- Point it at your system: `BASE` in the code and every `requests` destination in `manifest.json` must match.
  Destinations are literals in the manifest and the install preview shows them, but the server does not enforce
  them yet, so keep the code calling only those.
- Map your system's fields. Tools may show what a resident needs to work; the change source returns metadata only, and
  only the attributes the manifest declares.
- Page through changes in update order and keep the last update time you saw: the cursor here shows how. If your
  system pages by offset, an item that changes while you page can shift past you; start the next pass from the last
  update time you saw.
- Report what was read (`acquired`) and changed (`produced`) only when it happened, and declare every write tool's
  outbound text, or `false`.

## Remove it

```sh
docker compose run --rm -T -e SEDEON_AGENT_TOKEN server adapter disable --provider work_items
docker compose restart server
docker compose rm -sf work-items
unset COMPOSE_FILE
```

After the restart, the app's **External** page shows the source as `disconnected` (the adapter package is not
loaded), and its items stay open. To archive them too, remove the source; it then shows as `removed`:

```sh
curl -s -X POST "$API/api/external/sources/work_items/remove" -H "Authorization: Bearer $SEDEON_AGENT_TOKEN"
```

The mock's data stays in the volume `<project>_work-items-data` (`docker volume ls`) until you remove it.
