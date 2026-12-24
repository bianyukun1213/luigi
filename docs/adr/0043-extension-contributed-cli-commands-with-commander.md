# ADR-0043: Extension-contributed CLI commands with Commander

## Status

Accepted. Extends ADR-0035's CLI as a client of the admin JSON API and
ADR-0042's enabled extension and contribution model. The CLI framework
choice is Commander. Implementation, tests and documentation moves are
separate follow-up work. Extended by ADR-0046: the invocation resolver owns
CLI startup classification, static built-in CLI declarations replace the
synthetic registry, and explicit help forms share one configuration-failure
rule.

## Context

The CLI parses the whole argv up front with a fixed option allowlist
(`--config`, `-c`, `--extension`, `--account`, `--account-id`, `--id`,
`--identity` and the boolean `--yes`), keeps a static help string and
dispatches commands through a hand-written switch. Every non-`serve` command
is a client of the running service over the admin JSON API.

Telegram history import is the one extension-specific CLI feature. Its
subcommand branch, help lines and client code sit in `src/cli.ts` and import
Telegram history-import names and account selection from
`src/extensions/`. Making admin pages extension-owned leaves this second
half of the feature in the core. At the same time, an extension that
contributes its own command brings its own options, so a global option
allowlist and a static help text no longer fit.

## Decision

### The CLI is an optional extension contribution

`SiloExtension` gains an optional `cli?: ExtensionCli` property alongside
`admin?`. The extension owns its command implementation, subcommand names,
argument and option declarations, usage and help lines, prompts and output.
The contribution is described as library-neutral data, such as subcommands
with positional arguments, options, summaries and a handler that receives
the parsed values. Core adapts those descriptors to the CLI framework;
extensions never import Commander and the boundary check is unchanged.

### Command names are namespaced by extension id

The top-level command name is the extension id: `luigi telegram ...`,
`luigi mastodon-work ...`. The extension declares the subcommands beneath
it. Command names that duplicate a core command or a sibling subcommand fail
at startup. A disabled extension contributes nothing, so its command is
absent from help and dispatch and behaves as an unknown command.

`telegram import` keeps its spelling. It declares its own `import`
subcommand and its own `--account` and `--yes` options. Option definitions
belong to each command; the core's global option allowlist disappears.
Core commands keep the options they use. The core keeps only the global
`--config`/`-c` and `--help`/`-h` handling and removes them from argv before
handing the rest to extension dispatch.

### Extension CLI handlers stay admin API clients

An extension CLI handler runs in the CLI process as a client of the running
`serve` process, exactly like the existing management commands. Core
injects a narrow host: an authenticated admin API request helper already
carrying the admin root and management token, `fetch`, the working
directory, `stdin`/`stdout`/`stderr` and the abort signal. The handler has
no access to the service, pipeline or repository and never opens the
database or reads stored credentials. `serve` remains the single writer
(ADR-0012), and the actual logic, including the history import, lives in the
extension's admin routes. The Telegram command calls
`/api/telegram/imports` from ADR-0042.

### Help follows the enabled set

The CLI loads the configuration named by `--config` to compute the enabled
set. `luigi --help` lists the core commands plus the commands of enabled
extensions; the framework generates subcommand help. An explicit help
request whose configuration cannot be read still prints the core commands
with a note that extension commands could not be listed, and exits 0.
Executing a concrete command with an unreadable or invalid configuration
fails as before. `telegram import --help` shows the option definitions the
Telegram extension declared.

### Commander is the CLI framework

The core builds one Commander program: it registers the core commands, then
adapts each enabled extension's descriptors into a command group with its
subcommands. Commander's `configureOutput()` and `exitOverride()` direct
text to the injected `stdout`/`stderr` and return control instead of
calling `process.exit`, so `runCli(argv, dependencies)` stays testable
without a child process. The hand-written argument parser, static help
string and dispatch switch are removed. Existing command bodies remain and
are invoked through their Commander definitions.

Commander was chosen for its zero transitive dependencies, ESM and
TypeScript types, native subcommands and per-command option parsing.
Clipanion's typed class style and yargs's larger dependency surface fit this
CLI less well. Passing a Commander `Command` instance into extensions was
rejected: the neutral descriptor keeps extensions independent of the
framework and leaves help ordering, output routing and exit handling under
core control.

### Telegram history import moves with its CLI command

The `telegram import` subcommand, its help text, response readers, output
formatting and account selection move into the Telegram extension's CLI
contribution. `src/cli.ts` stops importing the history-import names,
account selection and runtime helpers. The command's behaviour and spelling
stay the same apart from the shared API path change in ADR-0042 and the new
generated help format.

## Consequences

The CLI gains a focused dependency and a dynamic command tree that follows
the startup enabled set. Existing CLI help text, usage errors and exit codes
come from Commander, so tests and operator documentation that assert the
old wording are updated. Core CLI code loses the Telegram-specific branch
and its extension imports; Telegram CLI tests move beside the extension.
