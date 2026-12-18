# Spec: rotating file logs for the serving process

Status: ready-for-agent

Design input: [GLOSSARY.md](../../GLOSSARY.md), [ADR-0007](../../docs/adr/0007-single-process.md), [ADR-0009](../../docs/adr/0009-single-user-service.md), and the current structured operational log documented in the deployment guide.

## Problem Statement

`luigi serve` writes operational logs only to standard error. The history survives only if the operator's process supervisor or service journal captures and rotates it. An operator running the process directly loses console scrollback, has no built-in log history after a restart, and must configure external log rotation to keep long-running diagnostic evidence.

The existing structured events explain why an interaction produced nothing, which poll ran, and how delivery ended. Those events need to remain available on the terminal while also accumulating in rotating files owned by `luigi`.

## Solution

The `serve` command writes every operational log line to both standard error and a rotating file. With no logging configuration, files live under the data directory's `logs` directory and use daily plus size-based rotation with sensible retention and compression defaults. An optional top-level `logging` configuration overrides the directory, file name, level, size ceiling, retention and archive compression.

Both destinations use the same structured text line, now prefixed with an ISO 8601 timestamp. The logger is built with `winston` and `winston-daily-rotate-file`. Configuration is validated at startup, the log directory is created automatically, and an unusable log target fails startup with a clear path-bearing error. Other CLI commands keep their existing terminal behavior.

## User Stories

### Default file logging

1. As an operator running `luigi serve`, I want every service log line written to a file automatically, so that I retain diagnostic history without configuring a log collector.
2. As an operator, I want the file logger to work with zero logging configuration, so that an upgraded installation gets persistent logs immediately.
3. As an operator, I want logs written under my data directory by default, so that the data directory remains the single durable state location.
4. As an operator, I want the log directory created automatically, so that a first start works without manual directory setup.
5. As an operator, I want service log lines to continue appearing on standard error, so that supervisors, journals and live terminals keep working as before.
6. As an operator, I want both destinations to receive the same level of events, so that terminal diagnosis and saved history agree.
7. As a developer running CLI commands other than `serve`, I want command output and errors to stay on standard output and standard error, so that client commands remain scriptable and do not create service logs.
8. As an operator, I want an explicitly injected logger by the programmatic service boundary to remain authoritative, so that tests and embedding callers can supply their own logger without hidden file transports.
9. As an operator, I want the file transports flushed and closed during graceful shutdown, so that the final lifecycle records reach disk before the process exits.

### Configuration

10. As an operator, I want an optional top-level `logging` object in the JSON configuration, so that all service logging settings stay in the one documented configuration file.
11. As an operator, I want to override the log directory, so that logs can live on a different volume from the database.
12. As an operator, I want to override the log file name, so that multiple deployments on a shared host can use recognizable names.
13. As an operator, I want relative log directories resolved against the configuration file's directory, matching `dataDir`, so that the service's location does not depend on the shell's working directory.
14. As an operator, I want a log file name that must be a plain file name containing the `%DATE%` placeholder, so that date rotation is well-defined and path traversal is refused.
15. As an operator, I want to choose the `debug`, `info`, `warn` or `error` level, so that I can enable debug diagnostics during an investigation and reduce noise afterwards.
16. As an operator, I want `info` to remain the default level, so that normal operation keeps the current volume of operational events.
17. As an operator, I want a `logging.level` of `debug` to enable the debug events that the terminal logger previously suppressed, so that both destinations show the same detailed history.
18. As an operator, I want to configure the per-file size ceiling, so that a burst of events cannot create one unbounded file.
19. As an operator, I want to configure the number or age of retained files, so that disk usage matches my retention policy.
20. As an operator, I want to configure whether rotated archives are gzip compressed, so that I can trade CPU for disk space.
21. As an operator, I want malformed logging values to fail startup and name the offending `logging` setting, so that a typo never silently disables logging or produces an unintended retention default.
22. As an operator, I want the configuration read once at startup, so that runtime changes to logging require a restart like every other startup setting.

### Rotation and retention

23. As an operator, I want log files to rotate by calendar day, so that each day's history is easy to find.
24. As an operator, I want a file to rotate as soon as it reaches the configured size ceiling, even within one day, so that a high-volume day is split into manageable files.
25. As an operator, I want rotated files to use timestamped names derived from the configured file pattern, so that old and current files do not overwrite each other.
26. As an operator, I want default limits of 20 MiB per file, 14 days retained and gzip compression for rotated archives, so that the default footprint is bounded without extra configuration.
27. As an operator, I want expired files removed automatically according to the retention setting, so that the log directory does not grow forever.
28. As an operator, I want the currently written file to remain an ordinary text log, so that I can inspect it live with normal text tools.
29. As an operator, I want rotation and retention to be handled by `winston` together with `winston-daily-rotate-file`, so that file lifecycle behavior uses maintained transport code.

### Format and diagnosis

30. As an operator, I want every line in both destinations prefixed with an ISO 8601 timestamp, so that I can correlate events across the terminal, files and other services.
31. As an operator, I want the existing `[level] message {json fields}` shape preserved after the timestamp, so that existing grep patterns, structured-field readers and documented events keep working.
32. As an operator, I want structured data serialized safely, including values JSON cannot serialize, so that a logging call never crashes the service or loses the message.
33. As an operator, I want the documented operational events and their fields preserved, so that log-based diagnosis after this change still matches the deployment guide.
34. As an operator, I want the existing rule that credentials and management tokens stay out of logs to continue applying to both destinations, so that persisted files do not become a secret leak.
35. As an operator, I want `debug` entries only when the configured level permits them, so that enabling file logging does not silently add low-level noise.

### Failure handling

36. As an operator, I want a log directory that cannot be created, a path blocked by a regular file, or an unwritable log file to fail `serve` startup, so that the service does not run without its promised durable logs.
37. As an operator, I want that startup error to name the resolved log path and appear on standard error, so that I know which permission or filesystem problem to fix.
38. As an operator, I want startup validation to happen before the listener begins serving traffic, so that a log configuration failure does not leave a half-started service.
39. As an operator, I want a failed startup to leave no acquired data-directory lock or listener behind, following the service's existing cleanup behavior.
40. As an operator, I want an invalid `logging` block to be reported before the service tries to create a file, so that configuration errors name the setting rather than surfacing as filesystem errors.

### Compatibility and operations

41. As an existing operator, I want no new required configuration keys or environment variables, so that upgrading keeps the current config valid.
42. As an existing operator, I want the example configuration and deployment guide to describe the optional settings, defaults, file layout, rotation and startup failure behavior, so that the feature is operable without reading source code.
43. As a developer, I want existing logger interfaces and collecting/silent test loggers to remain usable, so that pipeline, extension and delivery tests do not need to depend on winston.
44. As a maintainer, I want the logger construction and lifecycle owned by the `serve` composition path, so that core modules continue logging through the small `Logger` interface.

## Implementation Decisions

### Configuration shape

- Add an optional top-level `logging` object. Its optional fields are:
  - `directory`: non-empty path string. Relative values resolve against the configuration file's directory, using the same base as `dataDir`. Defaults to `<dataDir>/logs`, resolved to an absolute path during configuration parsing.
  - `fileName`: plain base file name, default `luigi-%DATE%.log`. It must contain `%DATE%` and must not contain path separators or traversal components. The daily rotation plugin expands `%DATE%` with `YYYY-MM-DD`.
  - `level`: one of `debug`, `info`, `warn`, `error`; default `info`.
  - `maxSize`: positive size string accepted by the rotating transport (for example `20m` for the default), default `20m`.
  - `maxFiles`: positive retention value accepted by the rotating transport (for example `14d` for the default), default `14d`.
  - `zippedArchive`: boolean, default `true`.
- When `logging` is absent every default applies and files are written. When present it must be an object; wrong types, empty strings, invalid levels or unusable size/retention values throw a configuration error whose setting path names the field (for example `logging.maxSize`). Existing config behavior remains: configuration is read once at startup.
- The existing configuration type carries the parsed logging settings. Other commands may parse the same config but only `serve` uses the logging block.
- Update the example configuration and deployment guide with the optional block and defaults. No new environment variable is introduced.

### Logger composition and destinations

- Core modules keep using the existing `Logger` interface (`debug`, `info`, `warn`, `error`). `silentLogger` and collecting test loggers remain unchanged.
- The `serve` command constructs the production logger from the parsed configuration. Programmatic `startService` and `startConfiguredService` continue to accept an injected logger; `serve` honors a caller-injected logger as an override and then does not construct file transports. File logging is therefore a property of the serving command, not of core modules.
- The production logger is a winston logger with two transports:
  - a console transport routed through the `stderr` sink supplied to the CLI, preserving injected `stderr` capture in tests;
  - a `winston-daily-rotate-file` transport using the configured absolute directory and file pattern, max size, max files and zipped archive settings.
- Both transports use the same configured level. `debug` becomes a real transport level instead of the current unconditional no-op; with default `info`, debug events remain hidden.
- Add runtime dependencies on `winston` and `winston-daily-rotate-file`. No other logging framework is introduced. The package remains ESM-compatible on the supported Node version.

### Line format

- Replace the current line writer with one shared formatter used by both transports. Each line is `<ISO-8601 timestamp> [<level>] <message>` followed by a space and a safely serialized JSON object when structured data is present, then a newline. The timestamp is generated at log time in UTC ISO form.
- The existing message text and field names of all lifecycle events stay unchanged so documented searches remain valid. Safe serialization retains the current behavior of falling back to string conversion when `JSON.stringify` cannot represent a value.
- No ANSI colors, transport prefixes or winston default metadata are added to the file lines or the injected stderr lines.
- Logging calls must remain non-throwing. Existing secret-redaction discipline applies because both transports receive the same already-sanitized records.

### Startup, rotation and shutdown

- Before the service binds its listener, resolve the log directory, create it recursively and initialize/open the logger's file transport. A path that is a file, cannot be created, cannot be opened for append or cannot be written fails startup with an error naming the resolved path. The failure is printed to stderr through the normal CLI error path and triggers the existing owned-resource cleanup.
- Startup logs from migrations and service wiring use the new logger and therefore also reach the file. The file transport appends to the file for the current date.
- The rotating transport handles date change and size-triggered rotation. Old rotated files older than the retention rule are removed by the transport; rotated archives are gzip-compressed when configured. The active file stays ordinary text.
- The service stop path closes the logging transports after the service has stopped its loops, server and repository, and waits for pending writes so the final records are flushed. Closing is idempotent like service stop.
- Runtime write/rotation errors should be surfaced to stderr when possible without recursively flooding the log; startup is the strict failure point.

### Documentation

- Update deployment documentation's logging section: default file location, dual output, line format with timestamp, level behavior, rotation/retention/compression defaults, optional configuration block, startup failure behavior and graceful flush/close.
- Document that external log shipping remains supported by reading the files or stderr; no remote transport is added.

## Testing Decisions

Good tests assert operator-observable behavior at public seams: generated file paths and file contents, the same log lines captured from the injected stderr sink, process startup success/failure, rotation artifacts and normalized exit codes. They do not mock winston internals or inspect private logger fields.

Approved seams:

1. **`runCli serve` composition seam with temporary config and data directory.** Start the real serving command through the public CLI dependency injection, using an injected abort signal, a temporary data directory and optionally fixture extensions/service options. Assert:
   - a file appears at the default data-directory log path and contains structured service events;
   - the same event line (with timestamp) was delivered to the injected stderr sink;
   - CLI commands other than `serve` do not create service log files;
   - `logging` overrides directory, file name, level, max size, retention and compression;
   - `debug` appears at debug level and stays hidden at default `info`;
   - malformed `logging` values fail with a setting-name error before listening;
   - a blocked/unwritable log path fails startup, reports the resolved path, does not print the listening line and releases the data-directory lock;
   - graceful shutdown flushes final records and closes the transport.
2. **Real filesystem rotation behavior through the same seam.** Configure a tiny `maxSize` and low retention count/threshold; generate enough real service log events through fixture polls/admin calls to cross size boundaries; assert multiple timestamped files, gzip archives when enabled, uncompressed archives when disabled, and removal of expired files (including files pre-aged with old mtimes). Daily naming is checked through the generated `%DATE%` expansion and retention cleanup; no private mocking of the transport's clock is required.

Prior art: existing service/CLI deployment tests spawn or drive `runCli` with temporary config files and assert stdout/stderr, and pipeline lifecycle tests assert structured log entries through the collecting logger. Those logger-seam tests remain unchanged; the new file tests live at the CLI composition seam.

## Out of Scope

- Remote log transports, syslog, journald integration, log shipping agents or an admin log viewer.
- Changing any operational event's message or structured field schema beyond adding the timestamp to the rendered line.
- Access logging for every HTTP request, request tracing, correlation IDs or metrics.
- Per-command client log files, log rotation for non-service commands, or multiple simultaneous writers to one log file.
- Timezone selection for file names or timestamps beyond the UTC ISO timestamp and the rotation plugin's standard date pattern.
- Changing secret-redaction rules or logging credential material.

## Further Notes

The file logger improves retention of existing diagnostic evidence; it does not replace the process supervisor's stderr capture. Both remain useful: terminal/journal output for live operations and `luigi`-owned rotated files for history.

The `logging` block follows the repository's startup-only configuration model. Operators change rotation/level settings by editing the file and restarting the service.
