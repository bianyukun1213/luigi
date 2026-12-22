import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { fakeExtension } from '../fixtures/fake-extension.ts';
import { item, link } from '../fixtures/harness.ts';
import { ADMIN_TOKEN, authHeaders, runningService } from '../fixtures/running-service.ts';
import { CollectingLogger } from '../fixtures/test-doubles.ts';

/**
 * The authenticated admin JSON API for the per-channel account blocklist,
 * driven over a real loopback listener against the wired service. It also
 * proves the dynamic-load promise: a write through the API changes the very
 * next poll with no restart, and survives a restart.
 */

const BOB = '@bob@fake.example';
const ALICE = '@alice@fake.example';

function isStandardValidationError(body: any): boolean {
  return (
    body?.statusCode === 400 &&
    body?.error === 'Bad Request' &&
    body?.code === 'FST_ERR_VALIDATION' &&
    typeof body?.message === 'string' &&
    Array.isArray(body?.validation) &&
    body.validation.length > 0
  );
}

function runningBlocklistService(t: TestContext) {
  return runningService(t, {
    prefix: 'luigi-blocklist-api-',
    service: { deliveryIntervalMs: 60_000 },
    extensions: ({ items }) => ({
      extension: fakeExtension({ id: 'fake', items }),
      chat: fakeExtension({ id: 'chat', supportsExtensionWideBlocklist: true }),
      social: fakeExtension({ id: 'social' }),
      'social-work': fakeExtension({ id: 'social-work' }),
    }),
  });
}

interface EntryJson {
  readonly scope: string;
  readonly extensionId: string;
  readonly channelKey: string;
  readonly authorIdentity: string;
  readonly createdAt: string;
}

interface ApiResult {
  readonly status: number;
  readonly body: any;
  readonly location: string | null;
}

async function readResult(response: Response): Promise<ApiResult> {
  const text = await response.text();
  return {
    status: response.status,
    body: text === '' ? undefined : JSON.parse(text),
    location: response.headers.get('location'),
  };
}

async function list(base: string, query = ''): Promise<ApiResult> {
  const response = await fetch(`${base}/admin/api/blocklist-entries${query}`, {
    headers: authHeaders(),
  });
  return readResult(response);
}

async function post(base: string, payload: unknown): Promise<ApiResult> {
  const response = await fetch(`${base}/admin/api/blocklist-entries`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
  return readResult(response);
}

function entryPath(
  scope: string,
  authorIdentity: string,
  adminRoot = '/admin',
): string {
  const colon = scope.indexOf(':');
  const extensionId = colon === -1 ? scope : scope.slice(0, colon);
  const channelKey = colon === -1 ? '' : scope.slice(colon + 1);
  return (
    `${adminRoot}/api/blocklist-entries/${encodeURIComponent(extensionId)}/` +
    `${encodeURIComponent(channelKey)}/${encodeURIComponent(authorIdentity)}`
  );
}

async function remove(
  base: string,
  scope: string,
  authorIdentity: string,
  adminRoot = '/admin',
): Promise<ApiResult> {
  const response = await fetch(`${base}${entryPath(scope, authorIdentity, adminRoot)}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  return readResult(response);
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('condition did not become true in time');
}

test('the admin blocklist API lists, creates idempotently, filters and deletes entries through the shared service', async (t) => {
  const { service, base } = await runningBlocklistService(t).start();

  const empty = await list(base);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { items: [] });

  const added = await post(base, {
    scope: 'chat:channel:-1001111',
    authorIdentity: '  chat:520334623  ',
  });
  assert.equal(added.status, 201);
  const entry: EntryJson = {
    scope: 'chat:channel:-1001111',
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
    authorIdentity: 'chat:520334623',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  assert.deepEqual(added.body, entry);
  assert.equal(
    added.location,
    '/admin/api/blocklist-entries/chat/channel%3A-1001111/chat%3A520334623',
    '201 carries the encoded natural composite-key Location',
  );

  // The duplicate add is idempotent: same stored entry and still one row.
  const again = await post(base, {
    scope: 'chat:channel:-1001111',
    authorIdentity: 'chat:520334623',
  });
  assert.equal(again.status, 200);
  assert.equal(again.location, null, 'an existing entry answers 200 without a creation Location');
  assert.deepEqual(again.body, entry);
  assert.equal((await service.repository.listBlocklistEntries()).length, 1);
  assert.deepEqual(
    (await service.pipeline.blocklist.list('chat:channel:-1001111')).map(
      (stored) => stored.authorIdentity,
    ),
    ['chat:520334623'],
  );

  await post(base, { scope: 'chat:channel:-1002222', authorIdentity: 'chat:520334623' });
  await post(base, { scope: 'social:@alice@instance', authorIdentity: '@bob@example.social' });
  await post(base, { scope: 'social-work:@alice@instance', authorIdentity: '@bob@example.social' });

  const all = await list(base);
  assert.equal(all.status, 200);
  assert.deepEqual(
    (all.body.items as EntryJson[]).map((listed) => `${listed.scope} ${listed.authorIdentity}`),
    [
      'chat:channel:-1001111 chat:520334623',
      'chat:channel:-1002222 chat:520334623',
      'social:@alice@instance @bob@example.social',
      'social-work:@alice@instance @bob@example.social',
    ],
    'listing is deterministic and carries the canonical scope spelling',
  );
  for (const listed of all.body.items as EntryJson[]) {
    assert.equal(listed.scope, `${listed.extensionId}:${listed.channelKey}`);
    assert.equal(typeof listed.createdAt, 'string');
  }

  const filtered = await list(
    base,
    `?${new URLSearchParams({ scope: 'chat:channel:-1001111' }).toString()}`,
  );
  assert.equal(filtered.status, 200);
  assert.deepEqual(
    (filtered.body.items as EntryJson[]).map((listed) => listed.authorIdentity),
    ['chat:520334623'],
  );

  const removed = await remove(base, 'chat:channel:-1001111', 'chat:520334623');
  assert.equal(removed.status, 204);
  assert.equal(removed.body, undefined);
  const removedAgain = await remove(base, 'chat:channel:-1001111', 'chat:520334623');
  assert.equal(removedAgain.status, 404);
  assert.equal(removedAgain.body.statusCode, 404);
  assert.equal(removedAgain.body.error, 'Not Found');
  assert.match(String(removedAgain.body.message), /no blocklist entry/i);
  const afterRemove = await list(base);
  assert.equal(afterRemove.body.items.length, 3);
  assert.equal(
    (afterRemove.body.items as EntryJson[]).some(
      (listed) => listed.scope === 'chat:channel:-1001111',
    ),
    false,
  );
});

test('the admin blocklist API manages extension-wide entries beside per-channel rows and rejects wildcard input for other extensions', async (t) => {
  const logger = new CollectingLogger();
  const { service, base } = await runningBlocklistService(t).start({ service: { logger } });
  const author = 'chat:501';
  const wildcardScope = 'chat:*';

  const added = await post(base, { scope: wildcardScope, authorIdentity: author });
  assert.equal(added.status, 201);
  const wildcardEntry: EntryJson = {
    scope: wildcardScope,
    extensionId: 'chat',
    channelKey: '*',
    authorIdentity: author,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  assert.deepEqual(added.body, wildcardEntry);
  assert.equal(added.location, '/admin/api/blocklist-entries/chat/*/chat%3A501');
  const addedLogs = logger.entries.filter((entry) => entry.message === 'account blocklist entry added');
  assert.equal(addedLogs.length, 1);
  assert.deepEqual(addedLogs[0]?.data, {
    channelScope: wildcardScope,
    extensionId: 'chat',
    channelKey: '*',
    authorIdentity: author,
  });

  // Repeating the add is idempotent and keeps the original creation time.
  const duplicate = await post(base, { scope: wildcardScope, authorIdentity: author });
  assert.equal(duplicate.status, 200);
  assert.deepEqual(duplicate.body, wildcardEntry);
  assert.equal(
    logger.entries.filter((entry) => entry.message === 'account blocklist entry added').length,
    1,
  );

  // The per-channel row for the same author stays a separate, independent row.
  const exactScope = 'chat:channel:-1001111';
  const exact = await post(base, { scope: exactScope, authorIdentity: author });
  assert.equal(exact.status, 201);
  assert.equal((exact.body as EntryJson).channelKey, 'channel:-1001111');
  assert.equal((exact.body as EntryJson).scope, exactScope);

  const all = await list(base);
  assert.equal(all.status, 200);
  assert.deepEqual(
    (all.body.items as EntryJson[]).map((entry) => `${entry.scope} ${entry.authorIdentity}`),
    [`chat:* ${author}`, `${exactScope} ${author}`],
  );
  const filtered = await list(
    base,
    `?${new URLSearchParams({ scope: wildcardScope }).toString()}`,
  );
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.body.items, [wildcardEntry]);
  const exactFiltered = await list(
    base,
    `?${new URLSearchParams({ scope: exactScope }).toString()}`,
  );
  assert.equal(exactFiltered.status, 200);
  assert.deepEqual(
    (exactFiltered.body.items as EntryJson[]).map((entry) => entry.scope),
    [exactScope],
  );

  // Removing only the wildcard leaves the per-channel entry in place.
  const removed = await remove(base, wildcardScope, author);
  assert.equal(removed.status, 204);
  const removedAgain = await remove(base, wildcardScope, author);
  assert.equal(removedAgain.status, 404);
  const afterRemoval = await list(base);
  assert.deepEqual(
    (afterRemoval.body.items as EntryJson[]).map((entry) => entry.scope),
    [exactScope],
  );
  const removedLogs = logger.entries.filter((entry) => entry.message === 'account blocklist entry removed');
  assert.equal(removedLogs.length, 1);
  assert.deepEqual(removedLogs[0]?.data, {
    channelScope: wildcardScope,
    extensionId: 'chat',
    channelKey: '*',
    authorIdentity: author,
    removed: true,
  });
  assert.equal(JSON.stringify(logger.entries).includes(ADMIN_TOKEN), false);

  // Wildcard input for every other registered extension is rejected with the
  // ordinary validation error for add, filter and remove, and writes nothing.
  const countBeforeRejections = (await list(base)).body.items.length;
  for (const extensionId of ['social', 'social-work']) {
    const scope = `${extensionId}:*`;
    const rejectedAdd = await post(base, { scope, authorIdentity: 'user:1' });
    assert.equal(rejectedAdd.status, 400, `add ${scope}`);
    assert.equal(rejectedAdd.body.statusCode, 400);
    assert.equal(rejectedAdd.body.error, 'Bad Request');
    assert.match(String(rejectedAdd.body.message), /extension-wide/i);
    assert.ok(String(rejectedAdd.body.message).includes(scope), `error names ${scope}`);
    const rejectedFilter = await list(
      base,
      `?${new URLSearchParams({ scope }).toString()}`,
    );
    assert.equal(rejectedFilter.status, 400, `filter ${scope}`);
    assert.equal(rejectedFilter.body.statusCode, 400);
    assert.equal(rejectedFilter.body.error, 'Bad Request');
    assert.match(String(rejectedFilter.body.message), /extension-wide/i);
    const rejectedRemove = await remove(base, scope, 'user:1');
    assert.equal(rejectedRemove.status, 400, `remove ${scope}`);
    assert.equal(rejectedRemove.body.statusCode, 400);
    assert.equal(rejectedRemove.body.error, 'Bad Request');
    assert.match(String(rejectedRemove.body.message), /extension-wide/i);
  }
  assert.equal((await list(base)).body.items.length, countBeforeRejections);
  assert.equal(
    (await service.repository.listBlocklistEntries({ channelKey: '*' })).length,
    0,
    'no rejected wildcard input stored a wildcard row',
  );
  assert.deepEqual(
    (await service.repository.listBlocklistEntries()).map(
      (entry) => `${entry.scope.extensionId}:${entry.scope.channelKey} ${entry.authorIdentity}`,
    ),
    [`chat:channel:-1001111 ${author}`],
  );
});

test('the blocklist API is guarded by the existing admin authentication', async (t) => {
  const { service, base, cookie } = await runningBlocklistService(t).start();
  const valid = JSON.stringify({ scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' });

  const unauthenticatedList = await fetch(`${base}/admin/api/blocklist-entries`);
  assert.equal(unauthenticatedList.status, 401);
  assert.deepEqual(await unauthenticatedList.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });
  const unauthenticatedAdd = await fetch(`${base}/admin/api/blocklist-entries`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: valid,
  });
  assert.equal(unauthenticatedAdd.status, 401);
  assert.deepEqual(await unauthenticatedAdd.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });
  const unauthenticatedRemove = await fetch(
    `${base}${entryPath('chat:channel:-1001111', 'chat:520334623')}`,
    { method: 'DELETE' },
  );
  assert.equal(unauthenticatedRemove.status, 401);
  assert.deepEqual(await unauthenticatedRemove.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });

  const wrongToken = await fetch(`${base}/admin/api/blocklist-entries`, {
    headers: { authorization: 'Bearer not-the-token' },
  });
  assert.equal(wrongToken.status, 401);
  assert.equal((await service.repository.listBlocklistEntries()).length, 0);
  assert.deepEqual(service.pipeline.examinedWithoutWebmention(), []);

  // The browser cookie set by the management link works for the API as well.
  const entry = await fetch(`${base}/admin?token=${encodeURIComponent(ADMIN_TOKEN)}`, {
    redirect: 'manual',
  });
  assert.equal(entry.status, 302);
  const cookieList = await fetch(`${base}/admin/api/blocklist-entries`, { headers: { cookie } });
  assert.equal(cookieList.status, 200);
  assert.deepEqual(await cookieList.json(), { items: [] });
  const cookieAdd = await fetch(`${base}/admin/api/blocklist-entries`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: valid,
  });
  assert.equal(cookieAdd.status, 201);
  assert.equal((await service.repository.listBlocklistEntries()).length, 1);
});

test('invalid blocklist input is rejected with a 400 naming the problem and stores nothing', async (t) => {
  const { service, base } = await runningBlocklistService(t).start();

  const malformedJson = await post(base, '{ nope');
  assert.equal(malformedJson.status, 400);
  assert.equal(malformedJson.body.statusCode, 400);
  assert.equal(malformedJson.body.error, 'Bad Request');
  assert.match(String(malformedJson.body.message), /JSON/i);

  const notAnObject = await post(base, '[1,2,3]');
  assert.equal(notAnObject.status, 400);
  assert.equal(notAnObject.body.statusCode, 400);
  assert.equal(notAnObject.body.code, 'FST_ERR_VALIDATION');
  assert.equal(notAnObject.body.error, 'Bad Request');
  assert.match(String(notAnObject.body.message), /object/i);
  assert.ok(Array.isArray(notAnObject.body.validation) && notAnObject.body.validation.length > 0);

  const validationCases: { payload: unknown; pattern: RegExp }[] = [
    { payload: { authorIdentity: 'chat:520334623' }, pattern: /scope/ },
    { payload: { scope: 'chat:channel:-1001111' }, pattern: /authorIdentity/ },
    {
      payload: { scope: 'chat:channel:-1001111', authorIdentity: '   ' },
      pattern: /authorIdentity/,
    },
    {
      payload: { scope: 'chat:channel:-1001111', authorIdentity: 42 },
      pattern: /authorIdentity/,
    },
    {
      payload: { scope: '   ', authorIdentity: 'chat:520334623' },
      pattern: /scope/,
    },
    {
      payload: { scope: '', authorIdentity: 'chat:520334623' },
      pattern: /scope/,
    },
    {
      payload: {
        scope: 'chat:channel:-1001111',
        authorIdentity: 'chat:520334623',
        unexpected: { nested: true },
      },
      pattern: /additional/i,
    },
  ];
  for (const { payload, pattern } of validationCases) {
    const response = await post(base, payload);
    assert.equal(response.status, 400, JSON.stringify(payload));
    assert.equal(response.body.statusCode, 400, JSON.stringify(payload));
    assert.equal(response.body.error, 'Bad Request', JSON.stringify(payload));
    assert.equal(response.body.code, 'FST_ERR_VALIDATION', JSON.stringify(payload));
    assert.ok(
      Array.isArray(response.body.validation) && response.body.validation.length > 0,
      `validation details are present for ${JSON.stringify(payload)}`,
    );
    assert.match(
      String(response.body.message),
      pattern,
      `error names the problem for ${JSON.stringify(payload)}`,
    );
  }

  const domainCases: { payload: unknown; pattern: RegExp }[] = [
    { payload: { scope: 'chat', authorIdentity: 'chat:520334623' }, pattern: /scope/ },
    { payload: { scope: 'chat:', authorIdentity: 'chat:520334623' }, pattern: /scope/ },
    { payload: { scope: 'chat:   ', authorIdentity: 'chat:520334623' }, pattern: /scope/ },
    { payload: { scope: ':channel:-1001111', authorIdentity: 'chat:520334623' }, pattern: /scope/ },
    {
      payload: { scope: 'unknown:channel:-1001111', authorIdentity: 'chat:520334623' },
      pattern: /unknown/,
    },
  ];
  for (const { payload, pattern } of domainCases) {
    const response = await post(base, payload);
    assert.equal(response.status, 400, JSON.stringify(payload));
    assert.deepEqual(Object.keys(response.body).sort(), [
      'error',
      'message',
      'statusCode',
    ]);
    assert.equal(response.body.statusCode, 400, JSON.stringify(payload));
    assert.equal(response.body.error, 'Bad Request', JSON.stringify(payload));
    assert.match(
      String(response.body.message),
      pattern,
      `domain error names the problem for ${JSON.stringify(payload)}`,
    );
  }

  // Bad list filter and bad delete input are 400s as well.
  const badFilter = await fetch(`${base}/admin/api/blocklist-entries?scope=chat`, {
    headers: authHeaders(),
  });
  assert.equal(badFilter.status, 400);
  const badFilterBody = (await badFilter.json()) as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.deepEqual(Object.keys(badFilterBody).sort(), ['error', 'message', 'statusCode']);
  assert.equal(badFilterBody.statusCode, 400);
  assert.equal(badFilterBody.error, 'Bad Request');
  assert.match(String(badFilterBody.message), /scope/);

  const blankDeleteAuthor = await fetch(
    `${base}${entryPath('chat:channel:-1001111', '  ')}`,
    { method: 'DELETE', headers: authHeaders() },
  );
  assert.equal(blankDeleteAuthor.status, 400);
  const blankDeleteBody = (await blankDeleteAuthor.json()) as any;
  assert.ok(
    isStandardValidationError(blankDeleteBody),
    `blank delete author answers the standard validation envelope: ${JSON.stringify(blankDeleteBody)}`,
  );
  assert.match(String(blankDeleteBody.message), /authorIdentity/);

  // Removed legacy routes do not act as compatibility aliases.
  const legacyAdd = await fetch(`${base}/admin/api/blocklist`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' }),
  });
  assert.equal(legacyAdd.status, 404);
  const legacyDelete = await fetch(
    `${base}/admin/api/blocklist?scope=chat%3Achannel%3A-1001111&authorIdentity=chat%3A520334623`,
    { method: 'DELETE', headers: authHeaders() },
  );
  assert.equal(legacyDelete.status, 404);
  const legacyForm = await fetch(`${base}/admin/blocklist`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/x-www-form-urlencoded' }),
    body: 'scope=chat%3Achannel%3A-1001111&authorIdentity=chat%3A520334623',
    redirect: 'manual',
  });
  assert.equal(legacyForm.status, 404);

  // Unsupported methods are Fastify route misses: standard 404 JSON, no Allow.
  for (const method of ['PUT', 'PATCH']) {
    const response = await fetch(`${base}/admin/api/blocklist-entries`, {
      method,
      headers: authHeaders(),
    });
    assert.equal(response.status, 404, method);
    assert.equal(response.headers.get('allow'), null, `${method} has no Allow header`);
    const miss = (await response.json()) as {
      statusCode: number;
      error: string;
      message: string;
    };
    assert.equal(miss.statusCode, 404);
    assert.equal(miss.error, 'Not Found');
    assert.match(miss.message, /not found/i);
  }
  const unauthenticatedPut = await fetch(`${base}/admin/api/blocklist-entries`, { method: 'PUT' });
  assert.equal(unauthenticatedPut.status, 404, 'an unsupported method is a route miss before auth');
  assert.equal(unauthenticatedPut.headers.get('allow'), null);

  assert.equal(
    (await service.repository.listBlocklistEntries()).length,
    0,
    'no invalid request performed a partial write',
  );
});

test('add and remove emit sanitized lifecycle logs and only the Blocklist tab carries the client mount', async (t) => {
  const logger = new CollectingLogger();
  const { base } = await runningBlocklistService(t).start({ service: { logger } });

  await post(base, { scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' });
  const added = logger.entries.filter((entry) => entry.message === 'account blocklist entry added');
  assert.equal(added.length, 1);
  assert.equal(added[0]?.level, 'info');
  assert.deepEqual(added[0]?.data, {
    channelScope: 'chat:channel:-1001111',
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
    authorIdentity: 'chat:520334623',
  });
  assert.equal(JSON.stringify(logger.entries).includes(ADMIN_TOKEN), false);

  // Duplicate adds and missing removals are no-ops that emit no lifecycle event.
  await post(base, { scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' });
  assert.equal(
    logger.entries.filter((entry) => entry.message === 'account blocklist entry added').length,
    1,
    'a duplicate API add emits no lifecycle event',
  );

  await remove(base, 'chat:channel:-1001111', 'chat:520334623');
  const removed = logger.entries.filter((entry) => entry.message === 'account blocklist entry removed');
  assert.equal(removed.length, 1);
  assert.equal(removed[0]?.level, 'info');
  assert.deepEqual(removed[0]?.data, {
    channelScope: 'chat:channel:-1001111',
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
    authorIdentity: 'chat:520334623',
    removed: true,
  });
  assert.equal(JSON.stringify(logger.entries).includes(ADMIN_TOKEN), false);

  await remove(base, 'chat:channel:-1001111', 'chat:520334623');
  assert.equal(
    logger.entries.filter((entry) => entry.message === 'account blocklist entry removed').length,
    1,
    'a missing API removal emits no lifecycle event',
  );

  // Each existing admin page keeps its shared tab header. The Blocklist page
  // is only an Eta shell with an empty mount and its native client module.
  await post(base, { scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' });
  for (const path of ['/admin', '/admin/interactions', '/admin/mappings', '/admin/own-sites']) {
    const response = await fetch(`${base}${path}`, { headers: authHeaders() });
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type') ?? '', /^text\/html/, path);
    const html = await response.text();
    assert.equal(html.includes('api/blocklist'), false, `${path} carries no blocklist API call`);
    assert.ok(html.includes('href="/admin/blocklist"'), `${path} links to the Blocklist tab`);
    assert.equal(
      /blocklist-entry|add-entry|blocklist\/remove/.test(html),
      false,
      `${path} carries no blocklist management control`,
    );
  }
  const blocklistTab = await fetch(`${base}/admin/blocklist`, { headers: authHeaders() });
  assert.equal(blocklistTab.status, 200);
  const blocklistHtml = await blocklistTab.text();
  assert.ok(blocklistHtml.includes('data-blocklist-root'), 'the empty client mount lives on the Blocklist tab');
  assert.ok(blocklistHtml.includes('src="/admin/client/blocklist.js"'), 'the native module entry is named');
  assert.equal(blocklistHtml.includes('<form'), false, 'no server-rendered forms remain');
  assert.equal(blocklistHtml.includes('add-entry'), false);
  assert.equal(blocklistHtml.includes('blocklist/remove'), false);
});

test('a block written through the API suppresses the very next poll without restart, and the state survives a service restart', async (t) => {
  const running = runningBlocklistService(t);
  const first = await running.start();
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });

  const added = await post(first.base, { scope: `fake:${ALICE}`, authorIdentity: BOB });
  assert.equal(added.status, 201);
  first.extension.setItems([
    item({ id: 'like-blocked', author: BOB, links: [link('https://own.example/post/1')] }),
  ]);
  const blocked = await first.service.pipeline.recordPoll(account.id);
  assert.equal(blocked.suppressed, 1);
  assert.equal(blocked.created, 0);
  assert.equal(first.transport.requests.length, 0);
  assert.deepEqual(await first.service.repository.listInteractions(account.id), []);
  assert.ok(
    first.service.pipeline
      .examinedWithoutWebmention()
      .some((examined) => examined.channelScope === `fake:${ALICE}` && /blocklist/i.test(examined.reason)),
  );

  const removed = await remove(first.base, `fake:${ALICE}`, BOB);
  assert.equal(removed.status, 204);
  const allowed = await first.service.pipeline.recordPoll(account.id);
  assert.equal(allowed.suppressed, 0);
  assert.equal(allowed.created, 1);
  assert.equal(first.transport.requests.length, 1);

  // Park an entry for a channel-scoped interaction, then stop the service.
  const persisted = await post(first.base, {
    scope: 'fake:channel:ops',
    authorIdentity: BOB,
  });
  assert.equal(persisted.status, 201);
  await first.service.stop();

  // A new process over the same real SQLite data directory still has the entry
  // and enforces it on its next poll.
  const second = await running.start();
  // Let the restarted scheduler's first automatic (empty) poll settle, so the
  // account is scheduled ahead and this test's explicit poll is the only one.
  await waitFor(async () => {
    const current = await second.service.repository.getSiloAccount(account.id);
    return current?.nextPollAt !== undefined;
  });
  second.extension.setItems([
    item({
      id: 'like-after-restart',
      author: BOB,
      channelKey: 'channel:ops',
      links: [link('https://own.example/post/2')],
    }),
  ]);
  const listed = await fetch(`${second.base}/admin/api/blocklist-entries`, {
    headers: authHeaders(),
  });
  assert.equal(listed.status, 200);
  const listedBody = (await listed.json()) as { items: EntryJson[] };
  assert.equal(listedBody.items.length, 1);
  assert.equal(listedBody.items[0]?.scope, 'fake:channel:ops');
  assert.equal(listedBody.items[0]?.authorIdentity, BOB);

  const afterRestart = await second.service.pipeline.recordPoll(account.id);
  assert.equal(afterRestart.suppressed, 1);
  assert.equal(afterRestart.created, 0);
  assert.equal(second.transport.requests.length, 0);
});

test('the running blocklist API rejects repeated query values, closed body fields and blank strings while keeping domain validation and encoded composite keys', async (t) => {
  const { service, base } = await runningBlocklistService(t).start();
  await post(base, { scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' });
  await post(base, { scope: 'chat:channel:-1002222', authorIdentity: 'chat:520334623' });

  const repeatedFilter = new URLSearchParams();
  repeatedFilter.append('scope', 'chat:channel:-1001111');
  repeatedFilter.append('scope', 'chat:channel:-1002222');
  for (const query of [
    repeatedFilter.toString(),
    'unexpected=1',
    'scope=chat%3Achannel%3A-1001111&unexpected=1',
    'scope=',
    'scope=%20',
    'scope=%20%09',
  ]) {
    const rejected = await fetch(`${base}/admin/api/blocklist-entries?${query}`, {
      headers: authHeaders(),
    });
    assert.equal(rejected.status, 400, query);
    assert.ok(
      isStandardValidationError(await rejected.json()),
      `${query} answers the standard validation envelope`,
    );
  }

  const filtered = await fetch(
    `${base}/admin/api/blocklist-entries?${new URLSearchParams({
      scope: 'chat:channel:-1001111',
    }).toString()}`,
    { headers: authHeaders() },
  );
  assert.equal(filtered.status, 200);
  assert.deepEqual(await filtered.json(), {
    items: [
      {
        scope: 'chat:channel:-1001111',
        extensionId: 'chat',
        channelKey: 'channel:-1001111',
        authorIdentity: 'chat:520334623',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  });

  // Natural composite-key segments may contain URL-reserved characters; the
  // Location round-trips through DELETE because each segment is encoded.
  const specialScope = 'chat:channel/a b';
  const specialAuthor = 'author/x?y%z';
  const specialAdded = await post(base, { scope: specialScope, authorIdentity: specialAuthor });
  assert.equal(specialAdded.status, 201);
  assert.equal(
    specialAdded.location,
    '/admin/api/blocklist-entries/chat/channel%2Fa%20b/author%2Fx%3Fy%25z',
  );
  const specialRemoved = await fetch(`${base}${specialAdded.location}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  assert.equal(specialRemoved.status, 204);
  assert.deepEqual(
    (await service.repository.listBlocklistEntries()).map(
      (entry) => `${entry.scope.extensionId}:${entry.scope.channelKey} ${entry.authorIdentity}`,
    ),
    [
      'chat:channel:-1001111 chat:520334623',
      'chat:channel:-1002222 chat:520334623',
    ],
    'only the encoded composite-key row was removed',
  );

  const rawAdd = async (payload: unknown): Promise<{ status: number; body: any }> => {
    const response = await fetch(`${base}/admin/api/blocklist-entries`, {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    return { status: response.status, body: await response.json() };
  };

  for (const payload of [
    { scope: 42, authorIdentity: 'chat:x' },
    { scope: 'chat:channel:-1003333', authorIdentity: true },
    { scope: null, authorIdentity: 'chat:x' },
    { scope: ['chat:channel:-1003333'], authorIdentity: 'chat:x' },
    { authorIdentity: 'chat:x' },
    { scope: 'chat:channel:-1003333' },
    { scope: 'chat:channel:-1003333', authorIdentity: 7 },
  ]) {
    const rejected = await rawAdd(payload);
    assert.equal(rejected.status, 400, JSON.stringify(payload));
    assert.equal(rejected.body.statusCode, 400);
    assert.equal(rejected.body.code, 'FST_ERR_VALIDATION');
    assert.equal(rejected.body.error, 'Bad Request');
    assert.ok(Array.isArray(rejected.body.validation) && rejected.body.validation.length > 0);
  }
  assert.equal(
    (await service.repository.listBlocklistEntries()).length,
    2,
    'no coerced or malformed payload stored an entry',
  );

  const withExtra = await rawAdd({
    scope: 'chat:channel:-1003333',
    authorIdentity: 'chat:520334624',
    ignored: { nested: true },
  });
  assert.equal(withExtra.status, 400);
  assert.equal(withExtra.body.statusCode, 400);
  assert.equal(withExtra.body.error, 'Bad Request');
  assert.equal(withExtra.body.code, 'FST_ERR_VALIDATION');
  assert.ok(Array.isArray(withExtra.body.validation) && withExtra.body.validation.length > 0);
  assert.equal(
    (await service.repository.listBlocklistEntries()).length,
    2,
    'the closed add body rejected the extra field without storing an entry',
  );

  // Blank strings are rejected by the schema's non-blank rule before the service.
  const blankAuthor = await rawAdd({
    scope: 'chat:channel:-1003333',
    authorIdentity: '   ',
  });
  assert.equal(blankAuthor.status, 400);
  assert.ok(
    isStandardValidationError(blankAuthor.body),
    `blank authorIdentity answers the standard validation envelope: ${JSON.stringify(blankAuthor.body)}`,
  );
  assert.match(String(blankAuthor.body.message), /authorIdentity/);
  const blankScope = await rawAdd({
    scope: ' \t\n ',
    authorIdentity: 'chat:520334624',
  });
  assert.equal(blankScope.status, 400);
  assert.ok(
    isStandardValidationError(blankScope.body),
    `blank scope answers the standard validation envelope: ${JSON.stringify(blankScope.body)}`,
  );
  assert.match(String(blankScope.body.message), /scope/);
  assert.equal(
    (await service.repository.listBlocklistEntries()).length,
    2,
    'no blank-string payload stored an entry',
  );

  // Well-shaped strings reach the blocklist service, which keeps its domain 400 messages.
  const unknownExtension = await rawAdd({
    scope: 'unknown:channel:-1003333',
    authorIdentity: 'chat:520334624',
  });
  assert.equal(unknownExtension.status, 400);
  assert.deepEqual(unknownExtension.body, {
    statusCode: 400,
    error: 'Bad Request',
    message: 'no extension registered: unknown',
  });
  const malformedScope = await rawAdd({
    scope: 'chat',
    authorIdentity: 'chat:520334624',
  });
  assert.equal(malformedScope.status, 400);
  assert.deepEqual(malformedScope.body, {
    statusCode: 400,
    error: 'Bad Request',
    message: 'scope must be "<extensionId>:<channelKey>", for example "chat:channel:-1001111"',
  });
  assert.equal(
    (await service.repository.listBlocklistEntries()).length,
    2,
    'domain-rejected payloads stored no entry',
  );
});
