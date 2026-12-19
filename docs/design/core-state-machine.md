# Core state machine

A draft for review. It proposes the shape of the persisted records and how they move between states. Field mappings per silo are deliberately out of scope.

Terminology is as defined in [GLOSSARY.md](../GLOSSARY.md).

## Three records

**`interaction`** — one thing someone did on a silo that concerns one of the user's own posts. Created by polling, normalized by an extension's pure `classify`/`normalize`, deduplicated on `(silo account, silo-native item id)`.

| Field | Notes |
| --- | --- |
| `id` | Internal. |
| `silo_account_id` | Which account saw it. |
| `silo_item_id` | The extension's stable native id. Unique with `silo_account_id`. |
| `interaction_type` | One of the six, or null when the extension classified it as not propagatable. |
| `author_identity` | The extension's comparable identity for the actor — the key for author records, blocklist matching, deduplication and other identity comparisons. |
| `body` | The normalized content, used to render the source page. |
| `published_at` | From the silo, not from when we saw it. |
| `content_hash` | Over the fields that matter for re-sending. Drives resend. |
| `deleted_at` | Set when the silo item disappears. |

**`source_page`** — the document served at the Webmention `source` URL. Separate from `interaction` because it has its own lifecycle and its own permanent URL.

| Field | Notes |
| --- | --- |
| `id` | Internal. |
| `opaque_id` | The permanent URL segment. Never changes. |
| `interaction_id` | The interaction this page describes. |
| `state` | `live` or `tombstone`. |
| `rendered_at` | For cache headers. |

**`target`** — one URL this source page has ever been sent to. Exists per `(source_page, target_url)` pair, and the pair is the idempotency key the spec's §3.2.4 assumes.

| Field | Notes |
| --- | --- |
| `source_page_id`, `target_url` | Unique together. |
| `state` | `unsent`, `sent`, `skipped`, `failed`, `error`. |
| `attempts`, `last_attempt_at` | Drives backoff. |
| `endpoint` | Discovered per send; re-discovered on resend per §3.1.4. |

The third record's existence is what makes §3.1.4 satisfiable: a target that is no longer linked from the page stays in the row set, so a page edit can re-send to it.

## Transitions

```
interaction observed ──► normalize ──► interaction_type?
                                          │
                        null ─────────────┴──► stored, no source page
                        one of six ──────────► source_page(live) minted
                                                     │
                                                     ▼
                                        targets computed from
                                        originals ∪ mentions
                                                     │
                        ┌────────────────────────────┴───────────────┐
                        ▼                                            ▼
                 new target rows                              target rows exist
                 state=unsent                                  but not in current set
                        │                                            │
                        ▼                                     left in place, state
              discover endpoint                                  unchanged (§3.1.4)
                        │
        ┌───────────────┼───────────────┬──────────────┬─────────────┐
        ▼               ▼               ▼              ▼             ▼
    no endpoint      2xx           4xx/DNS       5xx/timeout/429   refused
    state=skipped  state=sent     state=failed    state=error     address, or a
                                                       │         body over the
                                                       └─ retry   ceiling
                                                          with     state=failed
                                                          backoff
```

A refused address and a body past the transport's byte ceiling are settled rather
than transient, so they are `failed` alongside the 4xx and DNS cases: no retry
would change either one, and both need the operator to look.

Page content changes (`content_hash` differs or `deleted_at` set):

```
source_page(live) ──silo item edited──► recompute targets ──► re-send ALL rows
                                                              including
                                                              no-longer-linked ones
source_page(live) ──silo item deleted──► state=tombstone
                                          serve 410 Gone
                                          then re-send all rows
```

## Decisions this encodes

1. **A source page is minted per propa­gatable interaction, not per target.** One page, many targets. This matches §5.1's landing-page guidance and avoids one page per mention.
2. **Target rows are never deleted while the page lives.** They are the record of "previously sent", which §3.1.4 requires.
3. **`opaque_id` is minted once and stored** (Q20), so re-normalizing the same interaction never produces a second URL.
4. **The extension never sees a URL.** It produces identities and content; the core owns all URL construction (Q11).
5. **Deletion is a state on the page, not a deletion of rows.** The 410 plus re-send sequence needs both.

## Settled after review

- A source page **is** minted for an interaction whose target set is currently empty. Minting fixes the URL; waiting would mean that adding a mapping later changes a URL a receiver may already have seen.
- Endpoints are cached **per target domain** with a TTL, not on the target row. A receiver advertises one endpoint for its site, so a domain-level cache is both cheaper and closer to the specification's instruction to respect the target's cache headers. The key is the scheme and the host, plus a trailing `/` for a home page, so a site that advertises differently at `/` keeps its own answer. A miss — a page that advertises nothing — is cached as well, because silence is an answer too; a page that could not be read at all is not cached, so a receiver's bad minute does not become its answer for the next two hours.

## Still open

None. Field mappings per silo are implementation work, not design decisions.
