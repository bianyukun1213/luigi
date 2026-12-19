# Spec: browser-locale formatting for admin timestamps

Status: done

## Problem Statement

Every admin tab shows an instant as a raw ISO-8601 string such as
`2026-12-19T11:55:03.000Z`. The value is machine-clear, and hard for the
operator to read: the browser's locale ordering and local time zone are
ignored, so reading a last-started or next-check time means converting UTC
mentally. The operator asked for admin times to be formatted according to the
browser's locale, and allowed a frontend script.

## Solution

The server-rendered admin keeps emitting each instant as
`<time datetime="…">ISO-8601</time>`. One small static inline script at the end
of the shared admin page shell rewrites the visible text of each
`time[datetime]` element with
`Intl.DateTimeFormat(navigator.language, { dateStyle: 'medium', timeStyle: 'medium' })`,
which uses the browser's locale and local time zone. The precise instant stays
in `datetime` and is copied to `title` for hover access. Without JavaScript the
ISO text remains visible and the admin stays fully usable.

## Requirements

- Every admin page rendered by the shared shell carries exactly one inline
  script with no `src` attribute: Accounts, Interactions, interaction detail,
  Blocklist (including 400 re-renders), Mappings, Tasks, and Own sites.
- Server output keeps every timestamp as `<time datetime="ISO">ISO</time>`;
  absent values keep their existing placeholder spans.
- The script reads each element's `datetime` attribute, leaves an absent or
  unparseable instant untouched, sets `title` to the ISO string, and writes
  the `Intl.DateTimeFormat` output as the element's text.
- The formatter uses `navigator.language` as its locale and leaves the time
  zone unset so the browser's local zone applies. It shows a medium-length
  date and a medium-length time including seconds.
- The script runs after the main content so every time element exists, and
  runs again on each plain HTML meta-refresh reload.
- The script is static: no page value, token, or error text is interpolated
  into it.
- No new runtime dependency, frontend framework, or build step is added. UI
  copy stays English; only the time display follows the browser locale.

## Out of Scope

- Server-side `Accept-Language` negotiation.
- Translating UI copy.
- Relative times ("2 minutes ago"), live ticking, or client-side rendering.
- Changing JSON APIs, stored values, or CLI output.

## Testing Decisions

- The rendered HTML seam verifies the ISO fallback, exactly one inline script,
  its position after the time elements, and a consistent script across pages.
- The script is executed in a `node:vm` browser-like context with a fake
  `document` and a real `Intl.DateTimeFormat` fixed to UTC: the locale comes
  from `navigator.language`, the options request medium date and time, a
  `zh-CN` browser sees Chinese-order text, an `en-US` browser sees US-order
  text, `title` keeps the exact instant, and an invalid `datetime` keeps its
  fallback text.
- Existing script-free assertions become assertions that the shared
  time-formatting script is the only script and that hostile values cannot
  inject another one.
