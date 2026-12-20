# ADR-0032: Serve source pages from stored snapshots and refresh them in the background

## Status

Accepted. Amends ADR-0003, ADR-0008 and ADR-0025: a request for a live source
page is answered from its stored microformats2 snapshot without waiting for a
silo fetch. The subject is re-observed by a background **source page refresh**;
temporary unavailability leaves that snapshot in place instead of rendering an
error page. Extends manual resend to a `sent` target with an explicit
"Re-send anyway" action.

## Context

A Webmention receiver may accept a POST with a 2xx and verify the mention
asynchronously afterward. webmention.io does this: it answers 201 with a status
URL, then GETs the `source` URL and tries to find the `target` link there. Its
verification request times out after about six seconds. A timeout is recorded
on that status URL and the mention never appears in the site's mention API,
even though the sender recorded the POST as a success.

For a live source page, `renderSourcePage` currently re-observes the subject
through the extension's `fetchItem` before it renders. This is how luigi learns
that an interaction was edited, deleted, or had its author profile changed
without waiting for another poll that includes that old item. In the incident
that prompted this decision, the origin needed 1.25–1.32 seconds to answer a
source page request, and the deployment's edge proxy added further latency on
overseas origin fetches. Of 14 targets recorded as `sent` after HTTP 201,
webmention.io's own status URLs later reported 12 verification timeouts of
about six seconds. Two mentions were verified.

The lifecycle behavior is still wanted: an edit updates the permanent page and
re-notifies every target row it ever had, and a deleted subject tombstones the
page with 410 and re-notifies its targets. The problem is coupling that
observation to the HTTP response that a verifier is waiting for.

## Decision

### Serve requests from the stored snapshot

A GET or HEAD request for an existing live source page is answered from the
stored snapshot immediately. It does not await a silo request. The response is
the same microformats2 document, carries a strong `ETag` over its bytes, and
answers a matching conditional request with 304. A tombstone stays 410 and is
never refreshed.

A live source page no longer serves the 503 error page for a temporarily
unavailable subject. If a refresh reports `unavailable` or throws, the stored
snapshot, page state and targets stay as they are; the outcome is logged and a
later eligible request can refresh again.

### Refresh is a background, request-triggered source page refresh

Any GET or HEAD of a live page, including a conditional request answered with
304 and a visit through the admin page's source-page link, is the trigger for
a possible **source page refresh**:

- Only an extension that declares `supportsSingleItemFetch`, with a live page
  and a usable connected account (the same eligibility gates as the current
  render-time fetch), is refreshed. Extensions without it, such as Telegram,
  continue to serve their stored snapshot unchanged.
- At most one refresh for an interaction is pending or running. Concurrent
  requests for that interaction coalesce onto it.
- A refresh is enqueued only when no refresh for the interaction is pending or
  running and at least 10 minutes have passed since its last refresh finished.
  The TTL starts when a refresh finishes; `unavailable` and thrown failures
  count as a finished refresh too. A fresh poll observation does not reset it.
- Refreshes run with a global concurrency limit of 2. The TTL and concurrency
  limit are internal constants and have no configuration setting.
- There is no periodic refresh pass and no new scheduled task. A page that is
  never requested keeps its stored snapshot. There is no persisted last-checked
  timestamp and no schema change: the pending/running sets and last-finished
  times live in memory only. After a restart the first eligible request
  enqueues a refresh.
- When the service stops, pending and in-flight refreshes are cancelled. They
  do not block shutdown; a later request after restart can enqueue again.

### Outcomes keep the existing lifecycle rules

A refresh uses the existing `fetchItem` result vocabulary:

- `ok` updates the stored interaction and author profile snapshot through the
  existing recording and normalization path. An edit recomputes targets and
  re-notifies every existing target row, including one the edit stopped
  linking. A profile-only change refreshes page bytes and ETag without staging
  redelivery. New targets from an edit are delivered normally.
- `deleted` tombstones the page at the same URL (410), stages every target for
  redelivery and makes target endpoints rediscover, as the existing tombstone
  path does.
- `unavailable` or a thrown error leaves the snapshot, targets and delivery
  state alone, logs the outcome, and notifies nobody. A later eligible request
  retries after the TTL.

The updated snapshot and any target batch are persisted before delivery is
requested. Delivery uses the existing pending-delivery path and queue.

### Manual resend also covers a sent target

A receiver can accept the POST (2xx) and fail verification later, so a `sent`
target is no longer always final for an operator. `resendTarget` accepts
`sent` in addition to `failed` and `error`. The interaction view shows a
separately labelled "Re-send anyway" form for a `sent` target, posting to the
existing `<admin root>/targets/…/resend` route with the same browser-cookie
authentication and no token in the form action. It stages the target as due and
attempts it immediately, as the existing Resend flow does. `skipped` remains
non-resendable, and no CLI command is added. The delivery task's **force full
run** keeps its existing meaning: every `unsent` and `error` target, ignoring
time gates, with terminal `sent`, `skipped` and `failed` states excluded.

### Observability

Refreshes write structured logs only. Each refresh logs
`source page refresh started` and `source page refresh finished` with the
source page's `opaqueId`, interaction id, outcome (`ok`, `deleted`,
`unavailable` or `failed`) and duration; a `failed` outcome also logs the
error. The admin views and the Tasks page gain no refresh state and no new task
row.

## Consequences

- A verification request no longer waits on a silo API call, so Mastodon
  latency, rate limiting or an outage cannot make it time out. Concurrent
  verification requests for one source page collapse into one refresh. This
  also reduces the silo API calls that a burst of receiver requests causes.
- Edit detection, deletion and author-profile changes become eventually
  consistent. A refresh triggered by one request completes after that response,
  and a request made while the TTL is still valid enqueues no refresh. The next
  request after a deletion may therefore still receive the live snapshot until
  a refresh has recorded the tombstone. This is the accepted cost of keeping
  the verification path independent of the silo.
- Detection still happens only through requests. A page nobody requests and
  that no poll observes is not refreshed. This matches the previous trigger
  timing, while the result now arrives after the response.
- The in-memory state is lost on restart, causing one extra refresh on the
  first eligible request; no migration or durable queue is introduced.
- Serving a fast snapshot reduces origin latency, but a slow edge-to-origin
  route can still delay requests on its own. Deployment should keep `/i/`
  reachable without that added latency.
- Existing tests and the operator and extension docs that describe a
  synchronous render-time fetch or a 503 temporarily-unavailable page change to
  this contract.

## Alternatives considered

**Keep the synchronous fetch and rely on a faster edge or origin.** The fetch
still couples Webmention verification to Mastodon availability and latency; a
reverse proxy cannot remove that wait, and an origin near the receiver does not
shorten the silo call.

**Return the snapshot on failure or after a short timeout, while keeping the
rest synchronous.** This reduces some timeouts but leaves the common path
waiting on the silo and still spends the verification request's time budget on
it. The background model removes the coupling entirely.

**Add a persisted periodic refresh task for every live source page.** It would
refresh unvisited pages too, at the cost of steady silo load, a new scheduled
task, schema state and retry bookkeeping. Request-triggered refresh plus the
TTL keeps the scope and the traffic tied to actual demand.

**Only cache source pages at the edge.** The origin still performs the silo
fetch, and edits need cache invalidation to avoid stale verification documents.
An edge cache is complementary; it does not fix the request path.

**Let force full run resend `sent` targets.** That conflates retrying due work
with overriding a terminal success and would make accidental duplicate
notifications easy. A separately labelled "Re-send anyway" action makes the
operator's intent explicit.
