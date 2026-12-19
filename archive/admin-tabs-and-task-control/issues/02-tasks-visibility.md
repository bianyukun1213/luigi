# 02: Tasks tab shows the five scheduled tasks

**What to build:** A Tasks tab and an authenticated task listing show the state of the five scheduled tasks: poll, delivery, discovery, author-refresh and avatars. Each task row reports its label, enabled state, whether a pass is running, whether a wake is pending, its next check time, its earliest persisted due time where one exists, the last pass start and finish times, a short last-pass result summary and the last error. `nextCheckAt` is the actual timer target (the earlier of the task's earliest due work and its idle ceiling). `nextDueAt` comes from persisted work: the earliest `nextPollAt` among pollable silo accounts for poll, the earliest author refresh due time for author-refresh, and the earliest avatar job next attempt time for avatars; delivery and discovery have no persisted business due time and show an absent value. The avatars row is shown as not enabled when avatar storage is not configured. The page refreshes itself with plain HTML while any task is running or has a pending wake, and stays idle otherwise. Runtime observations are process-local and cleared on restart, while `nextDueAt` remains accurate from persisted state. This ticket adds visibility only; manual triggers arrive later.

**Blocked by:** 01 — Tabbed admin shell with an Accounts-only landing

**Status:** done

- [x] The Tasks tab sits after Mappings and before Own sites in the shared tab header and marks itself active.
- [x] The page lists poll, delivery, discovery, author-refresh and avatars with readable labels and their enabled state; avatars appears disabled when avatar storage is absent.
- [x] Each task shows idle/running/queued state, `nextCheckAt`, `nextDueAt` where one exists, last start/finish, a short last-result summary and the last error; absent values show a clear placeholder and timestamps use `<time datetime="...">` with ISO-8601 text.
- [x] The scheduled loop records running, pending wake, last pass start/finish, last successful outcome, last error and next check target; `nextCheckAt` matches the target handed to the wait and is cleared while a pass runs or a wake is pending; a failed pass records the error while the loop keeps running; a later successful pass clears the error.
- [x] `nextDueAt` reports poll's earliest `nextPollAt` among enabled credential-valid silo accounts, author-refresh's earliest due time and avatars' earliest job next attempt time; delivery and discovery report null.
- [x] `GET <admin root>/api/tasks` returns `{ tasks: [...] }` with id, label, enabled, kind, interval, running, pending wake, next check, next due, last started, last finished, last summary and last error as ISO strings or null; the endpoint uses the existing admin authentication and rejects unsupported methods.
- [x] After a service restart the runtime fields (running, pending wake, last pass times, last summary, last error, next check) are empty while next due times still reflect persisted poll/author/avatar times.
- [x] The page emits a refresh only while some task is running or queued, and renders no refresh when all are idle.
- [x] Tests cover status transitions through the scheduled loop, due-time providers, the task JSON contract, the page fields, the disabled avatars row, auto-refresh presence/absence and restart behaviour. `npm run typecheck` and `npm test` pass.

## Comments

Implemented on ticket commit `fb215acf251db350b21214964d0fbcb9809b655a` (merged
with the integration tip in `43277bcd5deef8e17c6ba61fc06858ea30e2080b`) and
merged into `feat/admin-tabs-and-task-control` in merge commit
`949929e9f5088a693196972f6e8c87b28d94568b` (no conflicts).

The reusable `ScheduledLoop` now exposes process-local status (`running`,
`pendingWake`, `pendingForce`, `nextCheckAt`, `lastStartedAt`,
`lastFinishedAt`, `lastOutcome`, `lastError`), passes a `{ force }` pass
context to `run`, and keeps `nextCheckAt` equal to the actual wait target.
The new task registry (`src/scheduling/task-registry.ts`) holds the poll,
delivery, discovery, author-refresh and avatars descriptors and derives each
task's view and JSON. The Tasks tab (`/admin/tasks`) and `GET /admin/api/tasks`
show the five tasks, due times from persisted work (`PollScheduler.nextDueAt()`,
author refresh `nextDueAt()`, repository `nextAvatarJobAt()`), the disabled
avatars row without avatar storage, and a meta refresh only while a task is
running or queued.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
758/758 tests.

Final verification on the merged integration branch after review fixes: `npm run typecheck` passed; `npm test` passed 802/802 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
