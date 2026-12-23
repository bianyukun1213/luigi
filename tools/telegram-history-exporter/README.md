# telegram-history-exporter

A standalone Go CLI that authorizes a Telegram user account and exports a
broadcast channel's visible post history and linked discussion threads as a
`telegram-history-bundle/v2` ZIP for luigi's history import. The exporter runs
independently of luigi and uses its own Telegram user account, separate from
luigi's bot. See
[ADR-0038](../../docs/adr/0038-telegram-history-import-through-mtproto-exporter.md).

## Build

From this directory, use the Go toolchain selected by `go.mod`:

```powershell
go build -o bin/telegram-history-exporter.exe .
go test ./...
go vet ./...
```

The binary can be moved and run independently of the repository.

## Commands

```text
telegram-history-exporter login [--method qr|phone] [--session PATH]
telegram-history-exporter export [--channel SELECTOR] --output PATH [options]
telegram-history-exporter logout --session PATH
```

### Login and sessions

`login` defaults to QR. Phone login prompts for the phone number, the code
Telegram sends, and a two-factor password when the account requires one. These
inputs are read with terminal echo disabled.

Without `--session`, authorization lasts for that command only. With
`--session PATH`, login creates or reopens an encrypted session file:

- A later login with the same session and passphrase reuses the authorization
  without another login code. A wrong passphrase fails before contacting
  Telegram.
- The path must resolve inside the exporter's private cache directory:
  `%LOCALAPPDATA%\telegram-history-exporter\sessions` on Windows,
  `$XDG_CACHE_HOME/telegram-history-exporter/sessions` or
  `~/.cache/telegram-history-exporter/sessions` on Linux, and
  `~/Library/Caches/telegram-history-exporter/sessions` on macOS. Paths inside a
  Git worktree or a directory containing `luigi.db` are rejected.
- The passphrase comes from `TELEGRAM_SESSION_PASSPHRASE` or a no-echo prompt.

`logout --session PATH` asks Telegram to revoke the login, then removes the
local session file. If revocation fails, it still removes the local file, prints
a warning, and exits `1`.

### Export

```text
telegram-history-exporter export [--channel @username] --output bundle.zip \
  [--session PATH] [--since UNIX] [--until UNIX] \
  [--min-post-id N] [--max-post-id N] [--force] [--method qr|phone]
```

- `--channel` accepts a public `@username` or `t.me/<username>` link for a
  broadcast channel. It enables a non-interactive run. Without `--channel`, the
  interactive chooser lists joined broadcast channels, including private ones.
- The default range is every original channel post currently visible to the
  exporter account. The time and post-id bounds are inclusive and combine as an
  intersection. Each selected post contributes its whole current comment
  thread. Posts without comments are omitted, and a channel without a linked
  discussion group yields a valid empty bundle.
- An existing output path is refused unless `--force` is given. A failed or
  cancelled export leaves any previous bundle unchanged.
- The exporter is read-only: it reads the selected channel and its linked
  discussion threads without joining, inviting, sending, editing, deleting, or
  reacting.

On success it prints a summary of the exported posts, threads, messages,
coverage, and avatar availability.

## Bundle and limits

The archive contains `manifest.json` and one entry per distinct available author
avatar. The [bundle contract](../../contracts/telegram-history-bundle/v2/README.md)
defines the manifest, archive rules, and expected import outcomes.

Budgets are 64 MiB for the compressed archive, 64 MiB for the uncompressed
manifest, 64 MiB for total avatar bytes, 1 MiB per avatar, and 10,000 entries
including `manifest.json`. If an export exceeds a budget, narrow the selected
post range and export again. There is no incremental export mode.

## Environment

| Variable | Purpose |
| --- | --- |
| `TELEGRAM_API_ID` | Telegram application id from your own Telegram application. Required. |
| `TELEGRAM_API_HASH` | Telegram application hash. Required. |
| `TELEGRAM_SESSION_PASSPHRASE` | Passphrase for `--session`. When unset or empty, the CLI prompts without echo. |

Application credentials belong to the exporter's own Telegram application and
stay separate from luigi's bot token. The exporter never accepts credentials,
phone numbers, login codes, or two-factor passwords as command-line arguments.

## Exit status

- `0`: success.
- `1`: an authentication, session, export, or network operation failed, or the
  channel chooser was cancelled.
- `2`: invalid command-line usage or configuration, including invalid
  selectors, a missing `--channel` in a non-interactive run, or inverted range
  bounds.
