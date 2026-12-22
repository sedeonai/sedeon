# Writing a domain pack (for pack authors)

> Implementation: `src/pack-loader.ts` · `src/pack-apply.ts` · `src/needs.ts` · `src/pack-templates.ts`

## 1. What a pack does and does not do

A pack is **declared data**. It contains no code that runs. It puts things in front of an organization that it can **ratify** when it starts operating.

| What a pack does | What a pack cannot do |
|---|---|
| Places metric seeds as **proposed** metrics | Make anything active without ratification |
| Lets residents read KR **reference material** (templates) | Create KRs, objectives or a mission |
| Describes in sentences the **capabilities** the organization needs (the unit of ratification) | Install adapters or connectors, or tell anyone to turn them on |
| Shows role patterns as **non-binding reference** | Create or change caps, permissions, authority or residents |
| | Insert canon or beliefs, claim an evidence grade, or carry secrets |

- The product works fully with **zero** packs. A pack helps you start; it is not a precondition for operating.
- A pack's origin tier (official, community, local) and its signature **do not replace ratification**. Even with an official pack, the founder picks item by item.
- v1 packs have **no policy layer**. Operating policy such as an approval policy cannot be changed by a pack — the `policies` and `governance_defaults` keys
  are refused with `manifest_invalid` (issue code `unsupported_layer`).

## 2. Package shape, hash and version

```
<name>/
  manifest.json      required — section 3 below
  README.md          optional
  LICENSE / LICENSE.<ext>   optional
  signature.jws      optional — there is no publisher key index yet, so a signature does not prove the publisher
```
- **The package is flat**: subdirectories, symbolic links, hidden files (including `.DS_Store`), non-ASCII names and files outside the list above are refused before install (`package_path`).
- **Content hash** = a value the operator can reproduce from the package directory (it is kept in the install record):
  `find . -type f ! -name signature.jws | sed 's|^\./||' | LC_ALL=C sort | xargs sha256sum | sha256sum` (on macOS `shasum -a 256` gives the same result)
- **A version does not change after release**: installing different bytes under the same `package_id` + `version` is refused (`version_reused`). If you fix something, raise the version.
- There is no automatic update. The operator previews and installs a new version, and the founder chooses again. A needed-capability item in the new version inherits the
  earlier version's state **if its item hash is the same** — a closed decision (accepted, amended, rejected) carries over as that decision, and an open item stays on hold or undecided
  (`carried_open`). If the hash differs, the item is asked again.

## 3. manifest

### 3.1 Header (shared by all extensions — same as adapters and connectors)

| Field | Value |
|---|---|
| `manifest_version` | `1` |
| `kind` | `"pack"` |
| `package_id` | Optional · `official/<name>` or `community/<publisher>/<name>` (each part `[a-z0-9][a-z0-9_-]{0,63}`). `local/…` **cannot be written** — the install process adds local (an operator attestation) |
| `name` | `[a-z][a-z0-9_]*` — the pack name. It may differ from the last part of `package_id`. Whether two versions are the same pack is decided by the **install lineage** (the chain of versions with the same name in this deployment) — `package_id` is the origin that lineage claims |
| `version` | 1 to 64 characters |
| `license` | `{ "spdx": "…", "terms"?: "…" }` |
| `dependencies` | Optional · usually empty for a pack |
| `support` | Optional · a statement of the support offered (for community packs the publisher decides it) |

A pack has no `host_api` — for a pack the schema is the contract (only code packages declare a host contract version).

### 3.2 Body (layers)

| Layer | Fields | What it becomes |
|---|---|---|
| Introduction | `title` · `description?` · `contact?` | Shown on the install and apply screens |
| Metric categories | `metric_categories: [{ id, label?, description? }]` | Names that group metrics |
| Metric seeds | `metrics: [{ id, name, unit?, category, description?, source_kind?, source_config?, note? }]` | On apply, a **proposed metric** row — the founder must ratify it to make it active. Only name, unit and description are kept on the row — put the definition the ratifier needs to judge (subject, calculation) entirely inside description (500 characters or fewer). Category, note and a `source_config` that is not bound are not kept |
| KR reference | `kr_templates: [{ id, description, metric, direction?, example_target?, baseline?, kr_type?, note? }]` | **Reference material** that residents read. A KR proposal that comes from a template goes through the normal procedure (proposal, then authority ratification) |
| Needed capabilities | `needs: [{ id, statement, rationale?, direction, examples: [{ kind, name, package?, origin_tier, where, vendor_specific?, note? }] }]` | The **unit of ratification**. Acceptance is the judgement "this organization needs this capability"; it does not choose or install an implementation. `examples[].package` accepts only `official/…` and `community/…` — a local example leaves package empty · if `vendor_specific` is set, both reason and scope are required |
| Role patterns | `role_patterns: [{ id, title, description }]` | Text only — it creates no residents, caps or personas |

- `id` is unique within the pack. `kr_templates[].metric` must point to a `metrics[].id`, and `metrics[].category` to a `metric_categories[].id` (`dangling_reference`).
- `metrics[].unit` is stored verbatim (including leading and trailing spaces).
- `metrics[].source_kind` is a **suggestion** of an observation source:
  - If it is an internal aggregate among the product's built-in connectors (`system_derived`, for example `meeting_count`), it is bound to that metric directly on apply — only to metrics the apply **newly created**.
  - Any other kind (an installed connector, for example) is recorded only as a "suggested source"; binding it is a separate act by the operator or authority.
  - Even when bound, the connector sets the grade — a pack cannot claim an evidence grade (forbidden keys).
- A KR made from a `kr_type: "committed"` template must pass two checks to be ratified. **Evidence eligibility** (the metric's evidence grade is medium or higher)
  is a reason to refuse both at proposal and at ratification. **Measurability** (metric active, observation source bound, target present) is a warning at proposal and a refusal at ratification.
  And while a pack metric is still proposed, no KR on it can be ratified, whatever its type (`pack_metric_pending`). Internal-aggregate metrics are
  usually weak, so they do not fit committed — aspirational or learning fits there.
- `needs[].direction` is required — `acquired` (taken in from outside, for example reading items) or `produced` (sent out, for example replying). "Actual acquisition" is counted per direction (reported reads, reported writes).
- `needs[].examples` are **examples and alternatives**. There is no field that marks one as required, tells anyone to install it, or says "available". `origin_tier` is shown as **a claim the pack makes**. An official pack may also give a community implementation as an example (an example is not an endorsement).
- Limits: metrics and kr_templates ≤100 · needs ≤50 · examples ≤20 per need · metric_categories ≤20 · role_patterns ≤20 · manifest ≤512KB.

### 3.3 Forbidden keys (at any depth — wherever one appears, it is "not a valid pack")

| Group | Keys |
|---|---|
| Permissions | caps · cap · capabilities · permissions · permission · grants · grant |
| Authority | authority · authorities · endorse · endorsement · endorsed_by · ratify · ratified · ratified_by · approver |
| Residents and structure | residents · resident · agents · agent_id · members · org_nodes · nodes · directory_role · execution_profile · persona · system_prompt |
| Canon and belief | canon · canons · belief · beliefs · holder · confidence · stakes · canon_type · authority_level · falsification_condition |
| Bypassing ratification | status · active · enabled · install · installed · available · required · mandatory · accepted · auto_accept |
| Evidence | producer_kind · verifier_kind · evidence_grade · evidence_ceiling · source_class · evidence_confidence · evidence_rationale |
| Operating products | mission · objective · objectives · objective_ref · okr · okrs · krs · key_results · budget · owner |
| Secrets | credential · credentials · secret · secrets · token · tokens · api_key · password |
| Layers | policies · governance_defaults (layers v1 does not have — `unsupported_layer`) |

Inside `source_config` only the evidence keys are forbidden (connector parameters are left opaque).

### 3.4 Example

```json
{
  "manifest_version": 1,
  "kind": "pack",
  "package_id": "community/acme/example_ops",
  "name": "example_ops",
  "version": "1.0.0",
  "license": { "spdx": "CC-BY-4.0" },
  "title": "Example operations pack",
  "description": "What an organization starting operations can ratify first — metric seeds, KR reference, needed capabilities",
  "contact": "ops@acme.example",
  "metric_categories": [{ "id": "Outcome", "label": "Outcome" }],
  "metrics": [
    { "id": "m1", "name": "decisions_closed", "unit": "count", "category": "Outcome",
      "description": "Number of meetings closed with a decision within the period", "source_kind": "meeting_count",
      "source_config": { "outcome": "decided", "window_days": 7 } }
  ],
  "kr_templates": [
    { "id": "t1", "description": "Close more decisions each week", "metric": "m1", "direction": "increase", "kr_type": "aspirational" }
  ],
  "needs": [
    { "id": "n1", "statement": "Read items from an external work tracking system", "direction": "acquired",
      "examples": [{ "kind": "adapter", "name": "tracker", "origin_tier": "community", "where": "the publisher's repository" }] }
  ],
  "role_patterns": [{ "id": "r1", "title": "Reviewer", "description": "Reviews proposals — non-binding reference" }]
}
```

## 4. Origin tier

| `package_id` | Tier | Basis (`origin_basis` in the install record) |
|---|---|---|
| `official/<name>` | official — only when it carries a signature from the official key or its content hash is in the **official hash set the core pins** (otherwise it is refused as `official_unverified`). There is currently neither an official key nor a pinned hash, so `official/…` packs are refused on the product's install path | `signature` or `product_pinned_hash` |
| `community/<publisher>/<name>` | community — the **publisher is an unverified claim** (there is no publisher key index yet, so this holds even with a signature) | `publisher_claimed` |
| none | local — holds only as the installing operator's **attestation** (a reason is required · recorded against the token's principal). A pack that carries a signature is not local | `operator_attested` |

- Official packs live in a separate repository (`sedeon-extensions`), and whether a pack is official is decided not by that repository but by the **core** (official key, pinned hashes).
- A tier is a fact about origin, not a quality or safety score.

## 5. Install, apply, decide — who does what

| Step | Who | Cap | What happens |
|---|---|---|---|
| Preview · install · disable | Operator | `pack:install` | Judgement (schema, forbidden keys, paths, tier) → an install record (one version = one row). Nothing is in the organization yet |
| Apply | Founder | `mission:write` | Puts that version in this organization's **decision queue** (one link row per item — pack draft and hash). Metric seeds become proposed metrics |
| Decide an item | Founder | `okr:write` | Accept, amend, reject or hold. A metric is ratified or rejected (that record is kept in the metric history); a needed capability goes through the decision table. **Limit** — asymmetric: the metric layer has no hold verb (it simply stays proposed, with no record), and ratification has no reason or rule_id field — rule_id is kept only for needed-capability decisions |

- A needed capability shows **three states separately**: accepted ⊥ implementation chosen ⊥ actually acquired (counted per direction from reported reads and writes). No combined badge is used.
- If a resident has already proposed a metric with the same name, it is not absorbed into the pack item (it stays the resident's own proposal).

## 6. Common refusal reasons

| Reason | Meaning and how to fix it |
|---|---|
| `manifest_invalid` | Schema violation, unknown key, forbidden key, missing layer or broken reference — the message points to the path |
| `unsupported_layer` (an issue code of `manifest_invalid`) | `policies` or `governance_defaults` — layers v1 does not have |
| `package_path` | Subdirectory, link, hidden file or file outside the list — make the package flat |
| `kind_mismatch` | A code package was sent to the pack endpoint (or the reverse) |
| `signature_invalid` | The signature bytes do not match the content, or it was signed without a `package_id` |
| `official_unverified` | It is `official/…` but has neither an official-key signature nor a pinned hash |
| `version_reused` | Different bytes under the same version number — raise the version |
| `content_changed` | The bytes changed after the preview — preview again |
| `operator_not_authorized` | It is local and the operator's attestation (reason) is missing, or the caller lacks the install cap |
| `package_id_in_use` | Another name in this deployment has already recorded that `package_id` — one `package_id` belongs to one name only (a replacement within the same name is `replace_package`) |
| `package_replace_not_approved` | A pack with the same `name` is already installed under a different `package_id` — to swap it, approve the replacement with `--replace-package <current package_id>` |
| `reserved_marker` | The pack text contains a marker shaped like `[sedeon:…]` — only the host writes those |
| `need_retired` (decision) | A needed capability the founder retired is not revived by accepting or amending it in a new version — first revive it (`POST /api/needs/:id/revive`), or reject or hold it |

## 7. Where pack text is shown

1. **Pack text that residents read is an injection surface.** A community publisher is an unverified claim, yet that text can steer a resident's judgement.
   So a KR template is shown to residents only while its metric is active, together with a provenance label (tier and basis). A needed capability is shown to residents only
   once the founder has accepted it (and has not retired it). Applying alone shows neither. Role patterns appear in none of the resident's MCP
   tools; they are shown only as reference in the app's pack preview.
2. **An example's tier is the pack's claim.** The app shows the founder `needs[].examples[].origin_tier` as a claim the pack makes — even when it
   says 'official', it is not shown as verified ("says official — not verified").
3. **A different package with the same name.** `name` and the last part of `package_id` may differ, so a different package with the same `name` can arrive —
   it installs only with a replacement approval (`--replace-package`) (section 6, `package_replace_not_approved`).
4. **A committed template on a weak metric.** The app's pack screen warns the founder in advance that ratification will be refused ("This metric's evidence
   ceiling is weak — it cannot be ratified as committed").
5. **Limit — the language of the text.** The manifest has no language field (it does not say which language `title`, `description` and `statement` are in). v1 assumes one language.
