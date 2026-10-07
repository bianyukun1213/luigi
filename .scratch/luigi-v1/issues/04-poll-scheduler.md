# 04: poll-scheduler

**What to build:** Accounts are polled on a cadence that suits the application and respects what the application says about being asked too often.

A newly connected account polls promptly. An account quiet for a long time slows toward the upper bound. A reported rate limit causes a back-off that honors the destination's own retry hint where one is given. Every interval stays between the bounds the extension declares. Intervals carry jitter so several accounts do not poll in lockstep. Polls for one account never overlap. The time of the next run survives a restart.

**Blocked by:** 01, 02

**Status:** ready-for-agent

- [ ] A newly connected account is polled without waiting for a full interval
- [ ] An account with no new interactions for a long period moves toward the extension's upper bound over successive polls
- [ ] An extension reporting a rate limit causes the next interval to lengthen, and a retry hint is honored when present
- [ ] No interval ever falls outside the extension's declared bounds, including after a rate-limit back-off
- [ ] Two accounts with the same bounds do not receive identical next-run times
- [ ] A poll that exceeds its interval does not start a second concurrent poll for the same account
- [ ] Restarting between two polls runs the next poll at the time that was already scheduled, not immediately and not after a full fresh interval
- [ ] An account whose credential the silo rejects is disabled rather than retried forever
