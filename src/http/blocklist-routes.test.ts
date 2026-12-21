import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BlocklistValidationError, formatChannelScope } from '../core/blocklist.ts';
import type { BlocklistEntryInput } from '../core/blocklist.ts';
import type {
  AccountBlocklistEntryRecord,
  AddBlocklistEntryResult,
} from '../repository/interface.ts';
import type { HtmlElement } from '../fixtures/html-dom.ts';
import {
  attributeOf,
  descendantElements,
  elementsOf,
  elementsOfTag,
  hasClass,
  textOf,
} from '../fixtures/html-dom.ts';
import { CollectingLogger } from '../fixtures/test-doubles.ts';
import { AdminAuthenticator } from './admin/auth.ts';
import type { BlocklistViewState } from './admin/views/blocklist.ts';
import type { AdminAppSurface, SourcePageRenderer } from './app.ts';
import { buildHttpApp } from './app.ts';

/**
 * Ticket 40: the Blocklist routes registered on the protected Fastify plugin.
 * These focused `inject()` checks pin route-level behavior a running service
 * cannot easily reach: first-value normalization of repeated form and query
 * fields, strict JSON schema types with ignored extra fields, standard error
 * envelopes and the safe logged generic 500.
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
  readonly pages: { readonly state: BlocklistViewState; readonly status: number | undefined }[];
  readonly legacy: string[];
}

interface AdminStub {
  admin: AdminAppSurface;
  readonly calls: StubCalls;
  readonly entries: AccountBlocklistEntryRecord[];
  failWith: Error | undefined;
}

function adminStub(adminRoot = '/admin'): AdminStub {
  const calls: StubCalls = { list: [], add: [], remove: [], pages: [], legacy: [] };
  const entries: AccountBlocklistEntryRecord[] = [];
  const stub: AdminStub = {
    calls,
    entries,
    failWith: undefined,
    admin: undefined as unknown as AdminAppSurface,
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
    if (input.authorIdentity.trim() === '') {
      throw new BlocklistValidationError(
        'authorIdentity is required and must be a non-empty string',
      );
    }
    if (input.scope.startsWith('unknown:')) {
      throw new BlocklistValidationError('no extension registered: unknown');
    }
  };

  const admin: AdminAppSurface = {
    adminRoot,
    ownSites: [],
    auth: new AdminAuthenticator(TOKEN, adminRoot),
    async listAccountViews() {
      return [];
    },
    async listAccountPageViews() {
      return [];
    },
    listExtensionViews() {
      return [];
    },
    async listAuthorViews() {
      return [];
    },
    async refreshAuthorByReference() {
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
      return entries.filter((entry) => formatChannelScope(entry.scope) === scope);
    },
    async addBlocklistEntry(input: BlocklistEntryInput): Promise<AddBlocklistEntryResult> {
      calls.add.push(input);
      if (stub.failWith !== undefined) throw stub.failWith;
      validate(input);
      const existing = entries.find(
        (entry) =>
          formatChannelScope(entry.scope) === input.scope &&
          entry.authorIdentity === input.authorIdentity.trim(),
      );
      if (existing !== undefined) return { entry: existing, created: false };
      const [extensionId = '', channelKey = ''] = input.scope.split(/:(.*)/s);
      const entry: AccountBlocklistEntryRecord = {
        scope: { extensionId, channelKey },
        authorIdentity: input.authorIdentity.trim(),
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
    async blocklistPage(state: BlocklistViewState, status = 200) {
      calls.pages.push({ state, status });
      if (stub.failWith !== undefined) throw stub.failWith;
      return {
        status,
        entries: [...entries],
        scopes: [...new Set(entries.map((entry) => formatChannelScope(entry.scope)))],
        state,
      };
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
    async handle(request) {
      calls.legacy.push(`${request.method ?? ''} ${request.url ?? ''}`);
      return false;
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

function formPost(
  app: ReturnType<typeof buildHttpApp>,
  url: string,
  payload: string,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method: 'POST',
    url,
    headers: { ...bearer(), 'content-type': 'application/x-www-form-urlencoded', ...headers },
    payload,
  });
}

function addForm(html: string): HtmlElement {
  const form = elementsOfTag(html, 'form').find((element) => hasClass(element, 'add-entry'));
  assert.ok(form !== undefined, 'the Blocklist add form is rendered');
  return form;
}

function inputValue(html: string, name: string): string | undefined {
  const form = addForm(html);
  const input = descendantElements(form).find(
    (element) => element.tagName === 'input' && attributeOf(element, 'name') === name,
  );
  return input === undefined ? undefined : attributeOf(input, 'value');
}

function alertText(html: string): string {
  const alert = elementsOf(html).find((element) => attributeOf(element, 'role') === 'alert');
  assert.ok(alert !== undefined, 'the Blocklist page shows a role=alert explanation');
  return textOf(alert);
}

test('the Blocklist page, forms and JSON routes are protected Fastify routes under the configured root', async (t) => {
  const stub = adminStub();
  const app = appFor(stub);
  t.after(() => app.close());

  const guarded: readonly (readonly [string, string])[] = [
    ['GET', '/admin/blocklist'],
    ['POST', '/admin/blocklist'],
    ['POST', '/admin/blocklist/remove'],
    ['GET', '/admin/api/blocklist'],
    ['POST', '/admin/api/blocklist'],
    ['DELETE', '/admin/api/blocklist'],
  ];
  for (const [method, url] of guarded) {
    const response = await app.inject({
      method: method as 'GET',
      url,
      ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, payload: '{not json' } : {}),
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
  assert.equal(stub.calls.legacy.length, 0, 'no blocklist request reaches the temporary legacy bridge');

  const page = await app.inject({ method: 'GET', url: '/admin/blocklist', headers: bearer() });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-type'] ?? '', /^text\/html; charset=utf-8$/);
  assert.equal(elementsOfTag(page.body, 'h1')[0] ? textOf(elementsOfTag(page.body, 'h1')[0] as HtmlElement) : '', 'Account blocklist');
  assert.deepEqual(stub.calls.pages[0], { state: {}, status: 200 });

  const headAuthorized = await app.inject({
    method: 'HEAD',
    url: '/admin/blocklist',
    headers: bearer(),
  });
  assert.equal(headAuthorized.statusCode, 200);
  assert.equal(headAuthorized.body, '');
});

test('Blocklist HTML forms read the first repeated field value and keep the 303 redirect and validation journeys', async (t) => {
  const stub = adminStub();
  const app = appFor(stub);
  t.after(() => app.close());

  const added = await formPost(
    app,
    '/admin/blocklist',
    new URLSearchParams([
      ['scope', 'chat:one'],
      ['scope', 'chat:two'],
      ['authorIdentity', 'first-author'],
      ['authorIdentity', 'second-author'],
      ['filter', 'chat:one'],
      ['filter', 'other'],
    ]).toString(),
  );
  assert.equal(added.statusCode, 303);
  assert.equal(added.headers.location, '/admin/blocklist?notice=added');
  assert.deepEqual(stub.calls.add[0], { scope: 'chat:one', authorIdentity: 'first-author' });

  const again = await formPost(app, '/admin/blocklist', 'scope=chat%3Aone&authorIdentity=first-author');
  assert.equal(again.statusCode, 303);
  assert.equal(again.headers.location, '/admin/blocklist?notice=exists');

  // A malformed add re-renders 400 HTML with the submitted values and the posted filter.
  const invalidAdd = await formPost(
    app,
    '/admin/blocklist',
    new URLSearchParams([
      ['scope', 'invalid'],
      ['scope', 'chat:ignored'],
      ['authorIdentity', '  spaced-author  '],
      ['authorIdentity', 'ignored'],
      ['filter', 'chat:one'],
      ['filter', 'ignored'],
    ]).toString(),
  );
  assert.equal(invalidAdd.statusCode, 400);
  assert.match(invalidAdd.headers['content-type'] ?? '', /^text\/html; charset=utf-8$/);
  assert.match(alertText(invalidAdd.body), /scope/);
  assert.equal(inputValue(invalidAdd.body, 'scope'), 'invalid');
  assert.equal(inputValue(invalidAdd.body, 'authorIdentity'), '  spaced-author  ');
  assert.equal(inputValue(invalidAdd.body, 'filter'), 'chat:one');
  assert.equal(invalidAdd.body.includes('name="filter"'), true);
  assert.deepEqual(stub.calls.pages.at(-1), {
    state: {
      filter: 'chat:one',
      error: 'scope must be "<extensionId>:<channelKey>", for example "chat:channel:-1001111"',
      submittedScope: 'invalid',
      submittedAuthorIdentity: '  spaced-author  ',
    },
    status: 400,
  });
  assert.equal(stub.entries.length, 1, 'the rejected add stored nothing');

  // A missing add body still reaches the form handler and retains empty values.
  const emptyAdd = await formPost(app, '/admin/blocklist', '');
  assert.equal(emptyAdd.statusCode, 400);
  assert.match(alertText(emptyAdd.body), /scope is required/);
  assert.equal(inputValue(emptyAdd.body, 'scope'), '');
  assert.equal(inputValue(emptyAdd.body, 'authorIdentity'), '');
  assert.deepEqual(stub.calls.add.at(-1), { scope: '', authorIdentity: '' });

  // Remove reads first values, reports removed/absent and keeps its existing error page without submitted state.
  const removed = await formPost(
    app,
    '/admin/blocklist/remove',
    new URLSearchParams([
      ['scope', 'chat:one'],
      ['scope', 'chat:other'],
      ['authorIdentity', 'first-author'],
      ['authorIdentity', 'ignored'],
    ]).toString(),
  );
  assert.equal(removed.statusCode, 303);
  assert.equal(removed.headers.location, '/admin/blocklist?notice=removed');
  assert.deepEqual(stub.calls.remove[0], { scope: 'chat:one', authorIdentity: 'first-author' });

  const absent = await formPost(
    app,
    '/admin/blocklist/remove',
    'scope=chat%3Aone&authorIdentity=missing-author',
  );
  assert.equal(absent.statusCode, 303);
  assert.equal(absent.headers.location, '/admin/blocklist?notice=absent');

  const invalidRemove = await formPost(
    app,
    '/admin/blocklist/remove',
    'scope=invalid&authorIdentity=x&filter=chat%3Aone',
  );
  assert.equal(invalidRemove.statusCode, 400);
  assert.match(alertText(invalidRemove.body), /scope/);
  assert.deepEqual(stub.calls.pages.at(-1), {
    state: {
      error: 'scope must be "<extensionId>:<channelKey>", for example "chat:channel:-1001111"',
    },
    status: 400,
  });
  assert.equal(inputValue(invalidRemove.body, 'scope'), '');
  assert.equal(inputValue(invalidRemove.body, 'filter'), undefined);
});

test('the Blocklist JSON listing and deletion use the first repeated query value and map domain validation to standard 400s', async (t) => {
  const stub = adminStub();
  stub.entries.push({
    scope: { extensionId: 'chat', channelKey: 'one' },
    authorIdentity: 'anchor',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  });
  const app = appFor(stub);
  t.after(() => app.close());

  const listed = await app.inject({
    method: 'GET',
    url: '/admin/api/blocklist?scope=chat%3Aone&scope=chat%3Atwo',
    headers: bearer(),
  });
  assert.equal(listed.statusCode, 200);
  assert.equal(stub.calls.list.at(-1), 'chat:one');
  assert.deepEqual(listed.json(), {
    count: 1,
    entries: [
      {
        scope: 'chat:one',
        extensionId: 'chat',
        channelKey: 'one',
        authorIdentity: 'anchor',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  });

  const all = await app.inject({ method: 'GET', url: '/admin/api/blocklist', headers: bearer() });
  assert.equal(all.statusCode, 200);
  assert.equal(stub.calls.list.at(-1), undefined);
  assert.deepEqual(all.json(), {
    count: 1,
    entries: [
      {
        scope: 'chat:one',
        extensionId: 'chat',
        channelKey: 'one',
        authorIdentity: 'anchor',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  });

  // A present-but-empty scope is passed to the service and rejected by core validation.
  const blankScope = await app.inject({
    method: 'GET',
    url: '/admin/api/blocklist?scope',
    headers: bearer(),
  });
  assert.equal(blankScope.statusCode, 400);
  assert.match(String((blankScope.json() as { message: string }).message), /scope is required/);
  assert.equal(stub.calls.list.at(-1), '');

  const badFilter = await app.inject({
    method: 'GET',
    url: '/admin/api/blocklist?scope=bad',
    headers: bearer(),
  });
  assert.equal(badFilter.statusCode, 400);
  assert.deepEqual(badFilter.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: 'scope must be "<extensionId>:<channelKey>", for example "chat:channel:-1001111"',
  });

  const removed = await app.inject({
    method: 'DELETE',
    url: '/admin/api/blocklist?scope=chat%3Aone&scope=chat%3Atwo&authorIdentity=anchor&authorIdentity=ignored',
    headers: bearer(),
  });
  assert.equal(removed.statusCode, 200);
  assert.deepEqual(removed.json(), { removed: true });
  assert.deepEqual(stub.calls.remove.at(-1), { scope: 'chat:one', authorIdentity: 'anchor' });

  const missingScope = await app.inject({
    method: 'DELETE',
    url: '/admin/api/blocklist?authorIdentity=anchor',
    headers: bearer(),
  });
  assert.equal(missingScope.statusCode, 400);
  assert.deepEqual(missingScope.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: 'scope is required and must be a non-empty string',
  });

  const blankAuthor = await app.inject({
    method: 'DELETE',
    url: '/admin/api/blocklist?scope=chat%3Aone&authorIdentity=%20%20',
    headers: bearer(),
  });
  assert.equal(blankAuthor.statusCode, 400);
  assert.deepEqual(blankAuthor.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: 'authorIdentity is required and must be a non-empty string',
  });

  const domainRejected = await app.inject({
    method: 'DELETE',
    url: '/admin/api/blocklist?scope=chat%3Aone&authorIdentity=ignored',
    headers: bearer(),
  });
  // The earlier removal deleted the only row; the absent answer is an ordinary 200 false.
  assert.equal(domainRejected.statusCode, 200);
  assert.deepEqual(domainRejected.json(), { removed: false });
});

test('the Blocklist JSON POST accepts strict strings, ignores extra fields and rejects coerced types with standard validation errors', async (t) => {
  const stub = adminStub();
  const app = appFor(stub);
  t.after(() => app.close());

  const added = await app.inject({
    method: 'POST',
    url: '/admin/api/blocklist',
    headers: bearer({ 'content-type': 'application/json' }),
    payload: JSON.stringify({
      scope: 'chat:channel:-1001111',
      authorIdentity: 'chat:520334623',
      extra: { ignored: true },
    }),
  });
  assert.equal(added.statusCode, 200);
  assert.deepEqual(added.json(), {
    entry: {
      scope: 'chat:channel:-1001111',
      extensionId: 'chat',
      channelKey: 'channel:-1001111',
      authorIdentity: 'chat:520334623',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  });
  assert.deepEqual(stub.calls.add[0], {
    scope: 'chat:channel:-1001111',
    authorIdentity: 'chat:520334623',
  });

  const invalidPayloads: readonly { readonly payload: unknown; readonly field: RegExp }[] = [
    { payload: { scope: 42, authorIdentity: 'chat:520334623' }, field: /scope/ },
    { payload: { scope: 'chat:x', authorIdentity: true }, field: /authorIdentity/ },
    { payload: { scope: null, authorIdentity: 'chat:x' }, field: /scope/ },
    { payload: { scope: ['chat:x'], authorIdentity: 'chat:x' }, field: /scope/ },
    { payload: { authorIdentity: 'chat:x' }, field: /scope/ },
    { payload: { scope: 'chat:x' }, field: /authorIdentity/ },
    { payload: { scope: 'chat:x', authorIdentity: 7 }, field: /authorIdentity/ },
  ];
  const addsBefore = stub.calls.add.length;
  for (const { payload, field } of invalidPayloads) {
    const response = await app.inject({
      method: 'POST',
      url: '/admin/api/blocklist',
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
  assert.equal(stub.calls.add.length, addsBefore, 'no invalid payload reached the blocklist service');

  const arrayBody = await app.inject({
    method: 'POST',
    url: '/admin/api/blocklist',
    headers: bearer({ 'content-type': 'application/json' }),
    payload: '[1,2,3]',
  });
  assert.equal(arrayBody.statusCode, 400);
  assert.equal((arrayBody.json() as { code: string }).code, 'FST_ERR_VALIDATION');

  const malformed = await app.inject({
    method: 'POST',
    url: '/admin/api/blocklist',
    headers: bearer({ 'content-type': 'application/json' }),
    payload: '{ nope',
  });
  assert.equal(malformed.statusCode, 400);
  const malformedBody = malformed.json() as { statusCode: number; error: string; message: string };
  assert.equal(malformedBody.statusCode, 400);
  assert.equal(malformedBody.error, 'Bad Request');
  assert.match(malformedBody.message, /JSON/i);

  const blankAuthor = await app.inject({
    method: 'POST',
    url: '/admin/api/blocklist',
    headers: bearer({ 'content-type': 'application/json' }),
    payload: JSON.stringify({ scope: 'chat:x', authorIdentity: '   ' }),
  });
  assert.equal(blankAuthor.statusCode, 400);
  assert.deepEqual(blankAuthor.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: 'authorIdentity is required and must be a non-empty string',
  });

  const unknownExtension = await app.inject({
    method: 'POST',
    url: '/admin/api/blocklist',
    headers: bearer({ 'content-type': 'application/json' }),
    payload: JSON.stringify({ scope: 'unknown:channel:1', authorIdentity: 'chat:x' }),
  });
  assert.equal(unknownExtension.statusCode, 400);
  assert.deepEqual(unknownExtension.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: 'no extension registered: unknown',
  });
});

test('unexpected Blocklist failures return only the generic standard 500 and log the complete error once', async (t) => {
  const stub = adminStub();
  const logger = new CollectingLogger();
  const app = appFor(stub, logger);
  t.after(() => app.close());
  stub.failWith = new Error('secret repository internals');

  for (const request of [
    { method: 'GET' as const, url: '/admin/api/blocklist', headers: bearer() },
    { method: 'GET' as const, url: '/admin/blocklist', headers: bearer() },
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

test('Blocklist routes keep the configured administration prefix and unsupported methods are standard Fastify 404s', async (t) => {
  const stub = adminStub('/luigi/admin');
  const app = buildHttpApp({
    pipeline: missingPages,
    admin: stub.admin,
    basePath: '/luigi/',
  });
  t.after(() => app.close());

  const added = await formPost(
    app,
    '/luigi/admin/blocklist',
    'scope=chat%3Aone&authorIdentity=anchor',
  );
  assert.equal(added.statusCode, 303);
  assert.equal(added.headers.location, '/luigi/admin/blocklist?notice=added');

  const page = await app.inject({
    method: 'GET',
    url: '/luigi/admin/blocklist?notice=added',
    headers: bearer(),
  });
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('action="/luigi/admin/blocklist/remove"'));
  assert.ok(page.body.includes('action="/luigi/admin/blocklist"'));
  assert.equal(page.body.includes('action="/admin/'), false);

  const listed = await app.inject({
    method: 'GET',
    url: '/luigi/admin/api/blocklist',
    headers: bearer(),
  });
  assert.equal(listed.statusCode, 200);
  assert.equal((listed.json() as { count: number }).count, 1);

  const unprefixed = await app.inject({
    method: 'GET',
    url: '/admin/api/blocklist',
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
    { method: 'GET' as const, url: '/luigi/admin/blocklist/remove' },
    { method: 'PUT' as const, url: '/luigi/admin/blocklist/remove' },
    { method: 'PUT' as const, url: '/luigi/admin/api/blocklist' },
    { method: 'PATCH' as const, url: '/luigi/admin/api/blocklist' },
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
