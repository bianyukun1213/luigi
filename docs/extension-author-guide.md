# Writing a luigi extension

A new application is a new `SiloExtension<Item>` implementation. The core owns classification policy, visibility, edit detection, target computation, source pages, and delivery; an extension supplies authentication, fetching, and pure normalization. The authoritative contract is [`src/extension/interface.ts`](../src/extension/interface.ts); implement it and register the object. This guide is the worked explanation; when it and the interface differ, the interface and its tests are authoritative. No core module needs to learn the application's name.

The worked example is [`reference-extension.ts`](../tests/support/doubles/reference-extension.ts). It talks to a recorded reference API over the injected HTTP client. [`hostile-extension.ts`](../tests/support/doubles/hostile-extension.ts) is the counter-example: it tries the prior art's shortcuts and must be refused. [`invariant-fixtures.test.ts`](../tests/support/doubles/invariant-fixtures.test.ts) exercises the reference fixture's core path: pure rules, credential flow, cursor, poll cadence, single-item refresh, and URL canonicalization. Optional hooks it does not implement (`fetchAvatar`, `fetchAuthorProfile`, `expandLinkUrl`, typed stream events, registration lifecycle, admin pages) are covered by the extension and core tests for those features.

## 1. Model raw items and write pure rules

Choose an `Item` type that holds only data an API response already contains. `classify(item, identity)` returns one of the six interaction types, `'silo-post'`, or `null`. `normalize(item, identity)` returns a `NormalizedItem` with the author identity, body, publication time, `siloPermalink`, links, the public flag, and optionally a stable native channel key. Both functions are synchronous and network-free; put thread expansion, quoted-post resolution, and reaction enumeration in `fetchItems`.

In the reference fixture, the application's relation words map into the core table in `referenceClassify`, and `referenceNormalize` turns one recorded response into a `NormalizedItem`:

```ts
export function referenceClassify(item: ReferenceItem, identity: SiloIdentity): Classification {
  switch (item.kind) {
    case 'post': return item.actor === identity.accountId ? 'silo-post' : null;
    case 'reply': return 'in-reply-to';
    case 'like': return 'like-of';
    // ...
    default: return null;
  }
}
```

The core rejects any value outside the closed table with `InvalidClassificationError` and renders nothing. The hostile fixture declares `quote-of`; the test shows that the rejection leaves no record and sends nothing. Return `null` for items with nothing to propagate, and let the core decide what `isPublic` implies.

`silo-post` is the structural classification for a top-level post fetched as a discussion subject: it is stored as a silo post and never becomes a source page. It is not an author-admission rule. Report a public interaction authored by the connected account or bot exactly as you report any other author's; the core's account blocklist is the only author-level refusal, and extensions do not apply their own author filter.

Exercised by: “the reference fixture maps recorded API items with pure classify and normalize” and “the hostile fixture type outside the closed vocabulary is rejected before rendering”.

## 2. Declare the credential flow, capabilities, bounds, and error mapping

The extension object declares:

- **`credentialFlow`** — one of the three closed shapes: `redirect` (`startUrl`, `scopes`), `pasteToken` (`label`, optional `hint`), or `pasteBotToken` (`label`, optional `hint`, `registrationUrl`). The CLI and admin callback render whatever is declared. An extension whose redirect silo issues a one-time authorization code implements the optional `exchangeAuthorizationCode(ctx, { code, state, redirectUri })`; the core stores the credential it returns and hands that to `deriveIdentity`, `fetchItems`, and `fetchItem`. Without that method the callback's code itself is stored as the credential. The reference fixture chooses a redirect flow with read-only scopes; its test starts the flow through the admin API, follows the authorization URL to its redirect, and checks that the account's identity came from the declared identity route.
- **`capabilities`** — declared, never probed by the core. `supportsSingleItemFetch` lets the core call `fetchItem` for a background source page refresh after a request for a live source page and when a mapping or startup recalculation would promote a dormant targetless interaction before its first page. A background refresh runs after the stored snapshot response, which a live page always answers with 200 or 304 and never 503: at most one refresh per interaction is pending or running (concurrent requests coalesce), at most two run at once across the process, and another refresh for an interaction is eligible only once 10 minutes have passed since its last finished refresh. These limits are fixed internal constants with no configuration setting, and the capability uses the existing `fetchItem` with no new extension method. `canEnumerateReactions` tells the core whether reaction enumeration is possible; `canBackfillHistory` records whether the application can reach past items. The reference fixture declares reaction enumeration and single-item fetch with no history backfill, a profile unlike the shipped applications. A test compares the declaration against every shipped extension in `createExtensionRegistry()`, so the distinction is checked as those land. Its single-item capability is observed when a source page refresh picks up an edit and a deletion.
- **`pollBounds`** — positive finite `minMs < maxMs`. The core owns the cadence policy inside them. The reference fixture declares 1 second to 30 days, outside the shipped applications' ranges; the same registry comparison checks that each shipped extension's bounds sit strictly inside the reference range. Its test lands a successful poll on the floor, backs off through the declared transient and rate-limited mappings, and reaches the ceiling on a permanently refused poll. An extension whose fetch holds a request open for new work declares the optional **`pollingMode: 'long-poll'`**; every successful poll then re-arms at `minMs`, including a quiet poll, while failures and rate limits keep the ordinary backoff. Omitting the field selects the adaptive `interval` mode.
- **`classifyError(error)`** — maps an error onto `disable`, `rateLimited`, `transient`, or `permanent`. The reference fixture returns `disable` for 401/403, `rateLimited` for 425/429, `transient` for 408, 409, 5xx, and non-`SiloError` failures, and `permanent` otherwise. Throw `SiloError` with the HTTP status (and an optional retry hint) from fetch methods so this mapping has a status to read.

Exercised by: “the reference fixture declares a redirect flow, a distinct capability profile, wide bounds, and its own error mapping”, “the reference fixture declaration differs from every shipped extension that is registered”, “the reference fixture connects through the redirect flow it declares and uses the injected client”, and “the reference fixture poll bounds and error mapping shape the cadence from its floor to its ceiling”.

## 3. Authenticate and fetch with the injected services

Every async extension method receives `ctx` (`fetch`, `signal`, `logger`, and optional `avatarsEnabled`). Use `ctx.fetch` for all HTTP; the core's client already carries timeouts, rate limiting, response ceilings, and the network-safety rules. Hold no state between calls: the core stores the cursor and the encrypted credential. `ctx.avatarsEnabled` is true only when the operator configured avatar storage; when it is absent or false, do no avatar network work (candidate downloads, photo or chat lookups, file-path lookups, deferred avatar fetch) and still supply the text `authorProfile` fields. The flag carries no storage settings.

- **`deriveIdentity(ctx, credential)`** returns the account's `SiloIdentity`. When the connected account can appear as an author on its silo, `accountId` equals that account's canonical author identity as a string; an extension whose connected accounts never author items keeps a stable account identity of its own choosing. Equality concerns the string value and creates no author record until an interaction is recorded. The reference fixture sends the credential as a bearer header to its identity route. The core calls this once when connecting.
- **`fetchItems(ctx, identity, credential)`** returns `{ items: [{ itemId: siloItemId(item.id), item }], nextCursor?, stream?, lossWindows? }`. `ctx.cursor` is opaque; pass it to the application's API verbatim. Return `nextCursor` to persist the next mark, omit it to leave the stored cursor untouched, or return `''` to clear it. Return optional `lossWindows` to report periods in which the application discarded interactions before the extension could read them; each window has `from` and `to` dates and an extension-worded `reason`. The core persists and displays these windows on the account. The optional ordered `stream` is described under [Channel keys and blocklist policy](#channel-keys-and-blocklist-policy). The reference fixture sends the cursor as a query parameter and the decrypted credential as a bearer header; its test checks both and sees the next poll resume from the stored cursor.
- **`fetchItem(ctx, identity, id, credential)`** returns `{ kind: 'ok', item }`, `{ kind: 'deleted' }`, or `{ kind: 'unavailable' }`. For a live source page, a background source page refresh applies the result after that request's stored snapshot has been served: `deleted` tombstones the permanent page with 410 and re-notifies its targets, while `unavailable` leaves the stored snapshot in place and is retried by a later eligible refresh after the 10-minute TTL without notifying. A live source page is always answered from that stored snapshot and never returns 503; a thrown fetch error keeps the snapshot in the same way and is logged as a failed refresh. `supportsSingleItemFetch` is the existing capability that enables this path, with no new extension method and no configuration setting for the refresh limits; each refresh follows the per-interaction single-flight, 10-minute TTL and process-wide limit of two described under `capabilities`. The core also calls `fetchItem` for a dormant targetless interaction before its first page when a mapping or startup recalculation would promote it: there `deleted` records a gone interaction with no page, target, tombstone or notification, and `unavailable` defers promotion to a later recalculation. An extension that does not support single-item fetch proceeds optimistically from stored interaction data for that promotion. The reference fixture treats 404/410 as deleted and other failures as unavailable; its test observes a source page refresh following an edit and a deletion.
- **`canonicalizeSiloUrl(url, identity)`** returns a stable `SiloItemId` only for URLs belonging to this account's application, and `null` for any other origin. A silo identifier may contain any characters because the core builds the source URL from its own opaque identifier. The reference fixture's item permalink round-trips to its silo item id; foreign origins and non-item paths return `null`.

Exercised by: “the reference fixture canonicalizes only URLs on its own application origin”, “the reference fixture poll runs through the shared pipeline with the decrypted credential and its cursor”, “the reference fixture single-item capability is honoured when a source page is rendered”, and “the hostile fixture cannot influence a permanent source-page URL through its identifier encoding”.

### Link wrappers and link destinations

An extension may recognize a **link wrapper** — a silo-published URL whose destination is carried inside it, such as a Telegram Instant View link — and return its **link destination** by implementing the optional, pure, synchronous method:

```ts
expandLinkUrl?(url: string, identity: SiloIdentity): string | null;
```

Read the destination from the URL itself, with no network request: follow no redirects, fetch nothing, and unwrap only one layer. Return one absolute destination URL for a wrapper the extension recognizes, or `null` for every other URL, including a malformed wrapper. The core binds the connected account's identity and calls the method for every `LinkRef` before own-site matching. An omitted method and a `null` return both mean the published URL is used unchanged as the candidate. Any returned string is the candidate after trimming, so an empty or whitespace-only return produces no own-site target.

The returned destination is trimmed of surrounding whitespace and otherwise kept exactly as returned; the core does not re-encode, canonicalize or rewrite it. The core still owns the own-site decision, direct-target deduplication and role priority, mapping lookup, source page rendering and delivery. The stored `LinkRef` keeps the published wrapper URL, normalization output and the content hash stay raw, and syndication mapping triggers still compare the published reply-to, quoted-post, permalink and silo-copy URLs with `canonicalizeSiloUrl`. Target computation applies the expansion whenever it runs from stored links, including recording an observation, rendering a stored source page, a source page refresh and the startup recalculation.

Exercised by: “a link wrapper expands to its link destination before own-site matching”, “a resolver returning null leaves the published URL as the candidate”, “a resolver returning an empty or whitespace-only string yields no candidate instead of falling back”, “a wrapper whose destination is on a foreign site produces no target”, “wrappers and a plain link to the same destination dedupe under the existing role priority”, “mapping triggers compare the raw silo-published URL under the existing canonicalizer” and “a mapped target and a resolved direct target naming the same URL merge under role priority” in [`targets.test.ts`](../tests/core/targets.test.ts); “recording an observation computes targets from the resolved link destination while storing the raw link and hash” and “a source page refresh resolves the edited stored wrapper link and adds the decoded target” in [`pipeline.test.ts`](../tests/core/pipeline.test.ts). The Telegram Instant View implementation itself is exercised by [`telegram.test.ts`](../tests/extensions/telegram.test.ts).

An extension that omits `expandLinkUrl` keeps its current target computation. See [ADR-0033](adr/0033-resolve-link-wrappers-when-computing-targets.md).

### Author profiles and avatars

An extension may enrich the normalized interaction with `authorProfile`:

```ts
export interface AuthorProfile {
  readonly displayName?: string; // trimmed; omit when empty
  readonly handle?: string;      // e.g. "@username"; omit when empty
  readonly profileUrl?: string;  // absolute http(s) URL from the silo
  readonly avatar?: AuthorAvatar;
}
export type AuthorAvatar =
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array; readonly mediaType?: string }
  | { readonly kind: 'descriptor'; readonly descriptor: string };
```

Every value is untrusted silo text: the core trims and escapes it when rendering. Omit missing values so the source page can fall through display name, handle, then author identity for the visible name and page title. `authorIdentity` is the stable comparable key the core uses for author records, blocklist matching, deduplication and other identity comparisons; its value stays unchanged when presentation fields change.

`normalize` must remain pure and synchronous. Download avatar candidate bytes during `fetchItems` or `fetchItem`, using only `ctx.fetch` so the core's timeouts, redirects, response ceiling and address or proxy routing apply, then carry the result on the item into normalization. Do this avatar work only while `ctx.avatarsEnabled === true`; otherwise skip every avatar request while still mapping the text profile. A temporary download failure can be carried as a small retry descriptor instead of failing the poll or blocking Webmention delivery. A missing, invalid or oversized image leaves only the avatar absent; the text profile remains. Profile data is a per-interaction snapshot, and a profile-only change refreshes the page bytes and ETag without triggering Webmention redelivery.

Avatar and profile resolution follows the same path for every author, including the connected account and the Telegram bot. Do not skip it because an author identity matches the connected identity.

A descriptor is extension-owned and stored durably with the interaction's avatar job. Keep it small and credential-free: a public URL, or a silo-native user or file identifier the extension can resolve again. Never put a bearer credential, access token, bot token or a token-bearing download URL in a descriptor, job, log entry, error message or page. Errors thrown from fetch or avatar code must be redacted the same way.

To let the core retry a download after the poll finishes, implement the optional method:

```ts
fetchAvatar?(
  ctx: ExtensionContext,
  identity: SiloIdentity,
  authorIdentity: string,
  descriptor: string,
  credential: string,
): Promise<DeferredAvatarResult>;

export type DeferredAvatarResult =
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array; readonly mediaType?: string }
  | { readonly kind: 'unavailable' };
```

The core calls it with the stored descriptor and the account's current decrypted credential, so a reconnected account uses its fresh credential. Use only the injected `ctx` client. Return candidate bytes, or `{ kind: 'unavailable' }` for a permanently missing or invalid image so the job is discarded. Throw for transient transport, rate-limit or server failures so the core retries with exponential backoff and no attempt cap. Validate or reject a malformed descriptor as `unavailable` without making a request.

The core, not the extension, owns the final rules: it accepts only JPEG, PNG, WebP or GIF verified from the image bytes of at most 1 MiB, computes the SHA-256, uploads to the operator-configured S3-compatible storage, constructs the public avatar URL and stores snapshots. Pure contract helpers are re-exported from `src/extension/interface.ts`: `AVATAR_MAX_BYTES`, `inspectAvatarImage`, `avatarExtensionFor`, `RESPONSE_TRUNCATED_HEADER`, the avatar types, `walkHtmlElements`, and `decideObservationAdmission`. Import them from there with the rest of the seam. Extensions never see storage settings and never construct a `luigi` URL. An extension with no `authorProfile`, no avatar or no `fetchAvatar` remains valid; its interactions render the existing identity fallback.

### Refreshing an author by native id

To let the core refresh an author's profile without refetching each interaction, implement the optional method:

```ts
fetchAuthorProfile?(
  ctx: ExtensionContext,
  identity: SiloIdentity,
  authorNativeId: string,
  credential: string,
): Promise<AuthorProfileResult>;

export type AuthorProfileResult =
  | { readonly kind: 'ok'; readonly profile: AuthorProfile }
  | { readonly kind: 'unavailable' };
```

The core calls it with the stable `authorNativeId` an earlier normalized interaction supplied and the chosen account's current decrypted credential. Look the author up by that native id using only the injected `ctx.fetch` (for Mastodon, `GET /api/v1/accounts/<numeric id>` on the configured instance; for Telegram, the Bot API `getChat` method). A handle is mutable and is never the lookup key. Telegram supplies the shared sender-to-key interpretation for all four effective sender kinds: `private:<user id>` for users and bots, `group:<dialog id>` for basic groups, `supergroup:<dialog id>` for supergroups (including anonymous administrators), and `channel:<dialog id>` for broadcast channels, where each dialog id is the Bot API chat id and each author identity is `telegram:` plus that native id. Older bare numeric native ids are not aliases. The built-in Telegram extension looks up all four kinds with `getChat`. A `private:` author uses its positive user id, requires the returned chat to be `private`, maps the user's first and last name and username, and keeps the existing ChatFullInfo photo then `getUserProfilePhotos` avatar fallback. A `group:`, `supergroup:` or `channel:` author uses its negative dialog id, requires the returned ChatFullInfo id and type to agree with the key, and maps title and optional username to the same display name, handle and profile link live comments use. Its only avatar candidate is the returned chat photo; an absent photo returns a successful text profile with no avatar candidate so the last uploaded avatar stays in place. A returned id or type mismatch, or a malformed answer, is a retryable 502 service error that writes no profile fields and does not mark the author unavailable. Return `{ kind: 'ok', profile }` with the author's current `AuthorProfile`; absent text fields clear the stored values, while a missing avatar candidate keeps the last uploaded avatar. Return `{ kind: 'unavailable' }` when the silo permanently reports the author missing or disabled: for Telegram this is a definitive missing chat, deactivated account, or a Bot API answer that the bot was kicked from, removed from, or is no longer a member of the chat. The core marks the author unavailable, keeps every stored snapshot, cancels pending avatar work so automatic avatar retries stop, and stops automatic refresh until a later success clears the mark. Throw for a retryable failure (transport, rate limit, server error, invalid token) so the core backs off and retries. `ctx.avatarsEnabled === true` gates every avatar network request exactly as for the fetch methods; with it absent or false return the text profile only. Keep the credential out of URLs, descriptors, error messages and logs. An extension without `fetchAuthorProfile` remains valid: its authors stay recorded and listed but cannot be refreshed.

### Channel keys and blocklist policy

A normalized interaction may carry an optional `channelKey`: the extension's stable, opaque, non-empty native key for the channel the interaction belongs to. Supply it when the silo has a channel structure; omit it when the silo has none, and the core falls back to the authenticated silo account's stable `identity.accountId` as the native key. Only omission triggers that fallback: a supplied key is used verbatim, and a supplied blank key is rejected. The same channel must yield the same key across polls, restarts, and edits; a mutable display name, username, or URL is never a substitute.

Telegram supplies `channel:<channelChatId>` from the subject channel post's channel chat id. Every comment in that channel's linked discussion group, including nested replies, carries the same key as the channel post, so all of them share the scope `telegram:channel:-1001111`. A bot serving several channels gives each channel its own key. Telegram author identities are `telegram:private:<user id>` for users and bots, `telegram:group:<dialog id>` for basic groups, `telegram:supergroup:<dialog id>` for supergroups, and `telegram:channel:<dialog id>` for broadcast channels (for example, a channel sender under dialog id `-1003333` has native id `channel:-1003333` and identity `telegram:channel:-1003333`). The connected bot's **silo account identity** is its canonical `telegram:private:<bot user id>` author identity. Legacy bare numeric identities are not aliases and match nothing. Mastodon omits the key, so its scope is the account's stable identity such as `mastodon:mastodon:instance.example:123`; an aliased extension such as `mastodon-work` gives the distinct scope `mastodon-work:mastodon:instance.example:123`.

The core owns blocklist policy, and the account blocklist is its only author-level admission rule. A normalized interaction still carries its per-channel (or account-scoped) key; the core refuses a newly observed interaction when its author identity matches either an entry in that channel scope or an **extension-wide blocklist entry** under the reserved native channel key `*` for the same extension id. Such a wildcard entry covers every channel scope of that extension, including channels discovered later, and never matches another extension or another author identity. The refusal, examined explanation and log keep the existing blocklist reason and report the interaction's own channel scope.

Operator management accepts the wildcard scope `<extensionId>:*` only for an extension that declares `capabilities.supportsExtensionWideBlocklist: true`. Without that declaration, add, remove and list management reject a wildcard scope with the ordinary blocklist validation error; exact scopes keep working. The built-in Telegram extension declares support so `telegram:*` is accepted; Mastodon and fixture extensions default to no wildcard input. Declaring the capability changes management acceptance only: admission always consults any stored extension-wide entry for the interaction's extension. Account-control requests reported through `FetchResult.stream` are applied by the core's atomic transitions for every extension id, independent of this management declaration.

An extension may report an ordered account-control request alongside ordinary fetched items. Leave `FetchResult.stream` absent and use `items` for the original item-only shape; an extension that needs an order between items and controls fills `stream` with `{ kind: 'item', item }` and `{ kind: 'account-control', request }` entries, where the request carries the authenticated sender's canonical `authorIdentity`, a `disable` or `enable` intent, and optionally an extension-owned opaque `replyRef`. The core consumes the stream sequentially, derives the extension from the polled account, applies the blocklist transition itself and computes one of the four outcomes. It then calls the extension's optional `writeAccountControlConfirmation(ctx, identity, request, outcome, credential)` with the original request and outcome; the extension owns localized text selection, Bot API shapes and redacting its own confirmation diagnostics. Confirmation failure never undoes the transition. The extension still receives no blocklist-reading capability and never parses, stores or changes blocklist state itself.

An extension may also report a read-only `{ kind: 'account-status', request }` entry for a sender who asks for their current extension-wide blocklist state. The request carries the authenticated sender's canonical `authorIdentity` and optionally an extension-owned opaque `replyRef`. The core consumes the entry at its stream position, never counts it as a fetched item and never writes blocklist state for it. It reads whether the exact reserved `*` entry exists for that author and the polled account's extension, computes `enabled` or `disabled`, and calls the extension's optional `writeAccountStatusReply(ctx, identity, request, status, credential)` with the original request and computed status; a per-channel row alone reports `enabled`. The extension owns wording and the silo API call, and the core never learns the command syntax or message shape. The read is authoritative: a thrown repository read propagates before the cursor is saved so the batch retries with no reply written. A missing write-back is warned and the event consumed; a thrown write-back is caught and logged with metadata only so later stream elements continue.

An extension may also fill `FetchResult.stream` with `{ kind: 'configured-reply', request }` entries for extension-owned replies that are independent of blocklist state, such as a read-only help reply. The request carries the authenticated sender's canonical `authorIdentity`, an extension-owned `replyKind` discriminator the core may log, and optionally an extension-owned opaque `replyRef`. The core consumes the entry at its stream position, never counts it as a fetched item and never performs a blocklist read, write or outcome computation for it. It calls the extension's optional `writeConfiguredReply(ctx, identity, request, credential)` with the original request; the extension selects any configured wording, performs its own silo/API call and owns redaction of its diagnostics. An extension without the method is warned and the entry consumed; a thrown write-back is caught and logged with metadata only so the poll and later stream elements continue. Extensions that never emit configured replies remain valid, and `items` still lists ordinary fetched items only.

An extension that owns external registrations derived from its own configuration (for example, per-language bot command menus) may implement the optional lifecycle pair `desiredRegistrations(identity)` and `applyRegistration(ctx, identity, key, desired, credential)`. The keys are opaque to the core; the extension decides what each key means and performs its own silo API call, throwing on failure with its own token-redacted diagnostics. `desired` true registers or overwrites the key; false removes it. The core schedules reconciliation for every connected account at service startup and after successful connect, reconnect or token replacement, reasserting every desired key with the current credential and resetting in-process retry state. On later polls the core retries only keys whose failure it classified as `transient` or `rateLimited`, per account and key. A `permanent` failure or a `disable` disposition is permanent for that registration only: it is logged for operator action, not retried on every poll, and never disables the account or affects polling, blocklist state or delivery. It is attempted again after restart or reconnect. The key `'default'` names the fallback registration, is always reasserted and is never removed; an extension must make `applyRegistration(..., 'default', false, ...)` a no-op.

After `applyRegistration(..., key, true, ...)` succeeds for a non-default key, the core records the key in a durable repository ledger keyed by the extension id and the extension's stable `identity.accountId` (for Telegram, the bot's `telegram:private:<bot user id>` identity). The record is independent of the account row, update cursor and credential, so it survives restart, disconnect, reconnect and token replacement. When a recorded key is no longer returned by `desiredRegistrations`, the core calls `applyRegistration(ctx, identity, key, false, credential)` for it until the call succeeds, then prunes the ledger row; the row is never removed on configuration change alone. Both reassertion and cleanup use the current credential; a disconnected account keeps its ledger rows and finishes pending removals when it reconnects. The core never records or removes `'default'`, never asks for removal of a key it never recorded, and never removes anything for an account whose extension lacks the lifecycle pair. A failed ledger write after a successful set or delete keeps the work pending and a later poll repeats the idempotent call, so extensions must tolerate repeating a successful set or delete and must make `desired` false safe when the external registration is already absent. Ledger failures never fail the account, poll, startup or connect.

Extensions do not read or write blocklists, do not filter their own items by author, and receive no blocklist capability. Report the connected identity's public interactions exactly as any other author's, and leave author admission to the core: keep only the silo's structural rules, such as classifying a top-level post as `silo-post` and a direct comment as `in-reply-to`. Keep reporting `isPublic` as the silo sees it: classification, non-public refusal and Telegram direct-comment eligibility are separate gates, and the core then refuses a blocked author's newly observed interaction before creating any record, source page, author record, avatar job, or target. Existing recorded interactions stay untouched by a later block, and adding or removing an entry never alters an existing page, ETag, target or delivery.

## 4. Register it

Add the extension to `createExtensionRegistry()` in [`src/extensions/index.ts`](../src/extensions/index.ts) when it ships with `luigi`. Tests register fixtures directly:

```ts
const registry = new ExtensionRegistry();
registry.register(extension);
```

The pipeline, scheduler, admin surface, and CLI discover everything through `SiloExtension`. Keep application names and application-specific conditionals under `src/extensions/`; the boundary test walks the rest of production `src/` and fails on any application name. It also checks that the shared reference and hostile fixtures reach production only through the extension seam. `tests/structure.test.ts` keeps test code under `tests/` and production code from importing it.

The shipped `createExtensionRegistry(settings)` registers only the enabled
extensions. An operator removes an extension from a start with
`extensions.<id>.enabled: false` in configuration; the switch defaults to `true`
and applies uniformly to `mastodon`, every configured `mastodon-*` alias and
`telegram`. Each alias is an independent extension with its own switch,
credential, schedule and secret variable. Configuration keys still decide which
extensions exist: `enabled` only removes an extension, and unknown keys stay
ignored.

Enablement is core-owned startup configuration, read once by configuration
validation, deployment-secret resolution and the registry factory. It is not an
extension option: the core never passes `enabled` into the options an extension
receives, and an extension must not carry its own enable flag, runtime toggle or
persisted enablement state. The core decides every extension surface by
registry membership alone. When your extension is disabled it is absent from the
registry: it is not validated and its deployment secret is not required, no
extension method or registration is called, its admin pages, routes, client
modules, CLI commands and help entry do not exist, and its connect and OAuth
entry points answer as unknown. A request already in flight may finish.

Nothing your extension stored is deleted while it is disabled: accounts,
credentials, cursors, `nextPollAt`, authors, interactions, source pages,
targets, registration ledger rows and avatar jobs stay stored. Core-owned work
continues over those records, including serving stored source pages, delivering
recorded Webmentions, own-site discovery and the core admin pages. Existing
blocklist entries stay listed, removable and effective while new ones under a
disabled extension's scope are refused. Disabling makes no cleanup request to
the silo, so external state such as command menus stays in place. On a later
enabled start the core resumes from the retained state: overdue polls are
immediately due, the extension records loss windows by its own rules,
registrations reconcile from the ledger and avatar jobs resume. Keep your
extension able to resume from stored state for this reason, and do not schedule
side work of its own outside the core-managed operations.

Swapping in either fixture means registering it as the chosen extension. The reference fixture's tests drive the ordinary `Pipeline`, `PollScheduler`, `AdminSurface`, and `LuigiHttpServer`; the hostile fixture uses the same `ExtensionRegistry.register` and the same pipeline. Neither needs a core branch.

Exercised by: “no application name appears in the source tree outside the extensions area” and “the fixtures depend only on the extension seam, and no production module imports a fixture”.

## 5. Contribute an admin page and JSON routes (optional)

An extension may contribute its own admin pages and JSON routes through the optional `admin?: ExtensionAdmin` field of `SiloExtension`. The host contract lives in [`src/extension/admin.ts`](../src/extension/admin.ts) and its types are re-exported from [`src/extension/interface.ts`](../src/extension/interface.ts); import them with the rest of the seam. The core invokes the contribution once while building the admin surface, for enabled extensions only. A disabled or unregistered extension contributes no page, no client module and no JSON route; its addresses answer 404. An extension tab exists whenever its extension is enabled, independent of whether any account is connected.

The seam also exports `isAccountConnected(account)` and `siloAccountConnection(account)` for routes that display or select saved accounts. They read stored connection state only: the credential is non-empty, the account is not disabled and it has no recorded credential error. This state stays true while the extension is disabled, and checking it never decrypts the credential. Silo-facing core work composes this fact with the enabled-extension registry and the operation's own capability and scheduling requirements.

```ts
import { fileURLToPath } from 'node:url';
import type { ExtensionAdmin } from '../extension/interface.ts';

const admin: ExtensionAdmin = {
  directory: fileURLToPath(new URL('./admin/', import.meta.url)),
  pages: [
    {
      id: 'history-import',
      label: 'History import',
      after: 'interactions',
      render: () => ({
        title: 'History import',
        body: '<h1>History import</h1><section data-history-import-root></section>',
        client: 'history-import.js',
      }),
    },
  ],
};
```

- `pages` declares one tab per page. `id` is unique within the extension, `label` is the tab text, and the optional `after` names a core tab: `accounts`, `interactions`, `authors`, `blocklist`, `mappings`, `tasks` or `own-sites`. An absent `after` puts the tab at the end of the core tabs. Core tabs keep their fixed order; extension tabs follow the chosen anchor in registry order and, within one extension, declaration order. Duplicate page ids or paths, an unknown anchor or an invalid client entry fail startup.
- The core fixes the page address to `<adminRoot>/<extensionId>/<pageId>`; an extension never claims a top-level admin path. Each tab is a separate full HTML document loaded by ordinary navigation, so HTML `id` values are scoped to one document. Two aliases contributing the same page id still get two tabs and two documents. One page maps to one tab.
- `render()` supplies the page `title`, the `body` HTML fragment and the `client` browser module entry. The core wraps the fragment in the shared Eta admin layout with navigation, styles, admin authentication and the module script tag. Keep the body data-free: it holds empty mount points, and the page reads its data through the Admin JSON API (ADR-0035) with the same-origin HttpOnly cookie. Telegram's History import page uses the existing `/api/telegram/imports` operations.
- `directory` is the extension's own admin directory on disk; `client` is an entry relative to its `client/` subdirectory. The core serves a declared entry at `<adminRoot>/<extensionId>/client/<client>` behind admin authentication with the existing path-escape protection. Only client entries declared by pages of registered extensions are reachable; other files in the admin directory stay unreachable.
- The core admin browser toolkit ([`src/http/client/shared.js`](../src/http/client/shared.js)) is published to extension pages as the bare module specifier `luigi-admin-toolkit`. The shared layout emits an import map before the page's module script, mapping that specifier to `<adminRoot>/client/shared.js` behind the same admin authentication. Import the toolkit's helpers from this specifier; the configured admin root and the client entry's directory depth stay core-owned. The toolkit owns admin-root URL joining, same-origin cookie requests and errors, session-expiry and ordinary notices, safe DOM construction, and local timestamp formatting. It is the only core browser module an extension browser module may import.
- Browser modules are native ES modules and stay extension-owned. Scope the client to its own mount through `data-*` attributes such as `[data-history-import-root]`, read the configured admin root from the layout's `data-admin-root`, render untrusted text through DOM text APIs, and prefix ids of repeated components within one page. Core chrome uses data attributes and reserves no reusable id.

Exercised by: “core orders extension admin tabs after their anchor, in registry order, with the default at the end”, “duplicate extension admin page ids or paths fail startup”, “a registered extension page is a full admin document at its fixed address with shared layout, navigation and client entry”, “only declared extension browser modules of registered pages are served behind admin authentication”, “two aliases contributing the same page render two separate full documents and tabs without id conflict” in [`admin-navigation.test.ts`](../tests/http/admin-navigation.test.ts) and [`admin-extension-pages.test.ts`](../tests/http/admin-extension-pages.test.ts), and “Telegram declares History import after Interactions with an empty body mount” in [`page.test.ts`](../tests/extensions/telegram/admin/page.test.ts).

### Contribute JSON routes

The same `admin` contribution may implement `routes(host)`. Core calls it once with an `ExtensionAdminRouteHost`: the fixed `extensionId`, the configured `adminRoot`, the running `pipeline`, `repository`, enabled-extension `registry`, canonical `ownSites` and the admin clock `now()`, plus two registration operations. `host.registerRoute(route)` declares one route and `host.addSchema(schema)` registers one reusable TypeBox component referenced by `$ref`.

```ts
import { Type } from '@sinclair/typebox';
import { AdminHttpError, EmptyQuerySchema, ErrorEnvelopeRef } from '../extension/interface.ts';
import type { ExtensionAdmin } from '../extension/interface.ts';

const WidgetSchema = Type.Object(
  { id: Type.String() },
  { $id: 'Widget', title: 'Widget', additionalProperties: false },
);

const admin: ExtensionAdmin = {
  directory: fileURLToPath(new URL('./admin/', import.meta.url)),
  pages: [],
  routes(host) {
    host.addSchema(WidgetSchema);
    host.registerRoute({
      method: 'GET',
      path: '/widgets/:widgetId',
      schema: {
        tags: ['Widgets'],
        summary: 'Read one widget',
        operationId: 'getWidget',
        params: Type.Object(
          { widgetId: Type.String({ pattern: '\\S' }) },
          { additionalProperties: false },
        ),
        querystring: EmptyQuerySchema,
        response: {
          200: Type.Ref(WidgetSchema),
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          404: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
      handler(request) {
        if (request.params['widgetId'] === 'missing') {
          throw new AdminHttpError(404, 'no such widget');
        }
        return { id: request.params['widgetId'], undeclaredField: 'stripped' };
      },
    });
  },
};
```

`route.path` is relative to the extension's own namespace: `/widgets/:widgetId` registers at `<adminRoot>/api/<extensionId>/widgets/:widgetId`. Core injects the admin root and `/api/<extensionId>` prefix and keeps the top-level `/api` namespace and every core resource family. A path must begin with `/` and must not name `/api/...`, use `.` or `..` segments, or carry a query, hash, whitespace or percent escape. Registering outside the namespace or registering the same method and path twice inside one extension fails startup; extension prefixes make collisions across extensions impossible. The handler reads `request.params`, `request.query`, `request.body` and `request.headers`, and chooses a status or response header through `reply.code()` and `reply.header()`. Throw `AdminHttpError` for a public domain failure. `prepare(request)` optionally adjusts the request after body parsing and before validation, such as accepting an absent body as `{}`.

The extension owns the TypeBox schemas and their coverage duties:

- Every route declares a `response` map with a meaningful schema for each contractual status: a success status, `400`, `401` and `default`, using the shared `ErrorEnvelopeRef` for failures. A JSON-body `POST`, `PUT` or `PATCH` also declares `413` and `415`. Path parameters declare a closed `params` schema with the non-blank `pattern: '\\S'`; every operation declares a closed `querystring` schema and any JSON body a closed `body` schema. Request validation, response serialization, the shared error envelope, and authentication are the same core Fastify gates that cover core routes; undeclared handler fields never reach the wire.
- A raw-body route such as a ZIP upload declares `rawBody: { mediaType, bodyLimit }`, `bodyLimit` and a `swaggerTransform` describing the raw media type, and omits `body` so JSON schema validation never inspects the bytes. `request.body` then arrives as a `Buffer`.
- The route-coverage gate walks every registered `/api/*` operation, including every built-in extension route, and a missing schema or response contract fails. OpenAPI generation registers every built-in extension's admin pages and routes through the documentation surface, independent of any deployment's enabled set. Core adds the `extension:<extensionId>` operation tag, the `x-luigi-extension` owner and `x-luigi-available-when` condition, and states in the description that the route belongs to its extension and is available while that extension is enabled.
- Extensions import only the extension interface, the admin and CLI host contracts, and their own helpers. Generic core rules and schema pieces an admin route needs are re-exported from `interface.ts`: `computeTargets`, `resolveChannelScope`, `ownSiteDomainsFrom`, `AdminHttpError`, `EmptyQuerySchema`, `EmptyBodySchema`, `NonBlankStringSchema`, `LocationHeaderSchema` and `ErrorEnvelopeRef`. Keep application-specific preview stores, route handlers, schemas and view mappers with the extension.

The Telegram extension is the worked example: its preview store, history-import routes, schemas and resource mappers live under [`src/extensions/telegram/admin/`](../src/extensions/telegram/admin/), register through the host at `/api/telegram/imports`, and keep core source free of history-import names, helpers and schemas.

Exercised by: “an extension admin route registers under /api/<extensionId> with auth, validation and response serialization”, “extension admin routes reject out-of-namespace paths and duplicate routes at startup”, “extension admin routes exist only while their extension is registered” in [`admin-extension-routes.test.ts`](../tests/http/admin-extension-routes.test.ts); “the generated OpenAPI document marks every built-in extension admin route as owned and available while enabled” in [`admin-openapi.test.ts`](../tests/http/admin-openapi.test.ts); and “every protected /api operation on the assembled app is contracted” in [`admin-route-coverage.test.ts`](../tests/http/admin-route-coverage.test.ts).

## 6. Contribute CLI commands (optional)

An enabled extension may contribute CLI commands through the optional `cli?: ExtensionCli` property on `SiloExtension`. The contribution is library-neutral data declared in `src/extension/cli.ts` and re-exported from `src/extension/interface.ts`; extension modules never import Commander. The boundary check allows extension code to import only the extension interface, its admin contract module and its CLI contract module.

The extension id is the top-level command name (`luigi telegram ...`, `luigi mastodon-work ...`). The extension owns the subcommands beneath it: each declares a name, a summary, positional arguments, option declarations, optional extra help lines, and a handler. The core builds one Commander program, adapts these descriptors, generates subcommand help, and namespaces the top-level command under the extension id. A command whose top-level name duplicates a core command, or two sibling subcommands with the same name, fail when commands are assembled. A disabled or unregistered extension contributes nothing: its command is absent from help and behaves as an unknown command. Option definitions belong to the command that declares them; core keeps only the global `--config`/`-c` and `--help`/`-h` options and never includes them in the parsed values an extension handler receives.

```ts
const extension: SiloExtension<Item> = {
  // ... the required extension members
  cli: {
    summary: 'manage the Example extension',
    commands: [
      {
        name: 'sync',
        summary: 'sync one connected account through the running service',
        arguments: [{ name: 'account', description: 'silo account id', required: true }],
        options: [{ name: 'force', description: 'request a full sync' }],
        handler: async ({ args, options, host }) => {
          const account = args['account'];
          if (typeof account !== 'string') return;
          const payload = options['force'] === true ? { force: true } : {};
          const result = await host.request.json(
            'POST',
            `/api/example/syncs?accountId=${encodeURIComponent(account)}`,
            payload,
          );
          host.stdout(`${JSON.stringify(result)}\n`);
        },
      },
    ],
  },
};
```

A handler receives `args` keyed by each declared argument name (a variadic argument is an array; a missing optional argument is `undefined`) and `options` keyed by the long option name in camelCase (`--account-id` becomes `accountId`). Only that command's declared options appear. The handler returns nothing for success and throws an error for failure; the core prints the error message and returns exit code 1. Ask questions with `host.stdin`/`host.stdout` and write diagnostics through `host.stderr`.

CLI handlers run in the CLI process as clients of the running `serve` process over the admin JSON API (ADR-0012, ADR-0035, ADR-0043). The core injects a narrow `ExtensionCliHost`:

- `request.json(method, path, body?)` and `request.bytes(method, path, contentType, body)` send an authenticated request carrying the admin root and management token. `path` is relative to the admin root and begins with `/api/`.
- `fetch`, the fetch implementation the CLI was given, for anything that is not an authenticated admin API request.
- `cwd`, `stdin`, `stdout`, `stderr`, and `signal`, the CLI process's working directory, standard streams, and abort signal.

The handler has no service, pipeline, repository, database or stored-credential access. It must send state changes through the admin API so `serve` remains the single writer. The Telegram extension's CLI contribution in [`src/extensions/telegram-cli.ts`](../src/extensions/telegram-cli.ts) is the worked example: it owns the whole `telegram import` command, including its option declarations, account selection, confirmation prompt, response readers, output formatting and `/api/telegram/imports` calls.

CLI help follows the enabled set. `luigi --help`, `luigi -h`, `luigi help` and a bare `luigi` load the configuration named by `--config` (the default `luigi.config.json` otherwise), list core commands plus registered extension commands, and show framework-generated subcommand help such as `luigi telegram import --help`. An explicit root help request whose configuration cannot be read or is invalid still prints the core commands with a note that extension commands could not be listed, and exits 0. Executing a concrete command with an unreadable or invalid configuration still fails with exit code 1.

## 7. Check the whole path

After registration, exercise the application through the core's public seams:

1. Connect an account and confirm `deriveIdentity` stored the declared identity and that the credential is encrypted at rest.
2. Poll once and observe interactions of every supported type, a silo post stored without a source page, and unclassifiable items dropped.
3. Fetch a source page and confirm the microformats2 property matches the interaction type, the target comes from the configured own sites, and delivery records its outcome. The poll test covers all six supported types end to end.
4. A request for a live page enqueues a background source page refresh when `supportsSingleItemFetch` is true; the response itself is the stored snapshot, and a live page never returns 503. The capability needs no new extension method: it uses the existing `fetchItem`. One refresh per interaction is pending or running at a time (concurrent requests coalesce), at most two refreshes run at once across the process, and a finished refresh suppresses the next one for that interaction until 10 minutes have passed; all three limits are internal constants with no configuration setting. An available refresh result updates the same permanent URL after an edit, and a deletion reports 410; an `unavailable` result or a thrown error leaves the stored snapshot in place and is logged so a later eligible request retries after the TTL. Mapping and startup recalculation also call `fetchItem` for a dormant targetless interaction before its first page; a `deleted` result records a gone interaction there with no tombstone or notification, while `unavailable` defers promotion.
5. Advance the scheduler across its floor and ceiling and confirm `classifyError` changes the cadence as declared: a conflict grows the interval, a rate-limit status honours `Retry-After`, and a permanent refusal reaches the ceiling.
6. Run the hostile fixture tests as the negative checklist: identifier text cannot steer the URL, a fetch result claiming to be pre-processed still goes through `classify` and `normalize`, and an unknown type is rejected before any page or delivery exists.

Run the focused tests while iterating, then the whole suite and type checking:

```sh
node --test tests/support/doubles/invariant-fixtures.test.ts
node --test tests/extension/boundary.test.ts
npm run typecheck
npm test
```

Exercised by: every test in [`invariant-fixtures.test.ts`](../tests/support/doubles/invariant-fixtures.test.ts), including the reference fixture's pure rules, declared flow, poll delivery, cursor, single-item refetch, and cadence, plus the hostile fixture's URL, bypass, and invalid-type attempts.
