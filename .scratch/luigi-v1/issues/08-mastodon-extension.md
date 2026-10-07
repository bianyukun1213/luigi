# 08: mastodon-extension

**What to build:** A real Mastodon user connects their account and receives Webmentions on their own site for replies, likes, and boosts.

The extension uses a redirect credential flow with read-only scopes, derives the account's identity from the authenticated instance, and canonicalizes URLs per instance so a URL on another instance is not treated as this account's. It maps the instance's HTTP errors onto the lifecycle verbs — a revoked or invalid credential disables the account, a rate limit backs off, and a transient failure retries.

Interactions arrive as the correct type: a reply as a reply, a favourite as a like, a boost as a reshare. An interaction authored by the account's own user is dropped. A non-public interaction produces no Webmention.

The cursor is a local high-water mark, because the instance's own status listing offers no server-side cursor; the extension must not assume one.

**Blocked by:** 03, 06, 07

**Status:** ready-for-agent

- [ ] A user authorizes only read scopes, and the granted scopes are visible in the interface
- [ ] Connecting an account stores its identity, and the account list shows it
- [ ] A favourite on the user's own post reaches the user's own site as a like
- [ ] A boost reaches the user's own site as a reshare
- [ ] A reply reaches the user's own site as a reply, including a reply nested under another reply
- [ ] A reply quoting one of the user's own articles is classified as a reply rather than as an unclassified mention
- [ ] An interaction authored by the user is dropped and produces no record
- [ ] An unlisted interaction produces no Webmention, and a public one does
- [ ] A URL on a different instance is not canonicalized as this account's
- [ ] Revoking the credential in the instance's own settings disables the account rather than retrying forever
- [ ] A rate-limit response lengthens the interval, and an unlisted-status or followed-only visibility is not mistaken for public
- [ ] A second poll with no new activity sends nothing and does not re-read every post's reactions
