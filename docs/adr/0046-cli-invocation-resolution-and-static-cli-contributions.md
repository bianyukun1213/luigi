# ADR-0046: CLI invocation resolution and static CLI contributions

## Status

Accepted. Extends ADR-0043's Commander CLI and ADR-0045's static built-in
definitions. Implementation and tests are part of the same change.

## Context

Extension commands exist only after configuration loads, so a failed load makes
a concrete built-in extension command look like an unknown command. Core
compensated with four hand-written argv scans and a synthetic registry that
constructed every built-in extension (Telegram included, with placeholder
command messages) only to recover command names for the failure path. That
registry recognized canonical built-in ids and could not know configured
`mastodon-*` aliases.

At the same time, explicit help detection and command discovery lived at
different points in startup, so the same configuration failure could treat
`telegram --help`, `telegram help` and `help telegram` differently. The CLI
startup rules were spread across scans and Commander's own parsing.

## Decision

### One invocation resolver classifies startup

`src/cli/invocation.ts` owns configuration loading, enabled-command discovery
and the startup-level classification of one invocation, and drives command-tree
composition through the composer supplied in its options. `src/cli.ts` wires
that composer to the core command registrations and exports
`resolveCliInvocation(argv, dependencies)`, which returns a five-way
discriminated union:

- `configuration-error` carries the original configuration error.
- `help` carries the composed Commander program whose root help is available.
- `unknown-command` carries the unmatched top-level token.
- `version` asks for the version read from the running build's package.json.
- `runnable` carries the composed program and argv for Commander.

The resolver returns data and writes no output. `runCli` renders the outcome,
decides the exit code and hands `runnable` to Commander's `parseAsync`.
Commander keeps option and argument parsing, command-level help, usage errors,
unknown subcommands and command dispatch. Declaration conflicts during command
assembly (an extension id duplicating a core command, duplicate sibling
subcommands) still throw out of the resolver and use the existing unified
error exit; they are contribution defects, not invocation outcomes.

### Classification and the configuration failure path

A readable configuration composes the core commands plus the enabled extension
instances. A top-level token matching that tree (including aliases and the
implicit `help` command) is `runnable`. A token that matches no command
(typo, disabled extension, unregistered extension) is `unknown-command`.

When configuration cannot be read, the program holds the core commands with the
existing note. A core command stays `runnable`, so its handler reports the
configuration problem as before. A non-help invocation of a static canonical
built-in extension command becomes `configuration-error` carrying the original
error. Configured aliases are known only from the configuration that failed to
load, so they are reported as `unknown-command`.

A missing value for the global `--config`/`-c` option anywhere before `--`, and
an unknown option before the command token, are handed to Commander as
`runnable` so it reports the existing usage error. Options after a command
token belong to that command and remain Commander's concern; the global config
option is still recognised there for discovery.

A top-level `-V`/`--version` before any command token becomes `version` before
configuration or extension discovery, so it needs no readable configuration.
An explicit help flag keeps precedence when both root information flags appear.
Commander still owns the version flag below a command: for example
`serve --version` remains `runnable` and Commander reports the unknown option.
The root help advertises `-V, --version`; it is not registered as a Commander
global option, so subcommand help does not advertise it.

The resolver's configuration load serves discovery and classification only.
Its `runnable` result carries no configuration; command handlers and `serve`
continue to use their existing configuration and credential entry points.

### Static CLI contributions live on the built-in definition table

`BuiltInExtensionDefinition` carries an optional static `cli?: ExtensionCli`.
Telegram supplies its existing `telegramCli`; CLI contributions are now part
of the same table that already supplies admin declarations. The enabled
runtime registry attaches the contribution from the definition to every
canonical or alias instance it registers, just as it attaches the admin
contribution. `telegramExtension()` no longer attaches `cli` itself. The
extension interface keeps `SiloExtension.cli` for injected and third-party
registries.

`builtInExtensionCliDeclarations()` exposes the canonical entries from that
table to the failure path as pure data. No extension instance is constructed
and no placeholder command messages exist. The CLI stops using
`createBuiltInExtensionRegistry()` and `documentationCommandMessages()`, and
both are deleted.

### Explicit help forms degrade through the same outcome

Explicit help covers `-h`/`--help` before `--`, bare `help`, `help <known
command>`, and a command group followed by `help [subcommand]`. A help request
takes precedence over an unknown top-level token and over a configuration
error. With a readable configuration, a help request aimed at the composed
command tree—including bare `help`, which is Commander's implicit help
command—flows to Commander as `runnable`. A `--help` request without a command
token, or for an unknown top-level token, becomes `help` and prints the root
help of the composed program.

With a failed configuration, help for a core command stays `runnable` and
Commander still prints that command's own help. Help aimed at a canonical
built-in extension command hidden by the failure, and help for an unknown or
absent top-level token, becomes `help`: the program prints the core root help
with the configuration note and exits 0. `help <unknown target>` continues to
Commander's existing error path.

### Acceptance

Resolver tests cover the five outcomes for readable and failed configurations,
disabled extensions, configured aliases on the failed path, the explicit help
spellings, top-level version requests and malformed root options. Existing
`runCli` output and exit-code tests remain acceptance for rendering. A guard
compares the static CLI
declarations derived from the built-in definition table with the contributions
on `createExtensionRegistry` instances so the two sources cannot drift.

## Consequences

Startup has one place that reads argv for command identity, help intent and the
configuration path, and one place that decides the outcome. The synthetic
registry and placeholder command messages disappear from production. Built-in
CLI contributions become static data beside admin declarations, while
`mastodon-*` aliases remain a configured-registry expansion. The report's
promise that configured aliases report configuration errors waits for an alias
extension that actually contributes CLI commands; until then aliases are
unknown on the failed path.
