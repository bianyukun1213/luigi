import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Configuration } from '../../src/config/configuration.ts';
import { parseConfiguration } from '../../src/config/configuration.ts';
import { runCli } from '../../src/cli.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { REQUIRED_EXTENSIONS } from '../support/fixtures/command-message-fixtures.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  adminEnvironment,
  serviceEnvironment,
  testCredentialCipher,
} from '../support/harness/harness.ts';
import { refusingLoopbackPort } from '../support/harness/refusing-loopback-port.ts';
import { ScriptedTransport } from '../support/doubles/test-doubles.ts';
import { startService } from '../../src/service/service.ts';

/**
 * Ticket 43: `luigi own-sites list` is a client of the running service. It
 * prints the configured normalized domains one per line in configuration
 * order and follows the existing CLI exit and error conventions.
 */

const ADMIN_TOKEN = 'management-secret';
const OWN_SITES = [
  'first.example',
  'https://Second.Example/path',
  'https://first.example/ignored',
];

function configuration(dataDirectory: string): Configuration {
  return parseConfiguration(
    JSON.stringify({
      ownSites: OWN_SITES,
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      extensions: REQUIRED_EXTENSIONS,
    }),
    { env: adminEnvironment(ADMIN_TOKEN) },
  );
}

async function startConfigured(
  t: TestContext,
): Promise<{ readonly clientConfigPath: string; readonly directory: string }> {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-own-sites-'));
  const dataDirectory = join(directory, 'data');
  const registry = new ExtensionRegistry();
  registry.register(fakeExtension({ id: 'fake', items: [] }));
  const service = await startService({
    config: configuration(dataDirectory),
    credentialCipher: testCredentialCipher(),
    registry,
    transport: new ScriptedTransport(),
    deliveryIntervalMs: 1_000,
  });
  t.after(async () => {
    await service.stop();
    await removeScratchDirectory(directory);
  });
  const clientConfigPath = join(directory, 'client.json');
  writeFileSync(
    clientConfigPath,
    JSON.stringify({
      ownSites: OWN_SITES,
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: `127.0.0.1:${service.address.port}`,
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );
  return { clientConfigPath, directory };
}

interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function cli(
  argv: readonly string[],
  options: {
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    cwd: options.cwd,
    env: options.env ?? serviceEnvironment(ADMIN_TOKEN),
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

test('luigi own-sites list prints normalized configured domains in order through the running service', async (t) => {
  const { clientConfigPath, directory } = await startConfigured(t);
  const result = await cli(['own-sites', 'list', '--config', clientConfigPath], {
    cwd: directory,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'first.example\nsecond.example\n');
  assert.equal(result.stderr, '');
});

test('luigi own-sites list exits non-zero with the existing service-unavailable convention', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-own-sites-offline-'));
  t.after(() => removeScratchDirectory(directory));
  const port = await refusingLoopbackPort(t);
  const configPath = join(directory, 'client.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: join(directory, 'data'),
      listen: `127.0.0.1:${port}`,
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );

  const result = await cli(['own-sites', 'list', '--config', configPath], {
    cwd: directory,
  });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /the service is not running at/);
  assert.match(result.stderr, /luigi serve --config/);
});

test('luigi own-sites list exits non-zero when the service rejects the management token', async (t) => {
  const { clientConfigPath, directory } = await startConfigured(t);
  const result = await cli(['own-sites', 'list', '--config', clientConfigPath], {
    cwd: directory,
    env: serviceEnvironment('not-the-management-token'),
  });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /rejected the request \(401/);
  assert.match(result.stderr, /LUIGI_ADMIN_TOKEN/);
});

test('the CLI help names own-sites list and an own-sites command requires its list subcommand', async () => {
  const rootHelp = await cli(['--help'], { cwd: process.cwd() });
  assert.equal(rootHelp.code, 0);
  assert.match(rootHelp.stdout, /^\s+own-sites\s+manage the configured own sites$/m);

  const help = await cli(['own-sites', '--help'], { cwd: process.cwd() });
  assert.equal(help.code, 0);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /^Usage: luigi own-sites \[options\] \[command\]$/m);
  assert.match(help.stdout, /^\s+list\s+/m);
  assert.match(help.stdout, /list the configured own sites/);

  const missing = await cli(['own-sites'], { cwd: process.cwd() });
  assert.equal(missing.code, 1);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /^Usage: luigi own-sites \[options\] \[command\]/);
});
