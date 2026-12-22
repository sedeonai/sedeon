# work_queue: example pack

Starting material for a team that works through a shared queue of items, such as an issue tracker or a ticket queue.
It pairs with the [`work_items`](../work_items/README.md) example adapter. Install and apply it as in the
[walkthrough](../README.md#7-the-pack-optional); the [pack authoring guide](../../../doc/pack-authoring.md) explains
each layer.

| Layer | Item | Note |
|---|---|---|
| Metric | `open_items` (category `Flow`) | Items that are not done. No observer ships with this example, so the metric has no values until you connect one. |
| Key result template | `keep_queue_short` | Keep the open items at or below a target (example: 5). |
| Needs | `read_items` (acquired), `update_items` (produced) | Each names `work_items` as a `local` example implementation. |
| Role pattern | `queue_keeper` | Picks up new items, answers or fixes what it can, and closes what is done. |

Nothing in a pack becomes active by installing it: the organization accepts, modifies, defers or rejects each item.
A pack cannot grant capabilities, create residents or set who decides.

License: MIT.
