import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfiguration } from '../../src/config/configuration.ts';
import type { Configuration } from '../../src/config/configuration.ts';
import { runCli } from '../../src/cli.ts';
import { RETIRED_LINK_FIELD } from '../support/fixtures/retired-vocabulary.ts';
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
import type { ConfiguredService } from '../../src/service/service.ts';

/**
 * Ticket 10 and ticket 47: syndication mappings from the terminal. `mappings
 * import <file>` sends a locally pre-validated batch to the RESTful imports
 * subresource; `mappings list` prints the accepted exact summary and per-row
 * format from the collection resource. The old import-mappings alias and RPC
 * routes are gone.
 */

const ADMIN_TOKEN = 'management-secret';
const COPY = 'https://fake.example/@alice/copy-1';
const OTHER_COPY = 'https://fake.example/@alice/copy-2';
const OWN_POST = 'https://own.example/posts/1';
const OTHER_OWN_POST = 'https://own.example/posts/2';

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
    await removeScratchDirectory(directory);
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

/**
 * The discovery loop starts with an immediate pass. Let that pass record its
 * real run time before a test writes a fixed discovery timestamp, so the
 * startup pass cannot overwrite the fixed value while the test is reading it.
 */
async function waitForStartupDiscovery(service: ConfiguredService): Promise<void> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    if ((await service.repository.getDiscoveryState()).lastRunAt !== undefined) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for the startup discovery run');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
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
    readonly stdin?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly fetch?: typeof globalThis.fetch;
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
    stdin: options.stdin,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  return { code, stdout, stderr };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A fetch double for the CLI admin client: health plus one collection response. */
function listServiceStub(list: {
  readonly status?: number;
  readonly body: unknown;
}): { readonly fetchImpl: typeof globalThis.fetch; readonly requests: string[] } {
  const requests: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url).pathname;
    requests.push(`${init?.method ?? 'GET'} ${path}`);
    if (path.endsWith('/api/health')) {
      return list.status === 401
        ? jsonResponse(401, list.body)
        : jsonResponse(200, { status: 'ok' });
    }
    if (path.endsWith('/api/syndication-mappings')) {
      return jsonResponse(list.status ?? 200, list.body);
    }
    return jsonResponse(404, { statusCode: 404, error: 'Not Found', message: 'not found' });
  }) as typeof globalThis.fetch;
  return { fetchImpl, requests };
}

function writeClientConfig(directory: string): string {
  const clientConfigPath = join(directory, 'client.json');
  writeFileSync(
    clientConfigPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: join(directory, 'data'),
      listen: '127.0.0.1:65535',
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );
  return clientConfigPath;
}

test('mappings import reads a local batch file, writes mappings through the running service and collapses duplicates', async (t) => {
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

  const imported = await cli(['mappings', 'import', file, '--config', clientConfigPath], {
    cwd: directory,
  });
  assert.equal(imported.code, 0, imported.stderr);
  assert.equal(imported.stdout, 'imported 2 syndication mappings\n');
  assert.equal(imported.stderr, '');

  let mappings = await service.repository.listSyndicationMappings({ activeOnly: true });
  assert.equal(mappings.length, 2, 'the repeated pair resolved to one mapping');
  assert.deepEqual(
    mappings.map((mapping) => mapping.siloCopyUrl).sort(),
    [COPY, OTHER_COPY].sort(),
  );
  assert.ok(mappings.every((mapping) => mapping.manual && mapping.ownSiteUrl === OWN_POST));
  const firstIds = mappings.map((mapping) => mapping.id).sort();

  // The same file imported again is idempotent: still two records, same ids.
  const again = await cli(['mappings', 'import', file, '--config', clientConfigPath], {
    cwd: directory,
  });
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.stdout, 'imported 2 syndication mappings\n');
  mappings = await service.repository.listSyndicationMappings();
  assert.equal(mappings.length, 2);
  assert.deepEqual(mappings.map((mapping) => mapping.id).sort(), firstIds);
});

test('a malformed mapping import is reported with the offending field and imports nothing', async (t) => {
  const { service, clientConfigPath, directory } = await startConfigured(t);
  // Start with one good mapping so "nothing" really means unchanged.
  const goodFile = join(directory, 'good.json');
  writeFileSync(goodFile, JSON.stringify([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]), 'utf8');
  const good = await cli(['mappings', 'import', goodFile, '--config', clientConfigPath], {
    cwd: directory,
  });
  assert.equal(good.code, 0, good.stderr);
  assert.equal(good.stdout, 'imported 1 syndication mapping\n');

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
    ['mappings', 'import', badFile, '--config', clientConfigPath],
    { cwd: directory },
  );
  assert.equal(goodPairInserted.code, 1);
  assert.match(goodPairInserted.stderr, /mapping 2[\s\S]*ownSiteUrl/);
  let mappings = await service.repository.listSyndicationMappings();
  assert.equal(mappings.length, 1, 'no valid-looking prefix of the malformed batch was imported');
  assert.equal(mappings[0]?.siloCopyUrl, COPY, 'the earlier good mapping is the only one present');

  const notJson = join(directory, 'not-json.json');
  writeFileSync(notJson, '{ nope', 'utf8');
  const badJson = await cli(['mappings', 'import', notJson, '--config', clientConfigPath], {
    cwd: directory,
  });
  assert.equal(badJson.code, 1);
  assert.match(badJson.stderr, /not valid JSON/i);
  mappings = await service.repository.listSyndicationMappings();
  assert.equal(mappings.length, 1);
});

test('the syndication mapping import route validates the whole batch, accepts [] and rejects unauthenticated imports', async (t) => {
  const { service } = await startConfigured(t);
  const base = `http://127.0.0.1:${service.address.port}`;
  const route = `${base}/admin/api/syndication-mappings/imports`;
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
  const malformedBody = (await malformed.json()) as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(malformedBody.statusCode, 400);
  assert.equal(malformedBody.error, 'Bad Request');
  assert.match(malformedBody.message, /mapping 2[\s\S]*ownSiteUrl/);
  assert.equal(
    (await service.repository.listSyndicationMappings()).length,
    0,
    'the server validated the batch before writing anything',
  );

  const empty = await fetch(route, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${ADMIN_TOKEN}`,
      'content-type': 'application/json',
    },
    body: '[]',
  });
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { imported: 0, items: [] });
  assert.equal((await service.repository.listSyndicationMappings()).length, 0);

  const accepted = await fetch(route, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${ADMIN_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(validBody),
  });
  assert.equal(accepted.status, 200);
  const acceptedBody = (await accepted.json()) as {
    imported: number;
    items: Array<Record<string, unknown>>;
  };
  assert.deepEqual(Object.keys(acceptedBody).sort(), ['imported', 'items']);
  assert.equal(acceptedBody.imported, 1);
  assert.equal(acceptedBody.items.length, 1);
  assert.equal(acceptedBody.items[0]?.['siloCopyUrl'], COPY);
  assert.equal(acceptedBody.items[0]?.['ownSiteUrl'], OWN_POST);
  assert.equal(acceptedBody.items[0]?.['manual'], true);
  assert.equal(acceptedBody.items[0]?.['discovered'], false);
  assert.equal(acceptedBody.items[0]?.['active'], true);
  const stored = await service.repository.listSyndicationMappings();
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.id, acceptedBody.items[0]?.['id']);
  assert.equal(stored[0]?.manual, true);
});

test('the syndication mappings collection and import use the accepted shapes and remove the old RPC routes', async (t) => {
  const { service } = await startConfigured(t);
  const base = `http://127.0.0.1:${service.address.port}`;
  const auth = {
    authorization: `Bearer ${ADMIN_TOKEN}`,
    'content-type': 'application/json',
  };
  const imported = await fetch(`${base}/admin/api/syndication-mappings/imports`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ mappings: [{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }] }),
  });
  assert.equal(imported.status, 200);
  const importedBody = (await imported.json()) as {
    imported: number;
    items: Array<Record<string, unknown>>;
  };
  assert.equal(importedBody.imported, 1);
  assert.equal(importedBody.items[0]?.['active'], true);
  assert.equal(Object.hasOwn(importedBody, 'mappings'), false);

  const discoveryAt = new Date('2026-02-03T04:05:06.000Z');
  await waitForStartupDiscovery(service);
  await service.repository.recordDiscoveryRun(discoveryAt);
  const listed = await fetch(`${base}/admin/api/syndication-mappings`, {
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  assert.equal(listed.status, 200);
  const body = (await listed.json()) as {
    items: Array<Record<string, unknown>>;
    activeCount: number;
    lastDiscoveryAt: string | null;
  };
  assert.deepEqual(Object.keys(body).sort(), ['activeCount', 'items', 'lastDiscoveryAt']);
  assert.equal(Object.hasOwn(body, 'count'), false);
  assert.equal(Object.hasOwn(body, 'mappings'), false);
  assert.equal(body.activeCount, 1);
  assert.equal(body.lastDiscoveryAt, discoveryAt.toISOString());
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0]?.['siloCopyUrl'], COPY);
  assert.equal(body.items[0]?.['ownSiteUrl'], OWN_POST);
  assert.equal(body.items[0]?.['manual'], true);
  assert.equal(body.items[0]?.['discovered'], false);
  assert.equal(body.items[0]?.['active'], true);
  assert.equal(typeof body.items[0]?.['createdAt'], 'string');
  assert.equal(typeof body.items[0]?.['updatedAt'], 'string');
  assert.equal(Object.hasOwn(body.items[0] ?? {}, RETIRED_LINK_FIELD), false);

  const bare = await fetch(`${base}/admin/api/syndication-mappings/imports`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify([{ siloCopyUrl: OTHER_COPY, ownSiteUrl: OWN_POST }]),
  });
  assert.equal(bare.status, 200, 'a bare array of mapping pairs is accepted');
  assert.equal((await service.repository.listSyndicationMappings()).length, 2);
  const listedAgain = await fetch(`${base}/admin/api/syndication-mappings`, {
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  const listedAgainBody = (await listedAgain.json()) as {
    items: Array<Record<string, unknown>>;
    activeCount: number;
  };
  assert.equal(listedAgainBody.items.length, 2);
  assert.equal(listedAgainBody.activeCount, 2);
  assert.ok(listedAgainBody.items.every((item) => item['active'] === true));

  const legacy = await fetch(`${base}/admin/api/syndication-mappings/imports`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify([{ [RETIRED_LINK_FIELD]: OTHER_COPY, ownSiteUrl: OWN_POST }]),
  });
  assert.equal(legacy.status, 400);
  const failure = (await legacy.json()) as {
    statusCode: number;
    error: string;
    code: string;
    message: string;
    validation: unknown[];
  };
  assert.equal(failure.statusCode, 400);
  assert.equal(failure.error, 'Bad Request');
  assert.equal(failure.code, 'FST_ERR_VALIDATION');
  assert.equal(typeof failure.message, 'string');
  assert.ok(Array.isArray(failure.validation) && failure.validation.length > 0);
  assert.equal((await service.repository.listSyndicationMappings()).length, 2);
  assert.deepEqual(
    (await service.repository.listSyndicationMappings()).map((mapping) => mapping.siloCopyUrl).sort(),
    [COPY, OTHER_COPY].sort(),
    'the rejected legacy batch wrote nothing',
  );

  const oldList = await fetch(`${base}/admin/api/mappings`, {
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  assert.equal(oldList.status, 404, 'the old RPC list route is removed');
  const oldImport = await fetch(`${base}/admin/api/mappings/import`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ mappings: [{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }] }),
  });
  assert.equal(oldImport.status, 404, 'the old RPC import route is removed');
  assert.equal((await service.repository.listSyndicationMappings()).length, 2);
});

test('the syndication mapping import API collapses duplicate pairs and is idempotent', async (t) => {
  const { service } = await startConfigured(t);
  const base = `http://127.0.0.1:${service.address.port}`;
  const route = `${base}/admin/api/syndication-mappings/imports`;
  const headers = {
    authorization: `Bearer ${ADMIN_TOKEN}`,
    'content-type': 'application/json',
  };
  const pairA = { siloCopyUrl: COPY, ownSiteUrl: OWN_POST };
  const pairB = { siloCopyUrl: OTHER_COPY, ownSiteUrl: OTHER_OWN_POST };

  const first = await fetch(route, {
    method: 'POST',
    headers,
    body: JSON.stringify({ mappings: [pairA, pairA, pairB] }),
  });
  assert.equal(first.status, 200);
  const firstBody = (await first.json()) as {
    imported: number;
    items: Array<Record<string, unknown>>;
  };
  assert.equal(firstBody.imported, 2, 'duplicate pairs collapse within one batch');
  assert.equal(firstBody.items.length, 2);
  assert.equal(new Set(firstBody.items.map((item) => item['id'])).size, 2);
  assert.ok(firstBody.items.every((item) => item['active'] === true && item['manual'] === true));
  const stored = await service.repository.listSyndicationMappings();
  assert.equal(stored.length, 2);
  assert.deepEqual(
    stored.map((mapping) => mapping.siloCopyUrl).sort(),
    [COPY, OTHER_COPY].sort(),
  );

  const again = await fetch(route, {
    method: 'POST',
    headers,
    body: JSON.stringify({ mappings: [pairA, pairA, pairB] }),
  });
  assert.equal(again.status, 200);
  const againBody = (await again.json()) as {
    imported: number;
    items: Array<Record<string, unknown>>;
  };
  assert.equal(againBody.imported, 2);
  assert.equal(againBody.items.length, 2);
  assert.deepEqual(
    againBody.items.map((item) => item['id']).sort(),
    firstBody.items.map((item) => item['id']).sort(),
    'repeated imports upsert the same mapping records',
  );
  assert.equal((await service.repository.listSyndicationMappings()).length, 2);

  const badBatch = await fetch(route, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      mappings: [pairB, { siloCopyUrl: OTHER_COPY, ownSiteUrl: 'not a url' }],
    }),
  });
  assert.equal(badBatch.status, 400);
  assert.equal((await service.repository.listSyndicationMappings()).length, 2, 'a bad batch writes nothing');
});

test('mapping import follows the JSON media-type boundary and leaves stored mappings unchanged on failure', async (t) => {
  const { service } = await startConfigured(t);
  const base = `http://127.0.0.1:${service.address.port}`;
  const route = `${base}/admin/api/syndication-mappings/imports`;
  const auth = { authorization: `Bearer ${ADMIN_TOKEN}` };
  const json = { ...auth, 'content-type': 'application/json' };

  const seeded = await fetch(route, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({
      mappings: [
        {
          siloCopyUrl: COPY,
          ownSiteUrl: OWN_POST,
        },
      ],
    }),
  });
  assert.equal(seeded.status, 200);
  const seededBody = (await seeded.json()) as {
    imported: number;
    items: Array<Record<string, unknown>>;
  };
  assert.equal(seededBody.imported, 1);
  assert.equal(seededBody.items[0]?.['siloCopyUrl'], COPY);
  const before = JSON.parse(
    JSON.stringify(await service.repository.listSyndicationMappings()),
  ) as unknown;
  assert.equal((before as unknown[]).length, 1);

  const rejectedCases: readonly {
    readonly label: string;
    readonly headers: Record<string, string>;
    readonly payload?: string;
    readonly status: number;
    readonly code?: string;
    readonly standardValidation?: boolean;
    readonly message: RegExp;
  }[] = [
    {
      label: 'an unsupported non-empty media type',
      headers: { ...auth, 'content-type': 'application/xml' },
      payload: '<mappings/>',
      status: 415,
      code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE',
      message: /Unsupported Media Type/,
    },
    {
      label: 'malformed JSON',
      headers: json,
      payload: '{not json',
      status: 400,
      code: 'FST_ERR_CTP_INVALID_JSON_BODY',
      message: /not valid JSON/i,
    },
    {
      label: 'an explicitly JSON-typed empty body',
      headers: json,
      payload: '',
      status: 400,
      code: 'FST_ERR_CTP_EMPTY_JSON_BODY',
      message: /empty/i,
    },
    {
      label: 'a mapping document whose mappings value is not an array',
      headers: json,
      payload: JSON.stringify({ mappings: 'not an array' }),
      status: 400,
      code: 'FST_ERR_VALIDATION',
      standardValidation: true,
      message: /must be array|match a schema/i,
    },
    {
      label: 'a non-object mapping entry',
      headers: json,
      payload: JSON.stringify([{ siloCopyUrl: OTHER_COPY, ownSiteUrl: OWN_POST }, 42]),
      status: 400,
      code: 'FST_ERR_VALIDATION',
      standardValidation: true,
      message: /must be object|match a schema/i,
    },
    {
      label: 'an unknown top-level mapping document field',
      headers: json,
      payload: JSON.stringify({
        mappings: [{ siloCopyUrl: OTHER_COPY, ownSiteUrl: OWN_POST }],
        comment: 'extra top-level fields are rejected',
      }),
      status: 400,
      code: 'FST_ERR_VALIDATION',
      standardValidation: true,
      message: /additional|match a schema/i,
    },
    {
      label: 'an unknown mapping entry field',
      headers: json,
      payload: JSON.stringify({
        mappings: [
          {
            siloCopyUrl: OTHER_COPY,
            ownSiteUrl: OWN_POST,
            note: 'extra entry fields are rejected',
          },
        ],
      }),
      status: 400,
      code: 'FST_ERR_VALIDATION',
      standardValidation: true,
      message: /additional|match a schema/i,
    },
    {
      label: 'the retired mapping entry field',
      headers: json,
      payload: JSON.stringify([
        { siloCopyUrl: OTHER_COPY, ownSiteUrl: OWN_POST, [RETIRED_LINK_FIELD]: COPY },
      ]),
      status: 400,
      code: 'FST_ERR_VALIDATION',
      standardValidation: true,
      message: /additional|required|match a schema/i,
    },
    {
      label: 'a wrongly typed mapping URL',
      headers: json,
      payload: JSON.stringify({
        mappings: [{ siloCopyUrl: 42, ownSiteUrl: OTHER_OWN_POST }],
      }),
      status: 400,
      code: 'FST_ERR_VALIDATION',
      standardValidation: true,
      message: /string|match a schema/i,
    },
  ];

  for (const rejected of rejectedCases) {
    const response = await fetch(route, {
      method: 'POST',
      headers: rejected.headers,
      ...(rejected.payload === undefined ? {} : { body: rejected.payload }),
    });
    assert.equal(response.status, rejected.status, rejected.label);
    const body = (await response.json()) as {
      statusCode: number;
      code?: string;
      error: string;
      message: string;
      validation?: unknown[];
    };
    assert.equal(body.statusCode, rejected.status, `${rejected.label}: standard statusCode`);
    assert.equal(body.error, rejected.status === 415 ? 'Unsupported Media Type' : 'Bad Request');
    assert.equal(typeof body.message, 'string');
    assert.match(body.message, rejected.message, `${rejected.label}: message`);
    if (rejected.code !== undefined) {
      assert.equal(body.code, rejected.code, `${rejected.label}: framework code`);
    }
    if (rejected.standardValidation === true) {
      assert.ok(
        Array.isArray(body.validation) && body.validation.length > 0,
        `${rejected.label}: standard validation details`,
      );
    }
    assert.deepEqual(
      JSON.parse(JSON.stringify(await service.repository.listSyndicationMappings())) as unknown,
      before,
      `${rejected.label} wrote nothing`,
    );
  }

  const anonymousMalformed = await fetch(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not json',
  });
  assert.equal(anonymousMalformed.status, 401, 'authentication wins over parser failures');
  const anonymousUnauthorized = (await anonymousMalformed.json()) as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.deepEqual(anonymousUnauthorized, {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(await service.repository.listSyndicationMappings())) as unknown,
    before,
    'an unauthenticated import wrote nothing',
  );

  const stillListed = await fetch(`${base}/admin/api/syndication-mappings`, { headers: auth });
  assert.equal(stillListed.status, 200);
  const listedBody = (await stillListed.json()) as {
    items: Array<Record<string, unknown>>;
    activeCount: number;
    lastDiscoveryAt: string | null;
  };
  assert.equal(listedBody.items.length, 1);
  assert.equal(listedBody.activeCount, 1);
  assert.equal(listedBody.items[0]?.['id'], seededBody.items[0]?.['id']);
  assert.equal(listedBody.items[0]?.['siloCopyUrl'], COPY);
});

test('CLI and HTTP mapping imports accept the same documents and reject the same unknown or retired fields without writing', async (t) => {
  const { service, clientConfigPath, directory } = await startConfigured(t);
  const base = `http://127.0.0.1:${service.address.port}`;
  const route = `${base}/admin/api/syndication-mappings/imports`;
  const json = {
    authorization: `Bearer ${ADMIN_TOKEN}`,
    'content-type': 'application/json',
  };
  const validDocuments: readonly unknown[] = [
    {
      mappings: [{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }],
    },
    [{ siloCopyUrl: OTHER_COPY, ownSiteUrl: OTHER_OWN_POST }],
  ];

  for (const [index, document] of validDocuments.entries()) {
    const file = join(directory, `valid-${index}.json`);
    writeFileSync(file, JSON.stringify(document), 'utf8');
    const cliResult = await cli(
      ['mappings', 'import', file, '--config', clientConfigPath],
      { cwd: directory },
    );
    assert.equal(cliResult.code, 0, cliResult.stderr);
    assert.equal(cliResult.stdout, 'imported 1 syndication mapping\n');

    const response = await fetch(route, {
      method: 'POST',
      headers: json,
      body: JSON.stringify(document),
    });
    assert.equal(response.status, 200, `HTTP accepts valid document ${index}`);
    const body = (await response.json()) as {
      imported: number;
      items: Array<Record<string, unknown>>;
    };
    assert.equal(body.imported, 1);
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0]?.['manual'], true);
    assert.equal(body.items[0]?.['discovered'], false);
  }
  const afterValid = await service.repository.listSyndicationMappings();
  assert.equal(afterValid.length, 2);
  const beforeRejected = JSON.stringify(afterValid);

  const rejectedDocuments: readonly {
    readonly label: string;
    readonly document: unknown;
    readonly cliPattern: RegExp;
  }[] = [
    {
      label: 'an unknown entry field',
      document: {
        mappings: [
          {
            siloCopyUrl: 'https://fake.example/@alice/copy-3',
            ownSiteUrl: OWN_POST,
            note: 'extra',
          },
        ],
      },
      cliPattern: /mapping 1[\s\S]*unknown field[\s\S]*note/,
    },
    {
      label: 'a retired entry field',
      document: [
        {
          siloCopyUrl: 'https://fake.example/@alice/copy-3',
          ownSiteUrl: OWN_POST,
          [RETIRED_LINK_FIELD]: 'https://fake.example/@alice/old',
        },
      ],
      cliPattern: /mapping 1[\s\S]*unknown field[\s\S]*siloUrl/,
    },
    {
      label: 'an unknown top-level field',
      document: {
        mappings: [{ siloCopyUrl: 'https://fake.example/@alice/copy-3', ownSiteUrl: OWN_POST }],
        comment: 'extra',
      },
      cliPattern: /unknown field[\s\S]*comment/,
    },
    {
      label: 'a retired top-level field',
      document: {
        mappings: [{ siloCopyUrl: 'https://fake.example/@alice/copy-3', ownSiteUrl: OWN_POST }],
        [RETIRED_LINK_FIELD]: 'https://fake.example/@alice/old',
      },
      cliPattern: /unknown field[\s\S]*siloUrl/,
    },
  ];

  for (const [index, rejected] of rejectedDocuments.entries()) {
    const file = join(directory, `rejected-${index}.json`);
    writeFileSync(file, JSON.stringify(rejected.document), 'utf8');
    const cliResult = await cli(
      ['mappings', 'import', file, '--config', clientConfigPath],
      { cwd: directory },
    );
    assert.equal(cliResult.code, 1, `${rejected.label}: CLI rejects the document`);
    assert.equal(cliResult.stdout, '');
    assert.match(cliResult.stderr, rejected.cliPattern, `${rejected.label}: CLI error`);

    const response = await fetch(route, {
      method: 'POST',
      headers: json,
      body: JSON.stringify(rejected.document),
    });
    assert.equal(response.status, 400, `${rejected.label}: HTTP rejects the document`);
    const body = (await response.json()) as {
      statusCode: number;
      error: string;
      code?: string;
      message: string;
      validation?: unknown[];
    };
    assert.equal(body.statusCode, 400);
    assert.equal(body.error, 'Bad Request');
    assert.equal(body.code, 'FST_ERR_VALIDATION');
    assert.equal(typeof body.message, 'string');
    assert.ok(Array.isArray(body.validation) && body.validation.length > 0);
    assert.equal(
      JSON.stringify(await service.repository.listSyndicationMappings()),
      beforeRejected,
      `${rejected.label}: both sides rejected before any mapping was written`,
    );
  }
});

test('mappings list prints the exact accepted summary and per-row format, including never and the empty state', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-mappings-list-'));
  t.after(() => removeScratchDirectory(directory));
  const clientConfigPath = writeClientConfig(directory);

  const populated = listServiceStub({
    body: {
      items: [
        {
          id: 'm1',
          siloCopyUrl: 'https://fake.example/@alice/1',
          ownSiteUrl: 'https://own.example/posts/1',
          manual: true,
          discovered: false,
          active: true,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-02-01T00:00:00.000Z',
        },
        {
          id: 'm2',
          siloCopyUrl: 'https://fake.example/@alice/2',
          ownSiteUrl: 'https://own.example/posts/2',
          manual: false,
          discovered: false,
          active: false,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-02-02T00:00:00.000Z',
        },
        {
          id: 'm3',
          siloCopyUrl: 'https://fake.example/@alice/3',
          ownSiteUrl: 'https://own.example/posts/3',
          manual: false,
          discovered: true,
          active: true,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-02-03T00:00:00.000Z',
        },
      ],
      activeCount: 2,
      lastDiscoveryAt: '2026-02-04T05:06:07.000Z',
    },
  });
  const listed = await cli(['mappings', 'list', '--config', clientConfigPath], {
    cwd: directory,
    fetch: populated.fetchImpl,
  });
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listed.stderr, '');
  assert.equal(
    listed.stdout,
    [
      '3 syndication mappings, 2 active, last discovery 2026-02-04T05:06:07.000Z',
      'active https://own.example/posts/1 https://fake.example/@alice/1 manual=yes discovered=no updated=2026-02-01T00:00:00.000Z',
      'inactive https://own.example/posts/2 https://fake.example/@alice/2 manual=no discovered=no updated=2026-02-02T00:00:00.000Z',
      'active https://own.example/posts/3 https://fake.example/@alice/3 manual=no discovered=yes updated=2026-02-03T00:00:00.000Z',
      '',
    ].join('\n'),
  );
  assert.deepEqual(populated.requests, [
    'GET /admin/api/health',
    'GET /admin/api/syndication-mappings',
  ]);

  const never = listServiceStub({
    body: {
      items: [
        {
          id: 'm1',
          siloCopyUrl: 'https://fake.example/@alice/1',
          ownSiteUrl: 'https://own.example/posts/1',
          manual: true,
          discovered: false,
          active: true,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-02-01T00:00:00.000Z',
        },
      ],
      activeCount: 1,
      lastDiscoveryAt: null,
    },
  });
  const neverListed = await cli(['mappings', 'list', '--config', clientConfigPath], {
    cwd: directory,
    fetch: never.fetchImpl,
  });
  assert.equal(neverListed.code, 0, neverListed.stderr);
  assert.equal(
    neverListed.stdout,
    [
      '1 syndication mappings, 1 active, last discovery never',
      'active https://own.example/posts/1 https://fake.example/@alice/1 manual=yes discovered=no updated=2026-02-01T00:00:00.000Z',
      '',
    ].join('\n'),
  );

  const empty = listServiceStub({
    body: { items: [], activeCount: 0, lastDiscoveryAt: null },
  });
  const emptyListed = await cli(['mappings', 'list', '--config', clientConfigPath], {
    cwd: directory,
    fetch: empty.fetchImpl,
  });
  assert.equal(emptyListed.code, 0, emptyListed.stderr);
  assert.equal(emptyListed.stderr, '');
  assert.equal(emptyListed.stdout, 'no syndication mappings\n');

  const rejected = listServiceStub({
    status: 401,
    body: { statusCode: 401, error: 'Unauthorized', message: 'unauthorized' },
  });
  const rejectedListed = await cli(['mappings', 'list', '--config', clientConfigPath], {
    cwd: directory,
    fetch: rejected.fetchImpl,
  });
  assert.equal(rejectedListed.code, 1);
  assert.equal(rejectedListed.stdout, '');
  assert.match(rejectedListed.stderr, /rejected the request \(401/);
  assert.match(rejectedListed.stderr, /LUIGI_ADMIN_TOKEN/);
});

test('the CLI help names mappings list and import, and the import-mappings alias is removed with no hint', async (t) => {
  const rootHelp = await cli(['--help'], { cwd: process.cwd() });
  assert.equal(rootHelp.code, 0);
  assert.match(rootHelp.stdout, /^\s+mappings\s+manage syndication mappings$/m);

  const help = await cli(['mappings', '--help'], { cwd: process.cwd() });
  assert.equal(help.code, 0);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /^Usage: luigi mappings \[options\] \[command\]$/m);
  assert.match(help.stdout, /^\s+list\s+/m);
  assert.match(help.stdout, /import <file>/);
  assert.ok(help.stdout.includes('{siloCopyUrl, ownSiteUrl}'), help.stdout);
  assert.equal(help.stdout.includes('import-mappings'), false);
  assert.equal(help.stdout.includes(`{${RETIRED_LINK_FIELD}, ownSiteUrl}`), false);

  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-mappings-removed-'));
  t.after(() => removeScratchDirectory(directory));
  const alias = await cli(['import-mappings', 'mappings.json', '--config', 'missing.json'], {
    cwd: directory,
  });
  assert.equal(alias.code, 1);
  assert.equal(alias.stdout, '');
  assert.equal(alias.stderr, "error: unknown command 'import-mappings'\n");

  const missingSubcommand = await cli(['mappings'], { cwd: directory });
  assert.equal(missingSubcommand.code, 1);
  assert.equal(missingSubcommand.stdout, '');
  assert.match(missingSubcommand.stderr, /^Usage: luigi mappings \[options\] \[command\]/);

  const missingFile = await cli(['mappings', 'import'], { cwd: directory });
  assert.equal(missingFile.code, 1);
  assert.equal(missingFile.stdout, '');
  assert.equal(missingFile.stderr, "error: missing required argument 'file'\n");
});

test('mappings import with the service not running exits non-zero and names the service', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-mappings-stopped-'));
  t.after(() => removeScratchDirectory(directory));
  const port = await refusingLoopbackPort(t);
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

  const result = await cli(['mappings', 'import', file, '--config', configPath], { cwd: directory });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /not running/i);
  assert.match(result.stderr, /luigi serve --config/);
});
