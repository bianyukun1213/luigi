# 09: Blocklist tab — view, add and remove entries

**What to build:** A top-level Blocklist tab, positioned between Interactions and Mappings, lets the site owner view and manage the account blocklist in the browser. It lists every stored entry with its canonical channel scope, canonical author identity and creation time in the repository's deterministic order, explains the default allow-all and exact case-sensitive prospective semantics, and offers `All` plus one filter link for each scope present using the `scope` query parameter. An add form takes the canonical `<extensionId>:<channelKey>` channel scope (with datalist suggestions from existing scopes and an example) and the author identity (with an example). An invalid add is answered with 400 and the page re-rendered with the reason while retaining submitted values. A valid add persists immediately through the shared core blocklist service, appears in the list after a 303 redirect with a confirmation, and a duplicate add is idempotent and reports that the entry already exists. Each row has a `Remove` form posting the exact hidden scope and author identity without a token; removal redirects 303 back with a confirmation and removing an absent entry is harmless. There is no confirmation modal and no bulk clear. The existing JSON blocklist API and CLI keep their contracts, and the HTML forms emit the existing lifecycle logs.

**Blocked by:** 01 — Tabbed admin shell with an Accounts-only landing

**Status:** done

- [x] The Blocklist tab appears between Interactions and Mappings in the shared tab header and marks itself active; the final tab order is Accounts, Interactions, Blocklist, Mappings, Tasks, Own sites.
- [x] `<admin root>/blocklist` lists stored entries with canonical channel scope, author identity and creation time in the repository's deterministic extension/channel-key/author-identity order; the empty state explains the default allow-all; the page states exact case-sensitive matching and that only newly observed interactions are affected while existing interactions, source pages, targets and deliveries are untouched.
- [x] Scope filter links for `All` and each scope already present use `?scope=...`; the active filter is visible; an invalid scope answers 400 naming the problem.
- [x] The add form has a `Channel scope` text field, a datalist of existing scopes and an example such as `telegram:channel:-1001111`, plus an `Author identity` field with an example such as `telegram:520334623`.
- [x] Adding an entry validates the canonical scope, non-blank channel key, non-blank author identity and registered extension id through the shared core service; an invalid add answers 400, re-renders the Blocklist page with the reason and keeps the submitted values.
- [x] A valid add persists immediately, redirects 303 to the list with a confirmation and appears in the list; a duplicate add reports that the entry already exists and preserves its original creation time.
- [x] Each row has a `Remove` form posting hidden scope and author identity to the form removal route without a token; removal deletes exactly that entry through the shared service, redirects 303 back with a confirmation, and removing an absent entry is harmless; there is no confirmation modal and no bulk clear.
- [x] Add and remove emit the existing structured lifecycle logs; the existing JSON blocklist API and CLI keep their contracts; both browser form routes and the JSON API share one core blocklist service, so a new entry affects the next observation without a restart and new entries persist.
- [x] Pages and form actions contain no token, the existing admin authentication answers 401 without credentials, and no script is introduced.
- [x] The old test assertion that admin HTML pages gain no blocklist management section is replaced with coverage of the Blocklist tab; tests cover listing, scope filtering, empty state, add validation with retained input, add success and duplicate, removal, missing removal, auth and unchanged JSON API/CLI. `npm run typecheck` and `npm test` pass.

## Comments

Implemented on ticket commit `e6fb182c6c9c64a884e201eddec87793c1d10e43` and
merged into `feat/admin-tabs-and-task-control` in merge commit
`668b395d738077efbbd2d9e62e1f5af75e63f3f5` (no conflicts).

Blocklist tab between Interactions and Mappings: `<admin root>/blocklist` lists
stored entries in repository order with canonical channel scope, author
identity and `<time datetime>` creation time, All plus per-scope filter links
(`?scope=`), a datalist of existing scopes and example placeholders.
`<admin root>/blocklist` POST adds and `<admin root>/blocklist/remove` POST
removes through the shared core `BlocklistService` (new `addWithResult`
exposes the repository's created flag; `add`/JSON API/CLI unchanged). Invalid
filter and invalid add answer 400 re-rendering the page with the reason and
submitted values; valid add/remove redirect 303 with fixed notice codes
(added/exists/removed/absent), duplicate add preserves `createdAt`. Forms carry
no token, no scripts, no confirmation or bulk clear, and lifecycle logs come
from the shared service.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
732/732 tests.

Final verification on the merged integration branch after review fixes: `npm run typecheck` passed; `npm test` passed 802/802 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
