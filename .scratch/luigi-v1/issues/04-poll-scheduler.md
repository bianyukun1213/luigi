# 04: poll-scheduler

**What to build:** Accounts are polled on a cadence that suits the application and respects what the application says about being asked too often.

A newly connected account polls promptly. An account quiet for a long time slows toward the upper bound. A reported rate limit causes a back-off that honors the destination's own retry hint where one is given. Every interval stays between the bounds the extension declares. Intervals carry jitter so several accounts do not poll in lockstep. Polls for one account never overlap. The time of the next run survives a restart.

**Blocked by:** 01, 02

**Status:** done

- [x] A newly connected account is polled without waiting for a full interval
- [x] An account with no new interactions for a long period moves toward the extension's upper bound over successive polls
- [x] An extension reporting a rate limit causes the next interval to lengthen, and a retry hint is honored when present
- [x] No interval ever falls outside the extension's declared bounds, including after a rate-limit back-off
- [x] Two accounts with the same bounds do not receive identical next-run times
- [x] A poll that exceeds its interval does not start a second concurrent poll for the same account
- [x] Restarting between two polls runs the next poll at the time that was already scheduled, not immediately and not after a full fresh interval
- [x] An account whose credential the silo rejects is disabled rather than retried forever

## Comments

Implemented. `npm test` and `npm run typecheck` are the whole loop; nothing new
has to be installed.

Where it lives:

- `src/scheduling/cadence.ts` — the policy, pure: the interval after a poll, the
  back-off after a rate limit, jitter, and the bounds check. No clock, no store,
  no extension, so what happens at each end of the bounds is stated directly.
- `src/scheduling/poll-scheduler.ts` — one pass over the store (`tick`), the loop
  that drives it, the in-flight guard, and the write of the next run. The poll
  itself is handed in, so the cadence is tested without a silo.
- `src/repository/interface.ts`, `migrations.ts` (migration 3), `sqlite.ts` — the
  schedule is two columns on `silo_accounts`, `next_poll_at` and
  `poll_interval_ms`, so a restart resumes it rather than starting it over.
- `src/core/pipeline.ts` — reconnecting an account clears its cadence and its
  disabled flag, so a fresh grant is polled promptly.
- Tests. `src/scheduling/cadence.test.ts` for the policy and
  `src/scheduling/poll-scheduler.test.ts` for the checklist;
  `src/repository/sqlite.test.ts` for a version-1 database being brought forward
  with its rows readable; `src/core/durability.test.ts` for a restart over real
  SQLite; `src/core/pipeline.test.ts` for a reconnect.

Decisions worth carrying into later tickets:

- **The next run is stored, not derived.** `nextPollAt` is a column, and the loop
  runs when the store says to. Absent means "due now", which is the whole of the
  "a newly connected account polls promptly" rule: the scheduler does not
  special-case a fresh account, and an account that predates the scheduler reads
  as due.
- **The interval and the time are two fields.** `pollIntervalMs` is the cadence
  the policy settled on, `nextPollAt` is that plus jitter applied to the moment
  the poll finished. Storing the pre-jitter interval keeps the growth ladder from
  drifting, so the ceiling is reached after a predictable number of quiet polls.
- **Jitter moves toward whichever bound has room.** A floor-only or ceiling-only
  jitter collapses two accounts connected at the same moment back onto that
  bound, which is the lockstep jitter exists to break. This way the two differ by
  construction rather than by luck.
- **A rate-limit hint is a floor on the scheduled time, not just on the
  interval.** The first version lengthened the interval to the hint and then let
  jitter move the run below it, which is a real bug: a silo that asks to be left
  alone for fifteen minutes finds itself asked again after thirteen. Jitter now
  goes only where the hint leaves room.
- **A hint beyond the declared ceiling is answered with the ceiling.** Ticket
  item 4 says no interval leaves the bounds "including after a rate-limit
  back-off", and the ceiling is the extension's own statement about this silo's
  limits, so it wins.
- **A rate limit lengthens even the first interval.** An earlier version gave a
  never-polled account the floor on its first quiet poll, and that exception
  swallowed the first rate limit too: the silo asks to be left alone and the
  cadence does not change. The floor is now only what the growth is measured
  from, so every one of the four dispositions moves the interval.
- **The extension's four dispositions drive four behaviours.** `disable` writes
  `disabledAt`; `rateLimited` lengthens, honoring the hint; `transient` doubles;
  `permanent` goes straight to the ceiling, because walking a hopeless failure up
  to it spends the quota the climb costs. The core owns that reading — the
  extension supplies the disposition, the policy is here — so the signal is
  `failed` plus `worthRetrying`, and the reported outcome stays in the core's own
  words.
- **The interval is grown from the record as the poll left it.** The scheduler
  reads the account back before writing, because the poll has just written the
  cursor and the last-poll time and writing the copy the pass started with would
  undo that. The durability test asserts the cursor survives, not just the
  schedule.
- **Bounds that are not a cadence are refused.** A floor above the ceiling, a
  `NaN`, an interval of zero, or a floor equal to the ceiling is refused at the
  poll attempt rather than clamped. Clamping would quietly break the guarantee
  the bounds exist to make, and a floor equal to the ceiling leaves no room for
  the jitter ticket item 5 requires, so the two items could not both hold. The
  refusal surfaces from `tick()`; the loop logs it and looks again on the idle
  cadence, so one bad declaration cannot take polling down.
- **The poll receives no scheduler.** `PollScheduler` takes
  `poll: (siloAccountId) => Promise<PollOutcome>`, which `Pipeline.recordPoll`
  satisfies structurally. The pipeline stays unaware that anything schedules it,
  and the scheduler has no opinion about how a poll works.
- **A reconnect is polled promptly too.** `connectAccount`'s reconnect branch
  clears `nextPollAt`, `pollIntervalMs` and `disabledAt`, so a fresh grant — most
  often the fix for the account item 8 disabled — proves itself with a poll
  rather than waiting out a cadence learned before it was broken. The cost is one
  discarded back-off.

Deferred, deliberately:

- **The composition root is ticket 12's.** Nothing ships a running `luigi` yet, so
  the scheduler is constructed by its tests and by the durability test; wiring it
  to the pipeline, the HTTP server and shutdown is the composition ticket's job,
  as `Repository.close()` already is.
- **Nothing schedules the delivery loop.** Delivery runs at the end of every poll
  (`recordPoll` calls `deliverPending`), which is ticket 01's shape; a delivery
  cadence of its own has no ticket yet and no requirement behind it.
- **Per-account concurrency limits.** Due accounts are polled together rather
  than one after another, because a silo that long-polls as Telegram does would
  otherwise hold up every other account. A bound on how many start at once is a
  question for the ticket that has several real extensions and a real instance.

Reviewed on both axes (standards and spec) before committing. What that review
changed:

- **Fixed, and the two that mattered were spec findings.** A rate limit on an
  account's first poll changed nothing, because the "no interval to lengthen yet"
  exception applied to it as well; the exception is gone. And `usableBounds`
  accepted a floor equal to the ceiling, where there is no room for jitter — so
  two accounts on those bounds would share a next-run time, which is exactly what
  item 5 forbids; that pair is now refused.
- **Fixed, standards.** The cadence vocabulary said `activity`, which
  `GLOSSARY.md` lists as a word to avoid for an interaction; it is now
  `new-interactions`, in the spec's own phrasing. A run's outcome no longer mixes
  the extension's dispositions with the core's cadence words — it is the signal
  it acted on, derived in one place rather than decided twice. `isPollable`
  replaces two spellings of "not disabled", and the idle-sleep constant follows
  the repo's lowercase naming.
- **Fixed, unproven claims.** Both restart tests asserted arithmetic that the
  test's own setup implied; they now assert that a pass which polls nothing
  leaves the stored schedule exactly as it found it. The overrun test's account
  now has a schedule that has actually passed, so "overdue" is what the setup
  creates rather than a description of it.
- **Removed.** A repository test that round-tripped the two new columns: the
  durability test already makes that claim through the pipeline, and spec.md's
  testing decisions put the repository interface out of the test suite's scope.
- **Kept, against a finding.** `sqlite.test.ts` still needs
  `DEFAULT_DATABASE_FILE`, because the version-1 case cannot be built through the
  pipeline: the current repository's write path names columns that did not exist
  then, which is the situation under test. `PollOutcome` stays a structural
  two-field interface rather than `Pick<PollResult, …>`, so scheduling does not
  depend on the pipeline it is handed. `(bounds, policy)` stays two arguments,
  matching `backoffDelayMs(attempts, backoff)`. The `Sleep` seam stays: it is the
  loop's only injectable boundary, and without it the loop would be untested.

