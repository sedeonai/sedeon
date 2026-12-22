# Writing an adapter

How to connect an external system (Drive, Slack, Jira, …) to an organization's residents.

**There are two axes, and they are independent.** You can build just one.

| | What | Without it |
|---|---|---|
| **ToolProvider** | The resident's **tools** — declares what a resident can call | The resident can do nothing in that system |
| **AccessProvider** | **ℛ(a,t) observation** — asks the vendor "can this principal access this resource?" | ACL decisions for beliefs tagged with that system's resources fall back to manual grants |

The Drive adapter implements both (`src/adapters/google-drive.ts`). An adapter that only observes ACLs, like an issue tracker's,
or one that only offers read tools, is also possible.

---

## 1. ToolProvider — the resident's tools

### The contract

```ts
import { z } from 'zod';
import type { AdapterHost, AdapterTool, ToolProvider } from '../adapter-tools.ts';

export const slackToolProvider: ToolProvider = {
  provider(): string { return 'slack'; },              // tool namespace. It may declare only 'slack.*'
  credentialAdapter(): string { return 'slack_bot'; }, // `agent_credentials.adapter` (defaults to provider())

  async toolsFor(host: AdapterHost): Promise<AdapterTool[]> {
    // With no credential, return an empty array. A tool the resident cannot use makes it spend turns trying and failing.
    if (!(await host.credential())) return [];
    return [{
      name: 'slack.read_channel',                       // must start with `${provider()}.`
      description: 'Read recent messages in a channel you can see. …',
      inputSchema: { channel: z.string(), limit: z.number().int().optional() },
      async handler(input, host) {
        const cred = await host.credential();
        if (!cred) return { content: 'no credential for this resident', isError: true };
        try {
          const msgs = await fetchMessages(cred.secret, String(input['channel']));
          return {
            content: msgs.map(m => `${m.user}: ${m.text}`).join('\n'),
            acquired: [{ resource_id: `slack:channel:${input['channel']}` }],   // acquisition report
          };
        } catch (e) {
          return { content: `cannot read: ${(e as Error).message}`, isError: true };  // no report
        }
      },
    }];
  },
};
```

### What you must keep — built-in adapters are checked mechanically by `test/declared-vs-implemented.test.ts`

**That check does not reach installed packages (§3)** — the test reads the sources inside the repository. What the host **enforces** on an installed package is
only the namespace, the credential scope, the report namespace and the manifest cross-check (table in §3). Items 2 to 4 below are promises the author keeps (until process isolation exists).

1. **Namespace**: a tool name starts with `<provider>.`. The core enforces it — an adapter
   cannot declare `memory.*` and shadow a core tool.
2. **`acquired` only when the body was actually received.** An attempt is not an acquisition. The core ignores it when `isError` is set.
3. **Do not write the read log yourself.** Do not call `recordResourceReads` — the core (`invokeAdapterTool`) records
   it in one place from `acquired`. If every adapter records it, **a new adapter that forgets is silent**, and the same read
   is counted twice.
4. **Do not write to memory.** Do not call `believe`, `remember` or `setMemoryPerm`.
   Declaring the source (ℛ(m)) is **the resident's act** — the resident does it after reading, with `memory.believe(source_resources=[…])`.
   If the adapter tags on its behalf, the distinction between *"declared vs automatic fallback"* disappears.
5. **The `resource_id` format is `provider:type:id`.** The ACL (`agent_resource_grants`), the read log (`resource_reads`) and
   ℛ(m) (`memory_perms`) use **the same string**. If just one place differs in format, every subset decision turns false.
   Build it in one function (`driveResourceId` is an example).
6. **Say failure with `isError: true`.** Throwing is also allowed, but the reason has to reach the resident.
7. **Do not quietly return an empty result.** *"There is nothing"* and *"nothing was shared with you"* look the same
   to the resident, but the second one can be fixed.

### When you build a write tool

An adapter that only reads overlaps with a metric connector (`ConnectorRuntime`, read-only) — what lets an
organization put its output outside is a write tool.

```ts
async handler(input, host) {
  await writeSomething(...);
  return {
    content: 'appended to …',
    produced: [{ resource_id: 'slack:message:123', kind: 'append' }],   // production report
  };
}
```

1. **`produced` only on success.** Say failure with `isError: true` and do not report (an attempt is not production).
2. **Do not write the write log yourself.** Do not call `recordResourceWrites` — the core records it from `produced`.
   Having this recording in the core is **the heart of the defence**: even if an adapter falsely reports the author
   (`author=outsider`), a write that passed through sedeon cannot be hidden.
3. **Do not expose destructive tools.** Do not make anything in the `delete`, `replace` or `overwrite` family.
   *"Choosing what to expose"* is the benefit of this layer, and this repository's pattern is
   `expensive or irreversible → human gate`. A guard checks every built-in adapter's tool names. Appending
   does not erase what others wrote, so it is the safe default form.
4. **Split read and write permissions.** The Google adapter splits the service-account token scope — read functions use
   `drive.readonly`, and only write functions use the wide scope. The read path cannot write even by mistake.
   A wide scope is not wide access: the real extent is set by the vendor's sharing settings.
5. **Reflect the vendor's constraints in the tool contract.** Example: a service account **cannot create files** in a personal Drive
   (it has no storage). So `drive.create_doc` can fail, and that failure tells the resident the
   **next action**: *"append to an existing document or ask a human."*
6. **Declare outgoing text** (send gate). A built-in tool writes `outbound` on the `AdapterTool` object —
   the input fields that hold text going to an outside party (`{ text: ['/body'], target?, target_resource? }`), or `false`.
   A built-in tool with no declaration is not called in a deployment where the gate is on (so an undeclared write cannot slip past the gate). For an installed package
   the declaration in the manifest is authoritative (§3 — the `outbound` the code writes on the object is discarded by the loader). A guard looks at every built-in tool (`test/send-gate.test.ts`).

### The trust boundary — what an adapter gets and what it does not

**What an adapter receives is only `AdapterHost`.**

```ts
interface AdapterHost {
  readonly ctx: { org_id?: string; agent_id?: string };   // who is calling
  credential(): Promise<{ kind, secret, expires_at } | null>;  // this resident's share for this adapter only
}
```

- **No database handle is given.** If it were, an adapter could read other adapters' credentials and all of the organization's memory.
  You cannot write *"we hand it over, but please do not use it"* in a manual — **the trust boundary has to be expressed by the interface.**
- `credential()` **takes no argument.** Its scope (org × resident × this adapter) is fixed, so it cannot be widened.
- Credentials live in a **DB envelope**. The operator puts one in with `sedeon credential put`, and the adapter receives the plaintext briefly.
  **Do not record it anywhere** (logs and error messages included).

**Built-ins have an exception**: they can receive an injection at boot (`setGoogleDriveSAKeyProvider` is that shape).
Whether it receives that injection is the line between a built-in and a third party. A third-party adapter uses only `host`.

---

## 2. AccessProvider — ℛ(a,t) observation

```ts
export const slackAccessProvider: AccessProvider = {
  provider(): string { return 'slack'; },               // ResourceRef prefix ('slack:channel:C123')
  async snapshot(resource, ctx) { … },                  // the resource's raw ACL (stored as is)
  async project(snapshot, subject) { … },               // is subject in that snapshot?
  subjects(snapshot) { … },                             // optional: list of subjects, for revocation detection
  freshnessMs() { return 3_600_000; },                  // optional: this vendor's ACL propagation behaviour
};
```

- **Observation ⊥ Projection**: `snapshot` asks the vendor (expensive), and `project` looks only at that result (cheap).
  One snapshot computes every subject, and nothing is re-fetched when the decision logic changes.
- **On failure, throw** — the core denies. A stale snapshot is not trusted (revocation delay = security risk).
- If you do not implement `subjects?`, that provider **drops out of revocation detection** — it is reported as
  *"cannot see"*, not quietly as zero.

---

## 3. Registration

A built-in raises both axes together from its own registration function:

```ts
export async function registerSlackProviders(): Promise<void> {
  (await import('../access.ts')).registerAccessProvider(slackAccessProvider);
  (await import('../adapter-tools.ts')).registerToolProvider(slackToolProvider);
}
```

Then add one line to `BUILTINS` in `src/access-bootstrap.ts`. **There are four boot points** (`serve`,
`run-jobs`, `access-regressions` and `mcp`) — all of them call `registerExtensions` in `src/extension-bootstrap.ts`, so
registration is gathered into this one path. If you make a separate one, **one of them gets left out**.

Built-in registration runs only when `SEDEON_ACCESS_PROVIDER=on`. If it is on but no provider is registered, a warning is logged and access decisions
fall back to manual grants (`agent_resource_grants`).

### Third-party adapters — installed packages (`src/adapter-loader.ts`)

**A domain adapter is not product code.** The product does not know which domain it will be used in. The product has only a **place to receive**, and
the operator installs the adapter.

**A package = one flat directory** (`plugins/adapters/<package>/` — changeable with `SEDEON_ADAPTER_PLUGINS_DIR`):

```
acme_crm/
  manifest.json   declaration — name, version, tools, request destinations, credential kind, data processing (strict: unknown keys are refused)
  index.ts        entry — the only code file (there are no subdirectories, so no way to call other code by relative import)
  README.md · LICENSE*   optional (documents only, not code)
```

Any other file, subdirectory, link or hidden file (including `.DS_Store`) is refused with `package_path` **before import**.

```json
{
  "manifest_version": 1, "kind": "adapter", "host_api": 1,
  "name": "acme_crm", "version": "1.0.0", "license": { "spdx": "MIT" }, "entry": "index.ts",
  "vendor_scopes": ["contacts:read"],
  "credential": { "kind": "raw_token" },
  "tools": [
    { "name": "acme_crm.get_contact", "effect": "read",
      "description": "Reads one contact by id.",
      "requests": [{ "method": "GET", "host": "api.acme.example", "path": "/v1/contacts/{id}" }] }
  ],
  "data_processing": { "receives": ["contact records"], "purpose": "a resident reads contacts", "sends_to": [], "retention": "none", "deletion": "n/a" }
}
```

- `name` = tool namespace = credential scope = report namespace. A tool name starts with `<name>.`.
- Do not write `package_id` — **local** is added by the install process, not by the manifest (`local/<name>`). A signed package that arrives without `package_id` is
  `signature_invalid`. `official/` needs a signature from the official key, and there is no official key yet, so it is refused as `official_unverified`;
  `community/` code is not accepted until process isolation exists (`community_code_requires_isolation`).
- `description` is **required** — this field is the original text of the tool description a resident receives (it is hashed at install and shown in the install preview). The `description` that `toolsFor` in the code returns does not go to the resident.
  A marker shaped like `[sedeon:…]` is for the host only — if it appears in a description or pack text, install, load and apply refuse it with `reserved_marker`.
- A write tool (`effect: "write"`) states `risk` (`low`) and `action` (what it changes). `risk: "high"` is refused until process isolation exists (`high_risk_write_unsupported`).
- A write tool **must** declare its **outgoing text** (`outbound`). Without it, install and load refuse with `manifest_invalid` (send gate).
  It is not a yes/no but **the location of the field** — the core does not know what a tool does, so the package says which input field holds text going to an outside party.
  - If there is text going to an outside party: `"outbound": { "text": ["/body"], "target": "/conversation_id", "target_resource": "acme_crm:conversation:{/conversation_id}" }`
    - `text` = the input field that holds that text (a JSON pointer · with several fields, they are joined with newlines in declaration order).
    - `target` = the field of the work target. The gate uses this string to find organization records (message, task, gap, …). Leave it out and it cannot find records tied to the target, so a claim of delivery or of a record is judged to lack grounds.
    - `target_resource` = the resource template of that target (in its own namespace). Write it in the same shape as the `resource_id` of a production report (`produced`) — it ties earlier sends and changes to this resource.
  - If there is none: `"outbound": false` (for example a tool that edits a contact field). The install preview lists it with the tool's declarations (`outbound: false`).
  - Do not write it on a read tool (`outbound is for write tools`).
  - In a deployment where the gate is on, if that text claims an action with no organization record, the call is refused and the handler is not called. If it passes, the handler receives **a frozen copy of the input that was judged** — do not modify the input object.
- Request destinations are literals only — `scheme` (default `https` · `http` for private-network or local destinations) · `host` (hostname) · `port` (omitted = standard port). There are no destinations read from settings.
  **Limit**: this declaration is not enforced now — it is only material for the person approving to check against the code, and it does not stop the code connecting somewhere else.
- `host_api` is the contract version this host provides (currently `1`). A package that expects an unknown version is refused before import.

The code exports a `ToolProvider` as `export const toolProvider` (or default). `provider()` must equal the manifest `name`, and
`version()` (optional) must equal `version` (otherwise `identity_mismatch`). `inputSchema` is a zod raw shape — a schema built with
another version of zod is also converted by the server to JSON Schema and passed to the resident. The schema is a hint: constraints can be lost crossing a process boundary, so
the handler validates input.

```ts
// plugins/adapters/acme_crm/index.ts — a package built outside the repository, which the operator places here
export const toolProvider = {
  provider: () => 'acme_crm',
  version: () => '1.0.0',
  async toolsFor(host) {
    const cred = await host.credential();   // only this resident's 'acme_crm' share
    if (!cred) return [];                   // a resident with no credential does not see these tools
    return [{ name: 'acme_crm.get_contact', description: '…', inputSchema: { /* zod raw shape */ },
      async handler(input, h) { /* … */ return { content: '…', acquired: [{ resource_id: 'acme_crm:contact:42' }] }; } }];
  },
};
```

**Installation has two steps** — install with the content hash the preview gave (only the bytes you saw are installed):

```bash
sedeon adapter preview --package acme_crm          # verdict, origin, declarations, isolation status, install request values (expect_sha256 · writes to approve · attestation needed)
                                                   # imports nothing and writes nothing · POST /api/adapters/preview {"package":"acme_crm"}
sedeon adapter install --package acme_crm --sha256 <expect_sha256 from the preview> \
  --reason "<who keeps it and why — the operator's attestation for local code>" [--approve-writes acme_crm.put]
                                                   # POST /api/adapters {"package","expect_sha256","reason",…}
sedeon credential put --org <org> --agent <resident> --adapter acme_crm --kind raw_token --expires-days 30 --file <secret>
sedeon adapter disable --provider acme_crm         # POST /api/adapters/acme_crm/disable
sedeon adapter history --provider acme_crm         # installed version history (ledger)
```

- If the bytes change after the preview, install returns `content_changed` (409). For write tools, risk downgrades, replacing a different package, and **moving an active
  credential** on a reinstall whose content changes, each needs explicit approval (`--approve-writes` · `--approve-downgrades` · `--replace-package` ·
  `--approve-credential-transfer`) — too little or too much is refused.
- A local install = **the operator's attestation** (the reason is kept in the ledger). Only a caller who holds the `adapter:install` cap **strictly** can attest (no `admin:*` pass-through ·
  refused in open mode). Different bytes under the same version (`version`) is `version_reused` — raise the version.
- Each version leaves one row in the ledger (`extension_installs`), and a pointer (`adapter_packages.install_id`) points to the current version. Installing the same bytes
  again adds no row.

**Load (boot and enable) judges the installed version again** — if the bytes in the directory change after install, it is refused with `hash_mismatch` and **nothing is imported**
(new bytes are a new install: preview, then install). If after install that name becomes a platform's (a new version's built-in), `reserved_name`. A refusal is
audited as `EXTENSION_LOAD_REFUSED` (the same reason and bytes once an hour — the resident MCP reboots often). **The enabled flag does not
change** — the system does not switch off the operator's intent. Enable loads first, so if it is refused it stays off (REST 400 `{reason}`).

- **The `adapter:install` cap** — an operator's act, not an LLM's. It is a **different cap** from `connector:install`
  (attaching a measurement source and giving a resident tools are different decisions)
- **Boot loading is independent of the `SEDEON_ACCESS_PROVIDER` gate** — the switch is the operator's install (enabled). `registerExtensions` raises
  built-ins, then seals, then installed packages, so loading happens at every boot point, and the package judgement is checked against the built-in names already raised

**The `AdapterHost` boundary stands for installed packages too** — the loader must not open that place. The loader protects it by **wrapping** the package:

| Boundary | Rule | If broken |
|---|---|---|
| Namespace | Core MCP tool namespaces (`memory`, `task`, `org`, …), built-in providers (`drive`, `google`) and the built-in's credential name (`google_drive`) are **reserved** · a provider the platform already raised cannot be swapped out | Refused before import (`reserved_name`) — if that name becomes a platform's after install, refused at load |
| Credential | Only its own namespace's share. To use `credentialAdapter()` it must equal `provider()` · the loader **pins** it to the value it read (returning different values on each call is useless) | Install refused (`identity_mismatch`) |
| Report | `acquired` and `produced` record only `<provider>:` resources — a package cannot write another's read or write log | The report is dropped and audited as `EXTENSION_DECLARATION_VIOLATED` (`foreign_namespace_report`) |
| Declaration | A tool not in the manifest is not given to the resident · the description the resident receives is the manifest's · a production report from a read tool, and a write tool call with no production report, are flagged | `EXTENSION_DECLARATION_VIOLATED` (`undeclared_tool` · `produced_on_read_tool` · `write_without_production`) — the last two do not block, they only flag |

The reserved list (`RESERVED_PROVIDER_NAMES`) is guarded by `test/adapter-loader.test.ts` — it extracts the namespaces from the tools the real MCP server registers
and compares, so if the core gains a namespace, it stops there.

**Registration is per process.** Install or disable over REST takes effect at once in the server process — an api-mode resident's list and calls go through the server, so
a new tool shows up from the next MCP start, and after disabling the next call is a 404 straight away (`POST /api/adapter-tools/:name`). **Disabling takes effect at once on a running
server even when done by the CLI** — the server re-reads the installed pointer (enabled) in the DB at each list and call. The code of a package **newly installed** by the CLI
is read only after the running server is restarted.

**The product process seals after raising built-ins at boot** (order = built-ins → seal → installed packages). After that, if package code **directly** calls a registration function (`registerToolProvider`, `registerConnector`, `registerAccessProvider`) or a built-in vendor module's setter, it throws — only the installation loader registers (a token only the loader holds). A package that does so at top level is refused as `registry_tampered`, and a call deferred through a timer is blocked too.
**Limit — what the seal cannot stop**: code in the same process can still touch the env (DB URL, KEK), connect to the DB directly, monkey-patch globals and touch job handlers. What the seal stops is only "taking over a name by overlapping a registration, or swapping a built-in's state" — the seal does not make local code safe (process isolation does not exist yet).

The trust model is the same as for connectors: **you trust the operator who installed it, not the code.** The boundaries above are kept by the interface, but
the network and the filesystem are still the process's own permissions. A sandbox (VM or Worker) is a separate layer and does not exist yet.

---

## 3-1. Change sources — telling residents about changes in an external system

A tool is what a resident uses **when it asks**. A change source is the path by which the product learns that **something happened or changed** in an external system —
the product sends an event (`external`) to the resident responsible for it, and the resident reads the item with that source's tool. A resident does not need to look at a list periodically.

### What you write falls into three parts

| Who | What |
|---|---|
| **Adapter, required (four)** | `item_type` (the namespace of resource ids in the read record = the package name) · `kinds` (kinds of change) · `order_key` (an ordering key that grows per item — `integer` for an external revision · `timestamp` for an external update time) · how it is received (`pull` · `push`) |
| Adapter, optional | `terminal_kinds` (finished) · `gone_kinds` (deleted, no longer reachable) · `attributes` (enumerations · only `deadline` and `external_person`) · `actor_attribute` (the field naming the external person who caused the change — below) · `scope` (`org` by default · `resident` = belongs to that resident, like the mailbox of a resident's robot account) · `cursor_version` · `changes_migration` (version note) · `acts_on` of a write tool |
| **Organization settings (not written in the manifest)** | What counts as urgent · lead time for deadline notices · rediscovery time · automatic release days · goal and node grouping — the README gives only **recommended values** |

A minimal declaration (pull) — the whole manifest (a test parses this example against the current schema):

```json
{
  "manifest_version": 1, "kind": "adapter", "host_api": 1,
  "name": "acme_crm", "version": "1.1.0", "license": { "spdx": "MIT" }, "entry": "index.ts",
  "credential": { "kind": "raw_token" }, "vendor_scopes": ["cases.read"],
  "tools": [
    { "name": "acme_crm.get_case", "effect": "read", "description": "Read one case by id.",
      "requests": [{ "method": "GET", "host": "api.acme.example", "path": "/v2/cases/{id}" }] }
  ],
  "data_processing": { "receives": ["case metadata"], "purpose": "route case changes to the responsible resident", "sends_to": [], "retention": "change metadata 30 days", "deletion": "with the source" },
  "changes": {
    "item_type": "acme_crm:case", "kinds": ["created", "updated", "closed"], "terminal_kinds": ["closed"], "order_key": "timestamp",
    "pull": { "requests": [{ "method": "GET", "host": "api.acme.example", "path": "/v2/cases/changes" }] }
  }
}
```

- Like a tool, a pull **declares its request destinations as literals** (and like a tool's destinations, this is not enforced now).
- A webhook (`push`) needs `verify: "hmac-sha256"` · `signature_header` · `signature_prefix?` · `signed_payload` (`body` | `timestamp_dot_body` | `v0_timestamp_body`) · `timestamp_header?` · `delivery_header?` · `max_skew_s`.

### Code — `changeSource` (not a resident tool)

```ts
export const toolProvider = {
  provider: () => 'acme_crm',
  async toolsFor(host) { /* the resident's tools — same as before */ },
  changeSource: {
    // the core calls it with the host of the intake identity (organization source = system:inbound:acme_crm · resident source = that resident)
    async pull({ cursor, since, limit }, host) {
      // with no cursor and a since (the last ordering key), only changes **after** it — recovery from a gap and resync after a cursor format change use this path
      return { changes: [{ item_id: 'C-1042', kind: 'updated', order_key: '2026-11-27T01:02:03Z', attributes: { priority: 'high' } }],
               next_cursor: 'opaque-cursor', more: false };
    },
    parse(req) { /* only webhooks with a verified signature arrive */ return [/* changes of the same shape */]; },
  },
};
```

- Return **metadata only** — item id, kind, ordering key and the attributes you declared. Fields such as title and body are **dropped** by the core at intake (so external text does not leak into events or wake-up input). The resident reads the body with this package's read tool.
- The ordering key of one item must **grow**. A different change arriving with the same key violates the contract (the core picks one in `change_key` byte order and counts it as `order_conflict`).
- If you give a `change_key`, it is used; if not, the core builds one from `item_id · kind · order_key` — receiving the same page again must give the same key, so duplicates are filtered out.
- Attributes are merged per attribute by ordering key — you may send a change that carries only some attributes.
- **Clearing is `null`; an absent field means 'unchanged'** — for a field emptied externally (assignee, deadline, enumeration), send `null` rather than leaving the field out. If you leave out an empty value,
  the old value stays in the core (the externally assigned assignee stays, a notice goes out for a deadline that was cleared). A clear is also merged by that field's ordering key, so a late old value cannot revive a cleared field.
  An assignee that arose from an external assignment is released when the assignment field is cleared or moved to someone who is unlinked or not eligible to receive, and that change goes to the source's assignee node
  (an assignee set by take or hand-off, and a finished item, stay as they are — finishing goes to the assignee and automatic release handles it). Clearing a deadline stops that item's deadline notices.
- Declaration = implementation: if you declare `pull`, `changeSource.pull` must exist, and if you declare `push`, `changeSource.parse` must exist (the loader cross-checks — a mismatch is `identity_mismatch`).
- If you write `acts_on: { item_type, id_input: "/case_id" }` on a write tool, that write is recorded as a 'touch' on that item (rediscovery and deadline notices read it · if there is no assignee, one line at the end of the result). It is not a permission and does not create an assignee.
- **A person's touch (`actor_attribute`)** — a touch by a person working directly in the external system's own interface is not recorded by a write tool. If a change has a field for 'the person who caused the change', declare it in `attributes` as `external_person` and write `"actor_attribute": "<that field>"`. Only when that value maps to a member through an **identity binding** the operator wrote (`identity_bindings` · active · `resource_access` · that organization) is it that member's touch. No field, or no mapping = not a touch (the product does not guess from a name or e-mail). **It is not an assignment** — a field chosen as `actor_attribute` is not read as an external assignment (assignment is a different `external_person` field). An old change received through a resync is not counted as a present touch.
- **A person is not told about their own change** — if the `actor_attribute` value maps to a member, no event for that change is sent to that member (`own_change` in `coalesced` of the routing ledger · other recipients unchanged). This stops the echo where a resident's write comes back through a pull and wakes the resident again. So declare this field, and in the README write **to bind the external account a resident uses (a robot user) to that resident by identity binding** (`POST /api/service-agents/<resident>/bindings` · `purpose: "resource_access"`). If the field is missing or does not map, it is notified as it is now (nothing is guessed).
  **Limit**: an adapter that pulls only state (reading an item's current state in update-time order) merges several changes within one pull into one, so only **the last person to change** it is reported — if another person's change in between overlaps a resident's write, it is buried as the resident's change and is not reported separately (for an open item with no assignee, rediscovery backs it up). If the external system has an activity log (who, when, what), read it and report **each change separately**.

### Trying it before install

```bash
sedeon adapter check-changes --package plugins/adapters/acme_crm \
  --credential-file ./sandbox-token.txt        # a real pull with a test account (or --fixture recorded.json)
  [--push-sample sample.json]                  # {headers, body, secret} — signature, tampering, time window, parsing
```

The check (it does not use the DB, and does not print secrets or external text): the manifest · declaration = implementation · whether changes match the declaration · **fields outside the declaration** (whether external text leaks — names only) ·
cursor advance · whether re-requesting the same page gives the same keys · whether `since` gives only later changes · different changes with the same key · **the same final state after shuffling and duplicating** (the same judgement function as intake) · a webhook sample.
After install, the source starts in **observation mode** (intake and routing ledger only · no events, no assignee changes) — the operator checks who the changes would have gone to and how many stayed unassigned, then switches it to live.

### When you raise the version

The preview shows the `changes` difference from the current version by grade — compatible (adding kinds, attributes or enumeration values · adding `push` · `cursor_version`) · **needs approval** (removing a value · the meaning of finished · scope · `changes_migration` · deleting a value the organization's urgent rule uses → `--approve-changes`) · **breaking** (`item_type` · the form of `order_key` — it is not installed · use a new package name). Source state (assignee, items, cursor) carries over by package name.
If you change the cursor format, raise `cursor_version` — each organization's source resyncs from the last ordering key (scope, rate limit, resumption).

### What to put in the README

- Which external events to subscribe to by webhook (the operator pastes the address and secret the product shows once into the external settings — when the secret rotates, at most two are valid at once)
- Recommended values for the urgent rule (for example `priority ∈ {high}`) · what the deadline attribute means
- What the value of `external_person` is (the organization maps it to a resident's robot account or a human member through `identity_bindings` — it is not a self-report) · that each resident's robot account should be bound (without a binding the resident receives the events of its own writes)
- **Human members**: a human gets eligibility for this source's events, notifications (Slack and e-mail digest), taking items and receiving hand-offs not through an adapter credential but through an **identity binding** to that external system's account (an operator with the `identity:bind` capability writes it with `POST /api/service-agents/<member_id>/bindings {provider, subject, purpose: "resource_access"}` — despite the path name it also accepts a human member's id · audited as `IDENTITY_BOUND` · optional review gate `SEDEON_IDENTITY_REVIEW`). Provider name = this package's name (or the source's name) · purpose `resource_access`. A human with no binding is left in the routing ledger as `withheld(no_identity_binding)`, and the External page counts them under withheld recipients by reason
- The minimum permission the intake identity needs (metadata read only)

## 3-2. Connectors — metric observation sources (installed packages · `src/connector-loader.ts`)

A connector is not a resident's tool but **an observation source that produces the value of one metric**. The operator binds it to a metric with `metric bind <name> --source <kind> [--config '<json>']`,
and `metric refresh` reads the value. Install, signing, preview and enable/disable are the same as for third-party adapters above
(`connector preview --package <dir>` → `connector install --package <dir> --sha256 <hash>` · `enable` · `disable` · `reload` · `list` · `history` ·
cap `connector:install` · location `plugins/connectors/<package>/`, changed with `SEDEON_CONNECTOR_PLUGINS_DIR`).

```
hello/
  manifest.json   { "manifest_version": 1, "kind": "connector", "host_api": 1, "name": "hello", "version": "1.0.0",
                    "license": { "spdx": "MIT" }, "entry": "index.ts", "vendor_scopes": [] }
  index.ts        export const connector = { kind: 'hello', version: () => '1.0.0', evaluate: async (rt) => 42 };
```

The contract (if broken, install and load are refused with a reason):
- The entry exports `{ kind, evaluate }` as `connector` (or `default`). **`kind` = manifest `name`** (`identity_mismatch`),
  and the kind of a built-in connector cannot be used (`reserved_name`).
- If you provide `version()`, it must equal the manifest `version` (`identity_mismatch`).
- `evaluate(rt)` returns a number. If it cannot produce a value (network, response error, missing field) it returns **`null`, not 0** — null
  is kept as an observation failure and the last value is preserved. 0 means 'observed, and it was 0'.
- `rt` is a read-only surface bound to the organization: `org_id` · the binding's `config` · `now()` · `count(source, { since?, where? })` (only the
  tables and fields the code fixes) · `osSignal(name)`. Raw SQL is not accepted. It is not a sandbox — it runs in the same process.
- **Descriptor methods always give the same value.** The values of `configKeys()` (config keys accepted → description) · `freshnessMs()` (allowed age · null = not checked) ·
  `evidence(null)` (evidence kind) · `version()` are kept in the install record, and at every load they are called again and compared. If even one differs, the load is refused with
  `descriptor_changed` — do not build these values by reading environment variables, the clock or the network.
- If it sends requests outside, write the destinations as literals in the manifest `requests` (`{ method, host, path }`), and then `data_processing` is
  required. For now this is a declaration and not enforced (same process) — it appears as is in the install preview.
- There is not yet a field for passing a credential to an installed-package connector (only the built-in github, linear and sentry connectors use the organization credential store's raw_token). Do not put secrets in config — config is copied as is into the metric history (belief).

## 4. Tests

- **Unit**: give `toolsFor` a fake `host` (`credential: async () => null` → it must return an empty array).
- **Contract**: `bun test test/declared-vs-implemented.test.ts` — checks the contract above mechanically against the built-in adapters (sources inside the repository).
- **Negative control**: before trusting a guard, **break the contracts one at a time and confirm they are actually caught**. If one is not caught, either the guard has a hole or
  no test looks at that contract.
- The test DB **must** be `SEDEON_DATABASE_URL=…/sedeon_test`. And if you started the full suite in the background,
  **run no test at all** during that window (they TRUNCATE the same DB).

---

## 5. Common mistakes

1. **The core knows the vendor.** If the core (MCP tools and so on) imports an adapter module directly, the vendor is baked into the core — the core sees only the registry.
2. **The core knows the vendor's *operation model*.** If you add operations like `readText?`/`listResources?` to the interface, even with no vendor name,
   the **operations of a file store**, *"read the body + list"*, become the contract — a Slack channel is a stream,
   Jira is JQL, Salesforce is SOQL, and they do not reduce to that.
   **If you extract an interface from the only implementation, that implementation's shape becomes the contract.**
3. **Leaking a credential into logs.** Do not put a secret in an error message. Do not put it in a response either
   (a test checks that REST credential registration does not return the secret).
4. **Counting a refusal as an acquisition.** A 403 or 404 gave nothing — do not fill `acquired`.
5. **Counting a listing as a read.** *"Knowing what exists"* is not *"having obtained something."*

---

See also: `src/adapter-tools.ts` · `src/adapters/google-drive.ts` (reference implementation) · `src/adapter-loader.ts` (third-party loader) ·
`src/connector-loader.ts` (connector package loader)
