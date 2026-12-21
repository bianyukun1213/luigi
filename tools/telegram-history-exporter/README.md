# telegram-history-exporter

This is the standalone Go CLI for the Telegram exporter account described in
[ADR-0038](../../docs/adr/0038-telegram-history-import-through-mtproto-exporter.md).
It is a separate Go module built on `github.com/gotd/td`; it does not use the
luigi Node runtime, Docker image, database, configuration, or `gotd/cli` state.

This foundation implements exporter account login, in-memory reuse, encrypted
named sessions, and logout. Channel selection, history traversal, avatars, and
bundle production are later tickets.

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
They use only synthetic accounts and credentials.

## Commands

```text
telegram-history-exporter login [--method qr|phone] [--session PATH]
telegram-history-exporter logout --session PATH
```

`login` defaults to `--method qr`. QR login prints a scannable code and waits
until it is accepted in Telegram (Settings > Devices > Scan QR). Phone login
asks for the phone number, the login code sent by Telegram, and a two-factor
password only if the account asks for one. All of those inputs are read with
terminal echo disabled.

Without `--session`, authorization stays in gotd's in-memory storage for the
duration of the process. The CLI demonstrates and discards that login on exit.
Later exporter operations in the same Go process reuse it, including the same
client when using the `exporter.Login` callback:

```go
result, err := exporter.Login(ctx, req, func(ctx context.Context, active *exporter.Authorized) error {
    // active.Client and active.User are already authorized for this operation.
    return nil
})
```

With `--session`, login creates or reopens an encrypted named session. A
second `login --session` with the correct passphrase reports that the session
was reopened and does not send another login code. A wrong passphrase fails
before contacting Telegram and leaves the file byte-for-byte unchanged.

`logout` needs the named session. It calls Telegram to revoke the login, then
removes local state. If Telegram cannot be reached or rejects revocation, the
command still removes local state, prints a warning that remote revocation was
not confirmed, and exits with status 1. An already-revoked remote authorization
(`401`) counts as revoked.

Exit status 0 means success, 1 means an authentication/session/network
operation failed, and 2 means invalid command-line usage.

## Environment

| Variable | Purpose |
| --- | --- |
| `TELEGRAM_API_ID` | Telegram application id, from the operator's own application credentials. Required. |
| `TELEGRAM_API_HASH` | Telegram application hash. Required. |
| `TELEGRAM_SESSION_PASSPHRASE` | Passphrase for `--session`. When unset or empty, the CLI uses a no-echo prompt. |
| `TELEGRAM_2FA_PASSWORD` | Optional two-factor password. When unset or empty, the CLI prompts only if Telegram requests it. |
| `TELEGRAM_PHONE` | Optional phone number for non-interactive phone login; otherwise prompted. |
| `TELEGRAM_LOGIN_CODE` | Optional phone login code for non-interactive login; otherwise prompted. |

Application credentials are never embedded in the binary or defaults. The
exporter reads only the variables above. Phone numbers, login codes, two-factor
passwords, and session passphrases are accepted from prompts or environment
variables; any attempt to pass them as command-line flags is rejected without
echoing the value. Session passphrases are never read from command arguments,
configuration files, or `gotd/cli` state.

For a non-interactive phone login, set the API credentials, phone, code, and
(when needed) two-factor password in the environment before starting the
command. Never put secret values in a command line, checked-in file, or shell
history. Application credentials belong to the exporter's own Telegram
application, separate from luigi's bot token.

## Session storage and safety

A named session is written only at the path passed to `--session`. It is
stored as a versioned JSON envelope containing:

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

Before use, a session path is resolved through symlinks and rejected if it is
inside any Git worktree (including this repository) or inside any directory
with a `luigi.db` file (a luigi data directory). This check uses only
filesystem metadata and never reads `luigi.config.json` or any luigi
configuration. Store named sessions under a private operator location such as
`%LOCALAPPDATA%\telegram-history-exporter\`; do not place them in the
repository or a luigi data directory.

The exporter has no dependency on `gotd/cli`. It never inspects
`gotd/cli` configuration, `SESSION_FILE`, `SESSION_DIR`, `~/.td`, or any other
client's session. Only the explicit exporter session path and the exporter's
own environment variables affect account state.
