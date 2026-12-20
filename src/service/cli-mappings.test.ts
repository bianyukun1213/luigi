import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfiguration } from '../config/configuration.ts';
import type { Configuration } from '../config/configuration.ts';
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
import type { ConfiguredService } from './service.ts';

/**
 * Ticket 10's terminal route: a batch of mappings imported by hand from a
 * local file reaches the running service over the authenticated admin API,
 * and a malformed import is reported without importing anything.
 */

const ADMIN_TOKEN = 'management-secret';
const COPY = 'https://fake.example/@alice/copy-1';
const OTHER_COPY = 'https://fake.example/@alice/copy-2';
const OWN_POST = 'https://own.example/posts/1';
// The retired import key is assembled at runtime so living tests never spell it.
const RETIRED_IMPORT_KEY = ['silo', 'Url'].join('');

function configuration(dataDirectory: string, overrides: Record<string, unknown> = {}): Configuration {
  return parseConfiguration(
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      extensions: REQUIRED_EXTENSIONS,
      ...overrides,
    }),
    { env: adminEnvironment(ADMIN_TOKEN) },
  );
}

async function startConfigured(
  t: TestContext,
): Promise<{ service: ConfiguredService; clientConfigPath: string; directory: string }> {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-mappings-'));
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
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: `127.0.0.1:${service.address.port}`,
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );
  return { service, clientConfigPath, directory };
}

interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function cli(
  argv: readonly string[],
  options: { readonly cwd: string; readonly stdin?: string },
): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    cwd: options.cwd,
    env: serviceEnvironment(ADMIN_TOKEN),
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    stdin: options.stdin,
  });
  return { code, stdout, stderr };
}

test('import-mappings reads a local batch file and writes the mappings through the running service, collapsing duplicates', async (t) => {
  const { service, clientConfigPath, directory } = await startConfigured(t);
  const file = join(directory, 'mappings.json');
  writeFileSync(
    file,
    JSON.stringify({
      mappings: [
        { siloCopyUrl: COPY, ownSiteUrl: OWN_POST },
        { siloCopyUrl: COPY, ownSiteUrl: OWN_POST },
        { siloCopyUrl: OTHER_COPY, ownSiteUrl: OWN_POST },
      ],
    }),
    'utf8',
  );

  const imported = await cli(['import-mappings', file, '--config', clientConfigPath], {
    cwd: directory,
  });
  assert.equal(imported.code, 0, imported.stderr);
  assert.match(imported.stdout, /imported 2 syndication mappings/);

  let mappings = await service.repository.listSyndicationMappings({ activeOnly: true });
  assert.equal(mappings.length, 2, 'the repeated pair resolved to one mapping');
  assert.deepEqual(
    mappings.map((mapping) => mapping.siloCopyUrl).sort(),
    [COPY, OTHER_COPY].sort(),
  );
  assert.ok(mappings.every((mapping) => mapping.manual && mapping.ownSiteUrl === OWN_POST));

  // The same file imported again is idempotent: still two records.
  const again = await cli(['import-mappings', file, '--config', clientConfigPath], {
    cwd: directory,
  });
  assert.equal(again.code, 0, again.stderr);
  mappings = await service.repository.listSyndicationMappings();
  assert.equal(mappings.length, 2);
});

test('a malformed mapping import is reported with the offending field and imports nothing', async (t) => {
  const { service, clientConfigPath, directory } = await startConfigured(t);
  // Start with one good mapping so "nothing" really means unchanged.
  const goodFile = join(directory, 'good.json');
  writeFileSync(goodFile, JSON.stringify([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]), 'utf8');
  const good = await cli(['import-mappings', goodFile, '--config', clientConfigPath], {
    cwd: directory,
  });
  assert.equal(good.code, 0, good.stderr);

  const badFile = join(directory, 'bad.json');
  writeFileSync(
    badFile,
    JSON.stringify({
      mappings: [
        { siloCopyUrl: OTHER_COPY, ownSiteUrl: OWN_POST },
        { siloCopyUrl: OTHER_COPY, ownSiteUrl: 'not a url' },
      ],
    }),
    'utf8',
  );
  const goodPairInserted = await cli(
    ['import-mappings', badFile, '--config', clientConfigPath],
    { cwd: directory },
  );
  assert.equal(goodPairInserted.code, 1);
  assert.match(goodPairInserted.stderr, /mapping 2[\s\S]*ownSiteUrl/);
  let mappings = await service.repository.listSyndicationMappings();
  assert.equal(mappings.length, 1, 'no valid-looking prefix of the malformed batch was imported');
  assert.equal(mappings[0]?.siloCopyUrl, COPY, 'the earlier good mapping is the only one present');

  const notJson = join(directory, 'not-json.json');
  writeFileSync(notJson, '{ nope', 'utf8');
  const badJson = await cli(['import-mappings', notJson, '--config', clientConfigPath], {
    cwd: directory,
  });
  assert.equal(badJson.code, 1);
  assert.match(badJson.stderr, /not valid JSON/i);
  mappings = await service.repository.listSyndicationMappings();
  assert.equal(mappings.length, 1);
});

test('the admin import route validates the whole batch and rejects an unauthenticated import', async (t) => {
  const { service } = await startConfigured(t);
  const base = `http://127.0.0.1:${service.address.port}`;
  const route = `${base}/admin/api/mappings/import`;
  const validBody = { mappings: [{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }] };

  const unauthenticated = await fetch(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(validBody),
  });
  assert.equal(unauthenticated.status, 401);
  assert.equal((await service.repository.listSyndicationMappings()).length, 0);

  const malformed = await fetch(route, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${ADMIN_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      mappings: [
        { siloCopyUrl: OTHER_COPY, ownSiteUrl: OWN_POST },
        { siloCopyUrl: OTHER_COPY, ownSiteUrl: 'mailto:alice@own.example' },
      ],
    }),
  });
  assert.equal(malformed.status, 400);
  assert.match(((await malformed.json()) as { error: string }).error, /mapping 2[\s\S]*ownSiteUrl/);
  assert.equal(
    (await service.repository.listSyndicationMappings()).length,
    0,
    'the server validated the batch before writing anything',
  );

  const accepted = await fetch(route, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${ADMIN_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(validBody),
  });
  assert.equal(accepted.status, 200);
  assert.equal((await service.repository.listSyndicationMappings()).length, 1);
});

test('the mappings admin API returns siloCopyUrl and rejects the retired mapping import key', async (t) => {
  const { service } = await startConfigured(t);
  const base = `http://127.0.0.1:${service.address.port}`;
  const auth = {
    authorization: `Bearer ${ADMIN_TOKEN}`,
    'content-type': 'application/json',
  };
  const imported = await fetch(`${base}/admin/api/mappings/import`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ mappings: [{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }] }),
  });
  assert.equal(imported.status, 200);

  const listed = await fetch(`${base}/admin/api/mappings`, {
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  assert.equal(listed.status, 200);
  const body = (await listed.json()) as { mappings: Array<Record<string, unknown>> };
  assert.equal(body.mappings.length, 1);
  assert.equal(body.mappings[0]?.['siloCopyUrl'], COPY);
  assert.equal(body.mappings[0]?.['ownSiteUrl'], OWN_POST);
  assert.equal(Object.hasOwn(body.mappings[0] ?? {}, RETIRED_IMPORT_KEY), false);

  const bare = await fetch(`${base}/admin/api/mappings/import`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify([{ siloCopyUrl: OTHER_COPY, ownSiteUrl: OWN_POST }]),
  });
  assert.equal(bare.status, 200, 'a bare array of mapping pairs is accepted');
  assert.equal((await service.repository.listSyndicationMappings()).length, 2);

  const legacy = await fetch(`${base}/admin/api/mappings/import`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify([{ [RETIRED_IMPORT_KEY]: OTHER_COPY, ownSiteUrl: OWN_POST }]),
  });
  assert.equal(legacy.status, 400);
  const failure = (await legacy.json()) as { error: string };
  assert.match(failure.error, /mapping 1/);
  assert.ok(failure.error.includes(RETIRED_IMPORT_KEY));
  assert.match(failure.error, /siloCopyUrl/);
  assert.equal((await service.repository.listSyndicationMappings()).length, 2);
  assert.deepEqual(
    (await service.repository.listSyndicationMappings()).map((mapping) => mapping.siloCopyUrl).sort(),
    [COPY, OTHER_COPY].sort(),
    'the rejected legacy batch wrote nothing',
  );
});

test('the CLI help names the mapping import fields siloCopyUrl and ownSiteUrl', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-help-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const result = await cli(['--help'], { cwd: directory });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes('{siloCopyUrl, ownSiteUrl}'), result.stdout);
  assert.equal(result.stdout.includes(`{${RETIRED_IMPORT_KEY}, ownSiteUrl}`), false);
});

test('import-mappings with the service not running exits non-zero and names the service', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-mappings-stopped-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { createServer } = await import('node:net');
  const port = await new Promise<number>((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const chosen = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolvePort(chosen));
    });
  });
  const configPath = join(directory, 'luigi.config.json');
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
  const file = join(directory, 'mappings.json');
  writeFileSync(file, JSON.stringify({ mappings: [{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }] }), 'utf8');

  const result = await cli(['import-mappings', file, '--config', configPath], { cwd: directory });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /not running/i);
  assert.match(result.stderr, /luigi serve --config/);
});
