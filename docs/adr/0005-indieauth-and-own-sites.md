# ADR-0005: IndieAuth for login, and own-site domains follow `rel="me"`

## Status

Superseded by ADR-0009 (login) and ADR-0010 (own sites).

## Context

A multi-user service needs a login, and it needs to know which URLs count as a given user's own sites, because sending is restricted to those. The prior art infers own sites from the profile links on the application account, excluding the application's own domain — a heuristic that can attribute somebody else's domain to the user and can miss the user's real site.

Two questions had to be answered together, because the login mechanism determines what identity is available: how a user proves who they are, and how one verified identity expands into a set of target URLs.

## Decision

Login is IndieAuth, using an external login service as the verification endpoint. The identity it returns is the user's `me` URL. Additional domains are accepted only when the `me` document declares them with `rel="me"`.

## Consequences

The external login service verifies identity but does not issue `luigi`'s session, so `luigi` must run its own authorization and token endpoints plus discovery. This is the largest single component that multi-user status adds.

Domain-level acceptance rather than origin-level is deliberate: subdomains are frequently hosted by third parties, so treating every subdomain as the user's own would widen the target set to URLs the user does not control. Requiring `rel="me"` for extra domains means the cost of verifying one is a page fetch by the core, and the user needs no understanding of the mechanism.

## Alternatives considered

**Deriving own sites from application profile links.** Rejected as a heuristic that cannot distinguish the user's domains from domains they merely link to.

**A manual list with a confirmation screen.** Rejected in favour of verification, since a wrong entry here means the service sends unsolicited mentions to a stranger's site.

**Requiring a separate IndieAuth verification per domain.** Rejected because it turns "I have two domains" into two logins.
