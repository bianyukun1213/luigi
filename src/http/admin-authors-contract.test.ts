import { test } from 'node:test';
import assert from 'node:assert/strict';

import { stubAdminSurface } from '../fixtures/admin-surface.ts';
import { CollectingLogger } from '../fixtures/test-doubles.ts';
import { AdminHttpError } from './admin/errors.ts';
import type { AdminAuthorRefreshResponse, AdminAuthorView } from './admin/authors.ts';
import type { AdminExtensionView } from './admin/surface.ts';
import { buildHttpApp } from './app.ts';
import type { SourcePageRenderer } from './app.ts';

/**
 * Ticket 75: the Extensions, own-sites and Authors route schemas own request
 * validation, response serialization and the generated contract on the
 * assembled Fastify application.
 */

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

const TOKEN = 'management-secret';
const AUTHORIZATION = { authorization: `Bearer ${TOKEN}` };

const AUTHOR_KEYS = [
  'authorIdentity',
  'authorNativeId',
  'avatarUrl',
  'avatarVersion',
  'createdAt',
  'displayName',
  'extensionId',
  'handle',
  'id',
  'profileUrl',
  'refresh',
  'updatedAt',
];

const REFRESH_STATE_KEYS = [
  'consecutiveFailures',
  'lastAttemptAt',
  'lastError',
  'lastSuccessAt',
  'nextDueAt',
  'state',
  'unavailableAt',
];

const REFRESH_RESULT_KEYS = [
  'author',
  'authorId',
  'authorIdentity',
  'authorNativeId',
  'avatar',
  'extensionId',
  'ok',
  'outcome',
  'profileChanged',
  'reason',
  'trigger',
  'updatedPages',
];

function authorView(overrides: Partial<AdminAuthorView> = {}): AdminAuthorView {
  return {
    id: 'author-1',
    extensionId: 'fake',
    authorNativeId: 'bob-native',
    authorIdentity: 'fake:bob',
    displayName: 'Bob B.',
    handle: '@bob@fake.example',
    profileUrl: 'https://fake.example/@bob',
    avatarUrl: 'https://cdn.example/avatars/bob-3.png',
    avatarVersion: 3,
    refresh: {
      state: 'retrying',
      lastAttemptAt: '2026-01-02T00:00:00.000Z',
      lastSuccessAt: '2026-01-01T00:00:00.000Z',
      nextDueAt: '2026-01-02T00:05:00.000Z',
      consecutiveFailures: 2,
      lastError: 'the silo answered 503',
      unavailableAt: null,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

const extensions: AdminExtensionView[] = [
  {
    id: 'fake',
    displayName: 'Fake Application',
    credentialFlow: { kind: 'pasteToken', label: 'Access token', hint: 'Paste the token.' },
  },
  {
    id: 'minimal',
    displayName: 'Minimal Application',
    credentialFlow: { kind: 'pasteToken', label: 'Token' },
  },
  {
    id: 'oauth',
    displayName: 'OAuth Application',
    credentialFlow: {
      kind: 'redirect',
      startUrl: 'https://auth.example/authorize',
      scopes: ['read:accounts', 'write:posts'],
    },
  },
  {
    id: 'bot',
    displayName: 'Bot Application',
    credentialFlow: {
      kind: 'pasteBotToken',
      label: 'Bot token',
      hint: 'Create one through BotFather.',
      registrationUrl: 'https://t.me/BotFather',
    },
  },
];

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

test('extension, own-site and author responses serialize only declared fields with explicit nullable and optional values', async (t) => {
  const fullAuthor = authorView();
  const minimalAuthor = authorView({
    id: 'author-min',
    extensionId: 'chat',
    authorNativeId: '501',
    authorIdentity: 'chat:501',
    displayName: null,
    handle: null,
    profileUrl: null,
    avatarUrl: null,
    avatarVersion: 0,
    refresh: {
      state: 'never',
      lastAttemptAt: null,
      lastSuccessAt: null,
      nextDueAt: null,
      consecutiveFailures: 0,
      lastError: null,
      unavailableAt: null,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  const unavailableAuthor = authorView({
    id: 'author-unavailable',
    authorNativeId: 'ghost-native',
    authorIdentity: 'fake:ghost',
    displayName: 'Ghost',
    handle: null,
    profileUrl: null,
    avatarUrl: null,
    avatarVersion: 1,
    refresh: {
      state: 'unavailable',
      lastAttemptAt: '2026-01-02T00:00:00.000Z',
      lastSuccessAt: null,
      nextDueAt: null,
      consecutiveFailures: 0,
      lastError: null,
      unavailableAt: '2026-01-02T00:00:00.000Z',
    },
  });
  const successResult: AdminAuthorRefreshResponse = {
    ok: true,
    outcome: 'updated',
    trigger: 'manual',
    extensionId: 'fake',
    authorId: fullAuthor.id,
    authorNativeId: fullAuthor.authorNativeId,
    authorIdentity: fullAuthor.authorIdentity,
    updatedPages: 3,
    profileChanged: true,
    avatar: { outcome: 'enqueued', mode: 'upload', jobId: 'job-1', version: 4 },
    reason: null,
    author: fullAuthor,
  };
  const failedResult: AdminAuthorRefreshResponse = {
    ok: false,
    outcome: 'unavailable',
    trigger: 'manual',
    extensionId: 'fake',
    authorId: unavailableAuthor.id,
    authorNativeId: unavailableAuthor.authorNativeId,
    authorIdentity: unavailableAuthor.authorIdentity,
    updatedPages: 0,
    profileChanged: false,
    avatar: { outcome: 'skipped', reason: 'avatar storage is not configured' },
    reason: 'the silo reports this author as unavailable',
    author: unavailableAuthor,
  };
  const receivedFilters: Array<string | undefined> = [];
  const admin = stubAdminSurface({
    ownSites: ['own.example', 'second.example'],
    listExtensionViews() {
      return [
        { ...extensions[0]!, unexpected: 'drop' } as AdminExtensionView,
        extensions[1]!,
        extensions[2]!,
        extensions[3]!,
      ];
    },
    async listAuthorViews(rawFilter) {
      receivedFilters.push(rawFilter);
      return [
        {
          ...fullAuthor,
          unexpected: 'drop',
          refresh: { ...fullAuthor.refresh, unexpected: 'drop' },
        } as AdminAuthorView,
        minimalAuthor,
      ];
    },
    async getAuthorView(id) {
      return id === fullAuthor.id ? fullAuthor : undefined;
    },
    async refreshAuthor(id) {
      if (id === fullAuthor.id) {
        return {
          ...successResult,
          unexpected: 'drop',
          author: { ...fullAuthor, unexpected: 'drop' },
        } as AdminAuthorRefreshResponse;
      }
      if (id === unavailableAuthor.id) return failedResult;
      throw new AdminHttpError(404, `no such author: ${id}`);
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin });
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

  const listedExtensions = await get('/admin/api/extensions');
  assert.equal(listedExtensions.statusCode, 200);
  const extensionBody = listedExtensions.json() as { items: Array<Record<string, unknown>> };
  assert.deepEqual(Object.keys(extensionBody), ['items']);
  assert.deepEqual(extensionBody.items, extensions);
  for (const item of extensionBody.items) {
    assert.deepEqual(Object.keys(item).sort(), ['credentialFlow', 'displayName', 'id']);
  }
  assert.deepEqual(
    Object.keys(extensionBody.items[1]?.['credentialFlow'] as object).sort(),
    ['kind', 'label'],
    'an absent optional hint stays off the wire',
  );

  const singleExtension = await get('/admin/api/extensions/oauth');
  assert.equal(singleExtension.statusCode, 200);
  assert.deepEqual(singleExtension.json(), extensions[2]);

  const missingExtension = await get('/admin/api/extensions/missing');
  assert.equal(missingExtension.statusCode, 404);
  assert.deepEqual(missingExtension.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no extension registered: missing',
  });

  const ownSites = await get('/admin/api/own-sites');
  assert.equal(ownSites.statusCode, 200);
  assert.deepEqual(ownSites.json(), {
    items: [{ domain: 'own.example' }, { domain: 'second.example' }],
  });
  const ownSitesBody = ownSites.json() as { items: Array<Record<string, unknown>> };
  for (const item of ownSitesBody.items) {
    assert.deepEqual(Object.keys(item), ['domain']);
  }

  const authors = await get('/admin/api/authors');
  assert.equal(authors.statusCode, 200);
  const authorsBody = authors.json() as { items: Array<Record<string, unknown>> };
  assert.deepEqual(Object.keys(authorsBody), ['items']);
  assert.deepEqual(authorsBody.items, [fullAuthor, minimalAuthor]);
  assert.deepEqual(Object.keys(authorsBody.items[0] ?? {}).sort(), [...AUTHOR_KEYS].sort());
  assert.deepEqual(
    Object.keys(authorsBody.items[0]?.['refresh'] as object).sort(),
    [...REFRESH_STATE_KEYS].sort(),
  );
  assert.equal(authorsBody.items[1]?.['displayName'], null);
  assert.equal(authorsBody.items[1]?.['handle'], null);
  assert.equal(authorsBody.items[1]?.['profileUrl'], null);
  assert.equal(authorsBody.items[1]?.['avatarUrl'], null);
  const minimalRefresh = authorsBody.items[1]?.['refresh'] as Record<string, unknown>;
  for (const nullable of [
    'lastAttemptAt',
    'lastSuccessAt',
    'nextDueAt',
    'lastError',
    'unavailableAt',
  ]) {
    assert.equal(minimalRefresh[nullable], null, `${nullable} is an explicit null`);
  }
  assert.equal(receivedFilters.length, 1);
  assert.equal(receivedFilters[0], undefined);

  // Surrounding whitespace passes the non-blank schema untouched; the raw
  // filter reaches the application, which owns trimming and filtering.
  const paddedFilter = await get('/admin/api/authors?extensionId=%20fake%20');
  assert.equal(paddedFilter.statusCode, 200);
  assert.equal(receivedFilters.at(-1), ' fake ');
  const plainFilter = await get('/admin/api/authors?extensionId=fake');
  assert.equal(plainFilter.statusCode, 200);
  assert.equal(receivedFilters.at(-1), 'fake');

  const singleAuthor = await get('/admin/api/authors/author-1');
  assert.equal(singleAuthor.statusCode, 200);
  assert.deepEqual(singleAuthor.json(), fullAuthor);
  assert.deepEqual(Object.keys(singleAuthor.json() as object).sort(), [...AUTHOR_KEYS].sort());

  const missingAuthor = await get('/admin/api/authors/missing');
  assert.equal(missingAuthor.statusCode, 404);
  assert.deepEqual(missingAuthor.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such author: missing',
  });

  const refreshed = await post('/admin/api/authors/author-1/refreshes');
  assert.equal(refreshed.statusCode, 200);
  const refreshedBody = refreshed.json() as Record<string, unknown>;
  assert.deepEqual(refreshedBody, successResult);
  assert.deepEqual(Object.keys(refreshedBody).sort(), [...REFRESH_RESULT_KEYS].sort());
  assert.deepEqual(
    Object.keys(refreshedBody['avatar'] as object).sort(),
    ['jobId', 'mode', 'outcome', 'version'],
  );
  assert.deepEqual(
    Object.keys((refreshedBody['author'] as Record<string, unknown>)['refresh'] as object).sort(),
    [...REFRESH_STATE_KEYS].sort(),
  );

  const refreshedWithEmptyObject = await post('/admin/api/authors/author-1/refreshes', '{}');
  assert.equal(refreshedWithEmptyObject.statusCode, 200);
  assert.deepEqual(refreshedWithEmptyObject.json(), successResult);

  const failed = await post('/admin/api/authors/author-unavailable/refreshes');
  assert.equal(failed.statusCode, 200);
  const failedBody = failed.json() as Record<string, unknown>;
  assert.deepEqual(failedBody, failedResult);
  assert.equal(failedBody['ok'], false);
  assert.equal(failedBody['outcome'], 'unavailable');
  assert.equal(failedBody['reason'], 'the silo reports this author as unavailable');
  assert.deepEqual(Object.keys(failedBody['avatar'] as object).sort(), ['outcome', 'reason']);
  const updatedAuthor = failedBody['author'] as Record<string, unknown>;
  assert.deepEqual(updatedAuthor, unavailableAuthor);
  const updatedRefresh = updatedAuthor['refresh'] as Record<string, unknown>;
  assert.equal(updatedRefresh['state'], 'unavailable');
  assert.equal(updatedRefresh['unavailableAt'], '2026-01-02T00:00:00.000Z');

  const missingRefresh = await post('/admin/api/authors/missing/refreshes');
  assert.equal(missingRefresh.statusCode, 404);
  assert.deepEqual(missingRefresh.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such author: missing',
  });
});

test('extension, own-site and author request validation rejects unknown query keys, repeated filters, blank identifiers and closed refresh bodies before any handler', async (t) => {
  const logger = new CollectingLogger();
  const calls: string[] = [];
  const author = authorView();
  const result: AdminAuthorRefreshResponse = {
    ok: false,
    outcome: 'rejected',
    trigger: 'manual',
    extensionId: author.extensionId,
    authorId: author.id,
    authorNativeId: author.authorNativeId,
    authorIdentity: author.authorIdentity,
    updatedPages: 0,
    profileChanged: false,
    avatar: { outcome: 'skipped' },
    reason: 'author has no live source page to refresh',
    author,
  };
  const admin = stubAdminSurface({
    ownSites: ['own.example'],
    listExtensionViews() {
      calls.push('listExtensionViews');
      return extensions;
    },
    async listAuthorViews(rawFilter) {
      calls.push(`listAuthorViews:${rawFilter ?? ''}`);
      return [author];
    },
    async getAuthorView(id) {
      calls.push(`getAuthorView:${id}`);
      return author;
    },
    async refreshAuthor(id) {
      calls.push(`refreshAuthor:${id}`);
      return result;
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin, logger });
  t.after(() => app.close());

  const invalidRequests: Array<{ method: 'GET' | 'POST'; url: string; payload?: string }> = [
    { method: 'GET', url: '/admin/api/extensions?unexpected=1' },
    { method: 'GET', url: '/admin/api/extensions?x=1&x=2' },
    { method: 'GET', url: '/admin/api/extensions/fake?unexpected=1' },
    { method: 'GET', url: '/admin/api/extensions/%20' },
    { method: 'GET', url: '/admin/api/own-sites?unexpected=1' },
    { method: 'GET', url: '/admin/api/own-sites?domain=own.example' },
    { method: 'GET', url: '/admin/api/own-sites?domain=own.example&domain=second.example' },
    { method: 'GET', url: '/admin/api/authors?unexpected=1' },
    { method: 'GET', url: '/admin/api/authors?extension=chat' },
    { method: 'GET', url: '/admin/api/authors?extension=chat&extensionId=fake' },
    { method: 'GET', url: '/admin/api/authors?extensionId=fake&extensionId=chat' },
    { method: 'GET', url: '/admin/api/authors?extensionId=' },
    { method: 'GET', url: '/admin/api/authors?extensionId=%20' },
    { method: 'GET', url: '/admin/api/authors?extensionId=%20%09' },
    { method: 'GET', url: '/admin/api/authors/%20' },
    { method: 'GET', url: '/admin/api/authors/author-1?unexpected=1' },
    { method: 'GET', url: '/admin/api/authors/author-1?extensionId=a&extensionId=b' },
    {
      method: 'POST',
      url: '/admin/api/authors/author-1/refreshes?unexpected=1',
    },
    {
      method: 'POST',
      url: '/admin/api/authors/author-1/refreshes?extensionId=a&extensionId=b',
    },
    { method: 'POST', url: '/admin/api/authors/%20/refreshes' },
    { method: 'POST', url: '/admin/api/authors/author-1/refreshes', payload: '[]' },
    { method: 'POST', url: '/admin/api/authors/author-1/refreshes', payload: 'null' },
    { method: 'POST', url: '/admin/api/authors/author-1/refreshes', payload: 'true' },
    { method: 'POST', url: '/admin/api/authors/author-1/refreshes', payload: '"value"' },
    { method: 'POST', url: '/admin/api/authors/author-1/refreshes', payload: '42' },
    {
      method: 'POST',
      url: '/admin/api/authors/author-1/refreshes',
      payload: '{"unexpected":true}',
    },
    {
      method: 'POST',
      url: '/admin/api/authors/author-1/refreshes',
      payload: '{"force":true}',
    },
  ];
  for (const request of invalidRequests) {
    const response = await app.inject({
      method: request.method,
      url: request.url,
      headers: {
        ...AUTHORIZATION,
        ...(request.payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(request.payload === undefined ? {} : { payload: request.payload }),
    });
    const label = `${request.method} ${request.url} ${request.payload ?? ''}`;
    assert.equal(response.statusCode, 400, `${label}: ${response.body}`);
    assert.ok(
      isStandardValidationError(response.json()),
      `${label} answers the standard validation envelope: ${response.body}`,
    );
  }

  assert.deepEqual(calls, [], 'no invalid request reaches an extension, own-site or author operation');
  assert.deepEqual(
    logger.entries.filter((entry) => entry.level === 'error'),
    [],
    'expected validation failures are not logged as unexpected server errors',
  );
});
