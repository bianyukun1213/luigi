# 02: Cache uploaded avatars through the official S3 SDK

**What to build:** Add the core avatar pipeline and object storage, using the official S3 SDK as required by the priority-library-adoption spec. Parse and validate the optional `avatarStorage` block and credential environment variables, then upload validated avatar bytes to the configured S3-compatible endpoint with an SDK PutObject request routed through a custom request handler over the existing guarded transport (direct address checks/DNS pin or configured `outboundProxy`). Disable SDK retries/checksum behavior incompatible with R2 so the durable avatar job queue owns attempts. Validate JPEG/PNG/WebP/GIF bytes up to 1 MiB, hash content into the configured key prefix, store the public URL using `publicBaseUrl`, and render `img.u-photo` on the source page. Observations with bytes enqueue a persisted upload job without blocking polling/delivery; a background loop retries uploads with backoff from 5 seconds to 30 minutes without giving up, survives restart, writes the URL into the current snapshot and refreshes ETag without resending Webmentions, and discards stale/superseded/tombstoned work. This ticket completes the S3 SDK portion of the library-adoption spec; remote download-descriptor retries and real silo avatar fetches follow in later tickets.

**Blocked by:** source-page-author-profiles/01 — Store and render author profile snapshots; priority-library-adoption/01 — Runtime dependency baseline

**Status:** done

- [x] With `avatarStorage` absent, the service starts normally, performs no avatar uploads, omits avatars and still renders profile text; present blocks validate required fields/defaults and required AWS environment variables with setting-named startup errors and no startup connectivity probe.
- [x] The S3 adapter uses the official SDK with explicit endpoint/region/bucket/path-style/session credentials, one HTTP attempt per job attempt, R2-compatible checksum settings, immutable object cache headers and content-addressed keys/public URLs.
- [x] Uploads reach the configured endpoint through the guarded transport or `outboundProxy` CONNECT tunnel, preserve signed request bytes/headers, refuse redirects and surface sanitized S3 error details; Webmention/direct discovery traffic stays on its existing path.
- [x] Avatar bytes are accepted only after magic-byte format validation and the 1 MiB ceiling; invalid/oversized images are permanently omitted with a warning and no retry.
- [x] The avatar job queue is persisted in SQLite and mirrored in memory, starts/recovers on service start, retries upload failures with the documented unbounded capped backoff, replaces pending work for a newer observation and never lets stale completion overwrite a newer snapshot.
- [x] A successful upload updates only the interaction's avatar URL, changes source-page bytes/ETag and never resends a Webmention; plaintext credentials/tokens/authorization headers never appear in logs or pages.
- [x] Tests through the service seam with local fake S3 and proxy servers verify the wire PUT, proxy/direct routing, retries, persistence across restart and rendered avatar; existing source-page target verification stays intact.

## Comments

Implemented in `7881bf2` and merged into `feat/source-page-author-profiles` as
`2d974d4`. `avatarStorage` is validated with env-only AWS credentials; the S3
adapter uses the official SDK PutObject over a new guarded binary PUT; migration
8 adds the avatar snapshot fields and durable `avatar_jobs`; the pipeline and
background worker handle upload jobs, capped unbounded backoff, stale/superseded
and tombstoned work, and never redeliver Webmentions. Rendering emits `img.u-photo`
for the stored public URL. `npm run typecheck` and `npm test` pass (470 tests).
