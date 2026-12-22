# telegram-history-exporter

A standalone Go CLI that authorizes a Telegram user account and exports a
broadcast channel's complete visible history and linked discussion threads as a
validated `telegram-history-bundle/v2` ZIP for luigi's history import. It is a
separate Go module built on `github.com/gotd/td` and runs independently of
luigi's Node runtime, Docker image, database, and configuration. Its account is
a Telegram user account, separate from luigi's bot. See
[ADR-0038](../../docs/adr/0038-telegram-history-import-through-mtproto-exporter.md).

## Build

From this directory:

```powershell
go build -o bin/telegram-history-exporter.exe .
go test ./...
go vet ./...
```

The module pins Go 1.27.5; the pinned `gotd/td` release requires Go 1.26 or
newer. The binary can be moved and run independently of the repository.

## Commands

```text
telegram-history-exporter login [--method qr|phone] [--session PATH]
telegram-history-exporter export [--channel SELECTOR] --output PATH [options]
telegram-history-exporter logout --session PATH
```

### Login and sessions

`login` defaults to QR. Phone login prompts for the phone number, the login code
Telegram sends, and a two-factor password only if the account asks for one. All
of these inputs are read with terminal echo disabled.

Without `--session`, authorization stays in memory for that command only. With
`--session PATH`, login creates or reopens an encrypted session file:

- A second `login --session` with the correct passphrase reuses the session
  without sending another login code. A wrong passphrase fails before contacting
  Telegram.
- The path must resolve inside the exporter's private session directory under
  the OS user cache directory: `%LOCALAPPDATA%\telegram-history-exporter\sessions`
  on Windows, `$XDG_CACHE_HOME/telegram-history-exporter/sessions` or
  `~/.cache/telegram-history-exporter/sessions` on Linux, and
  `~/Library/Caches/telegram-history-exporter/sessions` on macOS. Paths inside a
  Git worktree and directories containing `luigi.db` are rejected.
- The file is encrypted with a passphrase-derived key and written with atomic
  replacement. The passphrase comes from `TELEGRAM_SESSION_PASSPHRASE` or a
  no-echo prompt.

`logout --session PATH` asks Telegram to revoke the login, then removes the
local session file. If Telegram cannot be reached or rejects the request, the
local file is still removed, a warning is printed, and the command exits `1`.

### Export

```text
telegram-history-exporter export [--channel @username] --output bundle.zip \
  [--session PATH] [--since UNIX] [--until UNIX] \
  [--min-post-id N] [--max-post-id N] [--force] [--method qr|phone]
```

- `--channel` accepts a public `@username` or public `t.me/<username>` link.
  The username must resolve to a broadcast channel; raw numeric ids and private
  or invite links are rejected. With `--channel`, the command also works
  non-interactively.
- Without `--channel`, `export` requires an interactive terminal and lists the
  account's joined broadcast channels, both public and private. Enter a number
  to select, text to filter by title or username, or `q`/`quit`/EOF/Ctrl-C to
  cancel without writing a bundle.
- The default range is every original channel post currently visible to the
  exporter account. `--since`/`--until` bound original post send time in Unix
  seconds, and `--min-post-id`/`--max-post-id` bound the original post id; both
  pairs are inclusive and combine as an intersection. Each selected post
  contributes its whole current comment thread regardless of comment
  timestamps. Posts without comments are omitted. A channel without a linked
  discussion group produces a valid empty bundle.
- An existing output path is refused unless `--force` is given. The export is
  validated and atomically renamed into place, so a failed or cancelled run
  leaves any previous bundle unchanged.
- The exporter only reads the selected channel and its linked discussion
  threads. It never joins, invites, sends, edits, deletes, or reacts.

On success it prints a summary such as:

```text
Exported 2 posts, 2 threads, 14 messages to history.zip.
Channel: Synthetic Channel (@synthetic_channel)
Coverage: complete; posts 401..402; times 1797900000..1797901000.
Avatars: 5 available, 2 none, 1 unavailable.
```

## Bundle contents and limits

The ZIP contains `manifest.json` and one `avatars/<sha256>.<ext>` entry per
distinct accepted avatar image for the effective senders referenced by the
exported threads. Each sender has one avatar state: `available` (JPEG, PNG,
WebP, or GIF up to 1 MiB), `none`, or `unavailable`. An avatar failure does not
fail the export. Message media bytes are not archived. The manifest is
validated against the
[`telegram-history-bundle/v2` contract](../../contracts/telegram-history-bundle/v2/README.md)
before the bundle is published.

Limits are 64 MiB for the compressed archive, 64 MiB for the uncompressed
manifest, 64 MiB for total avatar bytes, 1 MiB per avatar, and 10,000 entries
including `manifest.json`. A bundle over budget fails; narrow the selected post
range and export again. There is no incremental export mode.

## Environment

| Variable | Purpose |
| --- | --- |
| `TELEGRAM_API_ID` | Telegram application id from your own Telegram application. Required. |
| `TELEGRAM_API_HASH` | Telegram application hash. Required. |
| `TELEGRAM_SESSION_PASSPHRASE` | Passphrase for `--session`. When unset or empty, the CLI prompts without echo. |

Application credentials belong to the exporter's own Telegram application and
stay separate from luigi's bot token. Credentials, phone numbers, login codes,
and two-factor passwords are never accepted as command-line arguments.
`TELEGRAM_API_ID` and `TELEGRAM_API_HASH` are always read from the environment;
phone, code, and two-factor values come from no-echo prompts. The exporter
ignores `gotd/cli` configuration and state, and uses only its explicit session
path and its own environment variables. Diagnostics and summaries omit session
material, passphrases, credentials, message bodies, and avatar bytes.

## Exit status

- `0`: success.
- `1`: an authentication, session, export, or network operation failed, or the
  channel chooser was cancelled.
- `2`: invalid command-line usage or configuration, including invalid
  selectors, a missing `--channel` in a non-interactive run, or inverted range
  bounds.
