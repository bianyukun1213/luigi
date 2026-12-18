#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG_PATH } from './config/configuration.ts';
import { ENCRYPTION_KEY_ENV } from './core/credential-cipher.ts';
import { errorMessage } from './core/errors.ts';
import type { Logger } from './core/logger.ts';
import type { ConfiguredServiceOptions } from './service/service.ts';
import { startConfiguredService } from './service/service.ts';
import type { ConfiguredService } from './service/service.ts';

/**
 * The `luigi` command.
 *
 * Ticket 03 owns `serve`: read one hand-written configuration file, validate
 * the one key, and run the single process until it is stopped. Account
 * commands are added on top of this same entry point by ticket 04.
 */

export interface CliDependencies {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  /** Abort when a caller (or a test) wants the serving command to stop. */
  readonly signal?: AbortSignal;
  /** Injectable service seams, used by tests to register fixture extensions. */
  readonly serviceOptions?: Omit<ConfiguredServiceOptions, 'configPath' | 'env'>;
}

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

const HELP = [
  'usage: luigi <command> [options]',
  '',
  'commands:',
  '  serve [--config <path>]   start the service in this process',
  '',
  `  --config defaults to ./${DEFAULT_CONFIG_PATH}`,
  `The single required environment variable is ${ENCRYPTION_KEY_ENV}.`,
  '',
].join('\n');

interface ServeArgs {
  readonly configPath: string;
  readonly help: boolean;
}

function parseServeArgs(args: readonly string[]): ServeArgs {
  let configPath = DEFAULT_CONFIG_PATH;
  let help = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--config') {
      const value = args[index + 1];
      if (value === undefined || value === '') {
        throw new CliUsageError('--config requires a configuration file path');
      }
      configPath = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--config=')) {
      const value = arg.slice('--config='.length);
      if (value === '') {
        throw new CliUsageError('--config requires a configuration file path');
      }
      configPath = value;
      continue;
    }
    throw new CliUsageError(`unknown option for serve: ${arg}`);
  }

  return { configPath, help };
}

/**
 * Run one command and return the process exit code. `serve` resolves after a
 * SIGINT/SIGTERM (or the injected signal) and a clean shutdown; startup
 * failures return 1 with a message naming what to fix.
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
    const [command, ...args] = argv;
    if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
      stdout(HELP);
      return 0;
    }
    if (command !== 'serve') {
      throw new CliUsageError(`unknown command: ${command}\n\n${HELP}`);
    }

    const parsed = parseServeArgs(args);
    if (parsed.help) {
      stdout(HELP);
      return 0;
    }

    return await runServe(resolve(cwd, parsed.configPath), env, stdout, stderr, dependencies);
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
  const logger = consoleLogger(stderr);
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
  try {
    const injected = dependencies.serviceOptions ?? {};
    service = await startConfiguredService({
      ...injected,
      configPath,
      env,
      logger: injected.logger ?? logger,
    });
    stdout(`luigi listening on ${service.localUrl}\n`);

    await waitForAbort(stopping.signal);
    await service.stop();
    return 0;
  } finally {
    external?.removeEventListener('abort', onExternalAbort);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await service?.stop();
  }
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

function consoleLogger(stderr: (text: string) => void): Logger {
  const write = (level: string, message: string, data?: unknown): void => {
    const suffix = data === undefined ? '' : ` ${safeJson(data)}`;
    stderr(`[${level}] ${message}${suffix}\n`);
  };
  return {
    debug: () => {},
    info: (message, data) => write('info', message, data),
    warn: (message, data) => write('warn', message, data),
    error: (message, data) => write('error', message, data),
  };
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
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
