# 01: Admin timestamps display in the browser's locale

**What to build:** One static inline script in the shared admin page shell
formats every `<time datetime>` element with `Intl.DateTimeFormat` using the
browser's locale and local time zone. The server keeps rendering ISO-8601 text
inside `<time>` as the no-script fallback, and `title` exposes the exact
instant. No admin page gains any other script.

**Status:** done

- [x] The shared page shell adds one inline script after the content; every
  admin page (including Blocklist 400 re-renders) carries it and no other
  script; no page value or token reaches the script.
- [x] Server-rendered timestamps remain `<time datetime="ISO">ISO</time>` and
  placeholders remain unchanged.
- [x] The script formats each `time[datetime]` with
  `Intl.DateTimeFormat(navigator.language, { dateStyle: 'medium', timeStyle: 'medium' })`,
  sets `title` to the ISO instant, and leaves an unparseable instant untouched.
- [x] Tests execute the script in a browser-like VM context and prove the
  locale comes from `navigator.language`, the local time zone is left to the
  browser, Chinese and US English output differ as expected, and the fallback
  survives.
- [x] Existing "script-free" tests are updated to assert the single shared
  script and that hostile values cannot inject another.
- [x] ADR-0022 and the admin-tabs spec record the progressive-enhancement
  script instead of the old absolute "no scripts" rule.
- [x] `npm run typecheck` passes and the full `npm test` suite passes (804/804).

## Comments

Implementation: `src/http/admin-views.ts` adds `LOCAL_TIME_SCRIPT` and appends
it inside the shared `page()` shell after `<main>`. The new
`src/http/admin-time-formatting.test.ts` runs the served script in a
browser-like `node:vm` context to cover locale selection, local-time-zone
defaulting, output, `title`, and invalid-input fallback. Existing admin and
blocklist tests now assert that the shared script is the only script and that
hostile values cannot inject another.

Verification: `npm run typecheck` passed; `npm test` passed 804/804 tests.
