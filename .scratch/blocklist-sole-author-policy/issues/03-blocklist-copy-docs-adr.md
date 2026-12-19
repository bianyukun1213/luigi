# 03: Blocklist page, operator docs and ADR describe self-suppression

**What to build:** Make the operator-facing explanation match the behaviour delivered by tickets 01 and 02. The Blocklist tab describes the account blocklist as the only author-level rule, says every public interaction is allowed unless its author is listed in that channel scope, and explains that the connected account's own author identity is an ordinary entry managed by the same add and remove forms. Through those existing HTML forms an operator can add their own identity, see a new self-interaction refused with the blocklist reason, remove the entry, and see a later new observation admitted. README, deployment guidance, extension-author guidance, the glossary, contract and design comments are updated, and a new ADR records the decision.

**Blocked by:** 01 — Connected-author interactions go through the account blocklist; 02 — Own-authored interactions get ordinary author presentation.

**Status:** done

- [x] The Blocklist tab's empty and non-empty prose no longer mentions `non-own` or a non-public, non-own allow-all rule. It says every public interaction is allowed unless its author is listed in that channel scope, and states that the connected account's own author identity can be listed and removed through the same forms.
- [x] An admin HTTP test using the existing add and remove forms covers the self-suppression journey: adding the connected author identity suppresses a new self-authored interaction with the blocklist reason and no source page; removing it lets a later new observation propagate. The page remains server-rendered and no new control, field, route, API or CLI command is added.
- [x] Operator documentation states that the account blocklist is the only author-level admission rule; own-post classification, non-public refusal and Telegram direct-comment or content eligibility are separate gates ahead of it. It gives the stable identity and channel-scope forms for suppressing one's own interactions on Mastodon and on Telegram, including that the bot's Telegram identity and the user's personal Telegram identity are different authors and that Telegram scopes are per channel.
- [x] Operator documentation explains the new default: own-authored public interactions propagate unless their author is listed; no blocklist entries are seeded on upgrade; the blocklist is prospective, so entries intended to suppress future self-interactions should be added before the first poll; old refused interactions are not backfilled and already recorded interactions are not removed by a later entry.
- [x] The extension author guide, extension contract and design comments describe author identity as the key for author records, blocklist matching, deduplication and other identity comparisons. They no longer instruct extensions to drop the user's own actions, and state that extensions do not read the blocklist.
- [x] A new ADR records the account blocklist as the single author-level refusal and the separation from own-post, visibility and direct-comment rules. It supersedes the earlier own-action statements in the prior ADRs and notes the avatar-parity decision. README and deployment guidance no longer describe an own-action refusal, including the Telegram bot-authored comment passage and the examined-refusal reason guidance.
- [x] Admin view tests for the old allow-all wording are updated, and all documentation examples and links remain valid. Type checking and the full suite pass. No runtime behaviour other than the operator-facing copy changes.

## Comments

Implemented on ticket commit `b7d68030d9f05b5fea977d70df182b90f75ca0c9`
and merged into `feat/blocklist-sole-author-policy` in merge commit
`c61e6e6e2d1c0a8dfc6fc2071082b8118cbeb77e`.

The Blocklist tab now describes public interactions as allowed unless their
author is listed in that channel scope and documents the connected account's
own author identity as an ordinary entry. Operator and extension-author
documentation, glossary, design and interface comments, the existing ADRs and
the new ADR-0023 all describe the blocklist as the sole author-level refusal.
The admin HTTP journey covers adding and removing the connected author through
the existing forms.

Standards review fixes for this feature, including glossary vocabulary in the
new ADR, spec and tickets, were merged separately in
`257f0bda77d0d3f53e57f0222d645096de3efe3e`.
