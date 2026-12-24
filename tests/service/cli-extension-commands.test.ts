import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCli, type CliDependencies } from '../../src/cli.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import type { ExtensionCli } from '../../src/extension/interface.ts';
import { REQUIRED_EXTENSIONS } from '../support/fixtures/command-message-fixtures.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import type { FakeExtension } from '../support/doubles/fake-extension.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import { serviceEnvironment } from '../support/harness/harness.ts';

/**
 * Ticket 88: extension-contributed CLI commands.
 *
 * The CLI lists and dispatches extension commands from the registry built from
 * configuration, adapts library-neutral descriptors to Commander, and hands
 * each handler only the narrow admin API client host.
 */

interface CapturedCli {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function capture(
  argv: readonly string[],
  dependencies: CliDependencies = {},
): Promise<CapturedCli> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    ...dependencies,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

function writeConfig(directory: string, name = 'luigi.config.json'): string {
  const path = join(directory, name);
  writeFileSync(
    path,
    JSON.stringify({
      ownSites: ['example.test'],
      publicUrl: 'https://public.example',
      dataDir: join(directory, 'data'),
      listen: '127.0.0.1:1',
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );
  return path;
}

function extensionWithCli(id: string, cli: ExtensionCli): FakeExtension {
  return { ...fakeExtension({ id }), cli };
}

function registryOf(...extensions: readonly FakeExtension[]): ExtensionRegistry {
  const registry = new ExtensionRegistry();
  for (const extension of extensions) registry.register(extension);
  return registry;
}

test('root help lists extension commands from the readable configuration and their generated subcommand help', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-extension-help-'));
  t.after(() => removeScratchDirectory(directory));
  writeConfig(directory);

  const help = await capture(['--help'], { cwd: directory, env: serviceEnvironment() });
  assert.equal(help.code, 0, help.stderr);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /^Commands:$/m);
  assert.match(help.stdout, /^\s+blocklist\s+manage the account blocklist$/m);
  assert.match(help.stdout, /^\s+telegram\s+manage the Telegram extension$/m);
  assert.equal(help.stdout.includes('extension commands could not be listed'), false);

  const groupHelp = await capture(['telegram', '--help'], {
    cwd: directory,
    env: serviceEnvironment(),
  });
  assert.equal(groupHelp.code, 0, groupHelp.stderr);
  assert.equal(groupHelp.stderr, '');
  assert.match(groupHelp.stdout, /^Usage: luigi telegram \[options\] \[command\]$/m);
  assert.ok(
    groupHelp.stdout.replace(/\s+/g, ' ').includes(
      'import [options] <bundle.zip> preview and commit a Telegram history bundle ZIP into a connected account',
    ),
    groupHelp.stdout,
  );

  const importHelp = await capture(['telegram', 'import', '--help'], {
    cwd: directory,
    env: serviceEnvironment(),
  });
  assert.equal(importHelp.code, 0, importHelp.stderr);
  assert.equal(importHelp.stderr, '');
  assert.match(importHelp.stdout, /^Usage: luigi telegram import \[options\] <bundle\.zip>$/m);
  assert.match(importHelp.stdout, /^\s+--account <id>\s+/m);
  assert.match(importHelp.stdout, /^\s+--yes\s+/m);
});

test('an explicit help request with an unreadable or invalid configuration lists only core commands with a note and exits 0', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-extension-help-fallback-'));
  t.after(() => removeScratchDirectory(directory));
  const invalidPath = join(directory, 'invalid.json');
  writeFileSync(invalidPath, '{not json', 'utf8');

  for (const argv of [
    ['--help'],
    ['-h'],
    ['help'],
    [],
    ['--config', 'missing.json', '--help'],
    ['--config', invalidPath, '--help'],
    ['--config', 'missing.json', 'telegram', '--help'],
    ['telegram', 'import', '--help', '--config', invalidPath],
    ['telegram', 'help'],
    ['telegram', 'help', 'import'],
    ['help', 'telegram'],
    ['help', 'telegram', 'import'],
  ]) {
    const result = await capture(argv, { cwd: directory, env: serviceEnvironment() });
    assert.equal(result.code, 0, argv.join(' '));
    assert.equal(result.stderr, '', argv.join(' '));
    assert.match(result.stdout, /^\s+blocklist\s+manage the account blocklist$/m, argv.join(' '));
    assert.match(result.stdout, /^\s+serve\s+start the service in this process$/m, argv.join(' '));
    assert.doesNotMatch(result.stdout, /^\s+telegram\b/m, argv.join(' '));
    assert.match(result.stdout, /extension commands could not be listed/i, argv.join(' '));
  }
});

test('core command help stays precise when configuration cannot be read', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-extension-core-help-'));
  t.after(() => removeScratchDirectory(directory));
  const invalidPath = join(directory, 'invalid.json');
  writeFileSync(invalidPath, '{not json', 'utf8');

  const result = await capture(['serve', '--help', '--config', invalidPath], {
    cwd: directory,
    env: serviceEnvironment(),
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^Usage: luigi serve \[options\]$/m);
  assert.equal(result.stdout.includes('extension commands could not be listed'), false);
});

test('a concrete extension command with an unreadable or invalid configuration surfaces the configuration error', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-extension-config-error-'));
  t.after(() => removeScratchDirectory(directory));
  const invalidPath = join(directory, 'invalid.json');
  writeFileSync(invalidPath, '{not json', 'utf8');

  const unreadable = await capture(
    ['telegram', 'import', 'bundle.zip', '--yes', '--config', 'missing.json'],
    { cwd: directory, env: serviceEnvironment() },
  );
  assert.equal(unreadable.code, 1);
  assert.equal(unreadable.stdout, '');
  assert.equal(
    unreadable.stderr.startsWith(
      `luigi: cannot read configuration file ${join(directory, 'missing.json')}: `,
    ),
    true,
    unreadable.stderr,
  );
  assert.equal(unreadable.stderr.includes('unknown command'), false);

  const invalid = await capture(
    ['telegram', 'import', 'bundle.zip', '--yes', '--config', invalidPath],
    { cwd: directory, env: serviceEnvironment() },
  );
  assert.equal(invalid.code, 1);
  assert.equal(invalid.stdout, '');
  assert.equal(
    invalid.stderr.startsWith(`luigi: configuration file (${invalidPath}) contains invalid JSON: `),
    true,
    invalid.stderr,
  );
  assert.equal(invalid.stderr.includes('unknown command'), false);
});

test('a registry without Telegram omits telegram from help and treats it as an unknown command', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-extension-help-registry-'));
  t.after(() => removeScratchDirectory(directory));
  const configPath = writeConfig(directory);

  const registry = registryOf(fakeExtension({ id: 'fake' }));
  const help = await capture(['--help', '--config', configPath], {
    cwd: directory,
    env: serviceEnvironment(),
    registry,
  });
  assert.equal(help.code, 0, help.stderr);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /^\s+blocklist\s+manage the account blocklist$/m);
  assert.doesNotMatch(help.stdout, /^\s+telegram\b/m);
  assert.equal(help.stdout.includes('extension commands could not be listed'), false);

  const unknown = await capture(
    ['telegram', 'import', 'bundle.zip', '--yes', '--config', configPath],
    { cwd: directory, env: serviceEnvironment(), registry },
  );
  assert.equal(unknown.code, 1);
  assert.equal(unknown.stdout, '');
  assert.equal(unknown.stderr, "error: unknown command 'telegram'\n");
});

test('duplicate core commands and sibling subcommands fail when extension commands are assembled', async () => {
  const coreDuplicate = await capture(['--help'], {
    registry: registryOf(
      extensionWithCli('serve', {
        summary: 'duplicate core command',
        commands: [{ name: 'again', summary: 'run it again', handler: () => {} }],
      }),
    ),
  });
  assert.equal(coreDuplicate.code, 1);
  assert.equal(coreDuplicate.stdout, '');
  assert.match(coreDuplicate.stderr, /duplicates a core command/i);

  const siblingDuplicate = await capture(['--help'], {
    registry: registryOf(
      extensionWithCli('fake', {
        summary: 'manage the fake extension',
        commands: [
          { name: 'twice', summary: 'the first one', handler: () => {} },
          { name: 'twice', summary: 'the second one', handler: () => {} },
        ],
      }),
    ),
  });
  assert.equal(siblingDuplicate.code, 1);
  assert.equal(siblingDuplicate.stdout, '');
  assert.match(siblingDuplicate.stderr, /duplicate .*subcommand/i);
});

test('an extension CLI handler receives parsed values and the narrow authenticated admin API host', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-extension-host-'));
  t.after(() => removeScratchDirectory(directory));
  const configPath = writeConfig(directory);

  const requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly authorization: string | null;
    readonly body: unknown;
  }> = [];
  const injectedFetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push({
      method: init?.method ?? 'GET',
      url: url.pathname + url.search,
      authorization: new Headers(init?.headers).get('authorization'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
    });
    return Response.json({ items: [] });
  };

  const seen: {
    args?: Record<string, unknown>;
    options?: Record<string, unknown>;
    hostKeys?: string[];
    cwd?: string;
    fetch?: typeof globalThis.fetch;
    signal?: AbortSignal;
    stdin?: unknown;
  } = {};
  const signal = new AbortController().signal;
  const registry = registryOf(
    extensionWithCli('fake', {
      summary: 'manage the fake extension',
      commands: [
        {
          name: 'probe',
          summary: 'send one admin API request with the parsed values',
          arguments: [{ name: 'source', description: 'the source name', required: true }],
          options: [
            { name: 'tag', value: 'value', description: 'tag to send' },
            { name: 'yes', description: 'confirm without prompting' },
          ],
          async handler(invocation) {
            seen.args = invocation.args;
            seen.options = invocation.options;
            seen.hostKeys = Object.keys(invocation.host).sort();
            seen.cwd = invocation.host.cwd;
            seen.fetch = invocation.host.fetch;
            seen.signal = invocation.host.signal;
            seen.stdin = invocation.host.stdin;
            await invocation.host.request.json('POST', '/api/extensions?check=1', {
              tag: invocation.options['tag'],
              yes: invocation.options['yes'],
            });
            invocation.host.stdout('probe output\n');
            invocation.host.stderr('probe warning\n');
          },
        },
      ],
    }),
  );

  const result = await capture(
    ['fake', 'probe', 'source-value', '--tag', 't1', '--yes', '--config', configPath],
    {
      cwd: directory,
      env: serviceEnvironment(),
      fetch: injectedFetch,
      registry,
      signal,
      stdin: 'input\n',
    },
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'probe output\n');
  assert.equal(result.stderr, 'probe warning\n');
  assert.deepEqual(seen.args, { source: 'source-value' });
  assert.deepEqual(seen.options, { tag: 't1', yes: true });
  assert.deepEqual(seen.hostKeys, [
    'cwd',
    'fetch',
    'request',
    'signal',
    'stderr',
    'stdin',
    'stdout',
  ]);
  assert.equal(seen.cwd, directory);
  assert.equal(seen.fetch, injectedFetch);
  assert.equal(seen.signal, signal);
  assert.equal(seen.stdin, 'input\n');
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.method, 'POST');
  assert.equal(requests[0]?.url, '/admin/api/extensions?check=1');
  assert.equal(requests[0]?.authorization, 'Bearer management-secret');
  assert.deepEqual(requests[0]?.body, { tag: 't1', yes: true });
});
