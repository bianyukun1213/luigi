# 05: admin-account-views

**What to build:** The management link opens a minimal server-rendered web UI on the loopback listener. A first visit to `/admin?token=…` with the valid management token sets an `HttpOnly`, `SameSite=Strict` cookie and redirects to the same address with no token in the URL. Later requests authenticate with that cookie alone; a request to an admin route with neither a valid token nor a valid cookie gets 401. After the first visit, pages never put the token in links or form actions. The pages here are read-only: the list of connected silo accounts (extension, identity, last successful poll, last delivery, current interval, and any disabled or credential-re-entry state with its reason) and the list of own sites the service is using from configuration.

**Blocked by:** 04 (cli-accounts)

**Status:** ready-for-agent

- [ ] A first visit to `/admin?token=<valid>` responds with a redirect to the token-free address and a `Set-Cookie` that is `HttpOnly` and `SameSite=Strict`.
- [ ] Following the redirect with that cookie returns the account list; without the cookie the admin route returns 401.
- [ ] A wrong token, a missing token, and a wrong cookie each get 401 on admin routes; source pages stay reachable with no token and no cookie.
- [ ] Rendered pages after the first visit contain the token in no link and no form action.
- [ ] The account list shows each account's extension, identity, last successful poll, last delivery, and current interval.
- [ ] An account that is disabled or needs its credential entered again is shown with that reason.
- [ ] The own-sites view lists exactly the configured `ownSites`, and offers no edit control.
