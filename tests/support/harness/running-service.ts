import { createServer } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';

import { runCli } from '../../../src/cli.ts';
import { ADMIN_TOKEN_ENV, parseConfiguration } from '../../../src/config/configuration.ts';
import { adminRootPath, publicBasePath } from '../../../src/core/opaque-id.ts';
import { listenOnFetchableEphemeralPort } from '../../../src/http/fetch-port.ts';
import type { AnyExtension } from '../../../src/extension/registry.ts';
import { ExtensionRegistry } from '../../../src/extension/registry.ts';
import { createExtensionRegistry } from '../../../src/extensions/index.ts';
import { REQUIRED_EXTENSIONS } from '../fixtures/command-message-fixtures.ts';
import { ADMIN_COOKIE_NAME } from '../../../src/http/admin.ts';
import type { WaitUntil } from '../../../src/scheduling/scheduled-loop.ts';
import type { ServiceOptions } from '../../../src/service/service.ts';
import { startService, type ConfiguredService } from '../../../src/service/service.ts';
import type { FakeExtension, FakeItem } from '../doubles/fake-extension.ts';
import { fakeExtension } from '../doubles/fake-extension.ts';
import { TEST_ADMIN_TOKEN, serviceEnvironment, testCredentialCipher } from './harness.ts';
import { CollectingLogger, FakeClock, ScriptedTransport, settle } from '../doubles/test-doubles.ts';
import { removeScratchDirectory } from './scratch-directory.ts';

/**
 * The whole running service, once.
 *
 * A test gets a real process over a temp SQLite data directory on a loopback
 * port the OS chooses: the shipped HTTP server and admin surface, the real CLI
 * client talking to it, and the same fake clock, logger, transport and
 * extensions other fixtures use. The fixture owns the temp directory and every
 * process started in it, so cleanup always stops them all before removing the
 * directory. Calling `start()` again is a restart over the same data directory.
 */

/** The admin token the shared fixture uses unless a test names another. */
export const ADMIN_TOKEN = TEST_ADMIN_TOKEN;

const DEFAULT_PUBLIC_URL = 'https://public.example';
const DEFAULT_NOW = '2026-01-01T00:00:00.000Z';

/** Admin bearer headers; the extra fields are merged after authorization. */
export function authHeaders(
  extra: Record<string, string> = {},
  token: string = ADMIN_TOKEN,
): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...extra };
}

export interface RunningServiceOverrides
  extends Omit<
    ServiceOptions,
    'config' | 'credentialCipher' | 'registry' | 'clock' | 'logger' | 'transport'
  > {
  readonly clock?: FakeClock;
  readonly logger?: CollectingLogger;
  readonly transport?: ScriptedTransport;
}

export interface AvatarStorageFixture {
  readonly endpoint: string;
  readonly publicBaseUrl: string;
  /** Defaults to `bucket-name`, the bucket the shared fixtures upload into. */
  readonly bucket?: string;
  readonly forcePathStyle?: boolean;
  /** Credentials the configuration parser reads for this storage. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** What one process's boot varies; also the defaults a test may set once. */
export interface RunningStartOptions {
  /** Items the default fake extension serves; also handed to `extensions`. */
  readonly items?: readonly FakeItem[];
  /** A specific fake extension to register in place of the default one. */
  readonly extension?: FakeExtension;
  /** Public origin for this process, which also fixes the admin base path. */
  readonly publicUrl?: string;
  /** Admin bearer token for this process's API and CLI client config. */
  readonly adminToken?: string;
  /** More top-level configuration fields (merged over the fixture's own). */
  readonly config?: Readonly<Record<string, unknown>>;
  /** Environment for configuration parsing, e.g. credentials for avatar storage. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Configure avatar storage and the credentials it reads from `env`. */
  readonly avatarStorage?: AvatarStorageFixture;
  /** Keep background loops waiting until abort unless `service.waitUntil` overrides. */
  readonly dormant?: boolean;
  /** Per-process service overrides: clock, logger, transport, fetch, loops, guards. */
  readonly service?: RunningServiceOverrides;
  /**
   * Build the registry from the parsed configuration's extensions through the
   * shipped `createExtensionRegistry` instead of registering the fixture
   * extensions. Used by the startup enabled-set scenarios; the returned
   * fixture extension handles stay available for compatibility.
   */
  readonly configuredRegistry?: boolean;
}

/** Context for the named extensions a test registers before each process starts. */
export interface RunningExtensionContext {
  readonly items: readonly FakeItem[];
  readonly extension: FakeExtension | undefined;
}

export interface RunningServiceOptions<E extends object = Record<string, FakeExtension>>
  extends RunningStartOptions {
  /** Prefix for the test's temp directory. */
  readonly prefix: string;
  /** Start instant for each process's fresh FakeClock unless `service.clock` overrides. */
  readonly now?: Date | string;
  /** Named extensions registered for every process; their handles land on `Started`. */
  readonly extensions?: (context: RunningExtensionContext) => E;
  /** Await the services' first background passes before `start()` resolves. */
  readonly settle?: boolean;
}

export interface RunningProcess {
  readonly service: ConfiguredService;
  readonly transport: ScriptedTransport;
  readonly logger: CollectingLogger;
  readonly clock: FakeClock;
  /** The loopback origin the listener actually bound. */
  readonly base: string;
  readonly publicUrl: string;
  /** The configured admin root, including a public subdirectory prefix. */
  readonly adminRoot: string;
  /** The browser cookie that authenticates this process's admin routes. */
  readonly cookie: string;
  /** The client config a real CLI invocation points at this process's port. */
  readonly configPath: string;
  readonly directory: string;
  readonly dataDirectory: string;
}

export type Started<E extends object = Record<string, FakeExtension>> = RunningProcess & E;

export interface RunningService<E extends object = Record<string, FakeExtension>> {
  readonly directory: string;
  readonly dataDirectory: string;
  /** Start another process over the same SQLite data directory. */
  start(options?: RunningStartOptions): Promise<Started<E>>;
}

export function runningService<E extends object = Record<string, FakeExtension>>(
  t: TestContext,
  options: RunningServiceOptions<E>,
): RunningService<E> {
  const directory = mkdtempSync(join(tmpdir(), options.prefix));
  const dataDirectory = join(directory, 'data');
  const services: ConfiguredService[] = [];
  let started = 0;

  t.after(async () => {
    for (const service of services) await service.stop();
    await removeScratchDirectory(directory);
  });

  const defaultExtensions = (context: RunningExtensionContext): Record<string, FakeExtension> => ({
    fake: context.extension ?? fakeExtension({ id: 'fake', items: context.items }),
  });

  return {
    directory,
    dataDirectory,
    async start(override: RunningStartOptions = {}): Promise<Started<E>> {
      const publicUrl = override.publicUrl ?? options.publicUrl ?? DEFAULT_PUBLIC_URL;
      const adminToken = override.adminToken ?? options.adminToken ?? ADMIN_TOKEN;
      const items = override.items ?? options.items ?? [];
      const extension = override.extension ?? options.extension;
      const avatarStorage = override.avatarStorage ?? options.avatarStorage;
      const serviceOverrides: RunningServiceOverrides = {
        ...options.service,
        ...override.service,
      };
      const clock = serviceOverrides.clock ?? new FakeClock(options.now ?? DEFAULT_NOW);
      const logger = serviceOverrides.logger ?? new CollectingLogger();
      const transport = serviceOverrides.transport ?? new ScriptedTransport();
      const dormant = override.dormant ?? options.dormant ?? false;
      const waitUntil = serviceOverrides.waitUntil ?? (dormant ? dormantWait() : undefined);

      const extensions = options.extensions
        ? options.extensions({ items, extension })
        : defaultExtensions({ items, extension });

      const env = {
        [ADMIN_TOKEN_ENV]: adminToken,
        ...(avatarStorage?.env ?? {}),
        ...options.env,
        ...override.env,
      };
      const raw: Record<string, unknown> = {
        ownSites: ['own.example'],
        dataDir: dataDirectory,
        listen: '127.0.0.1:0',
        publicUrl,
        extensions: REQUIRED_EXTENSIONS,
        ...(avatarStorage === undefined
          ? {}
          : {
              avatarStorage: {
                endpoint: avatarStorage.endpoint,
                bucket: avatarStorage.bucket ?? 'bucket-name',
                ...(avatarStorage.forcePathStyle === undefined
                  ? {}
                  : { forcePathStyle: avatarStorage.forcePathStyle }),
                publicBaseUrl: avatarStorage.publicBaseUrl,
              },
            }),
        ...options.config,
        ...override.config,
      };
      const config = parseConfiguration(JSON.stringify(raw), { env });
      const registry =
        override.configuredRegistry === true
          ? createExtensionRegistry(config.extensions)
          : (() => {
              const fixtureRegistry = new ExtensionRegistry();
              for (const value of Object.values(extensions)) {
                fixtureRegistry.register(value as AnyExtension);
              }
              return fixtureRegistry;
            })();

      const service = await startService({
        ...serviceOverrides,
        config,
        credentialCipher: testCredentialCipher(),
        registry,
        clock,
        logger,
        transport,
        ...(waitUntil === undefined ? {} : { waitUntil }),
      });
      services.push(service);

      started += 1;
      const configPath = join(directory, `client-${started}.json`);
      // The same configuration shape a real installation uses, pointed at the
      // ephemeral port the service actually bound.
      writeFileSync(
        configPath,
        JSON.stringify({
          ownSites: ['own.example'],
          dataDir: dataDirectory,
          listen: `127.0.0.1:${service.address.port}`,
          publicUrl,
          extensions: raw['extensions'],
        }),
        'utf8',
      );
      if (options.settle === true) await settle();

      const base = `http://127.0.0.1:${service.address.port}`;
      return {
        ...extensions,
        service,
        transport,
        logger,
        clock,
        base,
        publicUrl,
        adminRoot: adminRootPath(publicBasePath(publicUrl)),
        cookie: `${ADMIN_COOKIE_NAME}=${encodeURIComponent(adminToken)}`,
        configPath,
        directory,
        dataDirectory,
      } as Started<E>;
    },
  };
}

function dormantWait(): WaitUntil {
  return (_at, signal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
}

export interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliInvocation {
  readonly cwd: string;
  readonly stdin?: string;
  /** Extra environment merged over the service test environment. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Invoke the real CLI with the test encryption key and capture its streams. */
export async function runCliResult(
  argv: readonly string[],
  target: string | CliInvocation,
): Promise<CliResult> {
  const { cwd, stdin, env } = typeof target === 'string' ? { cwd: target } : target;
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    cwd,
    env: { ...serviceEnvironment(ADMIN_TOKEN), ...env },
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    stdin,
  });
  return { code, stdout, stderr };
}

/** Write a copy of a client config with fields changed, beside the original. */
export function rewriteClientConfig(
  configPath: string,
  name: string,
  overrides: Readonly<Record<string, unknown>>,
): string {
  const base = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  const target = join(dirname(configPath), name);
  writeFileSync(target, JSON.stringify({ ...base, ...overrides }), 'utf8');
  return target;
}

/** A loopback port that was just free and Fetch can address, for a client config pointing at nothing. */
export async function closedLoopbackPort(): Promise<number> {
  const probe = createServer();
  const bound = await listenOnFetchableEphemeralPort(probe);
  await bound.close();
  return bound.port;
}
