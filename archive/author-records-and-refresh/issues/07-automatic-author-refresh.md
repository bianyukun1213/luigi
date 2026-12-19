# 07: Automatic author refresh every 24 hours

**What to build:** Drive author refresh automatically with the reusable `ScheduledLoop`. A newly observed author's first automatic refresh is due about 24 hours after first observation. After each successful refresh, the next due time is now plus 24 hours with ±10% jitter, persisted on the author record; a restart resumes from persisted state. Only authors with at least one live source page and at least one usable enabled account whose credential decrypts are eligible. All silo accounts of the extension are candidates; prefer the earliest usable one, skip unusable ones, and pause the author only when none is usable. Process due authors in bounded work, allow at most one refresh request per extension account and honour the extension's `retryAfterMs`. Allow at most one refresh per author: a manual refresh meeting an in-flight scheduled refresh waits for and reports that result; a manual request after completion starts a new refresh. Automatic refresh uses the stored backoff after transient failures and skips until due again. A permanently unavailable author stops automatic refresh until a successful manual refresh or ordinary observation clears the mark and resumes the schedule; success resets backoff. The scheduled loop owns only wake timing; author refresh owns persisted due state, eligibility and writes. Manual refresh keeps its existing bypasses and limits.

**Blocked by:** scheduled-loop 01 — Reusable ScheduledLoop with delivery and discovery on Croner; 05 — Manual Mastodon author refresh through admin API and CLI; 06 — Telegram user author profile lookup by numeric id

**Status:** done

- [x] A fresh author becomes due about 24 hours after first observation; after a successful scheduled refresh the persisted next due time is now plus 24 hours ±10% jitter; a restart resumes existing due times.
- [x] Only authors with a live page and a usable extension account are scheduled; account choice prefers the earliest usable one, skips unusable ones and pauses only when the extension has no usable account.
- [x] At most one refresh request is in flight per extension account, due authors are processed in bounded work and `retryAfterMs` is honoured.
- [x] At most one refresh per author is in flight; a manual refresh joining a scheduled one gets the same result, and a later manual refresh starts another.
- [x] Transient failures back off automatically from the persisted attempt; success resets backoff; permanent unavailability stops automatic refresh until manual or ordinary observation success clears it and resumes the schedule.
- [x] The automatic scheduler is a `ScheduledLoop` with author-owned due state and writes; PollScheduler, AvatarWorker and other loops are unaffected; fake-clock/wait tests cover due timing, jitter bounds, eligibility, restart, errors and concurrency; typecheck and full suite pass.

## Comments

Implemented on ticket commit `91b74f084c34c1ac5abd96236e2d52bdf78692c3` and merged
into `feat/author-records-and-refresh` in merge commit
`3fbe781583358ac0a7fbdbee21c44be3a3453c80` (no conflicts).

Added `AuthorRefreshScheduler` delegating wake timing to the reusable due-driven
`ScheduledLoop` and wired it into service start/stop/wake with the injected
clock, wait, logger and signal; other loops are unaffected. Author refresh owns
persisted due times and writes: new authors are due about 24 hours after first
observation; success sets the next due time to now plus 24 hours with ±10% jitter;
SQLite reopen and service restart resume persisted schedules. Only authors with a
live source page, lookup-capable extension and at least one usable enabled,
decryptable account are eligible; all accounts of the extension are candidates
preferring the earliest usable one. Due work is bounded by batch and concurrency,
at most one refresh is in flight per extension account and per author, manual
requests join in-flight scheduled work, and `retryAfterMs` is honoured with a
persisted account cooldown. Transient failures back off from the persisted state
and reset on success; unavailable authors stop automatic refresh until a
successful manual or ordinary observation clears the mark and resumes the
schedule. Added fake-clock/wait scheduler, restart, eligibility, concurrency and
error tests.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
705/705 tests.

Final verification on the merged integration branch after review fixes: `npm run typecheck` passed; `npm test` passed 707/707 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
