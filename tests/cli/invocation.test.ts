import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveCliInvocation, type CliDependencies } from '../../src/cli.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { REQUIRED_EXTENSIONS } from '../support/fixtures/command-message-fixtures.ts';
import { serviceEnvironment } from '../support/harness/harness.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

/**
 * The invocation resolver owns CLI startup: which command tree the readable
 * configuration yields, and how a concrete invocation is classified before
 * Commander parses command options. The four outcomes are
 * configuration-error, help, unknown-command and runnable.
 */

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

function registryWithoutTelegram(): ExtensionRegistry {
  const registry = new ExtensionRegistry();
  registry.register(fakeExtension({ id: 'fake' }));
  return registry;
}

test('a readable configuration resolves core, extension, help and unknown top-level invocations', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-invocation-readable-'));
  t.after(() => removeScratchDirectory(directory));
  const configPath = writeConfig(directory);
  const dependencies: CliDependencies = {
    cwd: directory,
    env: serviceEnvironment(),
  };

  for (const argv of [
    ['serve'],
    ['serve', '--help'],
    ['telegram', 'import', 'bundle.zip', '--yes'],
    ['telegram', 'import', '--help'],
    ['telegram', 'help', 'import'],
    ['help', 'telegram'],
    ['help'],
    ['serve', '--bogus'],
  ]) {
    const resolution = resolveCliInvocation(argv, dependencies);
    assert.equal(resolution.kind, 'runnable', argv.join(' '));
    if (resolution.kind === 'runnable') assert.deepEqual(resolution.argv, argv, argv.join(' '));
  }

  for (const argv of [[], ['--help'], ['-h'], ['--config', configPath]]) {
    const resolution = resolveCliInvocation(argv, dependencies);
    assert.equal(resolution.kind, 'help', argv.join(' '));
  }

  const bogus = resolveCliInvocation(['bogus'], dependencies);
  assert.equal(bogus.kind, 'unknown-command');
  if (bogus.kind === 'unknown-command') assert.equal(bogus.name, 'bogus');

  const bogusHelp = resolveCliInvocation(['bogus', '--help'], dependencies);
  assert.equal(bogusHelp.kind, 'help');
});

test('the top-level version flags resolve before configuration and stay Commander-owned below a command', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-invocation-version-'));
  t.after(() => removeScratchDirectory(directory));
  const dependencies: CliDependencies = { cwd: directory, env: {} };

  for (const argv of [
    ['--version'],
    ['-V'],
    ['--config', 'missing.json', '--version'],
    ['--version', 'serve'],
  ]) {
    assert.equal(resolveCliInvocation(argv, dependencies).kind, 'version', argv.join(' '));
  }

  for (const argv of [['serve', '--version'], ['serve', '-V'], ['link', '--version']]) {
    const resolution = resolveCliInvocation(argv, dependencies);
    assert.equal(resolution.kind, 'runnable', argv.join(' '));
  }

  assert.equal(
    resolveCliInvocation(['--help', '--version'], dependencies).kind,
    'help',
    'help keeps precedence when both root information flags are present',
  );
});

test('a disabled or unregistered extension command is unknown under a readable configuration', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-invocation-disabled-'));
  t.after(() => removeScratchDirectory(directory));
  writeConfig(directory);

  for (const argv of [['telegram'], ['telegram', 'import', 'bundle.zip']]) {
    const resolution = resolveCliInvocation(argv, {
      cwd: directory,
      env: serviceEnvironment(),
      registry: registryWithoutTelegram(),
    });
    assert.equal(resolution.kind, 'unknown-command', argv.join(' '));
    if (resolution.kind === 'unknown-command') assert.equal(resolution.name, 'telegram');
  }

  const help = resolveCliInvocation(['--help'], {
    cwd: directory,
    env: serviceEnvironment(),
    registry: registryWithoutTelegram(),
  });
  assert.equal(help.kind, 'help');
  if (help.kind === 'help') {
    const names = help.program.commands.map((command) => command.name());
    assert.equal(names.includes('telegram'), false);
  }
});

test('a failed configuration reports the configuration error for a hidden built-in extension command and keeps typos unknown', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-invocation-config-error-'));
  t.after(() => removeScratchDirectory(directory));
  const invalidPath = join(directory, 'invalid.json');
  writeFileSync(invalidPath, '{not json', 'utf8');
  const dependencies: CliDependencies = { cwd: directory, env: serviceEnvironment() };

  const hidden = resolveCliInvocation(
    ['telegram', 'import', 'bundle.zip', '--yes', '--config', invalidPath],
    dependencies,
  );
  assert.equal(hidden.kind, 'configuration-error');
  if (hidden.kind === 'configuration-error') {
    assert.match(String(hidden.error), /contains invalid JSON/);
  }

  for (const name of ['bogus', 'mastodon-work']) {
    const resolution = resolveCliInvocation([name, '--config', invalidPath], dependencies);
    assert.equal(resolution.kind, 'unknown-command', name);
    if (resolution.kind === 'unknown-command') assert.equal(resolution.name, name);
  }

  const core = resolveCliInvocation(['link', '--config', invalidPath], dependencies);
  assert.equal(core.kind, 'runnable');
  const typoWithHelp = resolveCliInvocation(['bogus', '--help', '--config', invalidPath], dependencies);
  assert.equal(typoWithHelp.kind, 'help');

  for (const argv of [
    ['telegram', '--config'],
    ['telegram', '-c'],
    ['bogus', '--config'],
    ['bogus', '--help', '--config'],
  ]) {
    const malformed = resolveCliInvocation(argv, dependencies);
    assert.equal(malformed.kind, 'runnable', argv.join(' '));
  }
});

test('hidden extension help degrades to core root help while core command help remains runnable', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-invocation-help-'));
  t.after(() => removeScratchDirectory(directory));
  const invalidPath = join(directory, 'invalid.json');
  writeFileSync(invalidPath, '{not json', 'utf8');
  const dependencies: CliDependencies = { cwd: directory, env: serviceEnvironment() };

  for (const argv of [
    ['telegram', '--help'],
    ['telegram', 'help'],
    ['telegram', 'help', 'import'],
    ['telegram', 'import', '--help'],
    ['help', 'telegram'],
    ['help', 'telegram', 'import'],
    ['--help'],
  ]) {
    const resolution = resolveCliInvocation([...argv, '--config', invalidPath], dependencies);
    assert.equal(resolution.kind, 'help', argv.join(' '));
  }

  for (const argv of [
    ['serve', '--help'],
    ['mappings', 'list', '--help'],
    ['mappings', 'help'],
    ['help', 'serve'],
    ['help', 'bogus'],
    ['help'],
  ]) {
    const resolution = resolveCliInvocation([...argv, '--config', invalidPath], dependencies);
    assert.equal(resolution.kind, 'runnable', argv.join(' '));
  }
});

test('malformed or unknown global options are handed to Commander for a usage error', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-invocation-global-options-'));
  t.after(() => removeScratchDirectory(directory));
  writeConfig(directory);
  const dependencies: CliDependencies = { cwd: directory, env: serviceEnvironment() };

  for (const argv of [
    ['--config'],
    ['--help', '--config'],
    ['--bogus'],
    ['--config', '--help'],
    ['--'],
  ]) {
    const resolution = resolveCliInvocation(argv, dependencies);
    assert.equal(resolution.kind, 'runnable', argv.join(' '));
  }
});
