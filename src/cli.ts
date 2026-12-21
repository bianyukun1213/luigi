#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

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
import {
  HISTORY_IMPORT_COLLECTION,
  HISTORY_IMPORT_COMMAND,
  HISTORY_IMPORT_EXTENSION_ID,
  HISTORY_IMPORT_LABEL,
} from './extensions/history-import-names.ts';
import type { ServeLogger } from './service/serve-logger.ts';
import { createServeLogger } from './service/serve-logger.ts';
import type { ConfiguredServiceOptions } from './service/service.ts';
import { startConfiguredService, startService } from './service/service.ts';
import type { ConfiguredService } from './service/service.ts';
import type { CredentialFlow } from './extension/interface.ts';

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

const HELP = [
  'usage: luigi <command> [options]',
  '',
  'commands:',
  '  serve [--config <path>]              start the service in this process',
  '  connect <extension> [--config <path>]',
  '                                      connect a silo account through the',
  "                                      extension's declared credential flow",
  '  disconnect <account> [--config <path>]',
  '                                      delete an account credential and stop polling it',
  '  link [--config <path>]              print the management link for the web UI',
  '  mappings list [--config <path>]     list syndication mappings with claims',
  '                                      and the last discovery time',
  '  mappings import <file> [--config <path>]',
  '                                      import a local JSON batch of',
  '                                      {siloCopyUrl, ownSiteUrl} syndication mappings',
  '  blocklist add <scope> <authorIdentity> [--config <path>]',
  '                                      block one author in one channel scope;',
  '                                      scopes are <extensionId>:<channelKey>',
  '  blocklist remove <scope> <authorIdentity> [--config <path>]',
  '                                      unblock one author in one channel scope',
  '  blocklist list [<scope>] [--config <path>]',
  '                                      list blocklisted authors, optionally for',
  '                                      one channel scope',
  '  own-sites list [--config <path>]    list the configured own sites, one',
  '                                      normalized domain per line',
  `  ${HISTORY_IMPORT_COMMAND} import <bundle.zip> [--account <id>] [--yes] [--config <path>]`,
  `                                      preview and commit a ${HISTORY_IMPORT_LABEL} history`,
  '                                      bundle ZIP into a connected account',
  '',
  `  --config, -c defaults to ./${DEFAULT_CONFIG_PATH}`,
  `Required environment variables for serve: ${ADMIN_TOKEN_ENV} and ${ENCRYPTION_KEY_ENV}.`,
  '',
].join('\n');

const VALUE_OPTIONS = new Set([
  '--config',
  '-c',
  '--extension',
  '--account',
  '--account-id',
  '--id',
  '--identity',
]);

const BOOLEAN_OPTIONS = new Set(['--yes']);

interface ParsedArgs {
  readonly command: string | undefined;
  readonly configPath: string;
  readonly positionals: readonly string[];
  readonly values: ReadonlyMap<string, string>;
  readonly flags: ReadonlySet<string>;
  readonly help: boolean;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let command: string | undefined;
  let configPath = DEFAULT_CONFIG_PATH;
  let help = false;
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const flags = new Set<string>();

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (BOOLEAN_OPTIONS.has(arg)) {
      flags.add(arg.slice(2));
      continue;
    }
    if (arg.startsWith('-')) {
      let name = arg;
      let value: string | undefined;
      const equals = arg.indexOf('=');
      if (equals !== -1) {
        name = arg.slice(0, equals);
        value = arg.slice(equals + 1);
      }
      if (!VALUE_OPTIONS.has(name)) {
        throw new CliUsageError(`unknown option: ${arg}`);
      }
      if (value === undefined) {
        value = argv[index + 1];
        if (value === undefined) {
          throw new CliUsageError(`${name} requires a value`);
        }
        index += 1;
      }
      if (value === '') {
        throw new CliUsageError(`${name} requires a value`);
      }
      if (name === '--config' || name === '-c') {
        configPath = value;
      } else {
        values.set(name.slice(2), value);
      }
      continue;
    }
    if (command === undefined) {
      command = arg;
    } else {
      positionals.push(arg);
    }
  }

  return { command, configPath, positionals, values, flags, help };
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

  try {
    const parsed = parseArgs(argv);
    let command = parsed.command;
    const positionals = [...parsed.positionals];
    if (parsed.help || command === undefined || command === 'help') {
      stdout(HELP);
      return 0;
    }
    if (command === 'account' || command === 'accounts') {
      command = positionals.shift();
      if (command === undefined) {
        throw new CliUsageError('accounts requires a subcommand: connect or disconnect');
      }
    }

    const configPath = resolve(cwd, parsed.configPath);

    if (command === 'serve') {
      if (positionals.length > 0) {
        throw new CliUsageError(`unexpected argument for serve: ${positionals[0]}`);
      }
      return await runServe(configPath, env, stdout, stderr, dependencies);
    }

    if (command === 'connect') {
      return await runConnect(
        parsed,
        positionals,
        configPath,
        stdout,
        dependencies,
      );
    }
    if (command === 'disconnect') {
      return await runDisconnect(parsed, positionals, configPath, stdout, dependencies);
    }
    if (command === 'link' || command === 'url' || command === 'admin-link' || command === 'management-link') {
      if (positionals.length > 0) {
        throw new CliUsageError(`unexpected argument for link: ${positionals[0]}`);
      }
      return await runLink(configPath, stdout, dependencies);
    }
    if (command === 'mappings') {
      const subcommand = positionals.shift();
      if (subcommand === 'list') {
        return await runListMappings(positionals, configPath, stdout, dependencies);
      }
      if (subcommand === 'import') {
        return await runImportMappings(
          positionals,
          configPath,
          cwd,
          stdout,
          dependencies,
        );
      }
      throw new CliUsageError('mappings requires a subcommand: list or import');
    }
    if (command === 'blocklist') {
      return await runBlocklist(positionals, configPath, stdout, dependencies);
    }
    if (command === 'own-sites') {
      return await runOwnSitesList(positionals, configPath, stdout, dependencies);
    }
    if (command === HISTORY_IMPORT_COMMAND) {
      const subcommand = positionals.shift();
      if (subcommand === 'import') {
        return await runHistoryImport(
          positionals,
          parsed,
          configPath,
          cwd,
          stdout,
          dependencies,
        );
      }
      throw new CliUsageError(`${HISTORY_IMPORT_COMMAND} requires a subcommand: import`);
    }

    throw new CliUsageError(`unknown command: ${command}\n\n${HELP}`);
  } catch (error) {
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

  constructor(baseUrl: string, token: string, fetchImpl: typeof globalThis.fetch) {
    this.#baseUrl = baseUrl;
    this.#token = token;
    this.#fetch = fetchImpl;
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

  /** Upload one raw body, such as an `application/zip` history bundle. */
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

interface AdminHistoryImportRangeRequested {
  readonly since: number | null;
  readonly until: number | null;
  readonly minPostId: number | null;
  readonly maxPostId: number | null;
}

interface AdminHistoryImportRangeCoverageValues {
  readonly complete: boolean;
  readonly oldestPostId: number | null;
  readonly newestPostId: number | null;
  readonly oldestPostAt: number | null;
  readonly newestPostAt: number | null;
}

interface AdminHistoryImportPreviewSummary {
  readonly messages: number;
  readonly threads: number;
  readonly recognizedPosts: number;
  readonly directComments: number;
  readonly automaticForwardRoots: number;
  readonly nestedReplies: number;
  readonly ignored: number;
  readonly skippedExisting: number;
  readonly blocked: number;
  readonly sourcePagesToCreate: number;
  readonly targetsToCreate: number;
  readonly rangeCoverage: {
    readonly requested: AdminHistoryImportRangeRequested;
    readonly coverage: AdminHistoryImportRangeCoverageValues;
  };
  readonly avatarAvailability: {
    readonly available: number;
    readonly none: number;
    readonly unavailable: number;
    readonly files: number;
  };
}

interface AdminHistoryImportPreview {
  readonly id: string;
  readonly accountId: string;
  readonly status: 'previewed';
  readonly expiresAt: string;
  readonly summary: AdminHistoryImportPreviewSummary;
}

interface AdminHistoryImportCommitSummary {
  readonly created: number;
  readonly skippedExisting: number;
  readonly blocked: number;
  readonly ignored: number;
  readonly sourcePagesCreated: number;
  readonly targetsQueued: number;
}

interface AdminHistoryImportCommitted {
  readonly id: string;
  readonly accountId: string;
  readonly status: 'committed';
  readonly summary: AdminHistoryImportCommitSummary;
}

function invalidHistoryImportResponse(): Error {
  return new Error('the service returned an invalid history import response');
}

function historyImportCount(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalidHistoryImportResponse();
  return value;
}

function historyImportNullableCount(
  record: Record<string, unknown>,
  key: string,
): number | null {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidHistoryImportResponse();
  }
  return value;
}

function readHistoryImportPreview(payload: unknown): AdminHistoryImportPreview {
  if (
    !isRecord(payload) ||
    typeof payload['id'] !== 'string' ||
    typeof payload['accountId'] !== 'string' ||
    payload['status'] !== 'previewed' ||
    typeof payload['expiresAt'] !== 'string' ||
    !isRecord(payload['summary'])
  ) {
    throw invalidHistoryImportResponse();
  }
  const summary = payload['summary'];
  const rangeCoverage = summary['rangeCoverage'];
  if (!isRecord(rangeCoverage)) throw invalidHistoryImportResponse();
  const requested = rangeCoverage['requested'];
  const coverage = rangeCoverage['coverage'];
  const avatars = summary['avatarAvailability'];
  if (!isRecord(requested) || !isRecord(coverage) || !isRecord(avatars)) {
    throw invalidHistoryImportResponse();
  }
  if (typeof coverage['complete'] !== 'boolean') throw invalidHistoryImportResponse();
  return {
    id: payload['id'],
    accountId: payload['accountId'],
    status: 'previewed',
    expiresAt: payload['expiresAt'],
    summary: {
      messages: historyImportCount(summary, 'messages'),
      threads: historyImportCount(summary, 'threads'),
      recognizedPosts: historyImportCount(summary, 'recognizedPosts'),
      directComments: historyImportCount(summary, 'directComments'),
      automaticForwardRoots: historyImportCount(summary, 'automaticForwardRoots'),
      nestedReplies: historyImportCount(summary, 'nestedReplies'),
      ignored: historyImportCount(summary, 'ignored'),
      skippedExisting: historyImportCount(summary, 'skippedExisting'),
      blocked: historyImportCount(summary, 'blocked'),
      sourcePagesToCreate: historyImportCount(summary, 'sourcePagesToCreate'),
      targetsToCreate: historyImportCount(summary, 'targetsToCreate'),
      rangeCoverage: {
        requested: {
          since: historyImportNullableCount(requested, 'since'),
          until: historyImportNullableCount(requested, 'until'),
          minPostId: historyImportNullableCount(requested, 'minPostId'),
          maxPostId: historyImportNullableCount(requested, 'maxPostId'),
        },
        coverage: {
          complete: coverage['complete'],
          oldestPostId: historyImportNullableCount(coverage, 'oldestPostId'),
          newestPostId: historyImportNullableCount(coverage, 'newestPostId'),
          oldestPostAt: historyImportNullableCount(coverage, 'oldestPostAt'),
          newestPostAt: historyImportNullableCount(coverage, 'newestPostAt'),
        },
      },
      avatarAvailability: {
        available: historyImportCount(avatars, 'available'),
        none: historyImportCount(avatars, 'none'),
        unavailable: historyImportCount(avatars, 'unavailable'),
        files: historyImportCount(avatars, 'files'),
      },
    },
  };
}

function readHistoryImportCommitted(payload: unknown): AdminHistoryImportCommitted {
  if (
    !isRecord(payload) ||
    typeof payload['id'] !== 'string' ||
    typeof payload['accountId'] !== 'string' ||
    payload['status'] !== 'committed' ||
    !isRecord(payload['summary'])
  ) {
    throw invalidHistoryImportResponse();
  }
  const summary = payload['summary'];
  return {
    id: payload['id'],
    accountId: payload['accountId'],
    status: 'committed',
    summary: {
      created: historyImportCount(summary, 'created'),
      skippedExisting: historyImportCount(summary, 'skippedExisting'),
      blocked: historyImportCount(summary, 'blocked'),
      ignored: historyImportCount(summary, 'ignored'),
      sourcePagesCreated: historyImportCount(summary, 'sourcePagesCreated'),
      targetsQueued: historyImportCount(summary, 'targetsQueued'),
    },
  };
}

function formatHistoryImportRangeValue(value: number | null): string {
  return value === null ? 'none' : String(value);
}

function selectHistoryImportAccount(
  accounts: readonly AdminAccount[],
  explicitAccount: string | undefined,
): AdminAccount {
  if (explicitAccount !== undefined) {
    const account = accounts.find((candidate) => candidate.id === explicitAccount);
    if (account === undefined) throw new Error(`no such silo account: ${explicitAccount}`);
    if (account.extensionId !== HISTORY_IMPORT_EXTENSION_ID) {
      throw new Error(
        `silo account ${explicitAccount} is not a ${HISTORY_IMPORT_LABEL} account`,
      );
    }
    if (!account.connected) {
      throw new Error(`silo account ${explicitAccount} is not connected`);
    }
    return account;
  }
  const connected = accounts.filter(
    (account) => account.extensionId === HISTORY_IMPORT_EXTENSION_ID && account.connected,
  );
  if (connected.length === 0) {
    throw new Error(
      `no connected ${HISTORY_IMPORT_LABEL} account; connect one with \`luigi connect ${HISTORY_IMPORT_COMMAND}\``,
    );
  }
  if (connected.length > 1) {
    throw new Error(
      `multiple connected ${HISTORY_IMPORT_LABEL} accounts; choose one with --account: ` +
        connected.map((account) => account.id).join(', '),
    );
  }
  return connected[0] as AdminAccount;
}

function printHistoryImportPreview(
  stdout: (text: string) => void,
  account: AdminAccount,
  preview: AdminHistoryImportPreview,
): void {
  const summary = preview.summary;
  stdout(
    `${HISTORY_IMPORT_COMMAND} history import preview ${preview.id} for account ${account.id} ` +
      `(${HISTORY_IMPORT_COMMAND} ${account.identity.accountId})\n`,
  );
  stdout(`messages: ${summary.messages}\n`);
  stdout(`threads: ${summary.threads}\n`);
  stdout(`recognized channel posts: ${summary.recognizedPosts}\n`);
  stdout(`direct comments: ${summary.directComments}\n`);
  stdout(`automatic forward roots: ${summary.automaticForwardRoots}\n`);
  stdout(`nested replies: ${summary.nestedReplies}\n`);
  stdout(`skipped existing: ${summary.skippedExisting}\n`);
  stdout(`ignored: ${summary.ignored}\n`);
  stdout(`blocked: ${summary.blocked}\n`);
  stdout(`source pages to create: ${summary.sourcePagesToCreate}\n`);
  stdout(`targets to create: ${summary.targetsToCreate}\n`);
  const requested = summary.rangeCoverage.requested;
  const coverage = summary.rangeCoverage.coverage;
  stdout(
    `requested range: since=${formatHistoryImportRangeValue(requested.since)} ` +
      `until=${formatHistoryImportRangeValue(requested.until)} ` +
      `minPostId=${formatHistoryImportRangeValue(requested.minPostId)} ` +
      `maxPostId=${formatHistoryImportRangeValue(requested.maxPostId)}\n`,
  );
  stdout(
    `coverage: complete=${coverage.complete ? 'yes' : 'no'} ` +
      `oldestPostId=${formatHistoryImportRangeValue(coverage.oldestPostId)} ` +
      `newestPostId=${formatHistoryImportRangeValue(coverage.newestPostId)} ` +
      `oldestPostAt=${formatHistoryImportRangeValue(coverage.oldestPostAt)} ` +
      `newestPostAt=${formatHistoryImportRangeValue(coverage.newestPostAt)}\n`,
  );
  const avatars = summary.avatarAvailability;
  stdout(
    `avatars: available=${avatars.available} none=${avatars.none} ` +
      `unavailable=${avatars.unavailable} files=${avatars.files}\n`,
  );
}

function printHistoryImportCommitted(
  stdout: (text: string) => void,
  account: AdminAccount,
  committed: AdminHistoryImportCommitted,
): void {
  const summary = committed.summary;
  stdout(
    `${HISTORY_IMPORT_COMMAND} history import committed ${committed.id} for account ${account.id} ` +
      `(${HISTORY_IMPORT_COMMAND} ${account.identity.accountId})\n`,
  );
  stdout(`created: ${summary.created}\n`);
  stdout(`skipped existing: ${summary.skippedExisting}\n`);
  stdout(`blocked: ${summary.blocked}\n`);
  stdout(`ignored: ${summary.ignored}\n`);
  stdout(`source pages created: ${summary.sourcePagesCreated}\n`);
  stdout(`targets queued: ${summary.targetsQueued}\n`);
}

async function runHistoryImport(
  positionals: readonly string[],
  parsed: ParsedArgs,
  configPath: string,
  cwd: string,
  stdout: (text: string) => void,
  dependencies: CliDependencies,
): Promise<number> {
  const file = positionals[0];
  if (file === undefined || file === '') {
    throw new CliUsageError(
      `${HISTORY_IMPORT_COMMAND} import requires a bundle ZIP file: luigi ${HISTORY_IMPORT_COMMAND} import <bundle.zip> [--account <id>]`,
    );
  }
  if (positionals.length > 1) {
    throw new CliUsageError(
      `unexpected argument for ${HISTORY_IMPORT_COMMAND} import: ${positionals[1]}`,
    );
  }
  const filePath = resolve(cwd, file);
  let zipBytes: Buffer;
  try {
    zipBytes = readFileSync(filePath);
  } catch (error) {
    throw new Error(
      `cannot read ${HISTORY_IMPORT_LABEL} history bundle ${filePath}: ${errorMessage(error)}`,
    );
  }

  const context = adminContext(configPath, stdout, dependencies);
  await requireService(context);
  const listed = (await context.client.request('GET', '/api/silo-accounts')) as {
    items?: unknown;
  };
  if (!Array.isArray(listed?.items)) {
    throw new Error('the service returned an invalid silo account list');
  }
  const account = selectHistoryImportAccount(
    listed.items as AdminAccount[],
    parsed.values.get('account'),
  );

  const collectionPath = `/api/${HISTORY_IMPORT_COLLECTION}`;
  const previewPayload = await context.client.requestBytes(
    'POST',
    `${collectionPath}?accountId=${encodeURIComponent(account.id)}`,
    'application/zip',
    zipBytes,
  );
  const preview = readHistoryImportPreview(previewPayload);
  printHistoryImportPreview(stdout, account, preview);

  if (!parsed.flags.has('yes')) {
    const answer = await readInputLine(
      `Commit this ${HISTORY_IMPORT_LABEL} history import? [y/N] `,
      context.stdin,
      context.stdout,
      'no confirmation was provided on stdin; pass --yes to commit the import without prompting',
    );
    const confirmation = answer.trim().toLowerCase();
    if (confirmation !== 'y' && confirmation !== 'yes') {
      stdout(`${HISTORY_IMPORT_COMMAND} history import cancelled\n`);
      return 0;
    }
  }

  const committedPayload = await context.client.request(
    'POST',
    `${collectionPath}/${encodeURIComponent(preview.id)}/commits`,
  );
  printHistoryImportCommitted(stdout, account, readHistoryImportCommitted(committedPayload));
  return 0;
}

async function runConnect(
  parsed: ParsedArgs,
  positionals: readonly string[],
  configPath: string,
  stdout: (text: string) => void,
  dependencies: CliDependencies,
): Promise<number> {
  const extensionId = parsed.values.get('extension') ?? positionals[0];
  if (extensionId === undefined || extensionId === '') {
    throw new CliUsageError('connect requires an extension id: luigi connect <extension>');
  }
  if (positionals.length > 1) {
    throw new CliUsageError(`unexpected argument for connect: ${positionals[1]}`);
  }
  if (positionals.length === 1 && parsed.values.get('extension') !== undefined) {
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
  parsed: ParsedArgs,
  positionals: readonly string[],
  configPath: string,
  stdout: (text: string) => void,
  dependencies: CliDependencies,
): Promise<number> {
  const explicitId =
    parsed.values.get('account') ??
    parsed.values.get('account-id') ??
    parsed.values.get('id');
  const explicitIdentity = parsed.values.get('identity');
  const explicitExtension = parsed.values.get('extension');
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
