# Deploying and running `luigi`

`luigi` is one long-running process for one person. It owns the loopback HTTP
listener, the SQLite store, account polling, discovery, and Webmention delivery.
There is no signup, login, session, or user record. Node.js 24 or later is the
only runtime prerequisite; SQLite is embedded, so there is no database server.

## From an empty directory to a running instance

The procedure below uses the repository as the working directory and the
documented default config path. The automated deployment check follows the same
configuration and fresh-directory process, using an ephemeral port and a
temporary directory.

1. Install the runtime dependencies from the checked-out source tree:

   ```sh
   npm ci
   ```

2. Create the configuration file from the complete sample:

   ```sh
   cp luigi.config.example.json luigi.config.json
   ```

   Edit `luigi.config.json` for the real public base (origin and optional
   subdirectory), own-site domains, data directory, loopback listener, and a
   long random management token. The default config path is
   `./luigi.config.json`; pass `--config <path>` (or `-c <path>`) to `serve` and
   to every client command to use another file.

3. Generate the two secrets separately. This prints 32 random bytes as 64 hex
   characters for `LUIGI_ENCRYPTION_KEY`, and a 48-character token for
   `adminToken`:

   ```sh
   node -p "require('node:crypto').randomBytes(32).toString('hex')"
   node -p "require('node:crypto').randomBytes(24).toString('hex')"
   ```

   Keep the encryption key in the process environment and outside the config
   file. For example, in a POSIX shell use `export
   LUIGI_ENCRYPTION_KEY=<64 hex characters>`; in PowerShell use `$env:LUIGI_ENCRYPTION_KEY =
   "<64 hex characters>"`. Put the admin token in `adminToken` in the config.

4. Start the single service process:

   ```sh
   node src/cli.ts serve --config ./luigi.config.json
   ```

   `serve` prints `luigi listening on http://127.0.0.1:8731`. Startup reads the
   configuration once, validates the key, takes an exclusive lock on `dataDir`,
   applies the schema migrations, binds the configured loopback listener, and
   starts polling, delivery, and discovery in that process. A relative `dataDir`
   is resolved against the config file's directory. An empty data directory
   becomes a usable database without a separate migration command. Editing the
   config takes effect on the next start.

   A second process started against the same `dataDir` exits non-zero with a
   message that the directory is in use. The operating system holds the lock, so
   killing or crashing the first process releases it for the next start.

5. In another terminal, with the service still running, print the management
   link:

   ```sh
   node src/cli.ts link --config ./luigi.config.json
   ```

   The command reads `listen` and `adminToken` from the same config file and
   confirms the service is reachable before printing
   `http://127.0.0.1:8731/admin?token=…`. The CLI is a client of the running
   service over loopback; it opens the database only for `serve`. When the
   service is stopped, client commands exit non-zero and name the service as
   unreachable.

6. Connect an account from the terminal. The command follows the extension's
   declared flow: a redirect extension prints an authorization URL and completes
   on the loopback callback; a paste-token or paste-bot-token extension prints
   its label, hint, and registration URL before reading the credential from
   standard input.

   ```sh
   node src/cli.ts connect <extension> --config ./luigi.config.json
   node src/cli.ts disconnect <account-id-or-identity> --config ./luigi.config.json
   ```

   The built-in extensions are `mastodon` and `telegram`. The Mastodon OAuth
   application has to be registered by hand with read-only scopes and the
   redirect URI `http://<listen>/admin/oauth/callback`; put its instance origin,
   client id, and client secret under `extensions.mastodon`. Additional Mastodon
   instances use ids such as `mastodon-work` under `extensions`. The Telegram
   flow prints the bot's group membership and administrator requirements before
   prompting for the bot token. See the [README](../README.md#connecting-telegram)
   for those account-specific instructions.

7. Put the reverse proxy in front of the loopback listener, using the sample for
   Caddy or nginx below. `publicUrl` must be the proxy's public base: its origin,
   optionally with a subdirectory such as `https://example.com/luigi`. The
   output of `luigi link` and all `/admin` paths stay on the loopback root for
   the machine running `luigi`, including when `publicUrl` has a subdirectory;
   on a headless host, reach them through an SSH local forward such as
   `ssh -L 8731:127.0.0.1:8731 host` and open the printed loopback link on the
   workstation.

## Configuration reference

[`luigi.config.example.json`](../luigi.config.example.json) is a complete
hand-written sample. All top-level settings are read once at startup.

| Setting | Required | Purpose and accepted value |
| --- | --- | --- |
| `ownSites` | Yes | Non-empty array of the site owner's own domains. A bare domain or an `http(s)` URL on it both name the domain. Each entry is lowercased with a trailing dot removed. Matching is exact at the URL hostname, so a subdomain stays outside the own-site set. Own sites come from this list; no verification fetch or login exists. |
| `publicUrl` | Yes | Absolute `http(s)` base used to build permanent source-page URLs: `<publicUrl>/i/<opaqueId>`. It may include a subdirectory, for example `https://example.com/luigi` or `https://luigi.example.com`; trailing slashes are removed. A query string, fragment, or credentials fail startup naming `publicUrl`. |
| `dataDir` | Yes | Non-empty directory path holding the SQLite database. A relative path is resolved against the config file's directory. It is created if absent. One process at a time may hold this directory. |
| `listen` | Yes | Loopback `host:port` for the single HTTP listener: `127.0.0.1:8731`, `[::1]:8731`, or `localhost:8731`. Port `0` asks the operating system for a free port and is useful in tests. A non-loopback host fails startup with a message naming `listen`. |
| `adminToken` | Yes | Non-empty management token used verbatim. The CLI sends it in `Authorization: Bearer`; the browser enters with `/admin?token=…`, receives an `HttpOnly`, `SameSite=Strict` cookie, and is redirected to the token-free URL. Every admin request without a valid header or cookie gets `401`. |
| `extensions` | No | JSON object keyed by registered extension id. `mastodon` and `mastodon-<name>` read `instanceUrl`, `clientId`, and `clientSecret`; the Telegram extension needs no config block. Omit the object when there are no per-extension settings. |

Invalid JSON, a missing required setting, an empty `ownSites`, a non-loopback
`listen`, and an invalid `publicUrl`, `dataDir`, or `adminToken` each fail
startup with an error naming the config file or setting to fix. A config change
affects the next start.

The one required environment variable is `LUIGI_ENCRYPTION_KEY`. It holds the
single AES-256-GCM key as exactly 64 hexadecimal characters (32 bytes). A
missing, malformed, or wrong-length value fails startup immediately with a
message naming `LUIGI_ENCRYPTION_KEY`. Silo credentials are stored as ciphertext
with no key version, keyring, or rotation job. Changing the key makes existing
accounts report that their credential must be entered again and stop polling;
re-running `connect` for each affected account stores fresh ciphertext under the
current key. Reconnecting clears the credential fault and resets the account's
schedule so it polls promptly.

## Bind, proxy, and admin boundary

The service always binds a loopback address and refuses a non-loopback `listen`.
The reverse proxy is the only public face. It forwards **only** the source-page
prefix to the loopback listener: `/i/` for a root deployment and
`<subdirectory>/i/` when `publicUrl` has a path. Source pages are public because
a Webmention receiver fetches `<publicUrl>/i/<opaqueId>` to verify a mention.
Every `/admin` route, including the browser UI and JSON API, stays reachable
only on the loopback root.

Samples live in [`docs/reverse-proxy/`](reverse-proxy/):

- [`Caddyfile.example`](reverse-proxy/Caddyfile.example) matches `path /i/*`,
  proxies those requests to `127.0.0.1:8731`, and answers everything else with
  `404`.
- [`nginx.conf.example`](reverse-proxy/nginx.conf.example) proxies only
  `location ^~ /i/` and answers `location /` with `404`.
- [`Caddyfile.subpath.example`](reverse-proxy/Caddyfile.subpath.example) serves
  `publicUrl = https://example.com/luigi` by forwarding only `/luigi/i/*`.
- [`nginx.conf.subpath.example`](reverse-proxy/nginx.conf.subpath.example) is
  the matching nginx layout for `/luigi/i/`.

None of the samples has an `/admin` location. Keep it that way when adapting
the proxy: forwarding `/admin` would expose the admin surface beyond the
loopback boundary. When the public host already serves a site, keep its existing
routes and add only the source-page location for `luigi`. The automated check
reads all four sample files and asserts that each has exactly one proxy
destination, inside the source-page matcher, and that the fallback answers
`404`.

### Hosting under a subdirectory

Set `publicUrl` to the subdirectory's public URL, with the same scheme, host,
port, and path the reverse proxy serves:

```json
{
  "publicUrl": "https://example.com/luigi",
  "listen": "127.0.0.1:8731"
}
```

Source pages are then generated and delivered as
`https://example.com/luigi/i/<opaqueId>`. The service accepts source requests
at `/luigi/i/<opaqueId>` and at the internal `/i/<opaqueId>` route, so a proxy
configuration may preserve the prefix (as the subpath samples do) or strip it
before forwarding. Both reach the same permanent page. The public proxy matches
only the `/luigi/i/` prefix; `/luigi/admin` and every other path are outside
the public surface. The admin UI, CLI management link, and OAuth callback stay
at the loopback root, `http://127.0.0.1:8731/admin...`, and the Mastodon
redirect URI remains `http://<listen>/admin/oauth/callback`.

## Logs and diagnosis

`serve` writes one structured line per event to standard error:
`[level] message {json fields}`. Capture stderr with the process supervisor or
service journal to keep the history. The CLI's stdout carries command output and
the management link; the service credential and management token are kept out
of the log.

The operational events are:

- **Polls.** `poll finished` is an `info` event for each successful poll. It
  carries `siloAccountId`, `extensionId`, `identity`, the counts `fetched`,
  `ownPosts`, `created`, `updated`, `unchanged`, `dropped`, `suppressed`, the
  minted source-page opaque ids, created target URLs, the delivery summary, and
  `cursorChanged`. `poll scheduled` records the new `intervalMs`, previous
  interval, `nextPollAt`, and cadence outcome. `poll failed`, `silo account
  disabled`, `stored credential cannot be decrypted`, and `silo account needs
  its credential entered again` record the account and extension along with the
  error or reason. The last event is the scheduler's fallback when a credential
  failure is raised outside the poll pipeline. `loss window recorded` is a
  `warn` event with the account, extension, and every newly observed `from`,
  `to`, and `reason`; it is the log evidence that comments may have been lost
  during an outage, and replaying the same window logs nothing new.
- **Why an interaction produced nothing.** `item classified as nothing` identifies
  the account, extension, and `siloItemId` for an item the extension says has
  nothing to propagate. `item is an own post and produces no Webmention` names an
  own post. `interaction produces no Webmention` names a refused item and its
  `reason` (for example, non-public on the silo or the user's own action), along
  with `kind`, author, and silo URL. `interaction produced no targets` records a
  propagatable interaction whose links and active mappings reach no configured
  own site, with `siloAccountId`, `extensionId`, `siloItemId`, `siloUrl`, and
  counts of remaining and previously notified targets. The admin UI's
  `Examined` explanation is process-local; the log is the record that survives a
  restart.
- **State transitions.** Account lifecycle logs are `silo account connected`,
  `silo account reconnected`, and `silo account disconnected`. An interaction
  log is `interaction created` or `interaction updated`, with its id, account,
  extension, kind, author, silo URL, source page, and target counts. A source
  page logs `source page minted` and `source page tombstoned`, with the
  interaction, opaque id, public `sourceUrl`, and previous/current state. A new
  target logs `target created`; a target made due again logs `target queued for
  redelivery` with `previousState`, `state: "unsent"`, target id, source page,
  and `cause` (`interaction edited`, `subject deleted`, or `manual resend`).
- **Delivery attempts.** Every attempt ends with an `info` event named
  `delivery attempt`. It carries `targetId`, source-page id/opaque id/source
  URL, `targetUrl`, `previousState`, `state`, `attempts`, `endpoint`,
  `statusCode`, `statusUrl`, `reason`, `error`, `nextAttemptAt` when a retry is
  scheduled, and whether the attempt forced endpoint rediscovery. `reason` and
  `error` distinguish no endpoint found, a destination rejection, and temporary
  unreachability; `state` is one of `sent`, `skipped`, `failed`, or `error`.
  Transport warnings (`no endpoint advertised`, `webmention accepted`, and so on)
  add the discovery and receiver detail around that outcome.
- **Discovery and maintenance.** `discovery run complete` records the run time
  and counts. `syndication mapping claimed` records a manual mapping, and
  `syndication mapping reading applied` records discovery's active or retracted
  claims for one own-site post. `applied schema migration` records each
  migration at startup.
  Unexpected HTTP and background-loop failures are logged with their error.

## Local demonstration

The full journey runs against fake applications on loopback with no real
credentials and no external network access:

```sh
npm run demo
```

The demo creates a temporary workspace, writes a complete config and a fresh
encryption key, starts the real service, connects a fake silo account through
the real CLI paste-token flow, publishes a fake like, waits for the scheduler to
poll it, serves its permanent source page, delivers the Webmention through the
real transport to a local fake own site, and confirms the account and target in
the loopback admin UI. It prints the source-page URL, delivery outcome,
management link, and interaction view, then stops the service and removes its
temporary workspace. Every run starts fresh, so the same command is repeatable.

To inspect the running demo in a browser, leave it open:

```sh
npm run demo -- --keep-open
```

Open the printed loopback management link. The fake account, interaction, and
sent target are visible in the admin pages. Press `Ctrl+C` to stop. The demo
maps the fake own-site name `own.example` to `127.0.0.1` in its own resolver and
permits only loopback addresses, so it needs no external network.

The automated checks exercise this same path in
`src/demo/local-demo.test.ts`; the deployment and double-start check lives
in `src/service/deployment.test.ts`, and subdirectory URL generation, delivery,
routing, and admin display are covered in `src/service/subdirectory.test.ts`.
Worker-thread feed parsing while a source page is served is covered by
`src/crawler/discovery-crawler.test.ts`.
Run the focused checks with:

```sh
node --test src/demo/local-demo.test.ts src/service/deployment.test.ts src/service/subdirectory.test.ts
```

## Data lifetime and upgrades

This is pre-release software. The initial schema is a fresh single-user schema
with the tables `silo_accounts`, `interactions`, `source_pages`, `targets`,
`syndication_mappings`, `crawled_pages`, and `discovery_state`. There is no
upgrade path from the earlier multi-user database shape (`users`, `own_sites`,
or `user_id` columns). Delete that old pre-release data directory and let the
service create a fresh database on the next start; its accounts must then be
connected again. Startup refuses an old multi-user database and performs no
in-place conversion.

Migrations within the single-user schema run automatically at startup. Back up
the data directory before an upgrade, keep `LUIGI_ENCRYPTION_KEY` available, and
keep the service stopped for the copy. The same key is required to read the
stored account credentials after a restart.
