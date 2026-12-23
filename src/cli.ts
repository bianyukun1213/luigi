#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { Command, CommanderError } from 'commander';

import {
  ADMIN_TOKEN_ENV,
  DEFAULT_CONFIG_PATH,
  formatClientListenAddress,
  loadConfiguration,
  loadServiceSettings,
} from './config/configuration.ts';
import { ENCRYPTION_KEY_ENV } from './core/credential-cipher.ts';
import { parseChannelScope } from './core/blocklist.ts';
import { errorMessage } from './core/errors.ts';
import { formatLogLine } from './core/log-line.ts';
import type { Logger } from './core/logger.ts';
import { adminRootPath, publicBasePath } from './core/opaque-id.ts';
import { parseMappingImportText } from './core/syndication-mappings.ts';
import type {
  ExtensionCliCommand,
  ExtensionCliHost,
  ExtensionCliOption,
} from './extension/interface.ts';
import type { CredentialFlow } from './extension/interface.ts';
import type { AnyExtension, ExtensionRegistry } from './extension/registry.ts';
import { createBuiltInExtensionRegistry, createExtensionRegistry } from './extensions/index.ts';
import type { ServeLogger } from './service/serve-logger.ts';
import { createServeLogger } from './service/serve-logger.ts';
import type { ConfiguredServiceOptions } from './service/service.ts';
import { startConfiguredService, startService } from './service/service.ts';
import type { ConfiguredService } from './service/service.ts';

/**
 * The `luigi` command.
 *
 * `serve` is the one long-running process. Every other command is a client of
 * that process over the local admin API: it reads the listener address from
 * the hand-written configuration file and the management token from
 * `LUIGI_ADMIN_TOKEN`, sends the token in the Authorization header, and lets
 * the service process do the work.
 */

export interface CliDependencies {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  /** Abort when a caller (or a test) wants the serving command to stop. */
  readonly signal?: AbortSignal;
  /**
   * The stream a paste-token prompt reads from. A string is accepted so a test
   * can supply a line without owning a stream.
   */
  readonly stdin?: NodeJS.ReadableStream | string;
  /** Defaults to the process's global fetch. */
  readonly fetch?: typeof globalThis.fetch;
  /** Injectable service seams, used by tests to register fixture extensions. */
  readonly serviceOptions?: Omit<ConfiguredServiceOptions, 'configPath' | 'env'>;
  /**
   * Injectable extension registry for CLI discovery, used by tests to supply
   * fixture extensions. By default the CLI builds the registry from the
   * configuration named by `--config`.
   */
  readonly registry?: ExtensionRegistry;
}

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

class ServiceUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServiceUnreachableError';
  }
}

class AdminHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'AdminHttpError';
    this.status = status;
  }
}

interface CliContext {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly dependencies: CliDependencies;
}

interface ConnectOptions {
  readonly extension?: string;
}

interface DisconnectOptions {
  readonly account?: string;
  readonly accountId?: string;
  readonly id?: string;
  readonly identity?: string;
  readonly extension?: string;
}

function configPathFor(command: Command, cwd: string): string {
  const config = command.optsWithGlobals()['config'];
  return resolve(cwd, typeof config === 'string' ? config : DEFAULT_CONFIG_PATH);
}

/** A bare help request prints root help to stdout and exits 0. */
function hasCommandToken(argv: readonly string[]): boolean {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === '--help' || arg === '-h' || arg.startsWith('--config=')) continue;
    if (arg === '--config' || arg === '-c') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('-')) return true;
      index += 1;
      continue;
    }
    return true;
  }
  return false;
}

function addServeCommand(program: Command, context: CliContext): void {
  program
    .command('serve')
    .description('start the service in this process')
    .action(async (_options: unknown, command: Command) => {
      await runServe(
        configPathFor(command, context.cwd),
        context.env,
        context.stdout,
        context.stderr,
        context.dependencies,
      );
    });
}

function addConnectCommand(parent: Command, context: CliContext): Command {
  return parent
    .command('connect')
    .description("connect a silo account through the extension's declared credential flow")
    .argument('[extension]', 'extension id (alternative to --extension)')
    .option('--extension <id>', 'extension id (alternative to the positional argument)')
    .action(async (extension: string | undefined, options: ConnectOptions, command: Command) => {
      await runConnect(
        options.extension,
        extension === undefined ? [] : [extension],
        configPathFor(command, context.cwd),
        context.stdout,
        context.dependencies,
      );
    });
}

function addDisconnectCommand(parent: Command, context: CliContext): Command {
  return parent
    .command('disconnect')
    .description('delete an account credential and stop polling it')
    .argument('[account...]', 'account id, identity or extension to match')
    .option('--account <id>', 'match by silo account id')
    .option('--account-id <id>', 'match by silo account id')
    .option('--id <id>', 'match by silo account id')
    .option('--identity <accountId>', 'match by silo account identity')
    .option('--extension <extensionId>', 'match by extension id')
    .action(async (accounts: string[], options: DisconnectOptions, command: Command) => {
      await runDisconnect(
        options,
        accounts ?? [],
        configPathFor(command, context.cwd),
        context.stdout,
        context.dependencies,
      );
    });
}

function addLinkCommand(parent: Command, context: CliContext): Command {
  return parent
    .command('link')
    .aliases(['url', 'admin-link', 'management-link'])
    .description('print the management link for the web UI')
    .action(async (_options: unknown, command: Command) => {
      await runLink(configPathFor(command, context.cwd), context.stdout, context.dependencies);
    });
}

function addMappingsCommands(program: Command, context: CliContext): void {
  const mappings = program.command('mappings').description('manage syndication mappings');
  mappings
    .command('list')
    .description('list syndication mappings with claims and the last discovery time')
    .action(async (_options: unknown, command: Command) => {
      await runListMappings(
        [],
        configPathFor(command, context.cwd),
        context.stdout,
        context.dependencies,
      );
    });
  mappings
    .command('import <file>')
    .description('import a local JSON batch of {siloCopyUrl, ownSiteUrl} syndication mappings')
    .action(async (file: string, _options: unknown, command: Command) => {
      await runImportMappings(
        [file],
        configPathFor(command, context.cwd),
        context.cwd,
        context.stdout,
        context.dependencies,
      );
    });
}

function addBlocklistCommands(program: Command, context: CliContext): void {
  const blocklist = program.command('blocklist').description('manage the account blocklist');
  blocklist
    .command('add <scope> <authorIdentity>')
    .description('block one author in one channel scope; scopes are <extensionId>:<channelKey>')
    .action(async (scope: string, authorIdentity: string, _options: unknown, command: Command) => {
      await runBlocklist(
        ['add', scope, authorIdentity],
        configPathFor(command, context.cwd),
        context.stdout,
        context.dependencies,
      );
    });
  blocklist
    .command('remove <scope> <authorIdentity>')
    .description('unblock one author in one channel scope')
    .action(async (scope: string, authorIdentity: string, _options: unknown, command: Command) => {
      await runBlocklist(
        ['remove', scope, authorIdentity],
        configPathFor(command, context.cwd),
        context.stdout,
        context.dependencies,
      );
    });
  blocklist
    .command('list [scope]')
    .description('list blocklisted authors, optionally for one channel scope')
    .action(async (scope: string | undefined, _options: unknown, command: Command) => {
      await runBlocklist(
        scope === undefined ? ['list'] : ['list', scope],
        configPathFor(command, context.cwd),
        context.stdout,
        context.dependencies,
      );
    });
}

function addOwnSitesCommands(program: Command, context: CliContext): void {
  const ownSites = program.command('own-sites').description('manage the configured own sites');
  ownSites
    .command('list')
    .description('list the configured own sites, one normalized domain per line')
    .action(async (_options: unknown, command: Command) => {
      await runOwnSitesList(
        ['list'],
        configPathFor(command, context.cwd),
        context.stdout,
        context.dependencies,
      );
    });
}

/** The old `account`/`accounts` roots were aliases for connect and disconnect. */
function addLegacyAccountCommands(program: Command, context: CliContext): void {
  const account = program
    .command('account', { hidden: true })
    .aliases(['accounts'])
    .description('legacy account command aliases');
  addConnectCommand(account, context);
  addDisconnectCommand(account, context);
}

function extensionList(registry: ExtensionRegistry): readonly AnyExtension[] {
  const extensions: AnyExtension[] = [];
  for (const id of registry.ids()) {
    const extension = registry.get(id);
    if (extension !== undefined) extensions.push(extension);
  }
  return extensions;
}

interface LoadedCliExtensions {
  readonly extensions: readonly AnyExtension[];
  readonly configError?: unknown;
}

/**
 * The first positional token names the command being invoked. Global options,
 * including the `--config`/`-c` value, are skipped.
 */
function commandNameFromArgv(argv: readonly string[]): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === '--') return argv[index + 1];
    if (arg === '--help' || arg === '-h') continue;
    if (arg === '--config' || arg === '-c') {
      const value = argv[index + 1];
      if (value !== undefined && !value.startsWith('-')) index += 1;
      continue;
    }
    if (arg.startsWith('--config=') || arg.startsWith('-c=')) continue;
    if (arg.startsWith('-c') && arg.length > 2) continue;
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return undefined;
}

function requestsHelp(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === '--') break;
    if (arg === '--help' || arg === '-h') return true;
  }
  return false;
}

/**
 * Extension command names the shipped extensions can contribute. Used only
 * when the configuration cannot be read: a concrete invocation of one of
 * these commands is hidden by that failure, so the configuration error is
 * what the operator needs to see.
 */
function unlistedExtensionCommandNames(): ReadonlySet<string> {
  const names = new Set<string>();
  for (const extension of extensionList(createBuiltInExtensionRegistry())) {
    if (extension.cli !== undefined) names.add(extension.id);
  }
  return names;
}

/**
 * The global `--config`/`-c` option names the file that decides the enabled
 * extension set. Reading it before the command tree is built lets root help
 * follow the same registry the commands come from. The flag itself remains a
 * core global option handled by Commander; extension handlers never see it.
 */
function configPathFromArgv(argv: readonly string[], cwd: string): string {
  let configured: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === '--') break;
    if (arg === '--config' || arg === '-c') {
      const value = argv[index + 1];
      if (value !== undefined && !value.startsWith('-')) {
        configured = value;
        index += 1;
      }
      continue;
    }
    if (arg.startsWith('--config=')) {
      configured = arg.slice('--config='.length);
      continue;
    }
    if (arg.startsWith('-c=')) {
      configured = arg.slice('-c='.length);
      continue;
    }
    if (arg.startsWith('-c') && arg.length > 2) {
      configured = arg.slice(2);
    }
  }
  return resolve(cwd, configured ?? DEFAULT_CONFIG_PATH);
}

function loadCliExtensions(
  configPath: string,
  env: Readonly<Record<string, string | undefined>>,
  dependencies: CliDependencies,
): LoadedCliExtensions {
  if (dependencies.registry !== undefined) {
    return { extensions: extensionList(dependencies.registry) };
  }
  try {
    const config = loadConfiguration(configPath, env);
    return { extensions: extensionList(createExtensionRegistry(config.extensions)) };
  } catch (error) {
    return { extensions: [], configError: error };
  }
}

function camelCaseOptionName(name: string): string {
  return name.replace(/-([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase());
}

function optionFlags(option: ExtensionCliOption): string {
  const long = option.value === undefined ? `--${option.name}` : `--${option.name} <${option.value}>`;
  return option.short === undefined ? long : `-${option.short}, ${long}`;
}

function extensionRequestError(error: unknown, context: AdminClientContext): unknown {
  if (error instanceof ServiceUnreachableError) {
    return new Error(
      `the service is not running at ${context.baseUrl} (${error.message}); ` +
        `start it with \`luigi serve --config ${context.configPath}\``,
    );
  }
  if (error instanceof AdminHttpError && (error.status === 401 || error.status === 403)) {
    return new Error(
      `the service at ${context.baseUrl} rejected the request (${error.status} ${error.message}); ` +
        `check ${ADMIN_TOKEN_ENV} in the environment`,
    );
  }
  return error;
}

async function runExtensionCommand(
  command: ExtensionCliCommand,
  parsedCommand: Command,
  context: CliContext,
): Promise<void> {
  const configPath = configPathFor(parsedCommand, context.cwd);
  const admin = adminContext(configPath, context.stdout, context.dependencies);
  const host: ExtensionCliHost = {
    request: {
      json: async (method, path, body) => {
        try {
          return await admin.client.request(method, path, body);
        } catch (error) {
          throw extensionRequestError(error, admin);
        }
      },
      bytes: async (method, path, contentType, body) => {
        try {
          return await admin.client.requestBytes(method, path, contentType, body);
        } catch (error) {
          throw extensionRequestError(error, admin);
        }
      },
    },
    fetch: context.dependencies.fetch ?? globalThis.fetch,
    cwd: context.cwd,
    stdin: context.dependencies.stdin,
    stdout: context.stdout,
    stderr: context.stderr,
    signal: context.dependencies.signal,
  };

  const declaredArguments = command.arguments ?? [];
  const args: Record<string, string | readonly string[] | undefined> = {};
  for (let index = 0; index < declaredArguments.length; index += 1) {
    const argument = declaredArguments[index];
    if (argument === undefined) continue;
    const value: unknown = parsedCommand.processedArgs[index];
    if (typeof value === 'string') args[argument.name] = value;
    else if (Array.isArray(value)) args[argument.name] = value.map(String);
    else args[argument.name] = undefined;
  }

  const rawOptions = parsedCommand.opts() as Record<string, unknown>;
  const options: Record<string, string | boolean | undefined> = {};
  for (const option of command.options ?? []) {
    const key = camelCaseOptionName(option.name);
    const value = rawOptions[key];
    options[key] =
      typeof value === 'string' || typeof value === 'boolean' ? value : undefined;
  }

  await command.handler({ args, options, host });
}

function addExtensionCommands(
  program: Command,
  extensions: readonly AnyExtension[],
  context: CliContext,
): void {
  const coreCommandNames = new Set<string>(['help']);
  for (const command of program.commands) {
    coreCommandNames.add(command.name());
    for (const alias of command.aliases()) coreCommandNames.add(alias);
  }
  for (const extension of extensions) {
    const cli = extension.cli;
    if (cli === undefined) continue;
    if (coreCommandNames.has(extension.id)) {
      throw new Error(
        `extension CLI command '${extension.id}' duplicates a core command`,
      );
    }
    const group = program.command(extension.id).description(cli.summary);
    const siblingNames = new Set<string>(['help']);
    for (const declared of cli.commands) {
      if (siblingNames.has(declared.name)) {
        throw new Error(
          `duplicate ${extension.id} extension CLI subcommand: ${declared.name}`,
        );
      }
      siblingNames.add(declared.name);
      const command = group.command(declared.name).description(declared.summary);
      if (declared.help !== undefined) {
        command.addHelpText('after', `\n${declared.help}\n`);
      }
      for (const argument of declared.arguments ?? []) {
        const placeholder = argument.variadic === true ? `${argument.name}...` : argument.name;
        const spec = argument.required === true ? `<${placeholder}>` : `[${placeholder}]`;
        if (argument.description === undefined) command.argument(spec);
        else command.argument(spec, argument.description);
      }
      for (const option of declared.options ?? []) {
        if (
          option.name === 'config' ||
          option.name === 'help' ||
          option.short === 'c' ||
          option.short === 'h'
        ) {
          throw new Error(
            `extension CLI option '--${option.name}' duplicates a core global option`,
          );
        }
        const flags = optionFlags(option);
        if (option.defaultValue === undefined) command.option(flags, option.description);
        else command.option(flags, option.description, option.defaultValue);
      }
      command.action(async (...actionArgs: unknown[]) => {
        const parsedCommand = actionArgs[actionArgs.length - 1];
        if (!(parsedCommand instanceof Command)) {
          throw new Error(`extension CLI command '${declared.name}' received no Commander command`);
        }
        await runExtensionCommand(declared, parsedCommand, context);
      });
    }
  }
}

function createProgram(context: CliContext, loaded: LoadedCliExtensions): Command {
  const program = new Command('luigi');
  program
    .description('Convert interactions on other applications into outgoing Webmentions')
    .option('-c, --config <path>', 'path to the configuration file', DEFAULT_CONFIG_PATH)
    .configureOutput({
      writeOut: (text) => context.stdout(text),
      writeErr: (text) => context.stderr(text),
    })
    .exitOverride()
    .configureHelp({ showGlobalOptions: true });
  program.addHelpText(
    'after',
    `\nRequired environment variables for serve: ${ADMIN_TOKEN_ENV} and ${ENCRYPTION_KEY_ENV}.\n`,
  );
  addServeCommand(program, context);
  addConnectCommand(program, context);
  addDisconnectCommand(program, context);
  addLinkCommand(program, context);
  addMappingsCommands(program, context);
  addBlocklistCommands(program, context);
  addOwnSitesCommands(program, context);
  addLegacyAccountCommands(program, context);
  addExtensionCommands(program, loaded.extensions, context);
  if (loaded.configError !== undefined) {
    program.addHelpText(
      'after',
      '\nNote: extension commands could not be listed because the configuration could not be read or is invalid.\n',
    );
  }
  return program;
}

/**
 * Run one command and return the process exit code. `serve` resolves after a
 * SIGINT/SIGTERM (or the injected signal) and a clean shutdown; startup
 * failures and failed client commands return 1 with a message naming what to fix.
 */
export async function runCli(
  argv: readonly string[],
  dependencies: CliDependencies = {},
): Promise<number> {
  const env = dependencies.env ?? process.env;
  const cwd = dependencies.cwd ?? process.cwd();
  const stdout = dependencies.stdout ?? ((text: string) => void process.stdout.write(text));
  const stderr = dependencies.stderr ?? ((text: string) => void process.stderr.write(text));
  const loaded = loadCliExtensions(configPathFromArgv(argv, cwd), env, dependencies);

  try {
    const program = createProgram({ cwd, env, stdout, stderr, dependencies }, loaded);
    if (!hasCommandToken(argv)) {
      program.outputHelp();
      return 0;
    }
    const commandName = commandNameFromArgv(argv);
    if (
      loaded.configError !== undefined &&
      commandName !== undefined &&
      unlistedExtensionCommandNames().has(commandName)
    ) {
      // The configuration failure hides this extension command from the core
      // command tree. Root help still falls back to core commands with the
      // note; a concrete invocation must report why the command is missing.
      if (requestsHelp(argv)) {
        program.outputHelp();
        return 0;
      }
      throw loaded.configError;
    }
    await program.parseAsync([...argv], { from: 'user' });
    return 0;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    stderr(`luigi: ${errorMessage(error)}\n`);
    return 1;
  }
}

async function runServe(
  configPath: string,
  env: Readonly<Record<string, string | undefined>>,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
  dependencies: CliDependencies,
): Promise<number> {
  const stopping = new AbortController();
  const external = dependencies.signal;
  const onExternalAbort = (): void => stopping.abort();
  if (external !== undefined) {
    if (external.aborted) stopping.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  const onSignal = (): void => stopping.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  let service: ConfiguredService | undefined;
  let serveLogger: ServeLogger | undefined;
  try {
    const injected = dependencies.serviceOptions ?? {};
    if (injected.logger !== undefined) {
      // A programmatic caller's logger is authoritative: no file transports.
      service = await startConfiguredService({ ...injected, configPath, env });
    } else {
      // Configuration (including logging) and the encryption key are validated
      // before any log directory or file is touched.
      const settings = loadServiceSettings(configPath, env);
      serveLogger = createServeLogger(settings.config, stderr);
      await serveLogger.ready();
      service = await startService({
        ...injected,
        config: settings.config,
        credentialCipher: settings.credentialCipher,
        logger: serveLogger.logger,
      });
    }
    stdout(`luigi listening on ${service.localUrl}\n`);

    await waitForAbort(stopping.signal);
    await service.stop();
    return 0;
  } finally {
    external?.removeEventListener('abort', onExternalAbort);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await service?.stop();
    await serveLogger?.close();
  }
}

// -- admin client commands ----------------------------------------------------

interface AdminExtension {
  readonly id: string;
  readonly displayName: string;
  readonly credentialFlow: CredentialFlow;
}

interface AdminAccount {
  readonly id: string;
  readonly extensionId: string;
  readonly identity: {
    readonly accountId: string;
    readonly displayName: string;
  };
  readonly lastPolledAt?: string;
  readonly nextPollAt?: string;
  readonly pollIntervalMs?: number;
  readonly disabledAt?: string;
  readonly credentialError?: string;
  readonly createdAt: string;
  readonly connected: boolean;
}

/** The subset of an admin API blocklist entry the CLI prints. */
interface AdminBlocklistEntry {
  readonly scope: string;
  readonly authorIdentity: string;
}

/** The subset of an admin API own-site resource the CLI prints. */
interface AdminOwnSite {
  readonly domain: string;
}

/** The subset of an admin API syndication mapping resource the CLI prints. */
interface AdminSyndicationMapping {
  readonly siloCopyUrl: string;
  readonly ownSiteUrl: string;
  readonly manual: boolean;
  readonly discovered: boolean;
  readonly active: boolean;
  readonly updatedAt: string;
}

interface AdminClientContext {
  readonly client: AdminClient;
  readonly baseUrl: string;
  readonly adminBasePath: string;
  readonly configPath: string;
  readonly stdout: (text: string) => void;
  readonly stdin: NodeJS.ReadableStream | string | undefined;
  readonly signal: AbortSignal | undefined;
}

class AdminClient {
  readonly #baseUrl: string;
  readonly #token: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #signal: AbortSignal | undefined;

  constructor(
    baseUrl: string,
    token: string,
    fetchImpl: typeof globalThis.fetch,
    signal?: AbortSignal,
  ) {
    this.#baseUrl = baseUrl;
    this.#token = token;
    this.#fetch = fetchImpl;
    this.#signal = signal;
  }

  /** Every request carries the management token in the Authorization header. */
  async request(method: string, path: string, body?: unknown): Promise<unknown> {
    return this.#send(
      method,
      path,
      {
        authorization: `Bearer ${this.#token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body === undefined ? undefined : JSON.stringify(body),
    );
  }

  /** Upload one raw body, such as an `application/zip` bundle. */
  async requestBytes(
    method: string,
    path: string,
    contentType: string,
    body: Uint8Array,
  ): Promise<unknown> {
    return this.#send(
      method,
      path,
      {
        authorization: `Bearer ${this.#token}`,
        'content-type': contentType,
      },
      body,
    );
  }

  async #send(
    method: string,
    path: string,
    headers: Record<string, string>,
    body: string | Uint8Array | undefined,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        ...(this.#signal === undefined ? {} : { signal: this.#signal }),
      });
    } catch (error) {
      throw new ServiceUnreachableError(errorMessage(error));
    }
    const text = await response.text();
    let payload: unknown;
    try {
      payload = text === '' ? undefined : JSON.parse(text);
    } catch {
      payload = undefined;
    }
    if (!response.ok) {
      // Fastify's standard error envelope carries the public explanation in
      // `message`; any other failure body falls back to the HTTP status.
      const message =
        isRecord(payload) && typeof payload['message'] === 'string'
          ? payload['message']
          : `HTTP ${response.status}`;
      throw new AdminHttpError(response.status, message);
    }
    return payload;
  }
}

function adminContext(
  configPath: string,
  stdout: (text: string) => void,
  dependencies: CliDependencies,
): AdminClientContext {
  const config = loadConfiguration(configPath, dependencies.env);
  const baseUrl = `http://${formatClientListenAddress(config.listen)}`;
  const adminBasePath = adminRootPath(publicBasePath(config.publicUrl));
  return {
    client: new AdminClient(
      `${baseUrl}${adminBasePath}`,
      config.adminToken,
      dependencies.fetch ?? globalThis.fetch,
      dependencies.signal,
    ),
    baseUrl,
    adminBasePath,
    configPath,
    stdout,
    stdin: dependencies.stdin,
    signal: dependencies.signal,
  };
}

async function requireService(context: AdminClientContext): Promise<void> {
  try {
    await context.client.request('GET', '/api/health');
  } catch (error) {
    if (error instanceof ServiceUnreachableError) {
      throw new Error(
        `the service is not running at ${context.baseUrl} (${error.message}); ` +
          `start it with \`luigi serve --config ${context.configPath}\``,
      );
    }
    if (error instanceof AdminHttpError) {
      throw new Error(
        `the service at ${context.baseUrl} rejected the request (${error.status} ${error.message}); ` +
          `check ${ADMIN_TOKEN_ENV} in the environment`,
      );
    }
    throw error;
  }
}

async function runLink(
  configPath: string,
  stdout: (text: string) => void,
  dependencies: CliDependencies,
): Promise<number> {
  const context = adminContext(configPath, stdout, dependencies);
  await requireService(context);
  const config = loadConfiguration(configPath, dependencies.env);
  const token = encodeURIComponent(config.adminToken);
  stdout(`${context.baseUrl}${context.adminBasePath}?token=${token}\n`);
  return 0;
}

async function runImportMappings(
  positionals: readonly string[],
  configPath: string,
  cwd: string,
  stdout: (text: string) => void,
  dependencies: CliDependencies,
): Promise<number> {
  const file = positionals[0];
  if (file === undefined || file === '') {
    throw new CliUsageError('mappings import requires a local file: luigi mappings import <file>');
  }
  if (positionals.length > 1) {
    throw new CliUsageError(`unexpected argument for mappings import: ${positionals[1]}`);
  }
  const filePath = resolve(cwd, file);
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`cannot read mappings file ${filePath}: ${errorMessage(error)}`);
  }
  // Validate the whole local batch before asking the service to write any of
  // it. The admin route validates again, so a direct API client cannot bypass
  // the same rule.
  const mappings = parseMappingImportText(text);
  const context = adminContext(configPath, stdout, dependencies);
  await requireService(context);
  const imported = (await context.client.request('POST', '/api/syndication-mappings/imports', {
    mappings,
  })) as { imported?: unknown };
  const count = typeof imported.imported === 'number' ? imported.imported : mappings.length;
  stdout(`imported ${count} syndication mapping${count === 1 ? '' : 's'}\n`);
  return 0;
}

async function runListMappings(
  positionals: readonly string[],
  configPath: string,
  stdout: (text: string) => void,
  dependencies: CliDependencies,
): Promise<number> {
  if (positionals.length > 0) {
    throw new CliUsageError(`unexpected argument for mappings list: ${positionals[0]}`);
  }
  const context = adminContext(configPath, stdout, dependencies);
  await requireService(context);
  const listed = await context.client.request('GET', '/api/syndication-mappings');
  if (!isRecord(listed)) {
    throw new Error('the service returned an invalid syndication mapping list');
  }
  const rawItems = listed['items'];
  const activeCount = listed['activeCount'];
  const lastDiscoveryAt = listed['lastDiscoveryAt'];
  if (
    !Array.isArray(rawItems) ||
    typeof activeCount !== 'number' ||
    (lastDiscoveryAt !== null && typeof lastDiscoveryAt !== 'string')
  ) {
    throw new Error('the service returned an invalid syndication mapping list');
  }
  const mappings: AdminSyndicationMapping[] = [];
  for (const raw of rawItems) {
    if (!isRecord(raw)) {
      throw new Error('the service returned an invalid syndication mapping list');
    }
    const siloCopyUrl = raw['siloCopyUrl'];
    const ownSiteUrl = raw['ownSiteUrl'];
    const manual = raw['manual'];
    const discovered = raw['discovered'];
    const active = raw['active'];
    const updatedAt = raw['updatedAt'];
    if (
      typeof siloCopyUrl !== 'string' ||
      typeof ownSiteUrl !== 'string' ||
      typeof manual !== 'boolean' ||
      typeof discovered !== 'boolean' ||
      typeof active !== 'boolean' ||
      typeof updatedAt !== 'string'
    ) {
      throw new Error('the service returned an invalid syndication mapping list');
    }
    mappings.push({ siloCopyUrl, ownSiteUrl, manual, discovered, active, updatedAt });
  }
  if (mappings.length === 0) {
    stdout('no syndication mappings\n');
    return 0;
  }
  const lastDiscovery = lastDiscoveryAt === null ? 'never' : lastDiscoveryAt;
  stdout(
    `${mappings.length} syndication mappings, ${activeCount} active, ` +
      `last discovery ${lastDiscovery}\n`,
  );
  for (const mapping of mappings) {
    stdout(
      `${mapping.active ? 'active' : 'inactive'} ${mapping.ownSiteUrl} ${mapping.siloCopyUrl} ` +
        `manual=${mapping.manual ? 'yes' : 'no'} ` +
        `discovered=${mapping.discovered ? 'yes' : 'no'} ` +
        `updated=${mapping.updatedAt}\n`,
    );
  }
  return 0;
}

async function runBlocklist(
  positionals: readonly string[],
  configPath: string,
  stdout: (text: string) => void,
  dependencies: CliDependencies,
): Promise<number> {
  const subcommand = positionals[0];
  const args = positionals.slice(1);

  if (subcommand === 'add' || subcommand === 'remove') {
    const scope = args[0];
    const authorIdentity = args[1];
    if (scope === undefined || authorIdentity === undefined) {
      throw new CliUsageError(
        `blocklist ${subcommand} requires a scope and an author identity: ` +
          `luigi blocklist ${subcommand} <scope> <authorIdentity>`,
      );
    }
    if (args.length > 2) {
      throw new CliUsageError(`unexpected argument for blocklist ${subcommand}: ${args[2]}`);
    }
    const context = adminContext(configPath, stdout, dependencies);
    await requireService(context);
    if (subcommand === 'add') {
      const added = (await context.client.request('POST', '/api/blocklist-entries', {
        scope,
        authorIdentity,
      })) as Partial<AdminBlocklistEntry> | undefined;
      // The service trims the author identity and derives the canonical scope;
      // confirm with what was actually stored.
      const storedScope = added?.scope ?? scope;
      const storedIdentity = added?.authorIdentity ?? authorIdentity.trim();
      stdout(`added blocklist entry ${storedScope} ${storedIdentity}\n`);
      return 0;
    }
    const parsedScope = parseChannelScope(scope);
    const entryPath =
      `/api/blocklist-entries/${encodeURIComponent(parsedScope.extensionId)}/` +
      `${encodeURIComponent(parsedScope.channelKey)}/${encodeURIComponent(authorIdentity)}`;
    let removed = true;
    try {
      await context.client.request('DELETE', entryPath);
    } catch (error) {
      if (error instanceof AdminHttpError && error.status === 404) {
        removed = false;
      } else {
        throw error;
      }
    }
    const shownIdentity = authorIdentity.trim();
    if (removed) {
      stdout(`removed blocklist entry ${scope} ${shownIdentity}\n`);
    } else {
      stdout(`no blocklist entry for ${scope} ${shownIdentity}\n`);
    }
    return 0;
  }

  if (subcommand === 'list') {
    const scope = args[0];
    if (args.length > 1) {
      throw new CliUsageError(`unexpected argument for blocklist list: ${args[1]}`);
    }
    const context = adminContext(configPath, stdout, dependencies);
    await requireService(context);
    const query = scope === undefined ? '' : `?${new URLSearchParams({ scope }).toString()}`;
    const listed = (await context.client.request('GET', `/api/blocklist-entries${query}`)) as {
      items?: AdminBlocklistEntry[];
    };
    const entries = Array.isArray(listed?.items) ? listed.items : [];
    if (entries.length === 0) {
      stdout(
        scope === undefined
          ? 'no blocklist entries\n'
          : `no blocklist entries for ${scope}\n`,
      );
      return 0;
    }
    for (const entry of entries) {
      stdout(`${entry.scope} ${entry.authorIdentity}\n`);
    }
    return 0;
  }

  throw new CliUsageError('blocklist requires a subcommand: add, remove or list');
}

async function runOwnSitesList(
  positionals: readonly string[],
  configPath: string,
  stdout: (text: string) => void,
  dependencies: CliDependencies,
): Promise<number> {
  const subcommand = positionals[0];
  if (subcommand !== 'list') {
    throw new CliUsageError('own-sites requires a subcommand: list');
  }
  if (positionals.length > 1) {
    throw new CliUsageError(`unexpected argument for own-sites list: ${positionals[1]}`);
  }
  const context = adminContext(configPath, stdout, dependencies);
  await requireService(context);
  const listed = (await context.client.request('GET', '/api/own-sites')) as {
    items?: AdminOwnSite[];
  };
  if (
    !Array.isArray(listed.items) ||
    listed.items.some((item) => typeof item?.domain !== 'string')
  ) {
    throw new Error('the service returned an invalid own-sites list');
  }
  for (const site of listed.items) {
    stdout(`${site.domain}\n`);
  }
  return 0;
}

async function runConnect(
  explicitExtension: string | undefined,
  positionals: readonly string[],
  configPath: string,
  stdout: (text: string) => void,
  dependencies: CliDependencies,
): Promise<number> {
  const extensionId = explicitExtension ?? positionals[0];
  if (extensionId === undefined || extensionId === '') {
    throw new CliUsageError('connect requires an extension id: luigi connect <extension>');
  }
  if (positionals.length > 1) {
    throw new CliUsageError(`unexpected argument for connect: ${positionals[1]}`);
  }
  if (positionals.length === 1 && explicitExtension !== undefined) {
    throw new CliUsageError(`extension named twice: ${positionals[0]}`);
  }

  const context = adminContext(configPath, stdout, dependencies);
  await requireService(context);

  const listed = (await context.client.request('GET', '/api/extensions')) as {
    items: AdminExtension[];
  };
  const extension = listed.items.find((entry) => entry.id === extensionId);
  if (extension === undefined) {
    const available = listed.items.map((entry) => entry.id).join(', ');
    throw new Error(
      `no extension registered: ${extensionId}` +
        (available === '' ? '' : ` (available: ${available})`),
    );
  }

  const flow = extension.credentialFlow;
  if (flow.kind === 'redirect') {
    const started = (await context.client.request(
      'POST',
      '/api/authorization-flows',
      { extensionId: extension.id },
    )) as {
      id: string;
      authorizationUrl: string;
    };
    stdout(`Open this URL to authorize ${extension.displayName}:\n`);
    stdout(`${started.authorizationUrl}\n`);
    const account = await waitForRedirectAccount(context, started.id);
    stdout(`connected ${describeAccount(account)}\n`);
    return 0;
  }

  if (flow.kind === 'pasteToken' || flow.kind === 'pasteBotToken') {
    stdout(`${flow.label}\n`);
    if (flow.hint !== undefined && flow.hint !== '') {
      stdout(`${flow.hint}\n`);
    }
    if (flow.kind === 'pasteBotToken') {
      stdout(`${flow.registrationUrl}\n`);
    }
    const credential = await readCredentialLine(
      `${flow.label}: `,
      context.stdin,
      context.stdout,
    );
    if (credential === '') {
      throw new Error('no credential was entered');
    }
    const connected = (await context.client.request('POST', '/api/silo-accounts', {
      extensionId: extension.id,
      credential,
    })) as AdminAccount;
    stdout(`connected ${describeAccount(connected)}\n`);
    return 0;
  }

  throw new Error(`extension ${extension.id} declares an unknown credential flow`);
}

async function waitForRedirectAccount(
  context: AdminClientContext,
  flowId: string,
): Promise<AdminAccount> {
  for (;;) {
    if (context.signal?.aborted === true) {
      throw new Error('authorization was interrupted');
    }
    let update: { status: string; account?: AdminAccount; error?: string };
    try {
      update = (await context.client.request(
        'GET',
        `/api/authorization-flows/${encodeURIComponent(flowId)}`,
      )) as { status: string; account?: AdminAccount; error?: string };
    } catch (error) {
      if (error instanceof ServiceUnreachableError) {
        throw new Error(
          `the service stopped while waiting for authorization at ${context.baseUrl} (${error.message})`,
        );
      }
      throw error;
    }
    if (update.status === 'completed' && update.account !== undefined) {
      return update.account;
    }
    if (update.status === 'failed') {
      throw new Error(update.error ?? 'authorization failed');
    }
    await sleepBriefly(context.signal);
  }
}

async function sleepBriefly(signal: AbortSignal | undefined): Promise<void> {
  try {
    await delay(50, undefined, signal === undefined ? undefined : { signal });
  } catch {
    if (signal?.aborted === true) {
      throw new Error('authorization was interrupted');
    }
  }
}

async function runDisconnect(
  options: DisconnectOptions,
  positionals: readonly string[],
  configPath: string,
  stdout: (text: string) => void,
  dependencies: CliDependencies,
): Promise<number> {
  const explicitId =
    options.account ??
    options.accountId ??
    options.id;
  const explicitIdentity = options.identity;
  const explicitExtension = options.extension;
  if (
    positionals.length === 0 &&
    explicitId === undefined &&
    explicitIdentity === undefined &&
    explicitExtension === undefined
  ) {
    throw new CliUsageError(
      'disconnect requires an account: luigi disconnect <account-id|identity>',
    );
  }
  if (positionals.length > 2) {
    throw new CliUsageError(`unexpected argument for disconnect: ${positionals[2]}`);
  }

  const context = adminContext(configPath, stdout, dependencies);
  await requireService(context);
  const listed = (await context.client.request('GET', '/api/silo-accounts')) as {
    items: AdminAccount[];
  };

  let matches = listed.items;
  if (explicitId !== undefined) {
    matches = matches.filter((account) => account.id === explicitId);
  }
  if (explicitIdentity !== undefined) {
    matches = matches.filter((account) => account.identity.accountId === explicitIdentity);
  }
  if (explicitExtension !== undefined) {
    matches = matches.filter((account) => account.extensionId === explicitExtension);
  }
  if (positionals.length === 1) {
    const wanted = positionals[0] as string;
    matches = matches.filter(
      (account) =>
        account.id === wanted ||
        account.identity.accountId === wanted ||
        account.extensionId === wanted,
    );
  } else if (positionals.length === 2) {
    const first = positionals[0] as string;
    const second = positionals[1] as string;
    matches = matches.filter(
      (account) =>
        (account.id === first ||
          account.extensionId === first ||
          account.identity.accountId === first) &&
        (account.id === second || account.identity.accountId === second),
    );
  }

  if (matches.length === 0) {
    throw new Error(
      'no silo account matches ' +
        [...positionals, explicitId, explicitIdentity, explicitExtension]
          .filter((part): part is string => part !== undefined)
          .join(' '),
    );
  }
  if (matches.length > 1) {
    const choices = matches
      .map((account) => `${account.id} (${account.extensionId} ${account.identity.accountId})`)
      .join(', ');
    throw new Error(`several silo accounts match; name one explicitly: ${choices}`);
  }

  const account = matches[0] as AdminAccount;
  await context.client.request(
    'DELETE',
    `/api/silo-accounts/${encodeURIComponent(account.id)}/credential`,
  );
  stdout(`disconnected ${describeAccount(account)}\n`);
  return 0;
}

function describeAccount(account: AdminAccount): string {
  return `${account.extensionId} ${account.identity.accountId} (${account.identity.displayName}, account ${account.id})`;
}

function readCredentialLine(
  prompt: string,
  stdin: NodeJS.ReadableStream | string | undefined,
  stdout: (text: string) => void,
): Promise<string> {
  return readInputLine(prompt, stdin, stdout, 'no credential was provided on stdin');
}

function readInputLine(
  prompt: string,
  stdin: NodeJS.ReadableStream | string | undefined,
  stdout: (text: string) => void,
  emptyMessage: string,
): Promise<string> {
  stdout(prompt);
  if (typeof stdin === 'string') {
    const newline = stdin.indexOf('\n');
    const line = (newline === -1 ? stdin : stdin.slice(0, newline)).replace(/\r$/, '');
    if (line === '') {
      return Promise.reject(new Error(emptyMessage));
    }
    return Promise.resolve(line);
  }
  if (stdin !== undefined && 'readableEnded' in stdin && stdin.readableEnded) {
    return Promise.reject(new Error(emptyMessage));
  }
  const input = stdin ?? process.stdin;
  return new Promise<string>((resolveLine, reject) => {
    let buffer = '';
    let finished = false;
    const cleanup = (): void => {
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('error', onError);
      input.pause?.();
      // A piped stdin left open by the parent would otherwise keep the CLI
      // process alive after it has read its one line.
      const releasable = input as NodeJS.ReadableStream & {
        unref?: () => void;
        destroy?: () => void;
      };
      if (typeof releasable.unref === 'function') {
        releasable.unref();
      } else {
        releasable.destroy?.();
      }
    };
    const finish = (line: string | undefined, error?: Error): void => {
      if (finished) return;
      finished = true;
      cleanup();
      if (error !== undefined) reject(error);
      else resolveLine(line ?? '');
    };
    const onData = (chunk: Buffer | string): void => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const newline = /\r?\n/.exec(buffer);
      if (newline?.index !== undefined) {
        finish(buffer.slice(0, newline.index));
      }
    };
    const onEnd = (): void => {
      if (buffer.length > 0) finish(buffer.replace(/\r$/, ''));
      else finish(undefined, new Error(emptyMessage));
    };
    const onError = (error: Error): void => finish(undefined, error);
    input.on('data', onData);
    input.once('end', onEnd);
    input.once('error', onError);
    input.resume?.();
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

export function consoleLogger(stderr: (text: string) => void): Logger {
  const write = (level: string, message: string, data?: unknown): void => {
    try {
      stderr(`${formatLogLine(level, message, data, new Date().toISOString())}\n`);
    } catch {
      // A terminal logger never throws into the command that is logging.
    }
  };
  return {
    debug: () => {},
    info: (message, data) => write('info', message, data),
    warn: (message, data) => write('warn', message, data),
    error: (message, data) => write('error', message, data),
  };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`luigi: ${errorMessage(error)}\n`);
      process.exitCode = 1;
    },
  );
}
