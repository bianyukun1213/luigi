import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseMappingImportDocument } from '../core/syndication-mappings.ts';
import { RETIRED_LINK_FIELD } from '../core/retired-vocabulary.ts';
import type { SyndicationMappingRecord } from '../repository/interface.ts';
import { stubAdminSurface } from '../fixtures/admin-surface.ts';
import { CollectingLogger } from '../fixtures/test-doubles.ts';
import { buildHttpApp } from './app.ts';
import type { SourcePageRenderer } from './app.ts';

/**
 * Ticket 77: the Syndication mapping route schemas own request validation,
 * response serialization and the generated contract on the assembled Fastify
 * application. The domain parser keeps the absolute http(s) URL grammar and
 * its one-based entry-indexed messages.
 */

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

const TOKEN = 'management-secret';
const AUTHORIZATION = { authorization: `Bearer ${TOKEN}` };

const COPY = 'https://social.example/@alice/copy-1';
const OTHER_COPY = 'https://social.example/@alice/copy-2';
const OWN_POST = 'https://own.example/posts/1';
const OTHER_OWN_POST = 'https://own.example/posts/2';
const MAPPING_KEYS = [
  'active',
  'createdAt',
  'discovered',
  'id',
  'manual',
  'ownSiteUrl',
  'siloCopyUrl',
  'updatedAt',
];

function mappingRecord(
  overrides: Partial<SyndicationMappingRecord> = {},
): SyndicationMappingRecord {
  return {
    id: 'mapping-1',
    siloCopyUrl: COPY,
    ownSiteUrl: OWN_POST,
    manual: true,
    discovered: false,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    ...overrides,
  };
}

function isStandardValidationError(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const record = body as Record<string, unknown>;
  return (
    record['statusCode'] === 400 &&
    record['error'] === 'Bad Request' &&
    record['code'] === 'FST_ERR_VALIDATION' &&
    typeof record['message'] === 'string' &&
    Array.isArray(record['validation']) &&
    record['validation'].length > 0
  );
}

test('mapping list and import responses serialize only declared fields and keep the nullable discovery metadata', async (t) => {
  const manual = {
    ...mappingRecord({ id: 'mapping-manual', manual: true, discovered: false }),
    unexpected: 'drop',
  } as SyndicationMappingRecord;
  const discovered = mappingRecord({
    id: 'mapping-discovered',
    siloCopyUrl: OTHER_COPY,
    ownSiteUrl: OTHER_OWN_POST,
    manual: false,
    discovered: true,
  });
  let lastRunAt: Date | undefined = new Date('2026-02-03T04:05:06.000Z');
  let stored: SyndicationMappingRecord[] = [manual, discovered];
  const importCalls: unknown[] = [];
  let importSequence = 0;
  const admin = stubAdminSurface({
    async listSyndicationMappings() {
      return stored;
    },
    async getDiscoveryState() {
      return lastRunAt === undefined ? {} : { lastRunAt };
    },
    async importSyndicationMappings(document) {
      importCalls.push(document);
      const pairs = parseMappingImportDocument(document);
      importSequence += 1;
      const createdAt = new Date('2026-03-01T00:00:00.000Z');
      const createdRecords = pairs.map((pair, index) =>
        mappingRecord({
          id: `imported-${importSequence}-${index}`,
          siloCopyUrl: pair.siloCopyUrl,
          ownSiteUrl: pair.ownSiteUrl,
          manual: true,
          discovered: false,
          createdAt,
          updatedAt: createdAt,
        }),
      );
      stored = [...stored, ...createdRecords];
      return createdRecords.map(
        (record) => ({ ...record, unexpected: 'drop' }) as SyndicationMappingRecord,
      );
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const get = (url: string) =>
    app.inject({ method: 'GET', url, headers: AUTHORIZATION });
  const post = (payload: unknown) =>
    app.inject({
      method: 'POST',
      url: '/admin/api/syndication-mappings/imports',
      headers: { ...AUTHORIZATION, 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    });

  const listed = await get('/admin/api/syndication-mappings');
  assert.equal(listed.statusCode, 200);
  const listedBody = listed.json() as {
    items: Array<Record<string, unknown>>;
    activeCount: number;
    lastDiscoveryAt: string | null;
  };
  assert.deepEqual(Object.keys(listedBody).sort(), [
    'activeCount',
    'items',
    'lastDiscoveryAt',
  ]);
  assert.equal(listedBody.activeCount, 2);
  assert.equal(listedBody.lastDiscoveryAt, '2026-02-03T04:05:06.000Z');
  assert.equal(listedBody.items.length, 2);
  for (const item of listedBody.items) {
    assert.deepEqual(Object.keys(item).sort(), MAPPING_KEYS);
    assert.equal(Object.hasOwn(item, 'unexpected'), false);
  }
  assert.deepEqual(listedBody.items[0], {
    id: 'mapping-manual',
    siloCopyUrl: COPY,
    ownSiteUrl: OWN_POST,
    manual: true,
    discovered: false,
    active: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  });
  assert.deepEqual(listedBody.items[1], {
    id: 'mapping-discovered',
    siloCopyUrl: OTHER_COPY,
    ownSiteUrl: OTHER_OWN_POST,
    manual: false,
    discovered: true,
    active: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  });

  lastRunAt = undefined;
  const neverListed = await get('/admin/api/syndication-mappings');
  assert.equal(neverListed.statusCode, 200);
  assert.deepEqual(Object.keys(neverListed.json() as object).sort(), [
    'activeCount',
    'items',
    'lastDiscoveryAt',
  ]);
  assert.equal((neverListed.json() as { lastDiscoveryAt: unknown }).lastDiscoveryAt, null);

  const objectImport = {
    mappings: [{ siloCopyUrl: `  ${COPY}  `, ownSiteUrl: ` ${OWN_POST}\n` }],
  };
  const importedObject = await post(objectImport);
  assert.equal(importedObject.statusCode, 200, importedObject.body);
  const importedObjectBody = importedObject.json() as {
    imported: number;
    items: Array<Record<string, unknown>>;
  };
  assert.deepEqual(Object.keys(importedObjectBody).sort(), ['imported', 'items']);
  assert.equal(importedObjectBody.imported, 1);
  assert.deepEqual(Object.keys(importedObjectBody.items[0] ?? {}).sort(), MAPPING_KEYS);
  assert.deepEqual(importedObjectBody.items[0], {
    id: 'imported-1-0',
    siloCopyUrl: COPY,
    ownSiteUrl: OWN_POST,
    manual: true,
    discovered: false,
    active: true,
    createdAt: '2026-03-01T00:00:00.000Z',
    updatedAt: '2026-03-01T00:00:00.000Z',
  });
  assert.deepEqual(importCalls.at(-1), objectImport);

  const bareBody = [
    { siloCopyUrl: OTHER_COPY, ownSiteUrl: OTHER_OWN_POST },
  ];
  const importedBare = await post(bareBody);
  assert.equal(importedBare.statusCode, 200, importedBare.body);
  const importedBareBody = importedBare.json() as {
    imported: number;
    items: Array<Record<string, unknown>>;
  };
  assert.deepEqual(Object.keys(importedBareBody).sort(), ['imported', 'items']);
  assert.equal(importedBareBody.imported, 1);
  assert.deepEqual(importedBareBody.items[0], {
    id: 'imported-2-0',
    siloCopyUrl: OTHER_COPY,
    ownSiteUrl: OTHER_OWN_POST,
    manual: true,
    discovered: false,
    active: true,
    createdAt: '2026-03-01T00:00:00.000Z',
    updatedAt: '2026-03-01T00:00:00.000Z',
  });
  assert.deepEqual(importCalls.at(-1), bareBody);

  const empty = await post([]);
  assert.equal(empty.statusCode, 200);
  assert.deepEqual(empty.json(), { imported: 0, items: [] });
});

test('mapping request validation rejects closed shapes, wrong types, unknown keys and repeated query keys before any handler', async (t) => {
  const logger = new CollectingLogger();
  const calls: string[] = [];
  const admin = stubAdminSurface({
    async listSyndicationMappings() {
      calls.push('listSyndicationMappings');
      return [];
    },
    async getDiscoveryState() {
      calls.push('getDiscoveryState');
      return {};
    },
    async importSyndicationMappings() {
      calls.push('importSyndicationMappings');
      return [];
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin, logger });
  t.after(() => app.close());
  const get = (url: string) =>
    app.inject({ method: 'GET', url, headers: AUTHORIZATION });
  const post = (url: string, payload?: string) =>
    app.inject({
      method: 'POST',
      url,
      headers: {
        ...AUTHORIZATION,
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(payload === undefined ? {} : { payload }),
    });

  for (const url of [
    '/admin/api/syndication-mappings?unexpected=1',
    '/admin/api/syndication-mappings?unexpected=1&unexpected=2',
    '/admin/api/syndication-mappings?items=1',
    '/admin/api/syndication-mappings?activeCount=1&activeCount=2',
    '/admin/api/syndication-mappings?lastDiscoveryAt=never',
  ]) {
    const response = await get(url);
    assert.equal(response.statusCode, 400, `${url}: ${response.body}`);
    assert.ok(
      isStandardValidationError(response.json()),
      `${url} answers the standard validation envelope: ${response.body}`,
    );
  }

  for (const url of [
    '/admin/api/syndication-mappings/imports?unexpected=1',
    '/admin/api/syndication-mappings/imports?unexpected=1&unexpected=2',
    '/admin/api/syndication-mappings/imports?mappings=1',
    '/admin/api/syndication-mappings/imports?mappings=1&mappings=2',
  ]) {
    const response = await post(url, '{"mappings":[]}');
    assert.equal(response.statusCode, 400, `${url}: ${response.body}`);
    assert.ok(
      isStandardValidationError(response.json()),
      `${url} answers the standard validation envelope: ${response.body}`,
    );
  }

  for (const payload of [
    'null',
    'true',
    '"mappings"',
    '42',
    '{}',
    '{"mappings":null}',
    '{"mappings":"not an array"}',
    '{"mappings":{}}',
    '{"mappings":[null]}',
    '{"mappings":[42]}',
    '{"mappings":[[]]}',
    '{"mappings":[{}]}',
    '{"mappings":[{"siloCopyUrl":"https://social.example/copy"}]}',
    '{"mappings":[{"ownSiteUrl":"https://own.example/post"}]}',
    '{"mappings":[{"siloCopyUrl":42,"ownSiteUrl":"https://own.example/post"}]}',
    '{"mappings":[{"siloCopyUrl":"https://social.example/copy","ownSiteUrl":null}]}',
    '{"mappings":[{"siloCopyUrl":"https://social.example/copy","ownSiteUrl":["https://own.example/post"]}]}',
    '{"mappings":[{"siloCopyUrl":"https://social.example/copy","ownSiteUrl":"https://own.example/post","note":"extra"}]}',
    `{"mappings":[{"siloCopyUrl":"https://social.example/copy","ownSiteUrl":"https://own.example/post","${RETIRED_LINK_FIELD}":"https://social.example/old"}]}`,
    '{"mappings":[{"siloCopyUrl":"https://social.example/copy","ownSiteUrl":"https://own.example/post"}],"comment":"extra"}',
    `{"mappings":[{"siloCopyUrl":"https://social.example/copy","ownSiteUrl":"https://own.example/post"}],"${RETIRED_LINK_FIELD}":"https://social.example/old"}`,
    '[{"siloCopyUrl":"https://social.example/copy"}]',
    '[{"siloCopyUrl":"https://social.example/copy","ownSiteUrl":"https://own.example/post","note":"extra"}]',
    `[{"siloCopyUrl":"https://social.example/copy","ownSiteUrl":"https://own.example/post","${RETIRED_LINK_FIELD}":"https://social.example/old"}]`,
    '[{"siloCopyUrl":42,"ownSiteUrl":"https://own.example/post"}]',
    '[{"siloCopyUrl":"https://social.example/copy","ownSiteUrl":null}]',
    '[null]',
  ]) {
    const response = await post('/admin/api/syndication-mappings/imports', payload);
    assert.equal(response.statusCode, 400, `${payload}: ${response.body}`);
    assert.ok(
      isStandardValidationError(response.json()),
      `${payload} answers the standard validation envelope: ${response.body}`,
    );
  }

  const postWithoutBody = await app.inject({
    method: 'POST',
    url: '/admin/api/syndication-mappings/imports',
    headers: AUTHORIZATION,
  });
  assert.equal(postWithoutBody.statusCode, 400, postWithoutBody.body);
  assert.ok(
    isStandardValidationError(postWithoutBody.json()),
    `POST without a body answers the standard validation envelope: ${postWithoutBody.body}`,
  );

  assert.deepEqual(calls, [], 'no invalid request reaches a mapping operation');
  assert.deepEqual(
    logger.entries.filter((entry) => entry.level === 'error'),
    [],
    'expected validation failures are not logged as unexpected server errors',
  );
});

test('well-shaped mapping imports keep the domain URL rules, trimming and entry-indexed messages', async (t) => {
  const imports: unknown[] = [];
  const admin = stubAdminSurface({
    async importSyndicationMappings(document) {
      imports.push(document);
      const pairs = parseMappingImportDocument(document);
      return pairs.map((pair, index) =>
        mappingRecord({
          id: `written-${index}`,
          siloCopyUrl: pair.siloCopyUrl,
          ownSiteUrl: pair.ownSiteUrl,
        }),
      );
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const post = (payload: unknown) =>
    app.inject({
      method: 'POST',
      url: '/admin/api/syndication-mappings/imports',
      headers: { ...AUTHORIZATION, 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    });

  const cases: readonly { readonly label: string; readonly payload: unknown; readonly message: RegExp }[] = [
    {
      label: 'a whitespace-only silo copy URL',
      payload: { mappings: [{ siloCopyUrl: '   ', ownSiteUrl: OWN_POST }] },
      message:
        /^mapping 1: siloCopyUrl is required and must be an absolute http\(s\) URL string$/,
    },
    {
      label: 'a relative own-site URL',
      payload: { mappings: [{ siloCopyUrl: COPY, ownSiteUrl: '/posts/1' }] },
      message: /^mapping 1: ownSiteUrl must be an absolute http\(s\) URL: "\/posts\/1"$/,
    },
    {
      label: 'a non-http protocol',
      payload: { mappings: [{ siloCopyUrl: 'ftp://social.example/x', ownSiteUrl: OWN_POST }] },
      message:
        /^mapping 1: siloCopyUrl must be an absolute http\(s\) URL: "ftp:\/\/social\.example\/x"$/,
    },
    {
      label: 'a second invalid entry',
      payload: {
        mappings: [
          { siloCopyUrl: COPY, ownSiteUrl: OWN_POST },
          { siloCopyUrl: OTHER_COPY, ownSiteUrl: 'mailto:alice@own.example' },
        ],
      },
      message:
        /^mapping 2: ownSiteUrl must be an absolute http\(s\) URL: "mailto:alice@own\.example"$/,
    },
  ];

  for (const [position, testCase] of cases.entries()) {
    const response = await post(testCase.payload);
    assert.equal(response.statusCode, 400, `${testCase.label}: ${response.body}`);
    const body = response.json() as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ['error', 'message', 'statusCode']);
    assert.equal(body['statusCode'], 400, `${testCase.label}: statusCode`);
    assert.equal(body['error'], 'Bad Request', `${testCase.label}: error`);
    assert.match(String(body['message']), testCase.message, `${testCase.label}: message`);
    assert.equal(Object.hasOwn(body, 'code'), false, `${testCase.label}: domain error has no code`);
    assert.equal(
      Object.hasOwn(body, 'validation'),
      false,
      `${testCase.label}: domain error has no validation details`,
    );
    assert.equal(imports.length, position + 1, `${testCase.label}: shape reached the handler`);
  }

  const trimmed = await post({
    mappings: [{ siloCopyUrl: `  ${COPY}  `, ownSiteUrl: ` ${OWN_POST}\n` }],
  });
  assert.equal(trimmed.statusCode, 200, trimmed.body);
  const trimmedBody = trimmed.json() as {
    imported: number;
    items: Array<Record<string, unknown>>;
  };
  assert.equal(trimmedBody.imported, 1);
  assert.equal(trimmedBody.items[0]?.['siloCopyUrl'], COPY);
  assert.equal(trimmedBody.items[0]?.['ownSiteUrl'], OWN_POST);
});

test('the mapping import route shares the 1 MiB JSON body limit and declares 413', async (t) => {
  const calls: string[] = [];
  const admin = stubAdminSurface({
    async importSyndicationMappings() {
      calls.push('importSyndicationMappings');
      return [];
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const limit = 1_048_576;
  const json = '{"mappings":[]}';
  const atLimit = ' '.repeat(limit - Buffer.byteLength(json)) + json;
  assert.equal(Buffer.byteLength(atLimit), limit);
  const post = (payload: string) =>
    app.inject({
      method: 'POST',
      url: '/admin/api/syndication-mappings/imports',
      headers: { ...AUTHORIZATION, 'content-type': 'application/json' },
      payload,
    });

  const accepted = await post(atLimit);
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.deepEqual(accepted.json(), { imported: 0, items: [] });
  assert.equal(calls.length, 1);

  const overLimit = `${atLimit} `;
  assert.equal(Buffer.byteLength(overLimit), limit + 1);
  const rejected = await post(overLimit);
  assert.equal(rejected.statusCode, 413, rejected.body);
  const rejectedBody = rejected.json() as Record<string, unknown>;
  assert.equal(rejectedBody['statusCode'], 413);
  assert.equal(rejectedBody['error'], 'Payload Too Large');
  assert.equal(rejectedBody['code'], 'FST_ERR_CTP_BODY_TOO_LARGE');
  assert.equal(typeof rejectedBody['message'], 'string');
  assert.equal(calls.length, 1, 'an oversized body never reaches the import handler');
});
