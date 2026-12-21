import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Configuration } from '../config/configuration.ts';
import { parseConfiguration } from '../config/configuration.ts';
import { runCli } from '../cli.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import { REQUIRED_EXTENSIONS } from '../extensions/command-message-fixtures.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import {
  adminEnvironment,
  serviceEnvironment,
  testCredentialCipher,
} from '../fixtures/harness.ts';
import { ScriptedTransport } from '../fixtures/test-doubles.ts';
import { startService } from './service.ts';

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
    rmSync(directory, { recursive: true, force: true });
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
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const port = await new Promise<number>((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const chosen = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolvePort(chosen));
    });
  });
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
  const help = await cli(['help'], { cwd: process.cwd() });
  assert.equal(help.code, 0);
  assert.match(help.stdout, /own-sites list/);

  const missing = await cli(['own-sites'], { cwd: process.cwd() });
  assert.equal(missing.code, 1);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /own-sites requires a subcommand: list/);
});
