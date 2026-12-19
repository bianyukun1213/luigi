# Spec: tabbed admin, scheduled task controls, and account blocklist management

Status: ready-for-agent

Design input: [GLOSSARY.md](../../GLOSSARY.md), [ADR-0004](../../docs/adr/0004-async-repository-sqlite.md), [ADR-0007](../../docs/adr/0007-single-process.md), [ADR-0012](../../docs/adr/0012-administration-is-local-single-writer.md), [ADR-0015](../../docs/adr/0015-prefixed-admin-routes.md), [the reusable scheduled loop spec](../scheduled-loop/spec.md), [the per-channel account blocklist spec](../channel-account-blocklist/spec.md), [the author records and refresh spec](../author-records-and-refresh/spec.md).

## Problem Statement

The admin surface has grown by appending more content to the landing page. `/admin` now renders the silo accounts table, the recent examined-without-a-Webmention items, the interaction list, and a mappings summary all at once. The Interactions view repeats the interaction and examined content, and the Mappings view repeats the mapping summary. The operator opens the management link to check one thing and gets an unrelated wall of tables; the navigation is a row of plain links with no indication of which area is active.

At the same time, the service's five recurring background passes have no admin presence. Account polling, Webmention delivery, own-site discovery, author refresh, and avatar work each have a next run time and last outcome inside the process, while the operator can only guess when they run or whether they are stuck. There is no way to ask a task to run now, and no way to ask it to run everything its normal schedule would defer, retry, or cache as a negative result.

The per-channel **account blocklist** is the same kind of gap. It can be managed through the CLI and the authenticated JSON admin API only. A site owner using the browser has to leave it to list, add, or remove an exact canonical **author identity** in a **channel scope**.

The admin UI is deliberately minimal: server-rendered HTML and CSS, English copy, no frontend framework, no build step, and no JavaScript dependency for its core function. One small inline script formats `<time datetime>` elements in the browser's locale and local time zone, with the server-rendered ISO-8601 text as the fallback. The operator wants each function in its own tab, with Tasks and Blocklist available as first-class tabs inside that same surface.

## Solution

Refactor the admin surface into tabbed, server-rendered views. `/admin` becomes the Accounts tab and shows only the silo accounts table. Interactions, Blocklist, Mappings, Tasks, and Own sites each own a tab and their own content. A shared header renders the tabs in a fixed order and marks the active one. Existing URLs keep working; the two new tabs live at `<admin root>/tasks` and `<admin root>/blocklist`. The whole page set stays English and server-rendered, with one shared inline time-formatting script as its only browser JavaScript, under the configured admin root and its existing token/cookie authentication.

The Tasks tab lists the five scheduled tasks with their current state, next check time, next due time, last pass times, and last result or error. Each enabled task has a `Run now` form and a `Force full run` checkbox that is unchecked by default. `Run now` wakes the task's existing single-flight loop for one ordinary pass. `Force full run` makes that pass bypass the task's time, backoff, cache, or unavailable gates while keeping its eligibility rules, terminal states, silo cooldowns, concurrency bounds, and single-flight guarantees. A trigger returns immediately; the page shows running or queued and refreshes while work is in flight.

The Blocklist tab lists the stored account blocklist entries, lets the operator filter by channel scope, and offers plain HTML forms to add one entry and to remove one entry per row. Both forms call the same core blocklist service as the CLI and JSON API, so validation, idempotency, prospective semantics, and lifecycle logging are shared.

No database schema changes, no new runtime dependencies, and no frontend framework are introduced.

## User Stories

### Tab shell and navigation

1. As a site owner, I want the admin navigation rendered as tabs, so that each function is easy to find and the page reads as one management surface.
2. As a site owner, I want `/admin` to be the Accounts tab and show only the silo account list, so that the landing page does not pile interactions, examined explanations, and mapping summaries together.
3. As a site owner, I want the tabs ordered Accounts, Interactions, Blocklist, Mappings, Tasks, Own sites, so that related functions sit together.
4. As a site owner, I want each tab to have its own URL and the existing `/admin/interactions`, `/admin/interactions/:id`, `/admin/mappings`, and `/admin/own-sites` URLs to keep working, so that bookmarks, CLI-printed links, and existing references do not break.
5. As a site owner, I want the current tab marked both visually and with `aria-current="page"`, so that I know where I am.
6. As a site owner, I want an interaction detail page to keep the Interactions tab marked, so that its parent tab stays obvious.
7. As a site owner, I want interactions and the examined-without-a-Webmention explanations to live in the Interactions tab, the mapping count and last discovery run to live in the Mappings tab, and the loss windows and credential state to stay in the Accounts tab, so that every existing piece of information remains reachable from its own tab.
8. As a site owner, I want every admin page rendered as plain server HTML that works without JavaScript, with ISO times upgraded to browser-locale formatting when scripting is on, so that I can use it from a browser with scripting disabled and the surface stays simple.
9. As a site owner, I want all tab links, form actions, and redirects to respect the configured admin root, including a subdirectory deployment, so that the admin works behind a `publicUrl` path prefix.
10. As a site owner, I want every admin route, including the new Tasks and Blocklist routes, guarded by the existing admin token/cookie authentication, and I want rendered links and form actions to carry no token, so that access stays closed by default and the token does not spread through markup.
11. As a site owner, I want the whole admin UI copy in English, consistent with the existing pages, so that the surface reads as one product.

### Scheduled tasks: visibility

12. As a site owner, I want a top-level Tasks tab that lists all five scheduled tasks, so that I can see the service's background work in one place.
13. As a site owner, I want the tabs/tasks identified as poll, delivery, discovery, author-refresh, and avatars, with readable labels, so that I can tell which loop I am looking at.
14. As a site owner, I want a task to report whether it is enabled, so that an unavailable feature is distinguishable from an idle one.
15. As a site owner, I want the avatars task to appear as not enabled when avatar storage is not configured, so that the Tasks tab explains why avatar work never runs.
16. As a site owner, I want each task to show idle, running, or queued state, so that I can tell an in-flight pass from a requested extra pass.
17. As a site owner, I want each enabled task to show its next check time as the actual next timer target, so that I know when the loop will next look at its due work.
18. As a site owner, I want a due-driven task to also show the earliest persisted due time among its work, so that I know when real work is due beyond the idle check ceiling: the earliest `nextPollAt` among pollable silo accounts for poll, the earliest author refresh due time for author-refresh, and the earliest avatar job `nextAttemptAt` for avatars.
19. As a site owner, I want the fixed-interval delivery and discovery tasks to show no invented business due time alongside their next check time, so that the display does not claim a persisted due time that does not exist.
20. As a site owner, I want each task to show when its last pass started and finished, so that I can tell whether the loop is keeping up.
21. As a site owner, I want each task to show a short summary of its last successful pass and the last error when a pass failed, so that I can diagnose a stuck or failing task without reading logs.
22. As a site owner, I want timestamps rendered as ISO-8601 text inside `<time datetime="…">` elements and absent values shown with a clear placeholder, and I want a shared browser script to display those times in my browser's locale and local time zone while the ISO text stays the fallback, so that times are consistent with the rest of the admin and machine-readable.
23. As a site owner, I want the process-local runtime state (running/queued flags, last pass times, last result/error, next check time) to be cleared on restart while the next due times remain accurate from persisted state, so that the page never shows stale runtime claims.
24. As a site owner, I want the Tasks tab to keep only the current state and the last pass information, so that the feature stays a control surface without adding a run-history store or schema.
25. As a site owner, I want an authenticated JSON endpoint that returns the same task list with stable task ids and the same fields, so that the page and future clients share one source of truth.
26. As a site owner, I want the task JSON to expose id, label, enabled, kind, interval, running, pending wake, pending force, next check time, next due time, last started/finished times, last summary, and last error as ISO strings or null, so that clients can display the exact state the loop holds.
27. As a site owner, I want the Tasks tab to refresh itself while any task is running or queued, so that I see the finished result without a manual reload, and to stop refreshing when everything is idle.

### Scheduled tasks: manual trigger and force full run

28. As a site owner, I want a `Run now` form on every enabled task, so that I can ask the loop to make an immediate ordinary pass.
29. As a site owner, I want `Run now` to run the task's normal pass, so that poll considers only due accounts, delivery only due targets, author-refresh only due eligible authors, avatars only due jobs, and discovery a normal crawl that keeps its negative-result cache.
30. As a site owner, I want triggering a task to return immediately with the task still visible as running or queued, so that a long silo poll or full discovery crawl cannot hold the browser request open.
31. As a site owner, I want a trigger during an in-flight pass to queue one extra pass after the current pass finishes, so that passes never overlap and my request is still honoured.
32. As a site owner, I want repeated triggers to coalesce into one pending pass, with force winning if any pending request asked for it, so that clicking twice does not start a storm of passes.
33. As a site owner, I want a `Force full run` checkbox on each enabled task row that is unchecked by default on every render, so that forcing is always a deliberate choice.
34. As a site owner, I want triggering through the JSON API with no force field, or with `false`, to behave exactly like an ordinary `Run now`, so that callers get the safe default.
35. As a site owner, I want a forced poll pass to poll every enabled, credential-valid silo account regardless of its `nextPollAt`, skipping disabled and credential-error accounts, keeping per-account single-flight, and writing cadence exactly as a normal poll would, so that a forced poll refreshes everything pollable.
36. As a site owner, I want a forced delivery pass to attempt every target in `unsent` or `error` state regardless of `nextAttemptAt`, while `sent`, `skipped`, and `failed` targets stay untouched, so that forcing retries scheduled work without changing terminal delivery states.
37. As a site owner, I want a forced discovery pass to ignore persisted negative results and re-examine every own-site fallback permalink even when its feed version is unchanged, including the removed-mapping reconciliation path, while feeds, mapping updates/retractions, and the last discovery run record behave normally, so that a full re-check is possible without editing state.
38. As a site owner, I want a forced author-refresh pass to consider every author that has a live source page, a registered lookup-capable extension, and a usable silo account, ignoring `nextDueAt`, failure backoff, the `unavailable` mark, and the normal per-pass batch cap, while keeping the existing concurrency bound, per-author and per-account single-flight, and the silo's account cooldown/`retryAfter` rule, so that one action refreshes every eligible author the silos allow.
39. As a site owner, I want a forced avatars pass to process every queued avatar job regardless of `nextAttemptAt` while keeping the normal download/validation/upload and failure-backoff behavior, so that delayed avatar work can be retried immediately.
40. As a site owner, I want force to bypass only time, backoff, cache, and unavailable gates, and to keep eligibility rules, terminal delivery states, silo cooldown/retry-after limits, author/account single-flight, and outcome bookkeeping intact, so that forcing stays a scheduling override rather than a new delivery policy.
41. As a site owner, I want the normal schedule bookkeeping to be written from each pass as usual, so that after a forced pass the next poll, author refresh, delivery retry, avatar attempt, and discovery run follow the existing cadence.
42. As a site owner, I want each manual trigger logged as a structured lifecycle event naming the task and whether the pass was forced, without tokens or credentials, so that operator-triggered runs are auditable.
43. As a site owner, I want a failed pass to be recorded as the task's last error while the loop keeps running, so that one failure does not kill the task.
44. As a site owner, I want `POST <admin root>/api/tasks/:id/run` to accept an optional JSON body with an optional boolean `force`, defaulting to false, and to answer `202` with the task's current state, so that the API matches the page.
45. As a site owner, I want an invalid `force` value or invalid JSON to answer `400`, an unknown task id `404`, a disabled task `409`, an unsupported method `405`, and a missing or invalid credential `401`, so that errors are clear.
46. As a site owner, I want the HTML `Run now` form to post to `<admin root>/tasks/:id/run` with the `force` checkbox value when checked, then redirect `303` back to the Tasks tab, so that the page works without JavaScript.
47. As a site owner, I want to see the pass's final result or error on the Tasks tab after the redirect and auto-refresh settle, so that a trigger gives observable feedback.

### Account blocklist management in the browser

48. As a site owner, I want a top-level Blocklist tab listing the stored account blocklist entries, so that I can inspect the list without the CLI.
49. As a site owner, I want each row to show the canonical channel scope, the canonical author identity, and the creation time, in the repository's deterministic extension/channel-key/author-identity order, so that the list is predictable and auditable.
50. As a site owner, I want the empty list to explain that the default is allow-all, so that an empty page is not confusing.
51. As a site owner, I want the page to explain that matching is exact and case-sensitive against the canonical author identity and applies only to newly observed interactions while existing interactions, source pages, targets, and deliveries stay untouched, so that I understand the rule before editing it.
52. As a site owner, I want scope filter links for All and each scope already present, using the `scope` query parameter, so that I can narrow the list to one channel scope.
53. As a site owner, I want the active filter to be visible and the filter links to work without JavaScript, so that filtering stays a plain link.
54. As a site owner, I want an invalid scope filter to answer `400` naming the problem, so that malformed input is surfaced.
55. As a site owner, I want an add form with a `Channel scope` text field for the canonical `<extensionId>:<channelKey>` spelling and an `Author identity` text field, so that I can add any scope the CLI can add.
56. As a site owner, I want the scope field to offer datalist suggestions for scopes already present in stored entries and show an example such as `telegram:channel:-1001111`, and the identity field to show an example such as `telegram:520334623`, so that the canonical spelling is discoverable.
57. As a site owner, I want an add with a malformed scope, blank or whitespace-only channel key, blank author identity, or unregistered extension id to answer `400`, re-render the Blocklist page with the reason and the submitted values, so that I can correct it without retyping.
58. As a site owner, I want a valid add to persist immediately, appear in the list on the redirected page, and show a confirmation, so that the next observation sees the new entry without a restart.
59. As a site owner, I want adding an already-present `(scope, authorIdentity)` to be idempotent and tell me the entry already exists while preserving its original creation time, so that repeated submissions are harmless.
60. As a site owner, I want adding an entry to leave existing interactions, source pages, targets, and deliveries unchanged and only affect later observations, so that curating the list cannot trigger resends.
61. As a site owner, I want each row to have a `Remove` form button that posts the exact scope and author identity as hidden fields without a token in the action, so that removal works without JavaScript.
62. As a site owner, I want removal to delete exactly that entry through the shared blocklist service, redirect `303` back to the list with a confirmation, and treat removing an absent entry harmlessly, so that the list matches what I see.
63. As a site owner, I want no confirmation modal and no bulk "clear scope" action, so that the first version stays simple.
64. As a site owner, I want the HTML add and remove routes to call the same blocklist service as the JSON API and CLI, so that validation, immediate visibility to the next observation, idempotency, and lifecycle logging match.
65. As a site owner, I want the existing JSON blocklist API and CLI `blocklist` commands to keep their contracts and behavior, so that scripts and terminal workflows are unaffected.
66. As a site owner, I want no new blocklist store, schema, or matching rule, so that the database stays the single source of truth and the policy is unchanged.
67. As a site owner, I want blocklist refusals to keep appearing in the existing examined-without-a-Webmention explanation window on the Interactions tab, so that recent refusals remain explainable.

### Compatibility and quality

68. As a site owner, I want the existing admin JSON APIs, CLI commands, and source-page routes unchanged, so that this refactor only changes the browser surface and adds task controls.
69. As a site owner, I want the existing automatic scheduling cadence, poll backoff, delivery retry, author refresh schedule, avatar retry, and discovery interval to be unchanged when I do not trigger anything, so that the refactor is behavior-preserving for background work.
70. As a site owner, I want no database schema change, so that existing data directories keep working without migration work.
71. As a site owner, I want no new runtime dependency or frontend build step, so that the self-hosted, zero-build admin stays simple.
72. As a site owner, I want keyboard-operable native links, checkboxes, text inputs, and buttons, so that the new tabs remain accessible without custom widgets.

## Implementation Decisions

### Domain vocabulary

- A **scheduled task** is the admin-facing name for one of the five background passes the service runs through the reusable scheduled loop: account poll, delivery pass, discovery run, author refresh pass, and avatar pass. Task ids are `poll`, `delivery`, `discovery`, `author-refresh`, and `avatars`.
- A **task pass** is one invocation of a task's work callback. Passes of one task never overlap. A **pending wake** is a request for one extra pass after the current pass; it carries a **force full run** flag when the operator asked for the forced variant.
- **next check** is the actual next timer target for a task: the earlier of its earliest due work and its idle ceiling. **next due** is the earliest persisted due time among the task's work where such a time exists.
- The existing GLOSSARY terms stay authoritative: **channel scope**, **account blocklist**, **author identity**, **silo account**, **author refresh**, **avatar job**, **interaction**, **target**, **delivery**, **source page**, **syndication mapping**, **own-site discovery**.

### Tabs and the admin shell

- One shared server-rendered page shell renders the admin tab header for all admin views: Accounts, Interactions, Blocklist, Mappings, Tasks, Own sites, in that order. The active tab is marked with a visual state and `aria-current="page"`.
- Tab URLs relative to the configured admin root are: Accounts = the admin root itself; Interactions = `interactions`; interaction detail stays under `interactions/:id` and marks Interactions active; Blocklist = `blocklist`; Mappings = `mappings`; Tasks = `tasks`; Own sites = `own-sites`. All existing URLs remain live.
- The landing views stop rendering cross-tab content. Accounts renders only the silo accounts table and its existing per-account state (extension, identity, last successful poll, last delivery, interval, disabled reason, credential re-entry reason, loss windows). Interactions keeps the interaction list and the examined-without-a-Webmention window. Mappings keeps the mapping list, count summary, and last discovery time. Own sites is unchanged.
- The shell keeps the existing minimal inline CSS, English copy, `lang="en"`, and viewport meta, and adds one static inline script that formats `<time datetime>` display in the browser's locale and local time zone. Every page remains fully usable without that script, with the ISO-8601 text visible. No frontend framework, client-side router, build step, or new runtime dependency is introduced.
- Every link and form action is built from the configured admin root, which already carries the public subdirectory prefix. The existing admin pathname normalization, token-query login, cookie, and authorization guard remain in force ahead of routing. New routes inherit them.
- Form posts are ordinary HTML form submissions. Success responses use `303 See Other` redirects back to the relevant tab. Browser forms never include the admin token. Authentication uses the existing `HttpOnly`, `SameSite=Strict` cookie path.

### Scheduled loop observation and force-aware wake

- The reusable scheduled loop gains a pass context carrying a `force` boolean. Its `run` callback receives that context, and its `wake` accepts an optional `{ force?: boolean }`; a bare `wake()` remains a non-forced immediate pass. Existing callers that ignore the context keep working.
- A wake requested while no pass is running interrupts the wait and starts a pass now. A wake requested while a pass is running records one pending wake; the current pass finishes first, then the pending pass starts immediately. Pending requests coalesce into one. Force is sticky: if any request contributing to the pending wake asked for force, the pending pass is forced.
- The loop exposes observable status: whether a pass is running, whether a wake is pending, whether the pending wake is forced, last pass start and finish times, last error, last successful outcome, and the next check time. `nextCheckAt` is set to the exact target handed to the wait after a successful pass and is cleared while a pass is running or a wake is pending.
- Times come from the injected clock. A failed pass records the last error and continues the loop as today; a later successful pass clears that error and records the new outcome. Runtime status is process-local and starts empty on each service start.
- Poll and author-refresh wrappers pass `force` into their tick operations. The avatar worker passes it into its pass. Delivery and discovery loops pass it into their run operations. Existing internal wakes (account change, new avatar job) stay ordinary non-forced wakes.

### Task descriptors and registry

- A task descriptor holds: stable id, label, enabled flag, kind (`due-driven` or `fixed`), interval (the idle ceiling for due-driven tasks and the fixed interval for fixed tasks), access to the loop's status and wake operation, an optional business-due provider, and an optional summary formatter for the last outcome.
- Descriptors: poll (due-driven, 30s idle ceiling, next due = earliest `nextPollAt` among enabled, credential-valid silo accounts); delivery (fixed, 30s, no next due); discovery (fixed, 15 minutes, no next due); author-refresh (due-driven, 60s idle ceiling, next due = the author refresh scheduler's existing earliest due calculation); avatars (due-driven, 30s idle ceiling, next due = earliest avatar job `nextAttemptAt`, present only when avatar storage is configured).
- The service builds the task registry before the admin surface is constructed, injects it into the admin surface, and registers each task descriptor as its loop is created. When avatar storage is absent no avatar loop exists, and the registry holds an `enabled: false` avatars entry with no loop so the page can explain the disabled state.
- The poll scheduler exposes its earliest pollable `nextPollAt` calculation as a public operation. The author refresh scheduler's existing `nextDueAt()` and the repository's `nextAvatarJobAt()` supply the other due providers.
- The task registry and loop statuses hold no persisted records. No schema change is made.

### Forced passes

- **Poll.** The scheduler tick accepts a force option. Ordinary ticks poll only accounts whose `nextPollAt` is due. Forced ticks poll every enabled account without a credential error, ignoring `nextPollAt`. Disabled and credential-error accounts never poll. The existing per-account in-flight guard stays, and every polled account has its interval and next poll time written by the normal cadence policy after the attempt. Discovery of "due" remains based on the same pollability rule.
- **Delivery.** The delivery run accepts a force option. Ordinary runs attempt only targets the repository considers awaiting delivery now (`unsent`, and `error` whose next attempt is due). Forced runs attempt every target in `unsent` or `error` state regardless of `nextAttemptAt`. `sent`, `skipped`, and `failed` targets are never selected by either path. Attempt outcome, attempts increment, endpoint rediscovery, and next-attempt backoff remain the existing delivery service logic. Repository support is added for listing all pending-delivery targets without the time predicate, with SQLite and in-memory implementations matching.
- **Discovery.** The crawler run accepts a force option. Ordinary runs keep the persisted negative-result skip for permalink fallbacks whose feed entry version is unchanged and whose prior reading found no syndication link. Forced runs bypass that skip everywhere it applies, including re-checking a previously negative page during removed-mapping reconciliation, so every own-site fallback permalink is fetched and parsed again. Feed discovery, pagination, mapping updates/retractions, and recording the discovery run time stay unchanged. The negative result recorded by this pass is the new persisted reading.
- **Author refresh.** The refresh tick accepts a force option. Ordinary ticks keep the existing due, unavailable, retry-after, capability, usable-account, live-page, and batch-cap rules. Forced ticks choose every author that has a live source page, a registered extension with `fetchAuthorProfile`, and at least one usable silo account; they ignore `nextDueAt`, the `unavailable` mark, failure backoff, and the batch size. The existing concurrency bound and per-author and per-account single-flight remain. The existing account cooldown/`retryAfter` rule still applies, so an author whose extension has only cooling accounts produces no request in a forced pass. Successful and failed refreshes write the normal bookkeeping, and success clears the unavailable mark as manual refresh already does. Loop-driven passes keep the existing `scheduled` trigger label; the per-author manual refresh API keeps `manual`.
- **Avatars.** The avatar worker run accepts a force option. Ordinary runs process due jobs only. Forced runs process every queued avatar job regardless of `nextAttemptAt`. Download, validation, upload, version checks, attempts increment, failure backoff, and summary accounting stay as they are. Repository support is added for listing all avatar jobs, with SQLite and in-memory implementations matching.
- Force stops at scheduling gates. It never makes a disabled account usable, makes an unknown/unavailable author eligible beyond the rules above, revives `failed` or `skipped` targets, changes endpoint-discovery requirements, or changes blocklist policy.
- A forced pass's own results update the persisted state normally: poll writes cadence and next poll time, author refresh writes next due and backoff, avatar jobs write next attempt, delivery writes next attempt, discovery records its run time.

### Tasks API and Tasks tab

- `GET <admin root>/api/tasks` returns `{ "tasks": [ … ] }` with, for each task: `id`, `label`, `enabled`, `kind` (`due-driven` | `fixed`), `intervalMs`, `running`, `pendingWake`, `pendingForce`, `nextCheckAt`, `nextDueAt`, `lastStartedAt`, `lastFinishedAt`, `lastSummary`, `lastError`. ISO-8601 strings or `null` for absent values. `lastSummary` is a short readable rendering of the last successful pass outcome (counts or similar); raw outcome data is not part of the API contract.
- `POST <admin root>/api/tasks/:id/run` accepts an optional JSON object with optional boolean `force` (absent or `false` = ordinary; only `true` forces). Empty body = ordinary. Invalid JSON or a non-boolean `force` = `400`; non-POST = `405`; unknown id = `404`; a disabled task = `409`. Accepted trigger = `202` with the task's current state shape `{ "task": … }`. Authorization failures keep the existing `401` JSON behavior. The handler only wakes the loop and never awaits the pass.
- `<admin root>/tasks` renders one table row per task including the fields above and a form for enabled tasks: `Run now` submit plus a `Force full run` checkbox named `force`, unchecked by default. The form posts URL-encoded to `<admin root>/tasks/:id/run`; a checked box marks the request forced, absence marks it ordinary. Responses are `303` to `<admin root>/tasks`; same error statuses as the API apply for invalid/unknown/disabled/method cases.
- The Tasks page emits a meta refresh only while at least one task is running or has a pending wake, so idle viewing does not reload; it shows an idle page otherwise. Runtime state being absent after restart is shown as no run yet.
- A manual trigger logs a structured lifecycle event including the task id and the force flag, with no secrets.

### Blocklist tab and form routes

- `<admin root>/blocklist` (GET/HEAD) renders the account blocklist from the core blocklist service's list operation, optionally filtered by the `scope` query parameter. Rows show canonical scope, author identity, creation time, and a Remove control. Rows keep the repository's deterministic extension id, native channel key, author identity ordering. The page includes the All link and one filter link per scope already present in stored entries. Invalid scope filter input answers `400` naming the problem.
- The add form posts URL-encoded `scope` and `authorIdentity` to `<admin root>/blocklist`. It is handled by a browser-form route that calls the same core blocklist service add operation with the same registered-extension validation as the JSON API. On success it redirects `303` to `<admin root>/blocklist` with a fixed notice code (no user-supplied text echoed) that distinguishes a new entry from an already-present entry; the service/repository must expose whether the add created the row or the route may check membership before adding. On validation failure it answers `400` and re-renders the Blocklist page with the error, the filter, and the submitted scope and author identity retained. The scope field carries a datalist of scopes currently present in stored entries. Validation follows the core rules: canonical scope split at the first colon, non-empty extension id without whitespace, non-empty channel key, extension id registered, author identity non-blank and trimmed.
- Each row's Remove form posts URL-encoded `scope` and `authorIdentity` as hidden fields to `<admin root>/blocklist/remove`. It calls the core blocklist service remove operation, redirects `303` to `<admin root>/blocklist` with a fixed notice, and treats removing an absent entry harmlessly (`removed: false` notice). There is no confirmation step and no bulk clear action.
- The HTML form routes are separate from the existing JSON blocklist API (`GET`/`POST`/`DELETE <admin root>/api/blocklist`), which keeps its exact behavior and response shapes. All routes call one blocklist service instance shared with the pipeline policy gate and CLI, so additions and removals take effect for subsequent observations without a restart, persist as before, and emit the existing structured lifecycle logs.
- The Blocklist page states the semantics in prose: empty by default so every non-private, non-own interaction is allowed; entries are exact, case-sensitive canonical author identities; entries apply prospectively and do not touch existing interactions, source pages, targets, or deliveries; blocked observations appear in the existing examined explanation window.

### Repository and service-interface changes

- The repository interface gains queries for (a) all pending-delivery targets ignoring time and (b) all avatar jobs ignoring time, implemented with identical ordering and behavior in both the SQLite and in-memory repositories. These support forced passes; no schema change is required.
- The poll scheduler, delivery service/pipeline, discovery crawler, author refresh service, and avatar worker/runner each accept the force option on their direct pass operation so both the scheduled loop and tests can drive the forced behavior at existing module seams.
- The reusable scheduled loop carries the pass context, status, and force-aware wake. Wrappers delegate status and forced wake for their task.

## Testing Decisions

Good tests assert externally visible behavior only: HTTP status codes and bodies, rendered HTML facts (tabs, active state, labels, links, form actions, control defaults), task JSON, persisted rows through the repository contract, outbound requests made to fake silos/own sites/receivers, and logs. They avoid private helper names, SQL text, CSS details, and exact prose beyond stable labels/placeholders. HTML forms are exercised by real HTTP POSTs like existing admin tests, not by calling handlers directly.

Approved seams:

1. **Scheduled loop seam (existing unit seam).** With a fake clock and controllable `waitUntil`, a controllable `run` callback, and the real loop: status transitions across pass start/finish/wait; `nextCheckAt` equals the actual wait target; ordinary wake, forced wake, wake during an in-flight pass queuing one extra pass, coalescing of repeated wakes, force-sticky merging, and no overlapping passes.
2. **Per-task behavior seams (existing module seams).**
   - Poll scheduler tick: forced polls non-due enabled accounts, skips disabled and credential-error accounts, keeps per-account in-flight guard, and writes cadence normally; ordinary tick unchanged.
   - Delivery service run and repository queries: forced run attempts future-`nextAttemptAt` `error` targets and `unsent` targets; skips `failed`, `skipped`, `sent`; ordinary run unchanged; both repositories return the same selected sets.
   - Discovery crawler: against a local own-site fixture, forced run re-fetches a permalink whose negative reading and feed version would normally skip; ordinary run still skips; removed-mapping reconciliation re-checks under force; mapping updates/retractions still work.
   - Author refresh service tick: forced pass refreshes non-due, `unavailable`, and beyond-batch-size eligible authors; still skips authors without live page, lookup capability, or usable account; keeps concurrency/single-flight; makes no request while all usable accounts are cooling; ordinary tick unchanged; loop pass bookkeeping and trigger labels unchanged.
   - Avatar worker/runner: forced run processes future-`nextAttemptAt` jobs; ordinary run unchanged; failure still schedules normal backoff; missing avatar storage yields no worker and the registry's disabled descriptor.
   - Repository contract tests for both in-memory and SQLite for the new all-pending query and all-avatar-jobs query, including deterministic ordering.
3. **Service + admin HTTP seam (highest existing seam).** Start the real service on a loopback listener with a temporary data directory, SQLite, an injected fake registry/extension and controllable clock/wait where possible; drive it with real HTTP requests and the existing admin cookie/header authentication.
   - `/admin` renders the Accounts tab with silo accounts only; it no longer contains interaction rows, examined items, or mapping summary links; `/admin/interactions` still contains the interaction and examined content; `/admin/mappings` still has count and last discovery time; `/admin/own-sites` unchanged.
   - Tab order and active marking (`aria-current`) on every tab and on an interaction detail page; existing URLs still respond; a subdirectory `publicUrl` deployment keeps prefixed links, form actions, and cookie path; pages after login carry no token in links or form actions.
   - All new routes return `401` without valid auth; existing token-query login still redirects to `/admin`.
   - Blocklist page lists entries and filter links; `?scope=` filters; invalid scope gives 400; add form success redirects 303 and the entry is listed and visible to the next pipeline observation without restart; duplicate add shows the already-exists notice and preserves createdAt; malformed scope, blank identity, unregistered extension and blank fields answer 400 and re-render with submitted values; remove form deletes exactly one row and redirects; removing an absent row is harmless; no bulk clear or confirm controls; existing JSON blocklist API and CLI still behave as before; add/remove lifecycle logs occur.
   - Tasks page lists all five tasks with the specified fields; avatars shows disabled without avatar storage; `Run now` form posts and redirects 303, `Force full run` checkbox is absent/unchecked in the default render and forces when checked; the page emits a refresh while a pass is running or queued and none when idle; trigger logs include task and force.
   - Tasks API returns the specified fields; omitted/empty/`false` force does an ordinary pass; `true` forces; invalid JSON, non-boolean force -> 400; unknown id -> 404; disabled avatar -> 409; wrong method -> 405; unauthenticated -> 401; accepted trigger -> 202 and returns before a deliberately blocked pass finishes.
   - Trigger effects through the real service: forced poll polls a not-yet-due account (and does not poll a disabled one); forced delivery attempts a future-retry target while leaving a failed target alone; forced author refresh refreshes a not-due/unavailable author; forced avatars processes a future job; forced discovery re-fetches a negative-cached permalink. Ordinary `Run now` skips the not-due work. `nextCheckAt`/`nextDueAt` shown by the API update after the pass.
4. **Restart/durability seam with real SQLite.** After a service stop/restart, `nextDueAt` reflects the persisted poll/author/avatar due times; runtime task state (`lastStartedAt`, `lastFinishedAt`, `lastSummary`, `lastError`, `running`, pending flags, `nextCheckAt`) is empty again. Blocklist entries persist and the next poll applies them, as existing coverage requires.
5. **Existing test updates.** Tests that currently assert interaction links or mapping content on the landing page must target the Interactions or Mappings tab; tests asserting the old blocklist "no UI" behavior and the old page shell must be updated to the new tabs. All other existing admin, delivery, blocklist, author, scheduler, and repository tests keep passing.

Prior art: existing admin view and delivery view tests that start the real service and fetch HTML with a cookie; blocklist API tests that drive the real service and inspect the examined window; author refresh API tests; scheduled-loop, poll-scheduler, delivery, discovery-crawler, author-refresh and avatar-worker tests at their module seams; SQLite round-trip/durability tests; CLI tests against a running service.

## Out of Scope

- An Authors tab, author listing/profile/refresh-state UI, or manual author refresh button (existing API and CLI stay as they are).
- Connecting, disconnecting, or re-entering credentials for silo accounts from the browser.
- Importing syndication mappings or any other Mappings tab mutation.
- Documentation updates: README, deployment guide, GLOSSARY.md, ADRs, and this repository's older specs remain owned by the operator's separate documentation pass.
- Any frontend JavaScript framework, client-side rendering, SPA routing, build step, or new runtime dependency. The Tasks auto-refresh uses plain HTML meta refresh, and the single inline time-formatting script is the only browser JavaScript.
- Persisting task run history or metrics, configuring task intervals from config or the page, enabling/disabling tasks, cron expressions, or adding new task types. The log archiver is not a task in this surface.
- Blocklist bulk clear, undo, confirmation dialogs, free-text search, export/import, pattern/wildcard/domain/display-name matching, a channel-scope enumeration service, an extension/channel picker, or an author picker.
- Changes to account blocklist storage schema, matching policy, JSON API, CLI, or authentication model.
- Changes to poll cadence, delivery backoff, author refresh scheduling, avatar retry, discovery interval, or ordering when no manual trigger or force is used.
- Individual "poll this account now", "refresh this author now", "deliver this target now", or any other per-item force action beyond existing Resend and author refresh APIs.

## Further Notes

- Force is an explicit operator override. Forced delivery can attempt a retry before its stored `nextAttemptAt` (including a delay that came from a receiver's retry-after hint), and forced discovery can re-fetch permalinks whose negative cache would normally suppress. Those are the intended effects of force; the operator sees a checkbox that defaults off.
- Author refresh force still respects an extension account's silo-imposed cooldown/`retryAfter`, and delivery force still leaves `failed` and `skipped` targets to the existing manual actions. Those boundaries keep silo rate limits and delivery terminal states meaningful.
- Tasks are the admin name for the five existing loops. No new scheduler is introduced; triggers ride the reusable loop's wake path so the single-writer process, single-flight rules, and overlap-free execution remain authoritative.
- The older single-user and account-blocklist specs currently say the web UI offers only resend or no blocklist UI; the separate documentation pass should amend those statements. The implementation must not rely on the outdated wording.
- The UI stays English and server-rendered, with time display following the browser's locale and local time zone. Existing URLs and authentication (token query login, HttpOnly/SameSite=Strict cookie, `Authorization` header for CLI) are unchanged; all new paths sit under the configured admin root.

## Comments

Code review fixes landed on `feat/admin-tabs-and-task-control` in merge commit
`3654de2620658a684f5e5ce3dd661189c049dc58`: the Tasks page now shows both
`running` and `queued` while a pending extra pass waits on an in-flight pass;
a filtered Blocklist with no matching rows shows a filtered-empty message; the
avatars task label is `Avatar work` per the glossary. Request body reading,
blocklist scope formatting, task outcome summarizers, pending-wake handling,
the service repository alias and author-refresh readiness calculations were
deduplicated or clarified without behavior changes.

Final verification on the merged integration branch after review fixes: `npm run typecheck` passed; `npm test` passed 802/802 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
