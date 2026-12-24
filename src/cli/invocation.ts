import type { Command } from 'commander';
import { resolve } from 'node:path';

import { DEFAULT_CONFIG_PATH, loadConfiguration } from '../config/configuration.ts';
import type { AnyExtension, ExtensionRegistry } from '../extension/registry.ts';
import { builtInExtensionCliDeclarations, createExtensionRegistry } from '../extensions/index.ts';

/**
 * The extensions the CLI discovered for one invocation, or the configuration
 * error that prevented discovery.
 */
export interface LoadedCliExtensions {
  readonly extensions: readonly AnyExtension[];
  readonly configError?: unknown;
}

/**
 * The startup-level classification of one CLI invocation.
 *
 * `configuration-error` carries the original error from reading the enabled
 * extension set. `help` carries the composed program whose root help is the
 * available help. `unknown-command` names a top-level token that matches no
 * command. `version` asks only for the running build's version. `runnable`
 * hands the composed program to Commander for option and subcommand parsing,
 * dispatch and command-level help.
 */
export type CliInvocationResolution =
  | { readonly kind: 'configuration-error'; readonly error: unknown }
  | { readonly kind: 'help'; readonly program: Command }
  | { readonly kind: 'unknown-command'; readonly name: string }
  | { readonly kind: 'version' }
  | { readonly kind: 'runnable'; readonly program: Command; readonly argv: readonly string[] };

export interface ResolveInvocationOptions {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly registry?: ExtensionRegistry;
  readonly composeProgram: (loaded: LoadedCliExtensions) => Command;
}

interface ArgvScan {
  readonly configPath: string;
  readonly positionals: readonly string[];
  readonly helpFlag: boolean;
  /** A top-level `-V`/`--version` before any command word. */
  readonly versionFlag: boolean;
  /** A malformed global option or an unknown root option; Commander owns its usage error. */
  readonly globalOptionError: boolean;
  readonly sawTerminator: boolean;
}

/**
 * Read the whole argv once for the startup decision. The first positional is
 * the top-level command. Global options may also follow the command, so the
 * configuration path, a missing global option value and an explicit help flag
 * are recognised everywhere before `--`. Unknown options after the command
 * belong to that command and stay Commander's.
 */
function scanArgv(argv: readonly string[], cwd: string): ArgvScan {
  const positionals: string[] = [];
  let configured: string | undefined;
  let helpFlag = false;
  let versionFlag = false;
  let globalOptionError = false;
  let sawTerminator = false;
  let terminated = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (terminated) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      terminated = true;
      sawTerminator = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      helpFlag = true;
      continue;
    }
    if ((arg === '--version' || arg === '-V') && positionals.length === 0) {
      versionFlag = true;
      continue;
    }
    if (arg === '--config' || arg === '-c') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('-')) {
        globalOptionError = true;
        continue;
      }
      configured = value;
      index += 1;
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
      continue;
    }
    if (arg.startsWith('-')) {
      if (positionals.length === 0) globalOptionError = true;
      continue;
    }
    positionals.push(arg);
  }

  return {
    configPath: resolve(cwd, configured ?? DEFAULT_CONFIG_PATH),
    positionals,
    helpFlag,
    versionFlag,
    globalOptionError,
    sawTerminator,
  };
}

function extensionList(registry: ExtensionRegistry): readonly AnyExtension[] {
  const extensions: AnyExtension[] = [];
  for (const id of registry.ids()) {
    const extension = registry.get(id);
    if (extension !== undefined) extensions.push(extension);
  }
  return extensions;
}

function loadCliExtensions(
  configPath: string,
  env: Readonly<Record<string, string | undefined>>,
  registry: ExtensionRegistry | undefined,
): LoadedCliExtensions {
  if (registry !== undefined) return { extensions: extensionList(registry) };
  try {
    const config = loadConfiguration(configPath, env);
    return { extensions: extensionList(createExtensionRegistry(config.extensions)) };
  } catch (error) {
    return { extensions: [], configError: error };
  }
}

function topLevelCommandNames(program: Command): ReadonlySet<string> {
  const names = new Set<string>(['help']);
  for (const command of program.commands) {
    names.add(command.name());
    for (const alias of command.aliases()) names.add(alias);
  }
  return names;
}

/**
 * Classify one invocation from a single argv scan, the extension discovery
 * result and the composed command tree.
 */
export function resolveInvocation(options: ResolveInvocationOptions): CliInvocationResolution {
  const scan = scanArgv(options.argv, options.cwd);
  // Version needs only the manifest read in package-version.ts. It resolves
  // before configuration and extension discovery, just as it exits without
  // requiring a deployment to be configured. Help keeps precedence when both
  // root information flags are present.
  if (!scan.globalOptionError && !scan.helpFlag && scan.versionFlag) return { kind: 'version' };
  const loaded = loadCliExtensions(scan.configPath, options.env, options.registry);
  const program = options.composeProgram(loaded);
  const runnable = (): CliInvocationResolution => ({
    kind: 'runnable',
    program,
    argv: options.argv,
  });

  if (scan.globalOptionError || (scan.sawTerminator && scan.positionals.length === 0)) return runnable();

  const staticCli = new Map(
    builtInExtensionCliDeclarations().map(
      (declaration) => [declaration.extensionId, declaration.cli] as const,
    ),
  );
  const programNames = topLevelCommandNames(program);
  const first = scan.positionals[0];
  const second = scan.positionals[1];

  if (first === undefined) return { kind: 'help', program };

  if (first === 'help') {
    if (
      loaded.configError !== undefined &&
      second !== undefined &&
      !programNames.has(second) &&
      staticCli.has(second)
    ) {
      return { kind: 'help', program };
    }
    return runnable();
  }

  if (programNames.has(first)) return runnable();

  if (loaded.configError !== undefined && staticCli.has(first)) {
    const cli = staticCli.get(first);
    const extensionHelpForm =
      second === 'help' && cli !== undefined && cli.commands.length > 0;
    if (scan.helpFlag || extensionHelpForm) return { kind: 'help', program };
    return { kind: 'configuration-error', error: loaded.configError };
  }

  if (scan.helpFlag) return { kind: 'help', program };
  return { kind: 'unknown-command', name: first };
}
