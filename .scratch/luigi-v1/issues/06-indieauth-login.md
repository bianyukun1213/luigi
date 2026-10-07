# 06: indieauth-login

**What to build:** A person can sign in with their own domain, and the set of URLs `luigi` is willing to notify is the set they have proven they own.

Login is IndieAuth against an external verification service, which requires `luigi` to serve its own discovery document, authorization endpoint, and token endpoint, and to resolve the returned identity to the user's own `me` URL. Additional domains are accepted only when the identity document declares them with a `me` relation, and acceptance is at the domain level. A URL on a domain that was not verified never becomes a target.

The minimal interface lives here too: the list of connected accounts with each one's identity and last poll, the list of accepted own-site domains, the per-interaction delivery view showing each target's state and the reason for it, and any loss window recorded by an extension. Re-sending a failed delivery by hand is available from that view.

A command-line entry point establishes the first user, so a fresh install has a way in.

**Blocked by:** 01, 02

**Status:** ready-for-agent

- [ ] The discovery document, authorization endpoint, and token endpoint satisfy an IndieAuth client, verified against a stub authorization server
- [ ] Signing in establishes a session, and the session does not survive as a usable value in a database dump
- [ ] An own-site domain verified by signing in is accepted as a target domain
- [ ] A second domain named with a `me` relation on the identity document is accepted without a second sign-in
- [ ] A second domain that is not so named is rejected, and an interaction linking to it produces no target
- [ ] Removing a domain stops new target computation for it, and leaves existing records intact
- [ ] A user cannot see or act on another user's accounts, domains, mappings, or deliveries
- [ ] The account list shows each account's identity, last poll, and last delivery
- [ ] The delivery view shows, per target, its state and the reason it holds that state, distinguishing no-endpoint-found from rejected from temporarily-unreachable
- [ ] The delivery view explains why an interaction produced nothing rather than leaving it absent
- [ ] Re-sending a failed delivery works without editing the interaction
- [ ] First-run setup establishes an initial user without editing a database by hand
