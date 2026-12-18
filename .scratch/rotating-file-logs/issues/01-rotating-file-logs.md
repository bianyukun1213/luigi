# 01: Write serve logs to rotating files

**What to build:** Make `luigi serve` write every structured operational log line to stderr and to a rotating file using `winston` and `winston-daily-rotate-file`. Default to `<dataDir>/logs/luigi-%DATE%.log`, creating the directory automatically, with configurable optional `logging` settings for directory, file name, level, size, retention and gzip. Use the shared timestamped line format `timestamp [level] message {json}` in both destinations, preserve existing lifecycle events and secret redaction, honor injected stderr capture, and flush/close transports on stop. A log path that cannot be created/opened fails startup before listening and names the resolved path. Other CLI commands keep terminal-only behavior.

**Blocked by:** priority-library-adoption/01 — Runtime dependency baseline

**Status:** ready-for-agent

- [ ] Default config produces logs on stderr and in the data directory with timestamps, and `logging` overrides validate and take effect; invalid values fail naming the setting.
- [ ] Both transports share the configured level, format and safe JSON serialization; `debug` is available when selected and hidden at default `info`.
- [ ] Daily and size-based rotation, 20 MiB default ceiling, 14-day default retention and gzip archives work through the adopted transports and are configurable.
- [ ] Unwritable/blocked log paths fail `serve` startup with the resolved path and no half-started listener/lock; graceful shutdown flushes and closes logs.
- [ ] CLI client commands create no service log files; injected loggers remain usable; existing logger-seam tests still pass.
- [ ] Deployment docs and example config describe the new optional settings, defaults, file layout, failure behavior and rotation/retention semantics.

