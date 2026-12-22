import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BlocklistValidationError } from '../core/blocklist.ts';
import type { BlocklistEntryInput } from '../core/blocklist.ts';
import type {
  AccountBlocklistEntryRecord,
  AddBlocklistEntryResult,
} from '../repository/interface.ts';
import { stubAdminSurface } from '../fixtures/admin-surface.ts';
import { CollectingLogger } from '../fixtures/test-doubles.ts';
import { buildHttpApp } from './app.ts';
import type { SourcePageRenderer } from './app.ts';

/**
 * Ticket 76: the blocklist-entry route schemas own request validation,
 * response serialization and the generated contract on the assembled Fastify
 * application.
 */

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

const TOKEN = 'management-secret';
const AUTHORIZATION = { authorization: `Bearer ${TOKEN}` };

const ENTRY_KEYS = ['authorIdentity', 'channelKey', 'createdAt', 'extensionId', 'scope'];

function entryRecord(
  overrides: Partial<AccountBlocklistEntryRecord> = {},
): AccountBlocklistEntryRecord {
  return {
    scope: { extensionId: 'chat', channelKey: 'channel/a b' },
    authorIdentity: 'author/x y',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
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

function isDomainBadRequest(body: unknown, message: RegExp | string): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const record = body as Record<string, unknown>;
  if (Object.keys(record).sort().join(',') !== 'error,message,statusCode') return false;
  if (record['statusCode'] !== 400 || record['error'] !== 'Bad Request') return false;
  if (typeof record['message'] !== 'string') return false;
  if (typeof message === 'string') return record['message'] === message;
  return message.test(record['message']);
}

test('blocklist entry responses serialize only declared fields, document Location on 201 and omit it on 200 and 204', async (t) => {
  const fullEntry = entryRecord();
  const wildcardEntry = entryRecord({
    scope: { extensionId: 'chat', channelKey: '*' },
    authorIdentity: 'chat:501',
  });
  const existing = entryRecord({
    scope: { extensionId: 'chat', channelKey: 'one' },
    authorIdentity: 'anchor',
  });
  const calls: {
    list: Array<string | undefined>;
    add: BlocklistEntryInput[];
    remove: BlocklistEntryInput[];
  } = { list: [], add: [], remove: [] };
  let stored: AccountBlocklistEntryRecord[] = [fullEntry, wildcardEntry];
  const admin = stubAdminSurface({
    async listBlocklistEntries(scope?: string) {
      calls.list.push(scope);
      return scope === undefined
        ? [
            { ...fullEntry, unexpected: 'drop', scope: { ...fullEntry.scope } } as AccountBlocklistEntryRecord,
            wildcardEntry,
          ]
        : stored.filter((entry) => `${entry.scope.extensionId}:${entry.scope.channelKey}` === scope);
    },
    async addBlocklistEntry(input: BlocklistEntryInput): Promise<AddBlocklistEntryResult> {
      calls.add.push(input);
      if (input.scope === 'chat:one' && input.authorIdentity.trim() === 'anchor') {
        return { entry: existing, created: false };
      }
      const colon = input.scope.indexOf(':');
      const entry: AccountBlocklistEntryRecord = {
        scope: {
          extensionId: input.scope.slice(0, colon),
          channelKey: input.scope.slice(colon + 1),
        },
        authorIdentity: input.authorIdentity.trim(),
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        ...(input.scope === 'chat:channel/a b' ? { unexpected: 'drop' } : {}),
      } as AccountBlocklistEntryRecord;
      stored = [...stored, entry];
      return { entry, created: true };
    },
    async removeBlocklistEntry(input: BlocklistEntryInput) {
      calls.remove.push(input);
      const before = stored.length;
      stored = stored.filter(
        (entry) =>
          `${entry.scope.extensionId}:${entry.scope.channelKey}` !== input.scope ||
          entry.authorIdentity !== input.authorIdentity.trim(),
      );
      return stored.length !== before;
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const get = (url: string) =>
    app.inject({ method: 'GET', url, headers: AUTHORIZATION });
  const post = (payload: string) =>
    app.inject({
      method: 'POST',
      url: '/admin/api/blocklist-entries',
      headers: { ...AUTHORIZATION, 'content-type': 'application/json' },
      payload,
    });
  const remove = (url: string) =>
    app.inject({ method: 'DELETE', url, headers: AUTHORIZATION });

  const listed = await get('/admin/api/blocklist-entries');
  assert.equal(listed.statusCode, 200);
  const listedBody = listed.json() as { items: Array<Record<string, unknown>> };
  assert.deepEqual(Object.keys(listedBody), ['items']);
  assert.equal(listedBody.items.length, 2);
  assert.deepEqual(Object.keys(listedBody.items[0] ?? {}).sort(), ENTRY_KEYS);
  assert.deepEqual(listedBody.items[0], {
    scope: 'chat:channel/a b',
    extensionId: 'chat',
    channelKey: 'channel/a b',
    authorIdentity: 'author/x y',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(calls.list.at(-1), undefined);

  const created = await post(
    JSON.stringify({ scope: 'chat:channel/a b', authorIdentity: '  author/x y  ' }),
  );
  assert.equal(created.statusCode, 201);
  assert.equal(
    created.headers.location,
    '/admin/api/blocklist-entries/chat/channel%2Fa%20b/author%2Fx%20y',
    '201 carries the admin-root-prefixed encoded Location',
  );
  const createdBody = created.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(createdBody).sort(), ENTRY_KEYS);
  assert.deepEqual(createdBody, {
    scope: 'chat:channel/a b',
    extensionId: 'chat',
    channelKey: 'channel/a b',
    authorIdentity: 'author/x y',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  assert.deepEqual(calls.add.at(-1), {
    scope: 'chat:channel/a b',
    authorIdentity: '  author/x y  ',
  });

  const duplicate = await post(
    JSON.stringify({ scope: 'chat:one', authorIdentity: 'anchor' }),
  );
  assert.equal(duplicate.statusCode, 200);
  assert.equal(duplicate.headers.location, undefined);
  assert.deepEqual(duplicate.json(), {
    scope: 'chat:one',
    extensionId: 'chat',
    channelKey: 'one',
    authorIdentity: 'anchor',
    createdAt: '2026-01-01T00:00:00.000Z',
  });

  const filtered = await get('/admin/api/blocklist-entries?scope=chat%3A*');
  assert.equal(filtered.statusCode, 200);
  assert.equal(calls.list.at(-1), 'chat:*');
  assert.deepEqual((filtered.json() as { items: unknown[] }).items.length, 1);

  const removed = await remove(
    '/admin/api/blocklist-entries/chat/channel%2Fa%20b/author%2Fx%20y',
  );
  assert.equal(removed.statusCode, 204);
  assert.equal(removed.body, '');
  assert.deepEqual(calls.remove.at(-1), {
    scope: 'chat:channel/a b',
    authorIdentity: 'author/x y',
  });

  const absent = await remove(
    '/admin/api/blocklist-entries/chat/channel%2Fa%20b/author%2Fx%20y',
  );
  assert.equal(absent.statusCode, 404);
  assert.deepEqual(absent.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no blocklist entry for chat:channel/a b author/x y',
  });

  const wildcardRemoved = await remove('/admin/api/blocklist-entries/chat/*/chat%3A501');
  assert.equal(wildcardRemoved.statusCode, 204);
  assert.deepEqual(calls.remove.at(-1), {
    scope: 'chat:*',
    authorIdentity: 'chat:501',
  });
});

test('blocklist request validation rejects closed shapes, wrong types, blank strings and unknown or repeated query keys before any handler', async (t) => {
  const logger = new CollectingLogger();
  const calls: string[] = [];
  const admin = stubAdminSurface({
    async listBlocklistEntries() {
      calls.push('listBlocklistEntries');
      return [];
    },
    async addBlocklistEntry() {
      calls.push('addBlocklistEntry');
      throw new Error('no valid blocklist request expected in this test');
    },
    async removeBlocklistEntry() {
      calls.push('removeBlocklistEntry');
      return false;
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
  const remove = (url: string) =>
    app.inject({ method: 'DELETE', url, headers: AUTHORIZATION });

  for (const url of [
    '/admin/api/blocklist-entries?unexpected=1',
    '/admin/api/blocklist-entries?unexpected=1&unexpected=2',
    '/admin/api/blocklist-entries?scope=chat%3Aone&scope=chat%3Atwo',
    '/admin/api/blocklist-entries?scope=one&unexpected=1',
    '/admin/api/blocklist-entries?scope=chat%3Aone&scope=chat%3Aone',
    '/admin/api/blocklist-entries?scope=',
    '/admin/api/blocklist-entries?scope=%20',
    '/admin/api/blocklist-entries?scope=%20%09',
  ]) {
    const response = await get(url);
    assert.equal(response.statusCode, 400, `${url}: ${response.body}`);
    assert.ok(
      isStandardValidationError(response.json()),
      `${url} answers the standard validation envelope: ${response.body}`,
    );
  }

  for (const payload of [
    '[]',
    'null',
    'true',
    '"value"',
    '42',
    '{}',
    '{"scope":"chat:x"}',
    '{"authorIdentity":"chat:x"}',
    '{"scope":42,"authorIdentity":"chat:x"}',
    '{"scope":"chat:x","authorIdentity":true}',
    '{"scope":"chat:x","authorIdentity":7}',
    '{"scope":null,"authorIdentity":"chat:x"}',
    '{"scope":["chat:x"],"authorIdentity":"chat:x"}',
    '{"scope":"chat:x","authorIdentity":null}',
    '{"scope":"","authorIdentity":"chat:x"}',
    '{"scope":"   ","authorIdentity":"chat:x"}',
    '{"scope":"chat:x","authorIdentity":""}',
    '{"scope":"chat:x","authorIdentity":" \\t\\n "}',
    '{"scope":"chat:x","authorIdentity":"chat:y","unexpected":true}',
    '{"scope":"chat:x","authorIdentity":"chat:y","extra":{"nested":true}}',
  ]) {
    const response = await post('/admin/api/blocklist-entries', payload);
    assert.equal(response.statusCode, 400, `${payload}: ${response.body}`);
    assert.ok(
      isStandardValidationError(response.json()),
      `${payload} answers the standard validation envelope: ${response.body}`,
    );
  }

  const postWithoutBody = await app.inject({
    method: 'POST',
    url: '/admin/api/blocklist-entries',
    headers: AUTHORIZATION,
  });
  assert.equal(postWithoutBody.statusCode, 400, postWithoutBody.body);
  assert.ok(
    isStandardValidationError(postWithoutBody.json()),
    `POST without a body answers the standard validation envelope: ${postWithoutBody.body}`,
  );

  for (const url of [
    '/admin/api/blocklist-entries?unexpected=1',
    '/admin/api/blocklist-entries?x=1&x=2',
    '/admin/api/blocklist-entries/chat/one/anchor?unexpected=1',
    '/admin/api/blocklist-entries/chat/one/anchor?x=1&x=2',
    '/admin/api/blocklist-entries/chat/one/anchor?authorIdentity=a&authorIdentity=b',
  ]) {
    const response =
      url.includes('/anchor')
        ? await remove(url)
        : await post(url, '{"scope":"chat:x","authorIdentity":"chat:y"}');
    assert.equal(response.statusCode, 400, `${url}: ${response.body}`);
    assert.ok(
      isStandardValidationError(response.json()),
      `${url} answers the standard validation envelope: ${response.body}`,
    );
  }

  for (const url of [
    '/admin/api/blocklist-entries/%20/one/anchor',
    '/admin/api/blocklist-entries/chat/%20/anchor',
    '/admin/api/blocklist-entries/chat/%20%09/anchor',
    '/admin/api/blocklist-entries/chat/one/%20',
    '/admin/api/blocklist-entries/chat/one/%20%20',
    '/admin/api/blocklist-entries/chat/one/%09',
  ]) {
    const response = await remove(url);
    assert.equal(response.statusCode, 400, `${url}: ${response.body}`);
    assert.ok(
      isStandardValidationError(response.json()),
      `${url} answers the standard validation envelope: ${response.body}`,
    );
  }

  assert.deepEqual(calls, [], 'no invalid request reaches a blocklist operation');
  assert.deepEqual(
    logger.entries.filter((entry) => entry.level === 'error'),
    [],
    'expected validation failures are not logged as unexpected server errors',
  );
});

test('well-shaped blocklist requests keep domain validation outcomes, messages and raw input for the application', async (t) => {
  const calls: {
    list: Array<string | undefined>;
    add: BlocklistEntryInput[];
    remove: BlocklistEntryInput[];
  } = { list: [], add: [], remove: [] };
  const admin = stubAdminSurface({
    async listBlocklistEntries(scope?: string) {
      calls.list.push(scope);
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
      return [];
    },
    async addBlocklistEntry(input: BlocklistEntryInput): Promise<AddBlocklistEntryResult> {
      calls.add.push(input);
      if (input.scope === 'invalid') {
        throw new BlocklistValidationError(
          'scope must be "<extensionId>:<channelKey>", for example "chat:channel:-1001111"',
        );
      }
      if (input.scope.startsWith('unknown:')) {
        throw new BlocklistValidationError('no extension registered: unknown');
      }
      if (input.scope.startsWith(' chat')) {
        throw new BlocklistValidationError(
          'scope is malformed: the extension id is empty or contains whitespace',
        );
      }
      if (input.scope === 'chat:') {
        throw new BlocklistValidationError('scope is malformed: the channel key is missing');
      }
      if (input.scope === 'social:*') {
        throw new BlocklistValidationError(
          'scope "social:*" is not accepted: extension "social" does not support extension-wide blocklist entries',
        );
      }
      const colon = input.scope.indexOf(':');
      return {
        entry: {
          scope: {
            extensionId: input.scope.slice(0, colon),
            channelKey: input.scope.slice(colon + 1),
          },
          authorIdentity: input.authorIdentity.trim(),
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        },
        created: true,
      };
    },
    async removeBlocklistEntry(input: BlocklistEntryInput) {
      calls.remove.push(input);
      if (input.scope.startsWith('bad ')) {
        throw new BlocklistValidationError(
          'scope is malformed: the extension id is empty or contains whitespace',
        );
      }
      if (input.scope === 'social:*') {
        throw new BlocklistValidationError(
          'scope "social:*" is not accepted: extension "social" does not support extension-wide blocklist entries',
        );
      }
      return false;
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const get = (url: string) =>
    app.inject({ method: 'GET', url, headers: AUTHORIZATION });
  const post = (payload: unknown) =>
    app.inject({
      method: 'POST',
      url: '/admin/api/blocklist-entries',
      headers: { ...AUTHORIZATION, 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    });
  const remove = (url: string) =>
    app.inject({ method: 'DELETE', url, headers: AUTHORIZATION });

  let response = await get('/admin/api/blocklist-entries?scope=bad');
  assert.equal(response.statusCode, 400);
  assert.ok(
    isDomainBadRequest(
      response.json(),
      'scope must be "<extensionId>:<channelKey>", for example "chat:channel:-1001111"',
    ),
    `bad scope keeps its domain message: ${response.body}`,
  );
  assert.equal(calls.list.at(-1), 'bad');

  response = await get('/admin/api/blocklist-entries?scope=social%3A*');
  assert.equal(response.statusCode, 400);
  assert.ok(isDomainBadRequest(response.json(), /extension-wide/));
  assert.equal(calls.list.at(-1), 'social:*');

  // Surrounding whitespace passes the non-blank query schema untouched.
  response = await get('/admin/api/blocklist-entries?scope=%20chat%3Aone%20');
  assert.equal(response.statusCode, 200);
  assert.equal(calls.list.at(-1), ' chat:one ');

  for (const [payload, pattern] of [
    [{ scope: 'invalid', authorIdentity: 'chat:x' }, /scope must be/],
    [{ scope: 'unknown:channel:-1001111', authorIdentity: 'chat:x' }, /no extension registered: unknown/],
    [{ scope: 'social:*', authorIdentity: 'chat:x' }, /extension-wide/],
    [{ scope: ' chat:channel:-1001111 ', authorIdentity: 'chat:x' }, /extension id/],
    [{ scope: 'chat:', authorIdentity: 'chat:x' }, /channel key is missing/],
  ] as const) {
    response = await post(payload);
    assert.equal(response.statusCode, 400, `${JSON.stringify(payload)}: ${response.body}`);
    assert.ok(
      isDomainBadRequest(response.json(), pattern),
      `${JSON.stringify(payload)} keeps its domain message: ${response.body}`,
    );
  }

  // Shape-valid strings reach the application verbatim; trimming stays in the application.
  response = await post({
    scope: 'chat:channel:-1001111',
    authorIdentity: '  author/x y  ',
  });
  assert.equal(response.statusCode, 201);
  assert.deepEqual(calls.add.at(-1), {
    scope: 'chat:channel:-1001111',
    authorIdentity: '  author/x y  ',
  });
  assert.equal(
    (response.json() as { authorIdentity: string }).authorIdentity,
    'author/x y',
    'the application trims the stored identity',
  );

  response = await remove('/admin/api/blocklist-entries/social/*/chat%3A501');
  assert.equal(response.statusCode, 400);
  assert.ok(isDomainBadRequest(response.json(), /extension-wide/));
  assert.deepEqual(calls.remove.at(-1), {
    scope: 'social:*',
    authorIdentity: 'chat:501',
  });

  response = await remove('/admin/api/blocklist-entries/bad%20/one/anchor');
  assert.equal(response.statusCode, 400);
  assert.ok(isDomainBadRequest(response.json(), /extension id is empty or contains whitespace/));
  assert.deepEqual(calls.remove.at(-1), {
    scope: 'bad :one',
    authorIdentity: 'anchor',
  });

  response = await remove('/admin/api/blocklist-entries/chat/one/%20anchor%20');
  assert.equal(response.statusCode, 404);
  assert.deepEqual(calls.remove.at(-1), {
    scope: 'chat:one',
    authorIdentity: ' anchor ',
  });
  assert.deepEqual(response.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no blocklist entry for chat:one anchor',
  });
});
