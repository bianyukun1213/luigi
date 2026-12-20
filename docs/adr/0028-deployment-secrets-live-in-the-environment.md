# ADR-0028: Deployment secrets come from the environment

## Status

Accepted. Amends ADR-0009: the management token and silo-application client
secrets are environment variables too, so `LUIGI_ENCRYPTION_KEY` is no longer
the only one. Amends ADR-0019: its rule that avatar-storage credentials come
only from the environment becomes one instance of the general rule below.

## Context

`luigi` handles two kinds of secret, and they have different owners.

A **deployment secret** is a value the operator supplies so the instance can
run: the management token that guards the admin surface, the key that encrypts
stored credentials, the storage access key that uploads avatars, and the OAuth
application client secret that lets the Mastodon extension exchange an
authorization code. It belongs to the deployment, exists before any account is
connected, and is chosen or obtained by the operator.

A **silo credential** is issued by a silo during `luigi connect` for one
**silo account**: a Mastodon access token or a Telegram bot token. It belongs
to that account, is stored encrypted under the single key (ADR-0011), and
`connect` is the only way it enters `luigi`.

The deployment secrets were split across two homes. `adminToken` and each
Mastodon extension's `clientSecret` sat in the JSON configuration file;
`LUIGI_ENCRYPTION_KEY` and the `AWS_*` variables came from the environment.
That split follows the order features arrived in, not any property of the
values. ADR-0009 called the encryption key the only environment variable;
ADR-0019 added the storage credentials there; the Mastodon application
settings arrived with the extension configuration. The operator has to
remember which secret lives where, and the README's "Non-secret settings live
in one hand-written JSON file" already has two exceptions.

## Decision

### Deployment secrets are read from environment variables

The JSON configuration file carries non-secret structure only: own sites,
public URLs, listener and data directory, extension instance URLs and public
identifiers, storage endpoint, bucket and public base URL, proxy and logging.
No setting in it holds a token, password, key or client secret.

Every deployment secret comes from an environment variable:

| Deployment secret | Environment variable |
| --- | --- |
| Management token | `LUIGI_ADMIN_TOKEN` |
| Credential-encryption key | `LUIGI_ENCRYPTION_KEY` |
| Object-storage access key id | `AWS_ACCESS_KEY_ID` |
| Object-storage secret access key | `AWS_SECRET_ACCESS_KEY` |
| Object-storage session token | `AWS_SESSION_TOKEN` (optional) |
| Mastodon OAuth application secret | `LUIGI_<EXTENSION_ID>_CLIENT_SECRET` |

For a Mastodon extension, `instanceUrl` and `clientId` stay in configuration
because the instance origin and application id are public identifiers. The
client secret variable name is the extension id uppercased with every
character outside `A`–`Z` and `0`–`9` replaced by `_`: `mastodon` reads
`LUIGI_MASTODON_CLIENT_SECRET`, and `mastodon-work` reads
`LUIGI_MASTODON_WORK_CLIENT_SECRET`.

An environment variable required by a configured feature is validated the way
the existing required variables already are. A missing or blank value fails
startup, or the CLI command that needs it, with a message naming the variable;
error messages and logs never echo a value. Like the configuration file, the
environment is read once at startup, so a change takes effect on the next
start. A management token or extension client secret is used exactly as
given: surrounding whitespace is only checked for blankness and is never
stripped. The optional `AWS_SESSION_TOKEN` stays optional.

`LUIGI_ADMIN_TOKEN` is read by the service and by every CLI client that
authenticates to it (`link`, `connect`, `disconnect`, and the rest), in place
of the `adminToken` setting. The operator provides it in the environment of
the service and of the CLI; the service does not persist it to disk.

### Silo credentials keep their existing home

Silo credentials stay outside both the configuration file and the environment:
the operator runs `luigi connect`, and the core stores the issued credential
encrypted in SQLite under `LUIGI_ENCRYPTION_KEY`. They are per-account data
created by an authentication flow, so neither environment variables nor
configuration are sources for them. This rule changes nothing about `connect`,
`disconnect`, reconnection after a key change, or the account-level credential
fault.

## Consequences

There is one place to look for a deployment secret and one mechanism to
deliver it. Container environments, systemd `EnvironmentFile` and secret
managers already deliver environment variables, and a rotating value such as
`AWS_SESSION_TOKEN` can be replaced without editing the JSON file. The
configuration file can be copied and shared with no secret material in it.

The cost is that the CLI's environment must carry `LUIGI_ADMIN_TOKEN` wherever
it talks to the service, and an alias such as `mastodon-work` needs its own
`LUIGI_MASTODON_WORK_CLIENT_SECRET`. Operators who keep settings in an
environment file now keep the management token there as well.

ADR-0009's statement that the encryption key is the only environment variable
is superseded by this record. ADR-0019's storage-credential rule remains
correct and is now an instance of the general rule. The configuration schema,
example file and operator guide list the non-secret settings only. A JSON file
that still contains `adminToken` or an extension `clientSecret` is read like
any other unknown field: the field is ignored and the environment value is
used.

## Alternatives considered

**Keep every secret in the JSON configuration file.** A single file is
tempting for a single-user service, and `adminToken` and `clientSecret` show
it works. It also puts rotating AWS session tokens into a hand-edited file,
requires rewriting structure to rotate a credential, and asks every operator
to copy secret material into the artifact they diff and share. The environment
already carries the others and is the native input of container tooling.

**Keep the split as it is.** There is no principle behind the current
placement to state in a guide or check in review; the next silo's application
secret would be located by whichever example its author copies. A single rule
is easier to document, review and test.

**Accept a secret from either the configuration file or the environment.**
Two sources need a precedence rule and two sets of validation, error messages
and tests, and a secret in the config file would exist whether or not the
operator meant to use it. Allowing storage credentials in the configuration
file was tried once and reverted; the single-source rule replaces that attempt.

**Support `"${ENV_VAR}"` references inside the JSON file.** Placeholders add
an interpolation grammar and a class of new mistakes (typos, quoting, escaped
dollars) while the secret still lives in the environment. The variable name
already identifies the secret, so a JSON reference to it only repeats that.

**Store deployment secrets encrypted in SQLite through `connect`.** The
management token guards the admin surface backed by that database, and the
encryption key unlocks the silo credentials stored in it; neither can be
bootstrapped from the database it protects. The environment is the smallest
source available at startup.
