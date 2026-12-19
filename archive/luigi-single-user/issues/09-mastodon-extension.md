# 09: mastodon-extension

**What to build:** A real Mastodon account connects through the CLI's redirect flow, and its interactions reach the user's own site as Webmentions. This ticket also adds the credential-passing point the real extensions need: the extension's silo-fetching calls receive the account's decrypted credential from the core, so an extension authenticates without holding state between calls. The extension requests read-only scopes, derives the account's identity from the authenticated instance, and canonicalizes URLs per instance so a URL on another instance is not this account's. It maps instance HTTP errors onto the lifecycle verbs: a revoked or invalid credential disables the account, a rate limit lengthens the interval, and a transient failure retries. A reply arrives as a reply, a favourite as a like, and a boost as a reshare; a reply nested under another reply is a reply; a reply quoting one of the user's own articles is a reply. Interactions authored by the account owner are dropped, and a non-public interaction produces no Webmention. The cursor is a local high-water mark; a second poll with no new activity sends nothing and does not re-read every post's reactions.

**Blocked by:** 04 (cli-accounts)

**Status:** done

- [x] The CLI's redirect flow connects a Mastodon account through the extension, and the granted scopes are read-only.
- [x] Connecting stores the account's identity, and the account view shows it.
- [x] The core hands the decrypted credential to the extension's fetching calls; the extension authenticates with it and holds no state between calls.
- [x] A favourite on the user's own post reaches the user's own site as a like.
- [x] A boost reaches the user's own site as a reshare.
- [x] A reply reaches the user's own site as a reply, including a reply nested under another reply.
- [x] A reply quoting one of the user's own articles is classified as a reply rather than as an unclassified mention.
- [x] An interaction authored by the user is dropped and produces no record.
- [x] An unlisted interaction produces no Webmention, and a public one does.
- [x] A URL on a different instance is not canonicalized as this account's.
- [x] Revoking the credential in the instance's own settings disables the account rather than retrying forever.
- [x] A rate-limit response lengthens the interval, and unlisted or followed-only visibility is not mistaken for public.
- [x] A second poll with no new activity sends nothing and does not re-read every post's reactions.

## Comments

Implemented the built-in `mastodon` extension under `src/extensions/mastodon.ts`, registered it in `createExtensionRegistry`, and exercised it end to end through the real CLI redirect flow, admin account view, pipeline, and scheduler against a local Mastodon API stub in `src/extensions/mastodon.test.ts`.

Two supporting changes went beyond the ticket's stated credential argument. A silo's one-time redirect code must be exchanged before it can authenticate later stateless fetches, so `SiloExtension.exchangeAuthorizationCode` is optional and the core stores the returned credential; extensions that omit it keep storing the callback code. The shipped registry also needs the instance URL and the hand-registered OAuth application's client id and secret, so `Configuration.extensions.mastodon` (and `mastodon-<name>` aliases for other instances) carries those settings, with the optional config object documented in the README. ADR-0008 and the extension author guide describe the exchange hook.

The extension keeps a JSON local high-water mark plus last-read reaction counts in the opaque cursor. A quiet poll lists own posts to catch edits but skips context and reaction lists whose counts did not change. Reaction pagination is bounded at 100 pages of 80 accounts. `npm run typecheck` and `npm test` pass (259 tests).
