# telegram-history-exporter

This is the standalone Go CLI for the Telegram exporter account described in
[ADR-0038](../../docs/adr/0038-telegram-history-import-through-mtproto-exporter.md).
It is a separate Go module built on `github.com/gotd/td`; it does not use the
luigi Node runtime, Docker image, database, configuration, or `gotd/cli` state.

It implements exporter account login, in-memory reuse, encrypted named
sessions, logout, and `export`: resolving a public broadcast channel, reading
its complete visible channel history and linked discussion threads, and
writing a validated `telegram-history-bundle/v1` ZIP. The interactive
joined-channel chooser and avatar capture are later tickets; until then
`--channel` is required and every author carries avatar state `unavailable`.

## Build and test

From this directory:

```powershell
go build -o bin/telegram-history-exporter.exe .
go test ./...
go vet ./...
```

The module pins Go 1.27.5 and the pinned `gotd/td` release requires Go 1.26 or
newer. The binary can be moved and run independently of the repository.

The tests run the real gotd client against a loopback, scripted Telegram
server in `internal/telegramtest`. They cover QR login, phone/code login,
optional two-factor authentication, encrypted session reopen, wrong-passphrase
refusal, logout revocation and failure handling, in-memory reuse, output
redaction, credential-flag rejection, and isolation from `gotd/cli` state.
Export tests use synthetic channel, discussion group, thread, media and fault
fixtures: username/link selection, multi-page history and thread completeness,
inclusive time/id bounds, native automatic-forward roots, effective
user/channel/chat senders, entities, FloodWait retries, permission/transport
failures, cancellation, overwrite protection, budgets and archive contents.
Contract tests round-trip the shared fixtures under
`contracts/telegram-history-bundle/v1` and reject the invalid corpus. An
end-to-end test builds the CLI with a test-only transport hook and runs that
binary for QR login, encrypted reopen, export (named session and in-memory)
and logout against the loopback server. All tests use only synthetic accounts
and credentials.

## Commands

```text
telegram-history-exporter login [--method qr|phone] [--session PATH]
telegram-history-exporter export --channel SELECTOR --output PATH [options]
telegram-history-exporter logout --session PATH
```

### Export

```text
telegram-history-exporter export --channel @username --output bundle.zip \
  [--session PATH] [--since UNIX] [--until UNIX] \
  [--min-post-id N] [--max-post-id N] [--force] [--method qr|phone]
```

`--channel` accepts a public `@username` or a public `t.me/<username>` link
(`http://`, `https://` or scheme-less `t.me/...`; case, query, fragment and
trailing slash are normalized). Raw numeric ids and private/invite links such
as `t.me/+hash` or `t.me/joinchat/...` are rejected before any network call.
The username must resolve to a broadcast channel. The linked discussion
supergroup comes from `channels.getFullChannel` metadata; a channel without a
linked group produces a valid complete bundle with `discussion: null` and no
posts or threads.

The default range is all original channel posts currently visible to the
exporter account. `--since`/`--until` bound the original post send time
inclusively and `--min-post-id`/`--max-post-id` bound the original channel post
id inclusively; both kinds combine as an intersection. Each selected post
contributes its whole current comment thread regardless of comment timestamps.
Only posts with at least one comment are exported. The automatic-forward root
comes from Telegram's native `messages.getDiscussionMessage` relation and
`messages.getReplies` pagination; unrelated group messages, replies to other
threads, service events, empty/deleted messages and reactions are excluded.
Every exported thread contains the root and comments in ascending discussion
message id order, with immediate native reply parents and effective typed
senders (`user:`, `channel:`, `chat:supergroup:`, `chat:basic:`). Original post
ids and discussion message ids stay in their own namespaces.

The manifest is validated against the `telegram-history-bundle/v1` contract
before publishing. The ZIP contains exactly one root entry, `manifest.json`, in
this slice; no avatar bytes are fetched and every author's `avatar` is
`{"state":"unavailable"}`. Text vs caption, `entities`/`captionEntities` with
UTF-16 offsets, edit time, media-only markers and coverage follow the shared
contract.

An existing output path is refused before account work unless `--force` is
given. Output is written to a temporary file in the destination directory,
fsynced, reopened and validated, then atomically renamed. A failure,
cancellation or exhaustion of bounded FloodWait retries removes the temporary
file and leaves any previous bundle unchanged. Budgets are a 64 MiB compressed
archive, a 64 MiB manifest, 64 MiB of total avatar bytes, 1 MiB per avatar and
at most 10,000 entries; exceeding a budget fails with guidance to narrow the
post range using the range flags. There is no delta/incremental state.

`export` follows the same session rules as `login`: without `--session` it
logs in inside the process and leaves no session file on disk; with
`--session` an existing encrypted session is reopened (wrong passphrase fails
before contacting Telegram) or a new encrypted session is created after login.
The exporter makes only read calls for the selected channel and its linked
discussion threads. It never joins, invites, sends, edits, deletes or reacts.
Success output is a short summary line; errors, logs and summaries never
contain session material, passphrases, application credentials, access hashes,
message bodies or avatar bytes.

`login` defaults to `--method qr`. QR login prints a scannable code and waits
until it is accepted in Telegram (Settings > Devices > Scan QR). Phone login
asks for the phone number, the login code sent by Telegram, and a two-factor
password only if the account asks for one. All of those inputs are read with
terminal echo disabled.

Without `--session`, authorization stays in gotd's in-memory storage for the
duration of that `exporter.Login` call. The CLI demonstrates and discards that
login on exit. Later exporter operations reuse the same client and authorization
inside the callback:

```go
result, err := exporter.Login(ctx, req, func(ctx context.Context, active *exporter.Authorized) error {
    // active.Client and active.User are already authorized for this operation.
    return nil
})
```

Separate `exporter.Login` calls can reuse in-memory authorization by passing
the same caller-held `*session.StorageMemory` in `LoginRequest.SessionStorage`.
Passing a nil storage starts a fresh memory-only login for that call.

With `--session`, login creates or reopens an encrypted named session. A
second `login --session` with the correct passphrase reports that the session
was reopened and does not send another login code. A wrong passphrase fails
before contacting Telegram and leaves the file byte-for-byte unchanged.

`logout` needs the named session. It calls Telegram to revoke the login, then
removes local state. If Telegram cannot be reached or rejects revocation, the
command still removes local state, prints a warning that remote revocation was
not confirmed, and exits with status 1. An already-revoked remote authorization
(`401`) counts as revoked.

Exit status 0 means success, 1 means an authentication/session/export/network
operation failed, and 2 means invalid command-line usage (including invalid
selectors and inverted range bounds).

## Environment

| Variable | Purpose |
| --- | --- |
| `TELEGRAM_API_ID` | Telegram application id, from the operator's own application credentials. Required. |
| `TELEGRAM_API_HASH` | Telegram application hash. Required. |
| `TELEGRAM_SESSION_PASSPHRASE` | Passphrase for `--session`. When unset or empty, the CLI uses a no-echo prompt. |

Application credentials are never embedded in the binary or defaults. The
exporter reads only the three variables above. Phone numbers, login codes, and
two-factor passwords come only from a no-echo terminal prompt. The session
passphrase comes from its environment variable or a no-echo prompt. No
credential flag exists; unrecognized flags are rejected without echoing their
value. Session passphrases are never read from command arguments, configuration
files, or `gotd/cli` state.

Phone/code login and any requested two-factor step need an interactive
terminal. QR login needs no interactive input unless Telegram requests
two-factor authentication. Application credentials belong to the exporter's
own Telegram application, separate from luigi's bot token.

## Session storage and safety

A named session is written only at the path passed to `--session`, after that
path passes the private-directory policy below. It is stored as a versioned
JSON envelope containing:

- a random 16-byte salt;
- Argon2id parameters (64 MiB, 3 passes, 2 lanes) and a derived 32-byte key;
- a random 12-byte AES-GCM nonce;
- AEAD-protected ciphertext, with the format/header bound as additional
  authenticated data.

Every save uses a fresh salt and nonce, an owner-only temporary file, `fsync`,
and an atomic rename in the destination directory. A failed save or decryption
does not replace an existing session. Any wrong passphrase or ciphertext/header
tampering fails authenticated decryption; a clear error is printed and the
file stays untouched. Malformed envelopes and unsupported versions or key
derivations get distinct errors. Logout removes the file entirely.

The exporter never writes a plaintext session to disk. Its in-memory path uses
a separate `session.StorageMemory` instance. It never prints session material,
passphrases, application credentials, phone numbers, login codes, or
two-factor passwords. Upstream gotd logging is disabled; only the CLI's small
set of redacted status messages reaches the terminal. The QR flow deliberately
shows the short-lived login token as a QR image, never as text or in logs.

Before use, a session path is resolved through symlinks. It must stay inside
the exporter's private session directory under the OS user cache directory:
`%LOCALAPPDATA%\telegram-history-exporter\sessions` on Windows,
`$XDG_CACHE_HOME/telegram-history-exporter/sessions` (or
`~/.cache/telegram-history-exporter/sessions`) on Linux, and
`~/Library/Caches/telegram-history-exporter/sessions` on macOS. Paths into any
Git worktree (including this repository) and any directory with a `luigi.db`
file are rejected as well. Anchoring sessions to the exporter-owned directory
means an empty or not-yet-created luigi data directory cannot be targeted by
accident. This policy uses only filesystem metadata and never reads
`luigi.config.json` or any luigi configuration.

The exporter has no dependency on `gotd/cli`. It never inspects
`gotd/cli` configuration, `SESSION_FILE`, `SESSION_DIR`, `~/.td`, or any other
client's session. Only the explicit exporter session path and the exporter's
own environment variables affect account state.
