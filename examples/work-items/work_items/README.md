# work_items: example adapter

An adapter for the mock work-item system in [`../server.ts`](../server.ts). It is an example to copy: the
[walkthrough](../README.md) installs it, and the [adapter authoring guide](../../../doc/adapter-authoring.md) explains
each part.

## Tools

| Tool | Effect | What it reports |
|---|---|---|
| `work_items.list` | read | Nothing: a list is not a read of any one item. Metadata only, page by page. |
| `work_items.get` | read | `acquired`: `work_items:item:<id>`, once the body and comments arrived. |
| `work_items.comment` | write, low risk | `produced`: `work_items:item:<id>` (append). The comment is declared as outbound text, addressed to the item. |
| `work_items.set_status` | write, low risk | `produced`: `work_items:item:<id>` (update). No outbound text. |

Both write tools declare which item they act on (`acts_on`), so the server can tell that a resident touched the item.
A tool that fails reports nothing: an attempt is not a read or a change.

## Change source

`changeSource.pull` lists every item, least recently updated first, and returns one change per item: the kind
(`created`, `updated`, or `closed` once the status is `done`), the update time as the order key, and the declared
attributes `status`, `priority`, `due`, `assignee` and `last_actor`. Titles, bodies and comments are not part of a
change. An empty `assignee` or `due` is sent as `null`, which clears it on the server; a field left out would mean
it did not change. `last_actor` names who made the change: when that user is linked to a member, the member counts
as having touched the item and gets no event for their own change. Link each resident to its robot user for the same
reason, or the resident gets events about its own writes.

The cursor reads every item updated at or after a time, page by page. When a pass ends, the next one starts at the
latest update time it saw, so a change stored in that same millisecond is not missed; the changes seen twice carry
the same `change_key` and are dropped as duplicates.

## Credential

The mock's API key, kind `raw_token`. Give each resident a `write` key of its own robot user, and the change source
(`system:inbound:work_items`) a `read` key of a separate user. The system's access log then shows who made each call.

## Destination

`BASE` in `index.ts` and every request in `manifest.json` name the same destination, `http://work-items:8080`: the
mock's address on the compose network. To point the adapter at another system, change both.

License: MIT.
