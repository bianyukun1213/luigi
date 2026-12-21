import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { fakeExtension } from '../fixtures/fake-extension.ts';
import { item, link } from '../fixtures/harness.ts';
import { ADMIN_TOKEN, authHeaders, runningService } from '../fixtures/running-service.ts';
import { CollectingLogger } from '../fixtures/test-doubles.ts';

/**
 * Ticket 01's management seam: the authenticated admin JSON API for the
 * per-channel account blocklist, driven over a real loopback listener against
 * the wired service. Also proves the dynamic-load promise: a write through the
 * API changes the very next poll with no restart, and survives a restart.
 */

const BOB = '@bob@fake.example';
const ALICE = '@alice@fake.example';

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

async function list(base: string, query = ''): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}/admin/api/blocklist${query}`, { headers: authHeaders() });
  return { status: response.status, body: await response.json() };
}

async function post(
  base: string,
  payload: unknown,
): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}/admin/api/blocklist`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}

async function remove(
  base: string,
  scope: string,
  authorIdentity: string,
): Promise<{ status: number; body: any }> {
  const params = new URLSearchParams({ scope, authorIdentity });
  const response = await fetch(`${base}/admin/api/blocklist?${params.toString()}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  return { status: response.status, body: await response.json() };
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

test('the admin blocklist API lists, adds, filters and removes entries through the shared service', async (t) => {
  const { service, base } = await runningBlocklistService(t).start();

  const empty = await list(base);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { count: 0, entries: [] });

  const added = await post(base, {
    scope: 'chat:channel:-1001111',
    authorIdentity: '  chat:520334623  ',
  });
  assert.equal(added.status, 200);
  const entry: EntryJson = {
    scope: 'chat:channel:-1001111',
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
    authorIdentity: 'chat:520334623',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  assert.deepEqual(added.body, { entry });

  // The duplicate add is idempotent: same stored entry and still one row.
  const again = await post(base, {
    scope: 'chat:channel:-1001111',
    authorIdentity: 'chat:520334623',
  });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, { entry });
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
  assert.equal(all.body.count, 4);
  assert.deepEqual(
    all.body.entries.map((listed: EntryJson) => `${listed.scope} ${listed.authorIdentity}`),
    [
      'chat:channel:-1001111 chat:520334623',
      'chat:channel:-1002222 chat:520334623',
      'social:@alice@instance @bob@example.social',
      'social-work:@alice@instance @bob@example.social',
    ],
    'listing is deterministic and carries the canonical scope spelling',
  );
  for (const listed of all.body.entries as EntryJson[]) {
    assert.equal(listed.scope, `${listed.extensionId}:${listed.channelKey}`);
    assert.equal(typeof listed.createdAt, 'string');
  }

  const filtered = await list(
    base,
    `?${new URLSearchParams({ scope: 'chat:channel:-1001111' }).toString()}`,
  );
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.count, 1);
  assert.deepEqual(
    filtered.body.entries.map((listed: EntryJson) => listed.authorIdentity),
    ['chat:520334623'],
  );

  const removed = await remove(base, 'chat:channel:-1001111', 'chat:520334623');
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body, { removed: true });
  const removedAgain = await remove(base, 'chat:channel:-1001111', 'chat:520334623');
  assert.equal(removedAgain.status, 200);
  assert.deepEqual(removedAgain.body, { removed: false }, 'a missing removal is idempotent');
  const afterRemove = await list(base);
  assert.equal(afterRemove.body.count, 3);
  assert.equal(
    (afterRemove.body.entries as EntryJson[]).some(
      (listed) => listed.scope === 'chat:channel:-1001111',
    ),
    false,
  );
});

test('the admin blocklist API manages extension-wide entries for a supporting extension alongside per-channel rows and rejects other extensions wildcard scopes', async (t) => {
  const logger = new CollectingLogger();
  const { service, base } = await runningBlocklistService(t).start({ service: { logger } });
  const author = 'chat:501';
  const wildcardScope = 'chat:*';

  const added = await post(base, { scope: wildcardScope, authorIdentity: author });
  assert.equal(added.status, 200);
  const wildcardEntry: EntryJson = {
    scope: wildcardScope,
    extensionId: 'chat',
    channelKey: '*',
    authorIdentity: author,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  assert.deepEqual(added.body, { entry: wildcardEntry });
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
  assert.deepEqual(duplicate.body, { entry: wildcardEntry });
  assert.equal(
    logger.entries.filter((entry) => entry.message === 'account blocklist entry added').length,
    1,
  );

  // The per-channel row for the same author stays a separate, independent row.
  const exactScope = 'chat:channel:-1001111';
  const exact = await post(base, { scope: exactScope, authorIdentity: author });
  assert.equal(exact.status, 200);
  assert.equal((exact.body as { entry: EntryJson }).entry.channelKey, 'channel:-1001111');
  assert.deepEqual(
    (exact.body as { entry: EntryJson }).entry.scope,
    exactScope,
  );

  const all = await list(base);
  assert.equal(all.status, 200);
  assert.deepEqual(
    all.body.entries.map((entry: EntryJson) => `${entry.scope} ${entry.authorIdentity}`),
    [`chat:* ${author}`, `${exactScope} ${author}`],
  );
  const filtered = await list(
    base,
    `?${new URLSearchParams({ scope: wildcardScope }).toString()}`,
  );
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.count, 1);
  assert.deepEqual(filtered.body.entries, [wildcardEntry]);
  const exactFiltered = await list(
    base,
    `?${new URLSearchParams({ scope: exactScope }).toString()}`,
  );
  assert.equal(exactFiltered.status, 200);
  assert.deepEqual(
    exactFiltered.body.entries.map((entry: EntryJson) => entry.scope),
    [exactScope],
  );

  // Removing only the wildcard leaves the per-channel entry in place.
  const removed = await remove(base, wildcardScope, author);
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body, { removed: true });
  const removedAgain = await remove(base, wildcardScope, author);
  assert.equal(removedAgain.status, 200);
  assert.deepEqual(removedAgain.body, { removed: false });
  const afterRemoval = await list(base);
  assert.deepEqual(
    afterRemoval.body.entries.map((entry: EntryJson) => entry.scope),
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
  const countBeforeRejections = (await list(base)).body.count;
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
  assert.equal((await list(base)).body.count, countBeforeRejections);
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

  const unauthenticatedList = await fetch(`${base}/admin/api/blocklist`);
  assert.equal(unauthenticatedList.status, 401);
  assert.deepEqual(await unauthenticatedList.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });
  const unauthenticatedAdd = await fetch(`${base}/admin/api/blocklist`, {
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
    `${base}/admin/api/blocklist?${new URLSearchParams({ scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' }).toString()}`,
    { method: 'DELETE' },
  );
  assert.equal(unauthenticatedRemove.status, 401);
  assert.deepEqual(await unauthenticatedRemove.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });

  const wrongToken = await fetch(`${base}/admin/api/blocklist`, {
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
  const cookieList = await fetch(`${base}/admin/api/blocklist`, { headers: { cookie } });
  assert.equal(cookieList.status, 200);
  assert.deepEqual(await cookieList.json(), { count: 0, entries: [] });
  const cookieAdd = await fetch(`${base}/admin/api/blocklist`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: valid,
  });
  assert.equal(cookieAdd.status, 200);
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

  const cases: { payload: unknown; pattern: RegExp }[] = [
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
    { payload: { scope: 'chat', authorIdentity: 'chat:520334623' }, pattern: /scope/ },
    { payload: { scope: 'chat:', authorIdentity: 'chat:520334623' }, pattern: /scope/ },
    { payload: { scope: 'chat:   ', authorIdentity: 'chat:520334623' }, pattern: /scope/ },
    { payload: { scope: ':channel:-1001111', authorIdentity: 'chat:520334623' }, pattern: /scope/ },
    {
      payload: { scope: 'unknown:channel:-1001111', authorIdentity: 'chat:520334623' },
      pattern: /unknown/,
    },
  ];
  for (const { payload, pattern } of cases) {
    const response = await post(base, payload);
    assert.equal(response.status, 400, JSON.stringify(payload));
    assert.equal(response.body.statusCode, 400, JSON.stringify(payload));
    assert.equal(response.body.error, 'Bad Request', JSON.stringify(payload));
    assert.match(
      String(response.body.message),
      pattern,
      `error names the problem for ${JSON.stringify(payload)}`,
    );
  }

  // Bad list filter and bad delete input are 400s as well.
  const badFilter = await fetch(`${base}/admin/api/blocklist?scope=chat`, {
    headers: authHeaders(),
  });
  assert.equal(badFilter.status, 400);
  const badFilterBody = (await badFilter.json()) as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(badFilterBody.statusCode, 400);
  assert.equal(badFilterBody.error, 'Bad Request');
  assert.match(String(badFilterBody.message), /scope/);

  const missingDeleteFields = await fetch(`${base}/admin/api/blocklist`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  assert.equal(missingDeleteFields.status, 400);
  const missingDeleteBody = (await missingDeleteFields.json()) as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(missingDeleteBody.statusCode, 400);
  assert.equal(missingDeleteBody.error, 'Bad Request');
  assert.match(
    String(missingDeleteBody.message),
    /scope|authorIdentity/,
  );
  const blankDeleteAuthor = await fetch(
    `${base}/admin/api/blocklist?${new URLSearchParams({ scope: 'chat:channel:-1001111', authorIdentity: '  ' }).toString()}`,
    { method: 'DELETE', headers: authHeaders() },
  );
  assert.equal(blankDeleteAuthor.status, 400);
  const blankDeleteBody = (await blankDeleteAuthor.json()) as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(blankDeleteBody.statusCode, 400);
  assert.equal(blankDeleteBody.error, 'Bad Request');
  assert.match(String(blankDeleteBody.message), /authorIdentity/);

  // Unsupported methods are Fastify route misses: standard 404 JSON, no Allow.
  for (const method of ['PUT', 'PATCH']) {
    const response = await fetch(`${base}/admin/api/blocklist`, {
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
  const unauthenticatedPut = await fetch(`${base}/admin/api/blocklist`, { method: 'PUT' });
  assert.equal(unauthenticatedPut.status, 404, 'an unsupported method is a route miss before auth');
  assert.equal(unauthenticatedPut.headers.get('allow'), null);

  assert.equal(
    (await service.repository.listBlocklistEntries()).length,
    0,
    'no invalid request performed a partial write',
  );
});

test('add and remove emit sanitized lifecycle logs and only the Blocklist tab carries management controls', async (t) => {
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

  // Each existing read-only admin page still renders with entries stored. Its
  // shared tab header links to the Blocklist tab, while the add form and the
  // per-row Remove forms live on the Blocklist tab alone.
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
  assert.ok(blocklistHtml.includes('add-entry'), 'the add form lives on the Blocklist tab');
  assert.ok(blocklistHtml.includes('blocklist/remove'), 'the Remove forms live on the Blocklist tab');
});

test('a block written through the API suppresses the very next poll without restart, and the state survives a service restart', async (t) => {
  const running = runningBlocklistService(t);
  const first = await running.start();
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });

  const added = await post(first.base, { scope: `fake:${ALICE}`, authorIdentity: BOB });
  assert.equal(added.status, 200);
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
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body, { removed: true });
  const allowed = await first.service.pipeline.recordPoll(account.id);
  assert.equal(allowed.suppressed, 0);
  assert.equal(allowed.created, 1);
  assert.equal(first.transport.requests.length, 1);

  // Park an entry for a channel-scoped interaction, then stop the service.
  const persisted = await post(first.base, {
    scope: 'fake:channel:ops',
    authorIdentity: BOB,
  });
  assert.equal(persisted.status, 200);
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
  const listed = await fetch(`${second.base}/admin/api/blocklist`, { headers: authHeaders() });
  assert.equal(listed.status, 200);
  const listedBody = (await listed.json()) as { count: number; entries: EntryJson[] };
  assert.equal(listedBody.count, 1);
  assert.equal(listedBody.entries[0]?.scope, 'fake:channel:ops');
  assert.equal(listedBody.entries[0]?.authorIdentity, BOB);

  const afterRestart = await second.service.pipeline.recordPoll(account.id);
  assert.equal(afterRestart.suppressed, 1);
  assert.equal(afterRestart.created, 0);
  assert.equal(second.transport.requests.length, 0);
});

test('the running blocklist API keeps the first repeated query value, strict JSON string types and ignored extra fields', async (t) => {
  const { service, base } = await runningBlocklistService(t).start();
  await post(base, { scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' });
  await post(base, { scope: 'chat:channel:-1002222', authorIdentity: 'chat:520334623' });

  const repeatedFilter = new URLSearchParams();
  repeatedFilter.append('scope', 'chat:channel:-1001111');
  repeatedFilter.append('scope', 'chat:channel:-1002222');
  const filtered = await fetch(`${base}/admin/api/blocklist?${repeatedFilter.toString()}`, {
    headers: authHeaders(),
  });
  assert.equal(filtered.status, 200);
  assert.deepEqual(await filtered.json(), {
    count: 1,
    entries: [
      {
        scope: 'chat:channel:-1001111',
        extensionId: 'chat',
        channelKey: 'channel:-1001111',
        authorIdentity: 'chat:520334623',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  });

  const repeatedDelete = new URLSearchParams();
  repeatedDelete.append('scope', 'chat:channel:-1001111');
  repeatedDelete.append('scope', 'chat:channel:-1002222');
  repeatedDelete.append('authorIdentity', 'chat:520334623');
  repeatedDelete.append('authorIdentity', 'chat:ignored');
  const removed = await fetch(`${base}/admin/api/blocklist?${repeatedDelete.toString()}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { removed: true });
  assert.deepEqual(
    (await list(base)).body.entries.map((entry: EntryJson) => entry.scope),
    ['chat:channel:-1002222'],
    'only the first repeated scope and identity were removed',
  );

  const rawAdd = async (payload: unknown): Promise<{ status: number; body: any }> => {
    const response = await fetch(`${base}/admin/api/blocklist`, {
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
    1,
    'no coerced or malformed payload stored an entry',
  );

  const withExtra = await rawAdd({
    scope: 'chat:channel:-1003333',
    authorIdentity: 'chat:520334624',
    ignored: { nested: true },
  });
  assert.equal(withExtra.status, 200);
  assert.deepEqual(withExtra.body, {
    entry: {
      scope: 'chat:channel:-1003333',
      extensionId: 'chat',
      channelKey: 'channel:-1003333',
      authorIdentity: 'chat:520334624',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  });

  // Blank strings pass JSON schema types and are rejected by Luigi's application validation.
  const blankAuthor = await rawAdd({
    scope: 'chat:channel:-1003333',
    authorIdentity: '   ',
  });
  assert.equal(blankAuthor.status, 400);
  assert.deepEqual(blankAuthor.body, {
    statusCode: 400,
    error: 'Bad Request',
    message: 'authorIdentity is required and must be a non-empty string',
  });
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
});
