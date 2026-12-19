# 01: Write serve logs to rotating files

**What to build:** Make `luigi serve` write every structured operational log line to stderr and to a rotating file using `winston` and `winston-daily-rotate-file`. Default to `<dataDir>/logs/luigi-%DATE%.log`, creating the directory automatically, with configurable optional `logging` settings for directory, file name, level, size, retention and gzip. Use the shared timestamped line format `timestamp [level] message {json}` in both destinations, preserve existing lifecycle events and secret redaction, honor injected stderr capture, and flush/close transports on stop. A log path that cannot be created/opened fails startup before listening and names the resolved path. Other CLI commands keep terminal-only behavior.

**Blocked by:** priority-library-adoption/01 — Runtime dependency baseline

**Status:** done

- [x] Default config produces logs on stderr and in the data directory with timestamps, and `logging` overrides validate and take effect; invalid values fail naming the setting.
- [x] Both transports share the configured level, format and safe JSON serialization; `debug` is available when selected and hidden at default `info`.
- [x] Daily and size-based rotation, 20 MiB default ceiling, 14-day default retention and gzip archives work through the adopted transports and are configurable.
- [x] Unwritable/blocked log paths fail `serve` startup with the resolved path and no half-started listener/lock; graceful shutdown flushes and closes logs.
- [x] CLI client commands create no service log files; injected loggers remain usable; existing logger-seam tests still pass.
- [x] Deployment docs and example config describe the new optional settings, defaults, file layout, failure behavior and rotation/retention semantics.

## Comments

Implemented on ticket commit `2ef54c7f826e8f1c6e5dd8712bb12da01cb6a3fc` and merged
into `feat/rotating-file-logs` in merge commit
`ee25376dadffe5ce9d4d57a615c49b9c4791037b` (no conflicts; ticket branch already
contained the integration tip).

`serve` now builds a winston logger with an injected-stderr console transport and
a `winston-daily-rotate-file` transport. Both share one UTC-timestamped line
format and safe JSON serialization at the configured level. The optional
top-level `logging` block is validated at parse time, defaults the directory to
`<dataDir>/logs` with `luigi-%DATE%.log`, `info`, `20m`, `14d`, and gzip
archives. Startup creates/opens the active log target before the service lock
or listener, reports resolved paths on failure, and closes/flushes transports on
stop. A caller-injected logger remains authoritative with no file transports;
other CLI commands remain terminal-only. Matching files left by earlier runs are
reconciled against the configured retention sweep in addition to the transport's
own rotation and retention. Deployment docs and the example config describe the
settings and behavior.

Verification on the merged checkout: `npm run typecheck` passed (exit 0);
`npm test` passed 573/573 tests with 0 failures, 0 cancelled, 0 skipped, and
0 todo (exit 0).
