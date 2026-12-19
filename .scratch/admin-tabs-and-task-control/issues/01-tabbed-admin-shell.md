# 01: Tabbed admin shell with an Accounts-only landing

**What to build:** The admin web pages share a tabbed, server-rendered shell, and the landing page is the Accounts tab showing only the silo accounts table. Each existing view owns its own content: Interactions owns the interaction list and the examined-without-a-Webmention window, Mappings owns the mapping list and its count/last-discovery summary, Own sites is unchanged, and Accounts owns the silo account table with its existing state, credential and loss-window details. The tab header renders Accounts, Interactions, Mappings, Own sites in that order, marks the active tab both visually and with `aria-current="page"`, and keeps the Interactions tab active on an interaction detail page. Existing URLs keep working. Every page stays English, server-rendered and free of JavaScript; links, form actions and redirects respect the configured admin root, including a subdirectory deployment; the existing token/cookie authentication is unchanged and pages carry no token. Later tickets insert Blocklist and Tasks tabs at their agreed positions.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] `/admin` renders the Accounts tab with only the silo account list (including states, loss windows, last poll/delivery, interval and credential reasons); interaction rows, the examined window and the mappings summary no longer appear there.
- [x] `/admin/interactions` still shows the interaction list and examined-without-a-Webmention window; `/admin/interactions/:id` still works and marks Interactions active; `/admin/mappings` still shows mapping rows, count summary and last discovery time; `/admin/own-sites` renders its configured list as before.
- [x] The shared tab header renders Accounts, Interactions, Mappings, Own sites in that order; the active tab is visually marked and carries `aria-current="page"`; the old URLs still respond.
- [x] All links, form actions and redirects use the configured admin root, including a subdirectory `publicUrl`; token-query login, the `HttpOnly` `SameSite=Strict` cookie and the 401 guard behave as before; pages after login contain no token in links or form actions.
- [x] Pages remain English and contain no script or new frontend framework/dependency.
- [x] Existing tests that assumed interaction links, examined items or mapping summary on `/admin` are updated to their tabs; tests cover the tab header, active states, landing content and preserved URLs. `npm run typecheck` and `npm test` pass.

## Comments

Implemented on ticket commit `c59f0342b4540b734deb60383e37435a0cacb928` and merged
into `feat/admin-tabs-and-task-control` in merge commit
`bd3bfd961bec64f830bd012a426a28d75c2916b3` (no conflicts).

The admin now shares one server-rendered tab header that marks the active tab
visually and with `aria-current="page"`. `/admin` is the Accounts tab with
only the silo account table; Interactions (list, examined window, detail),
Mappings (rows, count summary, last discovery run) and Own sites keep their
URLs and own content. Links, form actions and redirects stay under the
configured admin root; pages keep the existing auth and stay English,
script-free and token-free. Existing tests were updated for the tabbed layout,
active states, subdirectory prefixes and auth.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
711/711 tests.

Final verification on the merged integration branch after review fixes: `npm run typecheck` passed; `npm test` passed 802/802 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
