# ADR-0010: Own sites are a configured list

## Status

Accepted. Supersedes the own-site verification half of ADR-0005.

## Context

Sending is restricted to the user's own sites so that a misconfigured interaction link cannot make `luigi` notify a stranger. Under the multi-user direction the service had to discover whose site was whose, so `luigi` accepted domains only after IndieAuth and a `rel="me"` check on the identity document.

With one user, the person who runs the instance, the configuration is written by the person whose sites these are.

## Decision

Own-site domains are a list in `luigi`'s configuration. Target computation accepts a URL only when its domain is in that list. There is no verification fetch, no `verifiedAt`, and no `rel="me"` check.

Matching stays at the domain level, unchanged from ADR-0005: the URL's hostname must equal one of the configured domains exactly. Subdomains are not inherited, because a subdomain is frequently hosted by a third party.

The configuration is the source of truth for own sites. The repository keeps no own-site record: the `own_sites` table, `OwnSiteRecord`, and the own-site methods of the repository interface are removed.

## Consequences

There is no unverified third-party input in the ownership decision; the operator's configuration asserts it. A wrong entry means `luigi` may send Webmentions to a site the operator does not control, which is the operator's own misconfiguration to avoid.

## Alternatives considered

**Keep `rel="me"` verification against a configured identity URL.** Rejected: the verification existed to establish ownership the service could not otherwise trust, and the single operator's configuration already carries that trust.

**Keep IndieAuth for this purpose alone.** Rejected: it keeps the largest multi-user component for a question configuration answers directly.
