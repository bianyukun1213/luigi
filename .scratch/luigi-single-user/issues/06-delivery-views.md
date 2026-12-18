# 06: delivery-views

**What to build:** The management web UI shows what happened to each interaction and lets the owner retry a failed delivery. An interaction's view lists its targets with delivery state, attempts, last reason or error, status code, and endpoint, and distinguishes "no Webmention endpoint was found", "the destination rejected it", and "the destination was temporarily unreachable". An examined interaction that produced no Webmention explains why. From the view, a failed or errored target can be resent by a POST form: it becomes due for delivery again without waiting for its retry time or for the interaction to change, and the next attempt is made. Manual resend is the only write the web UI offers.

**Blocked by:** 05 (admin-account-views)

**Status:** ready-for-agent

- [ ] An interaction view lists each target with its state, attempts, last reason or error, status code, and endpoint.
- [ ] The view distinguishes no-endpoint-found, destination rejection, and temporary unreachability as the reason a target holds its state.
- [ ] An interaction that was examined and produced no Webmention has a visible explanation rather than being absent.
- [ ] Submitting the resend form for a failed or errored target makes it due immediately; the next delivery attempt happens with no edit to the interaction and without waiting for the retry time.
- [ ] Resend works with the browser cookie; the form action carries no token, and a resend request without the cookie is rejected.
- [ ] Resending one target leaves the other targets and their state undisturbed.
- [ ] The web UI offers no other mutating form or link: accounts, credentials, own sites, and configuration stay read-only or CLI-only.
