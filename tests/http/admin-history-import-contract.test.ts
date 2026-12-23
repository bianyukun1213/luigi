import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { FastifyInstance } from 'fastify';

import { stubAdminSurface } from '../support/doubles/admin-surface-double.ts';
import { CollectingLogger } from '../support/doubles/test-doubles.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { walkthrough } from '../support/harness/harness.ts';
import { isStandardValidationError } from '../support/assertions/standard-validation-error.ts';
import { HISTORY_IMPORT_COLLECTION } from '../../src/extensions/telegram/admin/names.ts';
import { TELEGRAM_HISTORY_MAX_COMPRESSED_BYTES as HISTORY_IMPORT_MAX_COMPRESSED_BYTES } from '../../src/extensions/telegram-history-bundle/zip-reader.ts';
import { telegramAdmin } from '../../src/extensions/telegram/admin/index.ts';
import type { TelegramHistoryImportOperations } from '../../src/extensions/telegram/admin/routes.ts';
import { AdminHttpError } from '../../src/http/admin/errors.ts';
import {
  bindExtensionAdmin,
  extensionAdminRuntimeSources,
} from '../../src/http/admin/contributions.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import type {
  AdminHistoryImportCommittedResource,
  AdminHistoryImportCreateInput,
  AdminHistoryImportPreviewResource,
  AdminHistoryImportResource,
} from '../../src/extensions/telegram/admin/history-imports.ts';
import { buildHttpApp } from '../../src/http/app.ts';

/**
 * Ticket 79: the history-import route schemas own request validation,
 * response serialization and the generated contract on the assembled Fastify
 * application. The raw `application/zip` parser, compressed body limit,
 * archive checks, preview lifetime, one-shot commit and domain outcomes stay
 * with their existing owners.
 */

/**
 * Build the real Telegram route contributions against fake preview-store
 * operations, then mount those extension routes through the real assembled
 * application. The schemas, handlers, authentication and serialization are the
 * extension's own; only the preview store's domain operations are scripted.
 */
async function appWithHistoryImportOperations(
  t: TestContext,
  operations: TelegramHistoryImportOperations,
  options: { readonly logger?: CollectingLogger } = {},
): Promise<FastifyInstance> {
  const w = await walkthrough();
  const registry = new ExtensionRegistry();
  registry.register(
    fakeExtension({
      id: 'telegram',
      displayName: 'Telegram',
      admin: telegramAdmin('telegram', operations),
    }),
  );
  const extensionAdmin = bindExtensionAdmin(extensionAdminRuntimeSources(registry), {
    adminRoot: '/admin',
    pipeline: w.pipeline,
    repository: w.repo,
    registry,
    ownSites: [],
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  });
  const app = buildHttpApp({
    pipeline: w.pipeline,
    admin: stubAdminSurface({ extensionAdmin }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  });
  t.after(() => app.close());
  return app;
}

const TOKEN = 'management-secret';
const AUTHORIZATION = { authorization: `Bearer ${TOKEN}` };
const COLLECTION_URL = `/admin/api/${HISTORY_IMPORT_COLLECTION}`;
const ZIP_CONTENT_TYPE = 'application/zip';
const ACCOUNT_ID = 'account-1';
const IMPORT_ID = 'import/one';

const BUNDLE_FACTS = {
  messages: 2,
  threads: 1,
  recognizedPosts: 1,
  directComments: 1,
  automaticForwardRoots: 1,
  nestedReplies: 0,
  rangeCoverage: {
    requested: { since: null, until: 1700000000, minPostId: null, maxPostId: 42 },
    coverage: {
      complete: true,
      oldestPostId: 41,
      newestPostId: 42,
      oldestPostAt: 1700000000,
      newestPostAt: null,
    },
  },
  avatarAvailability: { available: 1, none: 0, unavailable: 2, files: 3 },
};

const PREVIEW_OUTCOMES = {
  new: 1,
  updated: 2,
  unchanged: 0,
  ignored: 1,
  refusedNotPublic: 0,
  refusedBlocklist: 0,
  siloPosts: 1,
  sourcePages: 1,
  targets: 2,
  requeuedTargets: 0,
};

const COMMITTED_OUTCOMES = {
  new: 1,
  updated: 2,
  unchanged: 0,
  ignored: 1,
  refusedNotPublic: 0,
  refusedBlocklist: 0,
  siloPosts: 1,
  sourcePages: 1,
  targets: 2,
  requeuedTargets: 0,
};

const PREVIEW_SUMMARY = { outcomes: PREVIEW_OUTCOMES, bundle: BUNDLE_FACTS };
const COMMIT_SUMMARY = { outcomes: COMMITTED_OUTCOMES, bundle: BUNDLE_FACTS };

const PREVIEW_RESOURCE: AdminHistoryImportPreviewResource = {
  id: IMPORT_ID,
  accountId: ACCOUNT_ID,
  status: 'previewed',
  expiresAt: '2026-01-01T00:10:00.000Z',
  summary: PREVIEW_SUMMARY,
};

const COMMITTED_RESOURCE: AdminHistoryImportCommittedResource = {
  id: IMPORT_ID,
  accountId: ACCOUNT_ID,
  status: 'committed',
  summary: COMMIT_SUMMARY,
};

const PREVIEW_KEYS = ['accountId', 'expiresAt', 'id', 'status', 'summary'];
const COMMITTED_KEYS = ['accountId', 'id', 'status', 'summary'];
const PREVIEW_SUMMARY_KEYS = ['bundle', 'outcomes'];
const COMMIT_SUMMARY_KEYS = ['bundle', 'outcomes'];

const RAW_ZIP_BYTES = Buffer.from([
  0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0x80, 0x81, 0xfe, 0x7f, 0x00, 0x01,
]);

function isDomainError(
  body: unknown,
  statusCode: number,
  error: string,
  message: string,
): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const record = body as Record<string, unknown>;
  return (
    Object.keys(record).sort().join(',') === 'error,message,statusCode' &&
    record['statusCode'] === statusCode &&
    record['error'] === error &&
    record['message'] === message
  );
}

test('history-import preview, committed and live reads serialize only declared fields with explicit nullable values', async (t) => {
  const createdInputs: AdminHistoryImportCreateInput[] = [];
  const previewWithExtras = {
    ...PREVIEW_RESOURCE,
    unexpected: 'drop',
    summary: {
      ...PREVIEW_SUMMARY,
      unexpected: 'drop',
      outcomes: { ...PREVIEW_SUMMARY.outcomes, unexpected: 'drop' },
      bundle: {
        ...PREVIEW_SUMMARY.bundle,
        unexpected: 'drop',
        rangeCoverage: {
          ...PREVIEW_SUMMARY.bundle.rangeCoverage,
          unexpected: 'drop',
          requested: { ...PREVIEW_SUMMARY.bundle.rangeCoverage.requested, unexpected: 'drop' },
          coverage: { ...PREVIEW_SUMMARY.bundle.rangeCoverage.coverage, unexpected: 'drop' },
        },
        avatarAvailability: {
          ...PREVIEW_SUMMARY.bundle.avatarAvailability,
          unexpected: 'drop',
        },
      },
    },
  } as unknown as AdminHistoryImportPreviewResource;
  const committedWithExtras = {
    ...COMMITTED_RESOURCE,
    expiresAt: PREVIEW_RESOURCE.expiresAt,
    unexpected: 'drop',
    summary: { ...COMMIT_SUMMARY, unexpected: 'drop' },
  } as unknown as AdminHistoryImportCommittedResource;
  const reads: Record<string, AdminHistoryImportResource> = {
    [IMPORT_ID]: previewWithExtras,
    committed: committedWithExtras,
  };
  let committedRead = false;
  const app = await appWithHistoryImportOperations(t, {
    async create(input) {
      createdInputs.push(input);
      return previewWithExtras;
    },
    get(importId) {
      if (importId === 'committed') {
        committedRead = true;
        return committedWithExtras;
      }
      return reads[importId] ?? previewWithExtras;
    },
    async commit() {
      committedRead = false;
      return committedWithExtras;
    },
  });

  const upload = await app.inject({
    method: 'POST',
    url: `${COLLECTION_URL}?accountId=${ACCOUNT_ID}`,
    headers: { ...AUTHORIZATION, 'content-type': ZIP_CONTENT_TYPE },
    payload: RAW_ZIP_BYTES,
  });
  assert.equal(upload.statusCode, 201, upload.body);
  assert.match(upload.headers['content-type'] ?? '', /^application\/json/);
  assert.equal(
    upload.headers.location,
    `${COLLECTION_URL}/${encodeURIComponent(IMPORT_ID)}`,
    'the created preview advertises its admin-root-prefixed Location',
  );
  const uploadBody = upload.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(uploadBody).sort(), PREVIEW_KEYS);
  assert.deepEqual(uploadBody, PREVIEW_RESOURCE);
  assert.deepEqual(Object.keys(uploadBody['summary'] as object).sort(), PREVIEW_SUMMARY_KEYS);
  assert.equal(createdInputs.length, 1);
  assert.equal(createdInputs[0]?.accountId, ACCOUNT_ID);
  assert.ok(Buffer.isBuffer(createdInputs[0]?.zipBytes), 'raw ZIP bytes reach the owner as a Buffer');
  assert.deepEqual(createdInputs[0]?.zipBytes, RAW_ZIP_BYTES);

  const previewRead = await app.inject({
    method: 'GET',
    url: `${COLLECTION_URL}/${encodeURIComponent(IMPORT_ID)}`,
    headers: AUTHORIZATION,
  });
  assert.equal(previewRead.statusCode, 200, previewRead.body);
  assert.match(previewRead.headers['content-type'] ?? '', /^application\/json/);
  assert.deepEqual(Object.keys(previewRead.json() as object).sort(), PREVIEW_KEYS);
  assert.deepEqual(previewRead.json(), PREVIEW_RESOURCE);
  const previewReadSummary = (previewRead.json() as Record<string, unknown>)['summary'] as Record<
    string,
    unknown
  >;
  assert.deepEqual(Object.keys(previewReadSummary).sort(), PREVIEW_SUMMARY_KEYS);
  const previewReadBundle = previewReadSummary['bundle'] as Record<string, unknown>;
  assert.deepEqual(previewReadBundle['rangeCoverage'], PREVIEW_SUMMARY.bundle.rangeCoverage);
  assert.deepEqual(previewReadBundle['avatarAvailability'], PREVIEW_SUMMARY.bundle.avatarAvailability);

  const commit = await app.inject({
    method: 'POST',
    url: `${COLLECTION_URL}/${encodeURIComponent(IMPORT_ID)}/commits`,
    headers: AUTHORIZATION,
  });
  assert.equal(commit.statusCode, 200, commit.body);
  assert.match(commit.headers['content-type'] ?? '', /^application\/json/);
  const committedBody = commit.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(committedBody).sort(), COMMITTED_KEYS);
  assert.deepEqual(committedBody, COMMITTED_RESOURCE);
  assert.deepEqual(Object.keys(committedBody['summary'] as object).sort(), COMMIT_SUMMARY_KEYS);

  const committedReadResponse = await app.inject({
    method: 'GET',
    url: `${COLLECTION_URL}/committed`,
    headers: AUTHORIZATION,
  });
  assert.equal(committedReadResponse.statusCode, 200, committedReadResponse.body);
  assert.equal(committedRead, true);
  const committedReadBody = committedReadResponse.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(committedReadBody).sort(), COMMITTED_KEYS);
  assert.deepEqual(committedReadBody, COMMITTED_RESOURCE);
});

test('history-import request validation returns the standard 400 envelope before any handler and writes no error log', async (t) => {
  const logger = new CollectingLogger();
  const calls: string[] = [];
  const app = await appWithHistoryImportOperations(
    t,
    {
      async create() {
        calls.push('createHistoryImport');
        return PREVIEW_RESOURCE;
      },
      get() {
        calls.push('getHistoryImport');
        return PREVIEW_RESOURCE;
      },
      async commit() {
        calls.push('commitHistoryImport');
        return COMMITTED_RESOURCE;
      },
    },
    { logger },
  );
  const upload = (query: string, payload: Buffer = RAW_ZIP_BYTES) =>
    app.inject({
      method: 'POST',
      url: `${COLLECTION_URL}${query}`,
      headers: { ...AUTHORIZATION, 'content-type': ZIP_CONTENT_TYPE },
      payload,
    });
  const get = (url: string) =>
    app.inject({ method: 'GET', url, headers: AUTHORIZATION });
  const commit = (url: string, payload?: string) =>
    app.inject({
      method: 'POST',
      url,
      headers: {
        ...AUTHORIZATION,
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(payload === undefined ? {} : { payload }),
    });
  const assertValidation = (
    response: Awaited<ReturnType<typeof get>>,
    label: string,
  ): void => {
    assert.equal(response.statusCode, 400, `${label}: ${response.body}`);
    assert.match(response.headers['content-type'] ?? '', /^application\/json/);
    assert.ok(
      isStandardValidationError(response.json()),
      `${label} answers the standard validation envelope: ${response.body}`,
    );
  };

  for (const query of [
    '?accountId=account-1&accountId=account-1',
    '?accountId=account-1&accountId=account-2',
    '?accountId%5B%5D=account-1',
    '?accountId%5B0%5D=account-1',
    '?unexpected=1',
    '?accountId=account-1&unexpected=1',
  ]) {
    assertValidation(await upload(query), `POST ${COLLECTION_URL}${query}`);
  }

  for (const url of [
    `${COLLECTION_URL}/%20`,
    `${COLLECTION_URL}/${encodeURIComponent(IMPORT_ID)}?unexpected=1`,
    `${COLLECTION_URL}/${encodeURIComponent(IMPORT_ID)}?importId=one`,
    `${COLLECTION_URL}/${encodeURIComponent(IMPORT_ID)}?importId=one&importId=two`,
    `${COLLECTION_URL}/${encodeURIComponent(IMPORT_ID)}?accountId=account-1`,
  ]) {
    assertValidation(await get(url), `GET ${url}`);
  }

  for (const url of [
    `${COLLECTION_URL}/%20/commits`,
    `${COLLECTION_URL}/${encodeURIComponent(IMPORT_ID)}/commits?unexpected=1`,
    `${COLLECTION_URL}/${encodeURIComponent(IMPORT_ID)}/commits?importId=one`,
    `${COLLECTION_URL}/${encodeURIComponent(IMPORT_ID)}/commits?accountId=account-1`,
  ]) {
    assertValidation(await commit(url), `POST ${url}`);
  }
  for (const payload of [
    '[]',
    'null',
    'true',
    '"commit"',
    '42',
    '{"unexpected":true}',
    '{"importId":"import-one"}',
  ]) {
    assertValidation(
      await commit(`${COLLECTION_URL}/${encodeURIComponent(IMPORT_ID)}/commits`, payload),
      `POST ${COLLECTION_URL}/{importId}/commits ${payload}`,
    );
  }

  assert.deepEqual(calls, [], 'no invalid request reaches a history-import handler');
  assert.deepEqual(
    logger.entries.filter((entry) => entry.level === 'error'),
    [],
    'expected validation failures are not logged as unexpected server errors',
  );
});

test('history-import domain outcomes keep their status, message and error envelope while ZIP handling stays in its owners', async (t) => {
  const logger = new CollectingLogger();
  const MALFORMED = Buffer.from('not a zip');
  const OVER_BUDGET = Buffer.from('over budget');
  const createCalls: AdminHistoryImportCreateInput[] = [];
  let getCalls = 0;
  let commitCalls = 0;
  const app = await appWithHistoryImportOperations(
    t,
    {
      async create(input) {
        createCalls.push(input);
        const raw = Buffer.from(input.zipBytes);
        if (raw.equals(MALFORMED)) {
          throw new AdminHttpError(400, 'history bundle is not a ZIP archive');
        }
        if (raw.equals(OVER_BUDGET)) {
          throw new AdminHttpError(
            413,
            'history bundle exceeds an archive budget: archive-manifest-limit',
          );
        }
        if (input.accountId !== undefined && input.accountId.trim() === '') {
          throw new AdminHttpError(400, 'accountId must be a non-empty string');
        }
        switch (input.accountId) {
          case undefined:
            throw new AdminHttpError(
              400,
              'multiple connected history accounts; choose one with the accountId query parameter: account-1, account-2',
            );
          case 'missing-account':
            throw new AdminHttpError(404, 'no such silo account: missing-account');
          case 'other-extension':
            throw new AdminHttpError(
              400,
              'silo account other-extension is not a history account',
            );
          case 'disconnected':
            throw new AdminHttpError(400, 'silo account disconnected is not connected');
          default:
            return PREVIEW_RESOURCE;
        }
      },
      get(importId) {
        getCalls += 1;
        if (importId === 'expired') {
          throw new AdminHttpError(
            404,
            'history import expired expired; upload the bundle again to preview it',
          );
        }
        throw new AdminHttpError(404, `no such history import: ${importId}`);
      },
      async commit(importId) {
        commitCalls += 1;
        if (importId === 'committed') {
          throw new AdminHttpError(
            409,
            `history import ${importId} was already committed`,
          );
        }
        throw new AdminHttpError(404, `no such history import: ${importId}`);
      },
    },
    { logger },
  );
  const upload = (
    bytes: Buffer,
    query = `?accountId=${ACCOUNT_ID}`,
    headers: Record<string, string> = {},
  ) =>
    app.inject({
      method: 'POST',
      url: `${COLLECTION_URL}${query}`,
      headers: { ...AUTHORIZATION, 'content-type': ZIP_CONTENT_TYPE, ...headers },
      payload: bytes,
    });

  for (const [contentType, payload, label] of [
    ['application/json', '{}', 'JSON'],
    ['text/plain', 'hello', 'text'],
  ] as const) {
    const wrongMedia = await upload(Buffer.from(payload), `?accountId=${ACCOUNT_ID}`, {
      'content-type': contentType,
    });
    assert.equal(wrongMedia.statusCode, 415, label);
    assert.ok(
      isDomainError(
        wrongMedia.json(),
        415,
        'Unsupported Media Type',
        'history import requires an application/zip request body',
      ),
      `${label}: ${wrongMedia.body}`,
    );
  }
  const unknownMedia = await upload(Buffer.from('<x/>'), `?accountId=${ACCOUNT_ID}`, {
    'content-type': 'application/xml',
  });
  assert.equal(unknownMedia.statusCode, 415);
  assert.deepEqual(unknownMedia.json(), {
    statusCode: 415,
    error: 'Unsupported Media Type',
    code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE',
    message: 'Unsupported Media Type',
  });
  assert.equal(createCalls.length, 0, 'wrong media types never reach the history-import owner');

  const bodies = [
    { bytes: RAW_ZIP_BYTES, query: `?accountId=${ACCOUNT_ID}`, status: 201 },
    { bytes: RAW_ZIP_BYTES, query: '', status: 400 },
    { bytes: RAW_ZIP_BYTES, query: '?accountId=', status: 400 },
    { bytes: RAW_ZIP_BYTES, query: '?accountId=%20%20', status: 400 },
    { bytes: RAW_ZIP_BYTES, query: '?accountId=missing-account', status: 404 },
    { bytes: RAW_ZIP_BYTES, query: '?accountId=other-extension', status: 400 },
    { bytes: RAW_ZIP_BYTES, query: '?accountId=disconnected', status: 400 },
    { bytes: MALFORMED, query: `?accountId=${ACCOUNT_ID}`, status: 400 },
    { bytes: OVER_BUDGET, query: `?accountId=${ACCOUNT_ID}`, status: 413 },
  ] as const;
  for (const { bytes, query, status } of bodies) {
    const response = await upload(bytes, query);
    assert.equal(response.statusCode, status, `${query}: ${response.body}`);
    if (status === 201) {
      assert.deepEqual(response.json(), PREVIEW_RESOURCE);
      continue;
    }
    assert.ok(
      isDomainError(response.json(), status, statusText(status), expectedMessage(query, bytes)),
      `${query}: ${response.body}`,
    );
  }

  const oversized = await upload(
    Buffer.alloc(HISTORY_IMPORT_MAX_COMPRESSED_BYTES + 1),
    `?accountId=${ACCOUNT_ID}`,
  );
  assert.equal(oversized.statusCode, 413);
  const oversizedBody = oversized.json() as Record<string, unknown>;
  assert.equal(oversizedBody['statusCode'], 413);
  assert.equal(oversizedBody['error'], 'Payload Too Large');
  assert.equal(typeof oversizedBody['message'], 'string');
  assert.equal(
    createCalls.length,
    9,
    'an oversize compressed body is rejected by the route body limit before the handler',
  );

  const missing = await app.inject({
    method: 'GET',
    url: `${COLLECTION_URL}/missing`,
    headers: AUTHORIZATION,
  });
  assert.equal(missing.statusCode, 404);
  assert.ok(
    isDomainError(missing.json(), 404, 'Not Found', 'no such history import: missing'),
  );
  const expired = await app.inject({
    method: 'GET',
    url: `${COLLECTION_URL}/expired`,
    headers: AUTHORIZATION,
  });
  assert.equal(expired.statusCode, 404);
  assert.ok(
    isDomainError(
      expired.json(),
      404,
      'Not Found',
      'history import expired expired; upload the bundle again to preview it',
    ),
  );
  assert.equal(getCalls, 2);

  const repeated = await app.inject({
    method: 'POST',
    url: `${COLLECTION_URL}/committed/commits`,
    headers: AUTHORIZATION,
  });
  assert.equal(repeated.statusCode, 409);
  assert.ok(
    isDomainError(
      repeated.json(),
      409,
      'Conflict',
      'history import committed was already committed',
    ),
  );
  const missingCommit = await app.inject({
    method: 'POST',
    url: `${COLLECTION_URL}/missing/commits`,
    headers: AUTHORIZATION,
  });
  assert.equal(missingCommit.statusCode, 404);
  assert.ok(
    isDomainError(missingCommit.json(), 404, 'Not Found', 'no such history import: missing'),
  );
  assert.equal(commitCalls, 2);

  for (const request of [
    { method: 'GET' as const, url: `${COLLECTION_URL}/missing` },
    { method: 'POST' as const, url: `${COLLECTION_URL}/missing/commits` },
  ]) {
    const unauthorized = await app.inject(request);
    assert.equal(unauthorized.statusCode, 401);
    assert.ok(isDomainError(unauthorized.json(), 401, 'Unauthorized', 'unauthorized'));
  }
  const unauthorizedUpload = await app.inject({
    method: 'POST',
    url: COLLECTION_URL,
    headers: { 'content-type': ZIP_CONTENT_TYPE },
    payload: RAW_ZIP_BYTES,
  });
  assert.equal(unauthorizedUpload.statusCode, 401);
  assert.equal(
    createCalls.length,
    9,
    'authentication runs before the raw upload handler',
  );

  assert.deepEqual(
    logger.entries.filter((entry) => entry.level === 'error'),
    [],
    'domain outcomes are never logged as unexpected server errors',
  );
});

test('telegram history import lives only at /api/telegram/imports and the old /api/telegram-imports paths answer the standard 404', async (t) => {
  const newCollectionUrl = '/admin/api/telegram/imports';
  const oldCollectionUrl = '/admin/api/telegram-imports';
  let createCalls = 0;
  let getCalls = 0;
  let commitCalls = 0;
  const app = await appWithHistoryImportOperations(t, {
    async create() {
      createCalls += 1;
      return PREVIEW_RESOURCE;
    },
    get() {
      getCalls += 1;
      return PREVIEW_RESOURCE;
    },
    async commit() {
      commitCalls += 1;
      return COMMITTED_RESOURCE;
    },
  });

  const upload = await app.inject({
    method: 'POST',
    url: `${newCollectionUrl}?accountId=${ACCOUNT_ID}`,
    headers: { ...AUTHORIZATION, 'content-type': ZIP_CONTENT_TYPE },
    payload: RAW_ZIP_BYTES,
  });
  assert.equal(upload.statusCode, 201, upload.body);
  assert.equal(
    upload.headers.location,
    `${newCollectionUrl}/${encodeURIComponent(IMPORT_ID)}`,
    'creation advertises the new admin-root-prefixed resource address',
  );
  const location = upload.headers.location as string;
  const read = await app.inject({ method: 'GET', url: location, headers: AUTHORIZATION });
  assert.equal(read.statusCode, 200, read.body);
  assert.deepEqual(read.json(), PREVIEW_RESOURCE);
  const commit = await app.inject({
    method: 'POST',
    url: `${location}/commits`,
    headers: AUTHORIZATION,
  });
  assert.equal(commit.statusCode, 200, commit.body);
  assert.deepEqual(commit.json(), COMMITTED_RESOURCE);
  assert.deepEqual(
    { createCalls, getCalls, commitCalls },
    { createCalls: 1, getCalls: 1, commitCalls: 1 },
  );

  const oldRequests = [
    {
      method: 'POST' as const,
      url: `${oldCollectionUrl}?accountId=${ACCOUNT_ID}`,
      headers: { ...AUTHORIZATION, 'content-type': ZIP_CONTENT_TYPE },
      payload: RAW_ZIP_BYTES,
    },
    { method: 'GET' as const, url: oldCollectionUrl, headers: AUTHORIZATION },
    { method: 'GET' as const, url: `${oldCollectionUrl}/missing`, headers: AUTHORIZATION },
    {
      method: 'POST' as const,
      url: `${oldCollectionUrl}/missing/commits`,
      headers: AUTHORIZATION,
    },
  ];
  for (const request of oldRequests) {
    const response = await app.inject(request);
    assert.equal(response.statusCode, 404, `${request.method} ${request.url}: ${response.body}`);
    assert.equal(response.headers['allow'], undefined, 'an unknown route allows no method');
    assert.equal(response.headers.location, undefined, 'an old path never redirects to the new one');
    assert.deepEqual(response.json(), {
      statusCode: 404,
      error: 'Not Found',
      message: `Route ${request.method}:${request.url} not found`,
    });
  }
  assert.deepEqual(
    { createCalls, getCalls, commitCalls },
    { createCalls: 1, getCalls: 1, commitCalls: 1 },
    'requests to removed paths never reach a history-import handler',
  );
});

function statusText(status: number): string {
  switch (status) {
    case 400:
      return 'Bad Request';
    case 404:
      return 'Not Found';
    case 413:
      return 'Payload Too Large';
    default:
      throw new Error(`unexpected status ${status}`);
  }
}

function expectedMessage(query: string, bytes: Buffer): string {
  if (bytes.equals(Buffer.from('not a zip'))) {
    return 'history bundle is not a ZIP archive';
  }
  if (bytes.equals(Buffer.from('over budget'))) {
    return 'history bundle exceeds an archive budget: archive-manifest-limit';
  }
  switch (query) {
    case '':
      return 'multiple connected history accounts; choose one with the accountId query parameter: account-1, account-2';
    case '?accountId=':
    case '?accountId=%20%20':
      return 'accountId must be a non-empty string';
    case '?accountId=missing-account':
      return 'no such silo account: missing-account';
    case '?accountId=other-extension':
      return 'silo account other-extension is not a history account';
    case '?accountId=disconnected':
      return 'silo account disconnected is not connected';
    default:
      throw new Error(`unexpected upload query ${query}`);
  }
}
