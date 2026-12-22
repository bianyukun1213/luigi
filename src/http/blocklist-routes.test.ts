import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BlocklistValidationError, formatChannelScope } from '../core/blocklist.ts';
import type { BlocklistEntryInput } from '../core/blocklist.ts';
import type {
  AccountBlocklistEntryRecord,
  AddBlocklistEntryResult,
} from '../repository/interface.ts';
import { CollectingLogger } from '../fixtures/test-doubles.ts';
import { AdminAuthenticator } from './admin/auth.ts';
import type { AdminRouteSurface } from './admin/surface.ts';
import type { SourcePageRenderer } from './app.ts';
import { buildHttpApp } from './app.ts';

/**
 * The Blocklist resource routes registered on the protected Fastify plugin.
 * Focused `inject()` checks pin the RESTful contract, strict JSON schema types,
 * encoded composite-key addressing, standard error envelopes, legacy route
 * removal and the configured administration prefix.
 */

const TOKEN = 'management-secret';

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

interface StubCalls {
  readonly list: (string | undefined)[];
  readonly add: BlocklistEntryInput[];
  readonly remove: BlocklistEntryInput[];
}

interface AdminStub {
  admin: AdminRouteSurface;
  readonly calls: StubCalls;
  readonly entries: AccountBlocklistEntryRecord[];
  failWith: Error | undefined;
}

function adminStub(adminRoot = '/admin'): AdminStub {
  const calls: StubCalls = { list: [], add: [], remove: [] };
  const entries: AccountBlocklistEntryRecord[] = [];
  const stub: AdminStub = {
    calls,
    entries,
    failWith: undefined,
    admin: undefined as unknown as AdminRouteSurface,
  };

  const validate = (input: BlocklistEntryInput): void => {
    if (input.scope.trim() === '') {
      throw new BlocklistValidationError('scope is required and must be a non-empty string');
    }
    if (input.scope === 'invalid') {
      throw new BlocklistValidationError(
        'scope must be "<extensionId>:<channelKey>", for example "chat:channel:-1001111"',
      );
    }
    const colon = input.scope.indexOf(':');
    if (colon !== -1) {
      const extensionId = input.scope.slice(0, colon);
      const channelKey = input.scope.slice(colon + 1);
      if (extensionId.trim() === '' || /\s/.test(extensionId)) {
        throw new BlocklistValidationError(
          'scope is malformed: the extension id is empty or contains whitespace',
        );
      }
      if (channelKey.trim() === '') {
        throw new BlocklistValidationError('scope is malformed: the channel key is missing');
      }
    }
    if (input.authorIdentity.trim() === '') {
      throw new BlocklistValidationError(
        'authorIdentity is required and must be a non-empty string',
      );
    }
    if (input.scope.startsWith('unknown:')) {
      throw new BlocklistValidationError('no extension registered: unknown');
    }
    if (input.scope.endsWith(':*') && !input.scope.startsWith('chat:')) {
      throw new BlocklistValidationError(
        `scope "${input.scope}" is not accepted: extension does not support extension-wide blocklist entries`,
      );
    }
  };

  const admin: AdminRouteSurface = {
    adminRoot,
    ownSites: [],
    auth: new AdminAuthenticator(TOKEN, adminRoot),
    async listAccountViews() {
      return [];
    },
    async getAccountView() {
      return undefined;
    },
    listExtensionViews() {
      return [];
    },
    async listAuthorViews() {
      return [];
    },
    async getAuthorView() {
      return undefined;
    },
    async refreshAuthor() {
      throw new Error('unexpected author refresh in the blocklist route stub');
    },
    async connectAccount() {
      throw new Error('unexpected connect in the blocklist route stub');
    },
    async disconnectAccount() {
      throw new Error('unexpected disconnect in the blocklist route stub');
    },
    startRedirectFlow() {
      throw new Error('unexpected redirect start in the blocklist route stub');
    },
    getRedirectFlow() {
      throw new Error('unexpected redirect status in the blocklist route stub');
    },
    async completeOAuthCallback() {
      throw new Error('unexpected callback in the blocklist route stub');
    },
    async listSyndicationMappings() {
      return [];
    },
    async getDiscoveryState() {
      return {};
    },
    async importSyndicationMappings() {
      return [];
    },
    async listTaskViews() {
      return [];
    },
    triggerTask(): never {
      throw new Error('unexpected task trigger in the blocklist route stub');
    },
    async listBlocklistEntries(scope?: string): Promise<AccountBlocklistEntryRecord[]> {
      calls.list.push(scope);
      if (stub.failWith !== undefined) throw stub.failWith;
      if (scope === undefined) return [...entries];
      if (scope.trim() === '') {
        throw new BlocklistValidationError('scope is required and must be a non-empty string');
      }
      if (scope === 'bad') {
        throw new BlocklistValidationError(
          'scope must be "<extensionId>:<channelKey>", for example "chat:channel:-1001111"',
        );
      }
      if (scope === 'social:*') {
        throw new BlocklistValidationError(
          'scope "social:*" is not accepted: extension "social" does not support extension-wide blocklist entries',
        );
      }
      return entries.filter((entry) => formatChannelScope(entry.scope) === scope);
    },
    async addBlocklistEntry(input: BlocklistEntryInput): Promise<AddBlocklistEntryResult> {
      calls.add.push(input);
      if (stub.failWith !== undefined) throw stub.failWith;
      validate(input);
      const trimmedIdentity = input.authorIdentity.trim();
      const existing = entries.find(
        (entry) =>
          formatChannelScope(entry.scope) === input.scope &&
          entry.authorIdentity === trimmedIdentity,
      );
      if (existing !== undefined) return { entry: existing, created: false };
      const colon = input.scope.indexOf(':');
      const entry: AccountBlocklistEntryRecord = {
        scope: {
          extensionId: input.scope.slice(0, colon),
          channelKey: input.scope.slice(colon + 1),
        },
        authorIdentity: trimmedIdentity,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      };
      entries.push(entry);
      return { entry, created: true };
    },
    async removeBlocklistEntry(input: BlocklistEntryInput): Promise<boolean> {
      calls.remove.push(input);
      if (stub.failWith !== undefined) throw stub.failWith;
      validate(input);
      const index = entries.findIndex(
        (entry) =>
          formatChannelScope(entry.scope) === input.scope &&
          entry.authorIdentity === input.authorIdentity.trim(),
      );
      if (index === -1) return false;
      entries.splice(index, 1);
      return true;
    },
    // The interaction family has its own route tests; this stub keeps the
    // shared administration surface complete for the blocklist routes.
    async listInteractionViews() {
      return [];
    },
    async getInteractionView() {
      return undefined;
    },
    async listExaminedViews() {
      return [];
    },
    async resendTarget() {
      return { kind: 'not-found' as const };
    },
    async createHistoryImport() {
      throw new Error('unexpected history import in the blocklist route stub');
    },
    getHistoryImport(): never {
      throw new Error('unexpected history import read in the blocklist route stub');
    },
    async commitHistoryImport() {
      throw new Error('unexpected history import commit in the blocklist route stub');
    },
    async tombstoneSourcePage() {
      return { kind: 'not-found' as const };
    },
  };
  stub.admin = admin;
  return stub;
}

function appFor(stub: AdminStub, logger?: CollectingLogger) {
  return buildHttpApp({ pipeline: missingPages, admin: stub.admin, logger });
}

function bearer(extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${TOKEN}`, ...extra };
}

function entryJson(extensionId: string, channelKey: string, authorIdentity: string) {
  return {
    scope: `${extensionId}:${channelKey}`,
    extensionId,
    channelKey,
    authorIdentity,
    createdAt: '2026-01-01T00:00:00.000Z',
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

test('the Blocklist shell and RESTful resources are protected routes under the configured root', async (t) => {
  const stub = adminStub();
  const app = appFor(stub);
  t.after(() => app.close());

  const guarded: readonly (readonly [string, string])[] = [
    ['GET', '/admin/blocklist'],
    ['GET', '/admin/api/blocklist-entries'],
    ['POST', '/admin/api/blocklist-entries'],
    ['DELETE', '/admin/api/blocklist-entries/chat/one/anchor'],
  ];
  for (const [method, url] of guarded) {
    const response = await app.inject({
      method: method as 'GET',
      url,
      ...(method === 'POST'
        ? { headers: { 'content-type': 'application/json' }, payload: '{not json' }
        : {}),
    });
    assert.equal(response.statusCode, 401, `${method} ${url} needs a credential before parsing`);
    assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
    assert.deepEqual(response.json(), {
      statusCode: 401,
      error: 'Unauthorized',
      message: 'unauthorized',
    });
  }
  const head = await app.inject({ method: 'HEAD', url: '/admin/blocklist' });
  assert.equal(head.statusCode, 401);

  const page = await app.inject({ method: 'GET', url: '/admin/blocklist', headers: bearer() });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-type'] ?? '', /^text\/html; charset=utf-8$/);
  assert.match(page.body, /<h1>Account blocklist<\/h1>/);
  assert.ok(page.body.includes('/admin/client/blocklist.js'));
  assert.equal(page.body.includes('<form'), false, 'the server renders no blocklist form');
  assert.equal(page.body.includes('blocklist-entry'), false, 'the server renders no entry rows');

  const headAuthorized = await app.inject({
    method: 'HEAD',
    url: '/admin/blocklist',
    headers: bearer(),
  });
  assert.equal(headAuthorized.statusCode, 200);
  assert.equal(headAuthorized.body, '');
});

test('the Blocklist shell is always HTML and accepts no server-side filter or form action', async (t) => {
  const stub = adminStub();
  const app = appFor(stub);
  t.after(() => app.close());

  for (const url of [
    '/admin/blocklist?scope=chat%3Aone',
    '/admin/blocklist?scope=bad',
    '/admin/blocklist?notice=added',
  ]) {
    const page = await app.inject({ method: 'GET', url, headers: bearer() });
    assert.equal(page.statusCode, 200, url);
    assert.match(page.body, /<h1>Account blocklist<\/h1>/);
    assert.ok(page.body.includes('/admin/client/blocklist.js'));
    assert.equal(page.body.includes('<form'), false, 'no server-rendered form');
  }
  assert.deepEqual(stub.calls.list, [], 'rendering the shell reads no blocklist data');
});

test('the Blocklist JSON listing accepts one non-blank scope filter, rejects repeated or unknown query keys and maps domain validation to 400', async (t) => {
  const stub = adminStub();
  stub.entries.push(
    {
      scope: { extensionId: 'chat', channelKey: 'one' },
      authorIdentity: 'anchor',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    },
    {
      scope: { extensionId: 'chat', channelKey: 'two' },
      authorIdentity: 'anchor',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    },
  );
  const app = appFor(stub);
  t.after(() => app.close());

  for (const url of [
    '/admin/api/blocklist-entries?scope=chat%3Aone&scope=chat%3Atwo',
    '/admin/api/blocklist-entries?scope=chat%3Aone&scope=chat%3Aone',
    '/admin/api/blocklist-entries?unexpected=1',
    '/admin/api/blocklist-entries?scope=chat%3Aone&unexpected=1',
    '/admin/api/blocklist-entries?scope',
    '/admin/api/blocklist-entries?scope=%20',
    '/admin/api/blocklist-entries?scope=%20%09',
  ]) {
    const rejected = await app.inject({ method: 'GET', url, headers: bearer() });
    assert.equal(rejected.statusCode, 400, `${url}: ${rejected.body}`);
    assert.ok(
      isStandardValidationError(rejected.json()),
      `${url} answers the standard validation envelope: ${rejected.body}`,
    );
  }
  assert.deepEqual(stub.calls.list, [], 'invalid query shapes never reach the blocklist service');

  const all = await app.inject({
    method: 'GET',
    url: '/admin/api/blocklist-entries',
    headers: bearer(),
  });
  assert.equal(all.statusCode, 200);
  assert.equal(stub.calls.list.at(-1), undefined);
  assert.deepEqual(all.json(), {
    items: [entryJson('chat', 'one', 'anchor'), entryJson('chat', 'two', 'anchor')],
  });

  const filtered = await app.inject({
    method: 'GET',
    url: '/admin/api/blocklist-entries?scope=chat%3Aone',
    headers: bearer(),
  });
  assert.equal(filtered.statusCode, 200);
  assert.equal(stub.calls.list.at(-1), 'chat:one');
  assert.deepEqual(filtered.json(), { items: [entryJson('chat', 'one', 'anchor')] });

  // A shape-valid scope spelling reaches the service, which owns its grammar.
  const badFilter = await app.inject({
    method: 'GET',
    url: '/admin/api/blocklist-entries?scope=bad',
    headers: bearer(),
  });
  assert.equal(badFilter.statusCode, 400);
  assert.deepEqual(badFilter.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: 'scope must be "<extensionId>:<channelKey>", for example "chat:channel:-1001111"',
  });
  assert.equal(stub.calls.list.at(-1), 'bad');

  const wildcardRejected = await app.inject({
    method: 'GET',
    url: '/admin/api/blocklist-entries?scope=social%3A*',
    headers: bearer(),
  });
  assert.equal(wildcardRejected.statusCode, 400);
  assert.deepEqual(Object.keys(wildcardRejected.json() as object).sort(), [
    'error',
    'message',
    'statusCode',
  ]);
  assert.match(String((wildcardRejected.json() as { message: string }).message), /extension-wide/);
});

test('POST creates 201 with an encoded Location and returns 200 for an existing entry', async (t) => {
  const stub = adminStub();
  const app = appFor(stub);
  t.after(() => app.close());

  const created = await app.inject({
    method: 'POST',
    url: '/admin/api/blocklist-entries',
    headers: bearer({ 'content-type': 'application/json' }),
    payload: JSON.stringify({
      scope: 'chat:channel/a b',
      authorIdentity: '  author/x y  ',
    }),
  });
  assert.equal(created.statusCode, 201);
  assert.equal(
    created.headers.location,
    '/admin/api/blocklist-entries/chat/channel%2Fa%20b/author%2Fx%20y',
    'each natural composite-key segment is URL-encoded',
  );
  assert.deepEqual(created.json(), {
    scope: 'chat:channel/a b',
    extensionId: 'chat',
    channelKey: 'channel/a b',
    authorIdentity: 'author/x y',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  assert.deepEqual(stub.calls.add[0], {
    scope: 'chat:channel/a b',
    authorIdentity: '  author/x y  ',
  });

  const extraField = await app.inject({
    method: 'POST',
    url: '/admin/api/blocklist-entries',
    headers: bearer({ 'content-type': 'application/json' }),
    payload: JSON.stringify({
      scope: 'chat:channel/a b',
      authorIdentity: 'author/x y',
      extra: { ignored: true },
    }),
  });
  assert.equal(extraField.statusCode, 400);
  assert.ok(
    isStandardValidationError(extraField.json()),
    `an extra body field answers the standard validation envelope: ${extraField.body}`,
  );
  assert.equal(stub.calls.add.length, 1, 'the closed body rejects the extra field before the service');

  const duplicate = await app.inject({
    method: 'POST',
    url: '/admin/api/blocklist-entries',
    headers: bearer({ 'content-type': 'application/json' }),
    payload: JSON.stringify({ scope: 'chat:channel/a b', authorIdentity: 'author/x y' }),
  });
  assert.equal(duplicate.statusCode, 200);
  assert.equal(duplicate.headers.location, undefined);
  assert.deepEqual(duplicate.json(), created.json());

  const wildcard = await app.inject({
    method: 'POST',
    url: '/admin/api/blocklist-entries',
    headers: bearer({ 'content-type': 'application/json' }),
    payload: JSON.stringify({ scope: 'chat:*', authorIdentity: 'chat:501' }),
  });
  assert.equal(wildcard.statusCode, 201);
  assert.equal(wildcard.headers.location, '/admin/api/blocklist-entries/chat/*/chat%3A501');
  assert.deepEqual(wildcard.json(), {
    scope: 'chat:*',
    extensionId: 'chat',
    channelKey: '*',
    authorIdentity: 'chat:501',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
});

test('POST accepts strict JSON string types and maps application validation to standard 400s', async (t) => {
  const stub = adminStub();
  const app = appFor(stub);
  t.after(() => app.close());

  const invalidPayloads: readonly { readonly payload: unknown; readonly field: RegExp }[] = [
    { payload: { scope: 42, authorIdentity: 'chat:520334623' }, field: /scope/ },
    { payload: { scope: 'chat:x', authorIdentity: true }, field: /authorIdentity/ },
    { payload: { scope: null, authorIdentity: 'chat:x' }, field: /scope/ },
    { payload: { scope: ['chat:x'], authorIdentity: 'chat:x' }, field: /scope/ },
    { payload: { authorIdentity: 'chat:x' }, field: /scope/ },
    { payload: { scope: 'chat:x' }, field: /authorIdentity/ },
    { payload: { scope: 'chat:x', authorIdentity: 7 }, field: /authorIdentity/ },
    { payload: { scope: '', authorIdentity: 'chat:x' }, field: /scope/ },
    { payload: { scope: '   ', authorIdentity: 'chat:x' }, field: /scope/ },
    { payload: { scope: 'chat:x', authorIdentity: '   ' }, field: /authorIdentity/ },
    { payload: { scope: '  \t\n ', authorIdentity: 'chat:x' }, field: /scope/ },
    {
      payload: { scope: 'chat:x', authorIdentity: 'chat:y', unexpected: true },
      field: /additional/i,
    },
  ];
  for (const { payload, field } of invalidPayloads) {
    const response = await app.inject({
      method: 'POST',
      url: '/admin/api/blocklist-entries',
      headers: bearer({ 'content-type': 'application/json' }),
      payload: JSON.stringify(payload),
    });
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    const body = response.json() as {
      statusCode: number;
      code: string;
      error: string;
      message: string;
      validation?: unknown[];
    };
    assert.equal(body.statusCode, 400);
    assert.equal(body.code, 'FST_ERR_VALIDATION');
    assert.equal(body.error, 'Bad Request');
    assert.match(body.message, field, JSON.stringify(payload));
    assert.ok(Array.isArray(body.validation) && body.validation.length > 0);
  }
  assert.equal(stub.calls.add.length, 0, 'no invalid payload reached the blocklist service');

  const arrayBody = await app.inject({
    method: 'POST',
    url: '/admin/api/blocklist-entries',
    headers: bearer({ 'content-type': 'application/json' }),
    payload: '[1,2,3]',
  });
  assert.equal(arrayBody.statusCode, 400);
  assert.equal((arrayBody.json() as { code: string }).code, 'FST_ERR_VALIDATION');

  const malformed = await app.inject({
    method: 'POST',
    url: '/admin/api/blocklist-entries',
    headers: bearer({ 'content-type': 'application/json' }),
    payload: '{ nope',
  });
  assert.equal(malformed.statusCode, 400);
  const malformedBody = malformed.json() as { statusCode: number; error: string; message: string };
  assert.equal(malformedBody.statusCode, 400);
  assert.equal(malformedBody.error, 'Bad Request');
  assert.match(malformedBody.message, /JSON/i);

  for (const { payload, pattern } of [
    { payload: { scope: 'invalid', authorIdentity: 'chat:x' }, pattern: /scope/ },
    { payload: { scope: 'unknown:channel:1', authorIdentity: 'chat:x' }, pattern: /unknown/ },
    { payload: { scope: 'social:*', authorIdentity: 'chat:x' }, pattern: /extension-wide/ },
    { payload: { scope: ' chat:channel:-1 ', authorIdentity: 'chat:x' }, pattern: /scope/ },
    { payload: { scope: 'chat:', authorIdentity: 'chat:x' }, pattern: /scope/ },
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: '/admin/api/blocklist-entries',
      headers: bearer({ 'content-type': 'application/json' }),
      payload: JSON.stringify(payload),
    });
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    const body = response.json() as { statusCode: number; error: string; message: string };
    assert.equal(body.statusCode, 400);
    assert.equal(body.error, 'Bad Request');
    assert.match(body.message, pattern);
    assert.deepEqual(Object.keys(body).sort(), ['error', 'message', 'statusCode']);
  }
  assert.equal(stub.entries.length, 0);
});

test('DELETE addresses entries by decoded path segments and answers 204 removed or 404 absent', async (t) => {
  const stub = adminStub();
  stub.entries.push(
    {
      scope: { extensionId: 'chat', channelKey: 'channel/a b' },
      authorIdentity: 'author/x y',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    },
    {
      scope: { extensionId: 'chat', channelKey: '*' },
      authorIdentity: 'chat:501',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    },
  );
  const app = appFor(stub);
  t.after(() => app.close());

  const removed = await app.inject({
    method: 'DELETE',
    url: '/admin/api/blocklist-entries/chat/channel%2Fa%20b/author%2Fx%20y',
    headers: bearer(),
  });
  assert.equal(removed.statusCode, 204);
  assert.equal(removed.body, '');
  assert.deepEqual(stub.calls.remove.at(-1), {
    scope: 'chat:channel/a b',
    authorIdentity: 'author/x y',
  });

  const removedAgain = await app.inject({
    method: 'DELETE',
    url: '/admin/api/blocklist-entries/chat/channel%2Fa%20b/author%2Fx%20y',
    headers: bearer(),
  });
  assert.equal(removedAgain.statusCode, 404);
  const missing = removedAgain.json() as { statusCode: number; error: string; message: string };
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.error, 'Not Found');
  assert.match(missing.message, /no blocklist entry/i);

  const wildcardRemoved = await app.inject({
    method: 'DELETE',
    url: '/admin/api/blocklist-entries/chat/*/chat%3A501',
    headers: bearer(),
  });
  assert.equal(wildcardRemoved.statusCode, 204);
  assert.deepEqual(stub.calls.remove.at(-1), {
    scope: 'chat:*',
    authorIdentity: 'chat:501',
  });

  const removeCallsBeforeBlank = stub.calls.remove.length;
  for (const url of [
    '/admin/api/blocklist-entries/chat/one/%20%20',
    '/admin/api/blocklist-entries/%20/one/anchor',
    '/admin/api/blocklist-entries/chat/%20/anchor',
    '/admin/api/blocklist-entries/chat/one/%09',
  ]) {
    const blank = await app.inject({ method: 'DELETE', url, headers: bearer() });
    assert.equal(blank.statusCode, 400, `${url}: ${blank.body}`);
    assert.ok(
      isStandardValidationError(blank.json()),
      `${url} answers the standard validation envelope: ${blank.body}`,
    );
  }
  assert.equal(
    stub.calls.remove.length,
    removeCallsBeforeBlank,
    'blank path segments never reach the blocklist service',
  );

  const wildcardRejected = await app.inject({
    method: 'DELETE',
    url: '/admin/api/blocklist-entries/social/*/chat%3A501',
    headers: bearer(),
  });
  assert.equal(wildcardRejected.statusCode, 400);
  assert.deepEqual(Object.keys(wildcardRejected.json() as object).sort(), [
    'error',
    'message',
    'statusCode',
  ]);
  assert.match(String((wildcardRejected.json() as { message: string }).message), /extension-wide/);
});

test('legacy Blocklist form and RPC routes are removed without aliases', async (t) => {
  const stub = adminStub();
  const app = appFor(stub);
  t.after(() => app.close());

  const legacyRequests: readonly (readonly [string, string, Record<string, string>, string?])[] = [
    ['POST', '/admin/blocklist', { 'content-type': 'application/x-www-form-urlencoded' }, 'scope=chat%3Aone&authorIdentity=anchor'],
    ['POST', '/admin/blocklist/remove', { 'content-type': 'application/x-www-form-urlencoded' }, 'scope=chat%3Aone&authorIdentity=anchor'],
    ['GET', '/admin/blocklist/remove', {}, undefined],
    ['PUT', '/admin/blocklist', {}, undefined],
    ['GET', '/admin/api/blocklist', {}, undefined],
    ['POST', '/admin/api/blocklist', { 'content-type': 'application/json' }, '{"scope":"chat:one","authorIdentity":"anchor"}'],
    ['DELETE', '/admin/api/blocklist?scope=chat%3Aone&authorIdentity=anchor', {}, undefined],
    ['PUT', '/admin/api/blocklist-entries', {}, undefined],
    ['PATCH', '/admin/api/blocklist-entries', {}, undefined],
    ['GET', '/admin/api/blocklist-entries/chat/one/anchor', {}, undefined],
  ];
  for (const [method, url, headers, payload] of legacyRequests) {
    const response = await app.inject({
      method: method as 'GET',
      url,
      headers: { ...bearer(), ...headers },
      ...(payload === undefined ? {} : { payload }),
    });
    assert.equal(response.statusCode, 404, `${method} ${url}`);
    assert.equal(response.headers.allow, undefined, `${method} ${url} has no Allow header`);
    const body = response.json() as { statusCode: number; error: string; message: string };
    assert.equal(body.statusCode, 404);
    assert.equal(body.error, 'Not Found');
    assert.match(body.message, /not found/i);
  }
  assert.deepEqual(stub.calls.add, []);
  assert.deepEqual(stub.calls.remove, []);
  assert.equal(stub.entries.length, 0);
});

test('unexpected Blocklist failures return only the generic 500 and log the complete error once', async (t) => {
  const stub = adminStub();
  const logger = new CollectingLogger();
  const app = appFor(stub, logger);
  t.after(() => app.close());
  stub.failWith = new Error('secret repository internals');

  for (const request of [
    { method: 'GET' as const, url: '/admin/api/blocklist-entries', headers: bearer() },
    {
      method: 'POST' as const,
      url: '/admin/api/blocklist-entries',
      headers: bearer({ 'content-type': 'application/json' }),
      payload: JSON.stringify({ scope: 'chat:one', authorIdentity: 'anchor' }),
    },
  ]) {
    const response = await app.inject(request);
    assert.equal(response.statusCode, 500, request.url);
    assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
    assert.deepEqual(response.json(), {
      statusCode: 500,
      error: 'Internal Server Error',
      message: 'internal server error',
    });
    assert.equal(response.body.includes('secret repository internals'), false);
  }
  const failures = logger.entries.filter((entry) => entry.level === 'error');
  assert.equal(failures.length, 2, 'each unexpected failure is logged once');
  for (const failure of failures) {
    assert.equal(failure.message, 'http request failed');
    const logged = String((failure.data as { error?: unknown } | undefined)?.error ?? '');
    assert.match(logged, /secret repository internals/);
    assert.match(logged, /Error/);
  }
});

test('Blocklist resources keep the configured administration prefix and unsupported methods are standard 404s', async (t) => {
  const stub = adminStub('/luigi/admin');
  const app = buildHttpApp({
    pipeline: missingPages,
    admin: stub.admin,
    basePath: '/luigi/',
  });
  t.after(() => app.close());

  const page = await app.inject({
    method: 'GET',
    url: '/luigi/admin/blocklist',
    headers: bearer(),
  });
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('src="/luigi/admin/client/blocklist.js"'));
  assert.ok(page.body.includes('href="/luigi/admin/interactions"'));

  const added = await app.inject({
    method: 'POST',
    url: '/luigi/admin/api/blocklist-entries',
    headers: bearer({ 'content-type': 'application/json' }),
    payload: JSON.stringify({ scope: 'chat:one', authorIdentity: 'anchor' }),
  });
  assert.equal(added.statusCode, 201);
  assert.equal(
    added.headers.location,
    '/luigi/admin/api/blocklist-entries/chat/one/anchor',
  );
  const listed = await app.inject({
    method: 'GET',
    url: '/luigi/admin/api/blocklist-entries',
    headers: bearer(),
  });
  assert.equal(listed.statusCode, 200);
  assert.equal((listed.json() as { items: unknown[] }).items.length, 1);
  const removed = await app.inject({
    method: 'DELETE',
    url: '/luigi/admin/api/blocklist-entries/chat/one/anchor',
    headers: bearer(),
  });
  assert.equal(removed.statusCode, 204);

  const unprefixed = await app.inject({
    method: 'GET',
    url: '/admin/api/blocklist-entries',
    headers: bearer(),
  });
  assert.equal(unprefixed.statusCode, 404);
  const unprefixedPage = await app.inject({
    method: 'GET',
    url: '/admin/blocklist',
    headers: bearer(),
  });
  assert.equal(unprefixedPage.statusCode, 404);

  for (const request of [
    { method: 'PUT' as const, url: '/luigi/admin/blocklist' },
    { method: 'PUT' as const, url: '/luigi/admin/api/blocklist-entries' },
    { method: 'PATCH' as const, url: '/luigi/admin/api/blocklist-entries' },
    { method: 'GET' as const, url: '/luigi/admin/blocklist/remove' },
  ]) {
    const response = await app.inject({ ...request, headers: bearer() });
    assert.equal(response.statusCode, 404, `${request.method} ${request.url}`);
    assert.equal(response.headers.allow, undefined);
    const body = response.json() as { statusCode: number; error: string; message: string };
    assert.equal(body.statusCode, 404);
    assert.equal(body.error, 'Not Found');
    assert.match(body.message, /not found/i);
  }
});
