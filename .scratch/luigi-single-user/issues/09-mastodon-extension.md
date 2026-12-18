# 09: mastodon-extension

**What to build:** A real Mastodon account connects through the CLI's redirect flow, and its interactions reach the user's own site as Webmentions. This ticket also adds the credential-passing point the real extensions need: the extension's silo-fetching calls receive the account's decrypted credential from the core, so an extension authenticates without holding state between calls. The extension requests read-only scopes, derives the account's identity from the authenticated instance, and canonicalizes URLs per instance so a URL on another instance is not this account's. It maps instance HTTP errors onto the lifecycle verbs: a revoked or invalid credential disables the account, a rate limit lengthens the interval, and a transient failure retries. A reply arrives as a reply, a favourite as a like, and a boost as a reshare; a reply nested under another reply is a reply; a reply quoting one of the user's own articles is a reply. Interactions authored by the account owner are dropped, and a non-public interaction produces no Webmention. The cursor is a local high-water mark; a second poll with no new activity sends nothing and does not re-read every post's reactions.

**Blocked by:** 04 (cli-accounts)

**Status:** ready-for-agent

- [ ] The CLI's redirect flow connects a Mastodon account through the extension, and the granted scopes are read-only.
- [ ] Connecting stores the account's identity, and the account view shows it.
- [ ] The core hands the decrypted credential to the extension's fetching calls; the extension authenticates with it and holds no state between calls.
- [ ] A favourite on the user's own post reaches the user's own site as a like.
- [ ] A boost reaches the user's own site as a reshare.
- [ ] A reply reaches the user's own site as a reply, including a reply nested under another reply.
- [ ] A reply quoting one of the user's own articles is classified as a reply rather than as an unclassified mention.
- [ ] An interaction authored by the user is dropped and produces no record.
- [ ] An unlisted interaction produces no Webmention, and a public one does.
- [ ] A URL on a different instance is not canonicalized as this account's.
- [ ] Revoking the credential in the instance's own settings disables the account rather than retrying forever.
- [ ] A rate-limit response lengthens the interval, and unlisted or followed-only visibility is not mistaken for public.
- [ ] A second poll with no new activity sends nothing and does not re-read every post's reactions.
