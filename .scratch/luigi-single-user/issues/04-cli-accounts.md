# 04: cli-accounts

**What to build:** Silo accounts are connected and disconnected from the terminal through the running service. The CLI reads the configuration file for the loopback admin base and the management token, sends the token in the `Authorization` header on every admin request, and exits non-zero with a clear message when the service is not running. A connect command naming an extension drives that extension's declared `CredentialFlow`: a `redirect` flow prints the authorization URL and completes on a loopback callback route of the admin listener; a `pasteToken` or `pasteBotToken` flow shows the extension's label, hint, and registration URL before prompting for the token. A new account's identity is derived once and remembered, and the account is due to poll immediately. Connecting a known identity again replaces its credential and resets its schedule. A disconnect command deletes the account's stored credential so it stops polling. A command prints the `/admin?token=…` management link for the web UI.

**Blocked by:** 03 (configured-service)

**Status:** ready-for-agent

- [ ] A command prints the management link containing the configured token and the loopback admin base.
- [ ] Every admin request from the CLI carries the management token in the `Authorization` header; an admin request without it is rejected.
- [ ] With the service not running, CLI commands exit non-zero with a clear message.
- [ ] Connecting through a redirect flow prints the authorization URL, completes at the loopback callback of the running service, stores the account with its derived identity, and makes it due to poll immediately.
- [ ] Connecting through a paste-token or paste-bot-token flow shows the extension's label, hint, and (where declared) registration URL before reading the token.
- [ ] Connecting an already-known identity stores the new credential, clears any disabled or credential-error state, and resets the schedule so the fresh grant polls promptly.
- [ ] Disconnecting deletes the stored credential and the account stops being polled; no admin request without the token can do either.
- [ ] Two accounts on the same extension with different identity account ids can both exist; the same identity connects to one account.
- [ ] CLI authentication over the loopback listener works from the `Authorization` header alone, with no browser cookie.
