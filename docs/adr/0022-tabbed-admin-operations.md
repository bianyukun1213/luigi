# ADR-0022: The admin is a tabbed operations surface for scheduled tasks and the account blocklist

## Status

Accepted. Supersedes earlier feature-spec statements that manual resend is the only write the browser UI offers and that the account blocklist adds no admin web UI. ADR-0012's token-guarded local administration and single-writer service process continue to apply. Amended: the shared admin shell carries one static inline script that formats `<time datetime>` display in the browser's locale and local time zone; every page remains fully usable without JavaScript, where the server-rendered ISO-8601 text stays visible.

## Context

ADR-0012 established a minimal, token-guarded admin web UI served by the one service process. Since then, interactions, examined explanations, mappings, and their summaries were appended to the landing page and repeated on their own views. `/admin` now renders the accounts table, the examined-without-a-Webmention window, the interaction list, and a mappings summary together. The operator opens the management link to check one thing and gets an unrelated wall of tables.

The service also runs five recurring background passes — account polling, Webmention delivery, own-site discovery, author refresh, and avatar work — through one reusable scheduled loop. Their next runs and last results are visible only in logs and the persisted due times held by their work records. The operator has no browser view of them, no way to request an ordinary pass, and no way to request the full pass that sets aside normal waiting, backoff, remembered negative results, and unavailable marks.

The account blocklist already has a core service, an authenticated local admin API, and CLI commands. The browser has no view or management controls for it.

## Decision

### Each tab owns its content

The admin web UI is a server-rendered tabbed surface. `/admin` is the Accounts tab and shows only silo accounts. Interactions (including the examined-without-a-Webmention window and interaction detail), Blocklist, Mappings, Tasks, and Own sites each have their own tab. The shared header renders them in that order and marks the active tab. Existing URLs stay live, and every new route sits under the configured admin root with the existing token/cookie authentication.

The surface stays English, server-rendered, and free of frontend frameworks. The Tasks tab refreshes itself with plain HTML while work is in flight. The landing page no longer aggregates content from other tabs. One static inline progressive-enhancement script formats `<time datetime>` values in the browser's locale and local time zone; server output keeps the ISO-8601 text inside `<time>` as the no-script fallback and the exact instant remains in `datetime` and `title`.

### Tasks are visible and triggerable through the scheduled loop

A **scheduled task** is the admin-facing unit for one of the five background loops: poll, delivery, discovery, author-refresh, and avatars. The Tasks tab and the authenticated task API show each task's enabled state, whether a pass is running or queued, its next check time, the earliest persisted due time where one exists, and the last pass's start, finish, result, and error.

`Run now` wakes the task's existing scheduled loop for one ordinary pass. A trigger during an in-flight pass queues one extra pass after it; repeated triggers coalesce; passes of one task never overlap. Task runtime state is process-local and starts empty on restart. Durable due times stay with the work they already belong to; no task-run history table or schema is added.

### Force full run bypasses time gates, not policy gates

A **force full run** is an opt-in manual trigger that is off by default in both the HTML form and the JSON API. A forced pass keeps the task's eligibility rules, terminal delivery states, silo cooldown/retry-after rules, concurrency bounds, and single-flight guarantees, and sets aside only the task's own waiting and retry decisions:

- poll polls every enabled, credential-valid silo account regardless of `nextPollAt`;
- delivery attempts every `unsent` or `error` target regardless of `nextAttemptAt`, leaving `sent`, `skipped`, and `failed` untouched;
- discovery ignores the persisted no-syndication negative result and re-examines every own-site fallback permalink;
- author refresh covers every author with a live source page, a lookup-capable extension, and a usable silo account, ignoring `nextDueAt`, backoff, the `unavailable` mark, and the per-pass batch cap while keeping the concurrency bound and per-author and per-account single-flight; a silo account's cooldown still delays requests;
- avatars processes every queued avatar job regardless of `nextAttemptAt`.

An ordinary pass remains the default. Force does not make a disabled account usable, revive a failed or skipped target, change blocklist policy, or bypass an account cooldown. Each forced pass writes the same bookkeeping as a normal pass, so the task returns to its normal cadence afterwards.

### The account blocklist is managed in a Blocklist tab

The Blocklist tab lists stored entries, filters by **channel scope** with plain links, and adds entries with a form for the canonical channel scope and author identity. Each row has a remove form. The browser forms call the same core blocklist service as the CLI and JSON API, with the same validation, idempotency, prospective effect, and lifecycle logs. The existing JSON API and CLI keep their contracts. No new storage or matching rule is added. Forms carry no token and use the existing `SameSite=Strict` cookie.

## Consequences

The operator can inspect and operate the five scheduled tasks and the account blocklist from the local admin surface without a terminal. Administration remains inside the single service process and its existing single-writer and authentication boundary.

Force is an explicit operator override. Forced delivery can contact a destination before its stored retry time, including one that came from a receiver's retry-after hint, and forced discovery can re-fetch pages a negative cache would skip. Failed delivery targets still wait for the existing Resend action, and author refresh still honours a silo account's cooldown.

Statements in older specs and documentation that describe a read-only admin with manual resend as its only write, or a Blocklist feature without web management, no longer describe the system. The operator maintains those documents in a separate documentation pass.

## Alternatives considered

**A client-side admin with a small JavaScript framework.** Rejected: the tabs, filters, forms, and triggers are all URLs and form posts. Server-rendered pages with native HTML need no build step or new runtime dependency, work without JavaScript, and keep the existing HTML-level tests. The only live state, a running task, is refreshed with a plain meta refresh.

**A separate scheduler or direct invocation of a task's work from the request handler.** Rejected: waking through the existing scheduled loop preserves the single-flight and overlap-free execution the service already relies on. A second trigger path could run two passes of the same task at once.

**Always force on manual trigger.** Rejected: the common action is an immediate ordinary pass that respects due rules and backoff. Default-on force would remove the protection operators rely on.

**Let force revive terminal delivery states, bypass silo cooldown, or ignore author eligibility.** Rejected: those are policy states, not time gates. Bulk-resending failed targets would change the delivery state machine outside this feature, bypassing cooldown would fight the silo, and relaxing eligibility would create a second definition of who or what may be refreshed.

**Persist task run history in SQLite.** Rejected for this change: the operator needs the current state and last pass for diagnosis, which can be process-local. Durable due times already live with the work they belong to.

**Keep the read-only admin and use the CLI for tasks and blocklist management.** Rejected: the browser surface is already the operator's first stop. Two separate management surfaces make the task and blocklist state harder to find and operate.
