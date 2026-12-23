# ADR-0042: Enabled extensions and extension admin pages

## Status

Accepted. Supersedes the paragraph of ADR-0035 that keeps every built-in
extension always registered and treats extension-specific entries such as the
Telegram history-import area as unconditional. Extends ADR-0008's extension
contract with an optional admin contribution and keeps ADR-0012's
administration rules and ADR-0041's contract gate. Implementation, tests and
documentation moves are separate follow-up work.

## Context

`luigi` has no way to turn an extension off. `createExtensionRegistry` always
registers the default `mastodon` and `telegram` extensions and one extension
per configured `mastodon-*` alias, and every start of a configured Mastodon
alias also demands its own client-secret environment variable. An operator
who wants to run without Telegram, or without one Mastodon alias, has no
switch.

The coupling around that switch differs by area. The core knows an extension
only through its id and the `SiloExtension` methods and capabilities, and no
application name appears outside `src/extensions/`. Three couplings are
concrete: extension settings validation and deployment-secret resolution are
delegated to extension code; the Telegram history import is wired into the
Interactions shell, its own admin routes, previews and CLI as fixed names
rather than through the registry; and the existing "extension is not
registered" fallbacks are not all safe for a deliberate disable. The poll
scheduler throws `no extension registered` for a due account whose extension
is absent, and the avatar worker deletes a pending avatar job as permanently
discarded when its extension is absent.

The operator also wants an enabled extension to own its own admin area: for
example, the Telegram extension registers a History import page, and that
page exists only while Telegram is enabled. Today the history import is a
section inside the Interactions page and its routes and browser module live
in core directories.

## Decision

### An enabled extension is a member of the startup registry

Whether an extension is enabled is decided once, at startup, from validated
configuration and resolved deployment secrets. The choice holds for the life
of the process; changing it needs a restart. No runtime setting, admin API or
admin control toggles an extension.

`ExtensionRegistry` contains exactly the enabled extensions. A disabled or
unconfigured extension is indistinguishable from one that is absent: it is
not listed by `/api/extensions`, its connect and OAuth entry points do not
exist, and it contributes no admin page, admin route, CLI command or
scheduled work. Runtime code checks registry membership; there is no second
"enabled" flag anywhere.

### Configuration

The switch is `enabled` inside the extension's own settings block:
`extensions.<id>.enabled`. It defaults to `true`. It applies uniformly to
`mastodon`, every configured `mastodon-*` alias and `telegram`. A Mastodon
alias is an independent extension id, so it has its own switch, credential,
schedule and secret variable; aliases inherit nothing from the default
`mastodon` block.

Configuration keys still determine which extensions exist: the default
`mastodon` and `telegram` are present unless disabled, and a `mastodon-*`
alias exists only when its key is present. `enabled` can remove an extension
from the startup set; it never creates one. Unknown keys keep being ignored.

Validation and deployment-secret resolution apply to enabled extensions
only. A disabled Telegram no longer requires `commandMessages`; a disabled
Mastodon id no longer requires its `LUIGI_<ID>_CLIENT_SECRET` variable. The
`enabled` field belongs to configuration and the registry factory only and
never reaches extension options.

### What disabling stops, and what it preserves

A disabled extension performs no silo-side work: account polling (including a
forced full run), single-item and background source-page refresh, author
profile refresh, avatar retrieval, extension-owned external registrations,
history import, account connect and OAuth, and manual extension-backed
actions all stop being scheduled or are refused.

Work owned by the core continues. Stored source pages stay served, recorded
Webmentions stay queued and delivered, own-site discovery runs, and the
Accounts, Authors, Interactions, Blocklist, Mappings, Own sites and Tasks
admin pages keep showing the extension's existing records. Every stored
record is retained: accounts, credentials, cursors, `nextPollAt`, authors,
interactions, source pages, targets, registration ledger rows and avatar
jobs. A request already in flight may finish; nothing new starts.

The existing fallbacks for an extension that is not registered become safe
for a disabled extension: the poll scheduler skips accounts whose extension
is absent instead of throwing, and the avatar worker skips and preserves
their pending jobs instead of deleting them. Source-page refresh
eligibility, author-refresh candidates, registration reconciliation and
promotion checks already skip or defer an absent extension.

On a later start with the extension enabled again, overdue `nextPollAt`
values are immediately due, the extension records a loss window by its own
existing rules (for example Telegram's update retention), registrations
reconcile from the retained ledger, and retained avatar jobs resume. Nothing
was cleared.

Two admin edges follow the same rule. Existing blocklist entries for a
disabled extension stay listed, removable and effective for existing data;
adding a new entry under a disabled extension's scope is refused by the
existing registered-extension validation. Extension-owned external state is
left untouched while disabled, so no silo request is made to remove it; for
example, Telegram command menus stay registered on Telegram's side and
reconcile on the next enabled start.

### Extension admin pages

`SiloExtension` gains an optional `admin?: ExtensionAdmin` contribution,
alongside its other optional capabilities. Its host contract lives in a new
`src/extension/admin.ts` and is re-exported from `interface.ts`; the boundary
check permits extensions to import that contract. Core invokes the
contribution once while building the admin surface, for enabled extensions
only.

An extension declares one or more admin pages. Each page has an id unique
within the extension, a label, and an optional `after` anchor. The core
fixes the page address to `<adminRoot>/<extensionId>/<pageId>`; an extension
never claims a top-level admin path. One page corresponds to one tab.
Duplicate ids or paths fail at startup. Core tabs keep their fixed order;
extension tabs are inserted after the chosen core tab, default to the end of
the core tabs, and otherwise follow registry order.

A tab appears whenever its extension is enabled, independent of whether any
account is connected. The page itself shows its empty state, as the history
import does today.

### Who owns what on an extension admin page

The extension owns the page's body, its browser module and its JSON API with
the route schemas. The core owns the document chrome: the Eta layout, the
navigation and the current-tab state, styles, the script tag, admin
authentication, the API contract gate and OpenAPI generation. An extension
page renderer supplies a title, a body HTML fragment and a client entry; the
core wraps them with the layout. The fragment holds empty mount points, and
all data comes from the extension's admin JSON API. Admin pages remain
clients of the admin JSON API (ADR-0035).

Each tab is a separate full HTML document reached by ordinary link
navigation, so HTML `id` values are scoped to one page document. Two
Mastodon aliases that contribute the same page never share a document and
cannot collide on fixed ids. Extension clients operate on their own mount
within that document through `data-*` attributes and a scoped query;
repeated components inside one page carry their own prefixes. Core chrome
uses data attributes such as `data-admin-root` rather than ids that an
extension could reuse.

Extension browser modules live in the extension's own admin directory. A
page declares its client entry; the core serves declared files under
`<adminRoot>/<extensionId>/client/...` behind the same admin authentication,
resolving paths with the same escape protection as the existing client
module route. Only files declared by registered, enabled pages are
reachable.

### The core admin browser toolkit

Extension admin pages share the core admin browser toolkit
(`src/http/client/shared.js`) instead of copying its generic request, notice,
DOM and time helpers. The shared admin layout emits an import map before the
page's module script. That map publishes the bare specifier
`luigi-admin-toolkit` at `<adminRoot>/client/shared.js`; extension browser
modules import that specifier, and the existing authenticated client-module
route serves the toolkit bytes. The configured admin root and the extension
client entry's directory depth stay core-owned, so moving either never changes
an extension module's import.

The toolkit's full export set is the shared browser interface. Generic
admin-page browser helpers belong there; application-specific page behavior
stays in the extension's own browser module. Core admin pages keep importing
the same file relatively. The toolkit is the only core browser module an
extension browser module may import; the boundary check refuses any other
core client specifier. Publishing the toolkit adds no extension-owned file
route: at the extension's own client addresses, only entries declared by
registered enabled pages remain reachable.

### Extension JSON API namespace and contract

Extension routes are registered under `/api/<extensionId>/...`. The core
injects the admin API prefix and owns the top-level `/api` namespace; an
extension declares routes only under its own id. This makes ownership and
collision freedom structural. Duplicate routes inside one extension fail at
startup. The existing top-level resource families stay core-owned.

The Telegram history import moves from `/api/telegram-imports` to
`/api/telegram/imports`. Luigi is pre-release and the browser module and CLI
ship from the same codebase as the service, so the old paths are removed:
the browser module, CLI client, documentation and contract tests switch to
the new paths in the same change, and `/api/telegram-imports` and its
subresources are no longer registered. A request to an old path is a
standard unknown-route 404; no redirect, compatibility alias or deprecation
route is kept. Generated OpenAPI artifacts are regenerated, so the old paths
disappear from the committed contract. ADR-0036 and ADR-0038 keep their
historical path statements; this decision supersedes them for the resource
path. No stored record references an admin API path.

`npm run openapi` registers every built-in extension's admin pages and routes
through the documentation surface, so the committed OpenAPI document and
reference stay independent of any deployment's enabled set. Each extension
route is documented as belonging to its extension and available while that
extension is enabled. Route-coverage and contract gates cover every
built-in extension's admin routes just as they cover core routes.

### History import becomes the first extension admin page

The Telegram extension declares History import as its own page. It leaves
the Interactions shell: the history-import mount and its client import are
removed from that page and its browser module. The new tab sits after
Interactions at `/admin/telegram/history-import`, and the extension owns the
page body, browser module, preview store, routes and schemas under its own
admin module. Core files no longer import history-import names, account
selection or runtime helpers. The CLI half is recorded in ADR-0043.

## Consequences

ADR-0035's promise that built-in extensions have no enable/disable switch and
that extension-specific entries are unconditional is withdrawn.

There is no new persisted state and no schema change: enablement is startup
configuration, and everything an extension previously stored remains in
place while it is disabled. The implementation touches configuration
validation and secret resolution, the registry factory, poll selection,
avatar job claiming and the admin composition. The boundary check gains the
admin host contract as an allowed extension import.

README, the deployment guide and the extension author guide describe the
switch, the preserved data and the extension admin page contribution once
the implementation lands.
