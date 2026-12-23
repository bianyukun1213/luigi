/**
 * Library-neutral CLI contribution of an extension (ADR-0043).
 *
 * An extension declares subcommands, positional arguments, option declarations,
 * help lines and a handler. The core adapts these descriptors to its CLI
 * framework and namespaces the top-level command by the extension id. An
 * extension never imports the CLI framework; this module is the whole CLI
 * contract.
 *
 * A handler is a client of the running `serve` process over the admin JSON API.
 * The host carries an authenticated request helper, the fetch implementation
 * the CLI was given, the working directory, standard streams and the abort
 * signal. It carries no service, pipeline, repository, database or credential.
 */

/** One extension's CLI contribution: the top-level command is the extension id. */
export interface ExtensionCli {
  /** One-line summary shown for the extension id in root help. */
  readonly summary: string;
  /** Subcommands beneath the extension id, in declaration order. */
  readonly commands: readonly ExtensionCliCommand[];
}

/** One positional argument of an extension subcommand. */
export interface ExtensionCliArgument {
  /**
   * Name used in usage and help, such as `bundle.zip`, and as the key of the
   * parsed value handed to the handler.
   */
  readonly name: string;
  /** Help line shown under Arguments. */
  readonly description?: string;
  /** Required arguments are shown as `<name>`, optional as `[name]`. */
  readonly required?: boolean;
  /** A variadic argument collects every remaining positional value into an array. */
  readonly variadic?: boolean;
}

/** One option declared by an extension subcommand. */
export interface ExtensionCliOption {
  /** Long option name without the leading `--`, for example `account`. */
  readonly name: string;
  /** Optional single-character short name without the leading `-`. */
  readonly short?: string;
  /** Value placeholder when the option takes a value, for example `id`. */
  readonly value?: string;
  /** Help line shown under Options. */
  readonly description: string;
  /** Value used when the option is omitted; a boolean flag has no value. */
  readonly defaultValue?: string | boolean;
}

/** One subcommand of an extension CLI contribution. */
export interface ExtensionCliCommand {
  /** Subcommand name beneath the extension id, for example `import`. */
  readonly name: string;
  /** One-line summary shown in the extension group's command list and help. */
  readonly summary: string;
  /** Optional extra help lines printed below the generated options. */
  readonly help?: string;
  /** Positional arguments in order. */
  readonly arguments?: readonly ExtensionCliArgument[];
  /** Options declared by this command. */
  readonly options?: readonly ExtensionCliOption[];
  /** Runs the command with its parsed values and the injected host. */
  readonly handler: ExtensionCliHandler;
}

/** Parsed positional and option values for one command invocation. */
export interface ExtensionCliInvocation {
  /**
   * Positional values keyed by the declared argument name. A missing optional
   * or a missing variadic argument is `undefined`; a variadic argument is a
   * string array.
   */
  readonly args: Readonly<Record<string, string | readonly string[] | undefined>>;
  /**
   * Option values keyed by the long option name in camelCase (`--account-id`
   * becomes `accountId`). Only this command's declared options appear, so the
   * core's global options never leak into the handler.
   */
  readonly options: Readonly<Record<string, string | boolean | undefined>>;
  /** The narrow admin API client host. */
  readonly host: ExtensionCliHost;
}

/** Runs in the CLI process with parsed values; throw to fail the command with exit 1. */
export type ExtensionCliHandler = (
  invocation: ExtensionCliInvocation,
) => void | Promise<void>;

/**
 * Authenticated admin API requests carrying the admin root and management
 * token. `path` is relative to the admin root and starts with `/api/`.
 */
export interface ExtensionCliRequest {
  /** Send a request with an optional JSON request body and read its JSON response. */
  readonly json: (method: string, path: string, body?: unknown) => Promise<unknown>;
  /** Send a raw body such as an `application/zip` bundle and read the JSON response. */
  readonly bytes: (
    method: string,
    path: string,
    contentType: string,
    body: Uint8Array,
  ) => Promise<unknown>;
}

/** What the core injects into an extension CLI handler (ADR-0043). */
export interface ExtensionCliHost {
  /** Authenticated admin API request helper for the running service. */
  readonly request: ExtensionCliRequest;
  /** The fetch implementation the CLI was given; the handler adds its own headers. */
  readonly fetch: typeof globalThis.fetch;
  /** The CLI process's working directory. */
  readonly cwd: string;
  /** Standard input as supplied to the CLI; a string stands for one buffered line. */
  readonly stdin: NodeJS.ReadableStream | string | undefined;
  /** Write a piece of command output. */
  readonly stdout: (text: string) => void;
  /** Write a diagnostic. */
  readonly stderr: (text: string) => void;
  /** Aborts when the caller cancels the CLI invocation. */
  readonly signal: AbortSignal | undefined;
}
