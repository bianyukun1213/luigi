import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { fakeExtension } from '../fixtures/fake-extension.ts';
import { item, link } from '../fixtures/harness.ts';
import { ADMIN_TOKEN, authHeaders, runningService } from '../fixtures/running-service.ts';

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Ticket 02's authors listing on the existing authenticated local admin API:
 * current profile values only, optional extension filter, and a record that
 * survives all of its source pages becoming tombstones.
 */

function startedService(t: TestContext) {
  return runningService(t, {
    prefix: 'luigi-authors-api-',
    service: { deliveryIntervalMs: 60_000, random: () => 0.5 },
    extensions: () => ({
      fake: fakeExtension({ id: 'fake' }),
      chat: fakeExtension({ id: 'chat' }),
    }),
  }).start();
}

interface AuthorJson {
  readonly id: string;
  readonly extensionId: string;
  readonly authorNativeId: string;
  readonly authorIdentity: string;
  readonly displayName: string | null;
  readonly handle: string | null;
  readonly profileUrl: string | null;
  readonly avatarUrl: string | null;
  readonly avatarVersion: number;
  readonly refresh: {
    readonly state: string;
    readonly lastAttemptAt: string | null;
    readonly lastSuccessAt: string | null;
    readonly nextDueAt: string | null;
    readonly consecutiveFailures: number;
    readonly lastError: string | null;
    readonly unavailableAt: string | null;
  };
  readonly createdAt: string;
  readonly updatedAt: string;
}

async function listAuthors(
  base: string,
  query = '',
): Promise<{ status: number; body: { count: number; authors: AuthorJson[] } }> {
  const response = await fetch(`${base}/admin/api/authors${query}`, { headers: authHeaders() });
  return { status: response.status, body: (await response.json()) as { count: number; authors: AuthorJson[] } };
}

test('the authors API is guarded by the existing admin authentication', async (t) => {
  const { base, cookie } = await startedService(t);

  const unauthenticated = await fetch(`${base}/admin/api/authors`);
  assert.equal(unauthenticated.status, 401);
  assert.deepEqual(await unauthenticated.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });

  const wrongToken = await fetch(`${base}/admin/api/authors`, {
    headers: { authorization: 'Bearer not-the-token' },
  });
  assert.equal(wrongToken.status, 401);
  assert.deepEqual(await wrongToken.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });

  const entry = await fetch(`${base}/admin?token=${encodeURIComponent(ADMIN_TOKEN)}`, {
    redirect: 'manual',
  });
  assert.equal(entry.status, 302);
  const withCookie = await fetch(`${base}/admin/api/authors`, { headers: { cookie } });
  assert.equal(withCookie.status, 200);
  assert.deepEqual(await withCookie.json(), { count: 0, authors: [] });

  const wrongMethod = await fetch(`${base}/admin/api/authors`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: '{}',
  });
  assert.equal(wrongMethod.status, 404);
  assert.equal(wrongMethod.headers.get('allow'), null);
  assert.deepEqual(await wrongMethod.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'Route POST:/admin/api/authors not found',
  });

  // An unsupported method is a Fastify route miss: authentication guards the
  // registered GET route, never a legacy dispatch of the same path.
  const anonymousWrongMethod = await fetch(`${base}/admin/api/authors`, { method: 'POST' });
  assert.equal(anonymousWrongMethod.status, 404);
  assert.deepEqual(await anonymousWrongMethod.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'Route POST:/admin/api/authors not found',
  });

  const list = await fetch(`${base}/admin/api/authors`, { headers: authHeaders() });
  const head = await fetch(`${base}/admin/api/authors`, {
    method: 'HEAD',
    headers: authHeaders(),
  });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), list.headers.get('content-type'));
  assert.equal(head.headers.get('content-length'), list.headers.get('content-length'));
  assert.equal(await head.text(), '');
});

test('the authors API lists current profiles, filters by extension and survives all pages being tombstoned', async (t) => {
  const { service, fake, chat, base } = await startedService(t);
  const fakeAccount = await service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'fake-credential',
  });
  const chatAccount = await service.pipeline.connectAccount({
    extensionId: 'chat',
    credential: 'chat-credential',
  });

  fake.setItems([
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      nativeId: 'bob-native',
      author: 'fake:bob',
      links: [link('https://own.example/post/1')],
      profile: {
        displayName: 'Bob B.',
        handle: '@bob@fake.example',
        profileUrl: 'https://fake.example/@bob',
      },
    }),
    item({
      id: 'like-2',
      classified: 'like-of',
      nativeId: 'carol-native',
      author: 'fake:carol',
      links: [link('https://own.example/post/2')],
      profile: { displayName: 'Carol' },
    }),
  ]);
  chat.setItems([
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      nativeId: '501',
      author: 'chat:501',
      links: [link('https://own.example/post/3')],
      profile: { displayName: 'Dana', handle: '@dana', profileUrl: 'https://t.me/dana' },
    }),
  ]);
  await service.pipeline.recordPoll(fakeAccount.id);
  await service.pipeline.recordPoll(chatAccount.id);

  const all = await listAuthors(base);
  assert.equal(all.status, 200);
  assert.equal(all.body.count, 3);
  assert.deepEqual(
    all.body.authors.map((author) => `${author.extensionId} ${author.authorNativeId}`),
    ['chat 501', 'fake bob-native', 'fake carol-native'],
    'deterministic extension id then native id order',
  );

  const [chatAuthor, bob, carol] = all.body.authors;
  assert.ok(chatAuthor !== undefined && bob !== undefined && carol !== undefined);
  const storedBob = await service.repository.findAuthorByNativeId('fake', 'bob-native');
  const storedCarol = await service.repository.findAuthorByNativeId('fake', 'carol-native');
  assert.ok(storedBob !== undefined && storedCarol !== undefined);

  assert.deepEqual(Object.keys(bob).sort(), [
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
  ]);
  assert.deepEqual(bob, {
    id: storedBob.id,
    extensionId: 'fake',
    authorNativeId: 'bob-native',
    authorIdentity: 'fake:bob',
    displayName: 'Bob B.',
    handle: '@bob@fake.example',
    profileUrl: 'https://fake.example/@bob',
    avatarUrl: null,
    avatarVersion: 0,
    refresh: {
      state: 'scheduled',
      lastAttemptAt: null,
      lastSuccessAt: null,
      nextDueAt: '2026-01-02T00:00:00.000Z',
      consecutiveFailures: 0,
      lastError: null,
      unavailableAt: null,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.deepEqual(carol, {
    id: storedCarol.id,
    extensionId: 'fake',
    authorNativeId: 'carol-native',
    authorIdentity: 'fake:carol',
    displayName: 'Carol',
    handle: null,
    profileUrl: null,
    avatarUrl: null,
    avatarVersion: 0,
    refresh: {
      state: 'scheduled',
      lastAttemptAt: null,
      lastSuccessAt: null,
      nextDueAt: '2026-01-02T00:00:00.000Z',
      consecutiveFailures: 0,
      lastError: null,
      unavailableAt: null,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(chatAuthor.authorIdentity, 'chat:501');
  assert.equal(chatAuthor.displayName, 'Dana');

  const fakeOnly = await listAuthors(base, '?extension=fake');
  assert.equal(fakeOnly.status, 200);
  assert.equal(fakeOnly.body.count, 2);
  assert.deepEqual(
    fakeOnly.body.authors.map((author) => author.authorNativeId),
    ['bob-native', 'carol-native'],
  );
  const chatOnly = await listAuthors(base, '?extension=chat');
  assert.equal(chatOnly.status, 200);
  assert.deepEqual(
    chatOnly.body.authors.map((author) => author.authorIdentity),
    ['chat:501'],
  );
  const none = await listAuthors(base, '?extension=missing');
  assert.deepEqual(none.body, { count: 0, authors: [] });

  // The legacy filter name stays equivalent, both names trim surrounding
  // whitespace and the first submitted value wins.
  const legacyFilter = await listAuthors(base, '?extensionId=chat');
  assert.equal(legacyFilter.status, 200);
  assert.equal(legacyFilter.body.count, 1);
  assert.deepEqual(
    legacyFilter.body.authors.map((author) => author.authorIdentity),
    ['chat:501'],
  );
  const trimmedExtension = await listAuthors(base, '?extension=%20fake%20');
  assert.equal(trimmedExtension.status, 200);
  assert.equal(trimmedExtension.body.count, 2);
  assert.deepEqual(
    trimmedExtension.body.authors.map((author) => author.extensionId),
    ['fake', 'fake'],
  );
  const trimmedLegacy = await listAuthors(base, '?extensionId=%20chat%20');
  assert.equal(trimmedLegacy.status, 200);
  assert.deepEqual(
    trimmedLegacy.body.authors.map((author) => author.authorIdentity),
    ['chat:501'],
  );
  const extensionWins = await listAuthors(base, '?extension=chat&extensionId=fake');
  assert.equal(extensionWins.status, 200);
  assert.deepEqual(
    extensionWins.body.authors.map((author) => author.authorIdentity),
    ['chat:501'],
  );
  const repeated = await listAuthors(base, '?extension=fake&extension=chat');
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.count, 2);
  assert.deepEqual(
    repeated.body.authors.map((author) => author.extensionId),
    ['fake', 'fake'],
  );
  for (const query of [
    '?extension=',
    '?extension=%20%20',
    '?extensionId=',
    '?extensionId=%20',
    '?extension=&extensionId=fake',
  ]) {
    const blank = await fetch(`${base}/admin/api/authors${query}`, { headers: authHeaders() });
    assert.equal(blank.status, 400, query);
    assert.deepEqual(await blank.json(), {
      statusCode: 400,
      error: 'Bad Request',
      message: 'extension must be a non-empty string',
    });
  }

  // A later observation replaces the current profile values; the listing
  // exposes only those current values, never the old name or handle.
  fake.setItems([
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      nativeId: 'bob-native',
      author: 'fake:bob',
      links: [link('https://own.example/post/1')],
      profile: {
        displayName: 'Bobby',
        handle: '@bobby@fake.example',
        profileUrl: 'https://fake.example/@bobby',
      },
    }),
    item({
      id: 'like-2',
      classified: 'like-of',
      nativeId: 'carol-native',
      author: 'fake:carol',
      links: [link('https://own.example/post/2')],
      profile: { displayName: 'Carol' },
    }),
  ]);
  await service.pipeline.recordPoll(fakeAccount.id);
  const afterRename = await listAuthors(base, '?extension=fake');
  const renamedBob = afterRename.body.authors[0];
  assert.ok(renamedBob !== undefined);
  assert.equal(renamedBob.displayName, 'Bobby');
  assert.equal(renamedBob.handle, '@bobby@fake.example');
  assert.equal(renamedBob.profileUrl, 'https://fake.example/@bobby');
  assert.equal(renamedBob.authorIdentity, 'fake:bob');
  const renamedJson = JSON.stringify(renamedBob);
  assert.equal(renamedJson.includes('Bob B.'), false);
  assert.equal(renamedJson.includes('@bob@fake.example'), false);
  assert.equal('aliases' in renamedBob, false);

  // Tombstone every source page of every author: the records are retained.
  fake.setItems([]);
  chat.setItems([]);
  for (const account of [fakeAccount, chatAccount]) {
    for (const interaction of await service.repository.listInteractions(account.id)) {
      const page = await service.repository.findSourcePageByInteraction(interaction.id);
      assert.ok(page !== undefined);
      const triggering = await service.pipeline.renderSourcePage(page.opaqueId);
      assert.equal(triggering?.statusCode, 200, 'the triggering request serves the stored snapshot');
      await waitFor(
        async () => (await service.repository.getSourcePage(page.id))?.state === 'tombstone',
        `the background deletion refresh for ${page.opaqueId}`,
      );
      const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
      assert.equal(rendered?.statusCode, 410);
    }
  }
  const afterTombstones = await listAuthors(base);
  assert.equal(afterTombstones.status, 200);
  assert.equal(afterTombstones.body.count, 3);
  assert.deepEqual(
    afterTombstones.body.authors.map((author) => author.authorIdentity),
    ['chat:501', 'fake:bob', 'fake:carol'],
  );

  // No new web admin view exists on any existing page.
  for (const path of ['/admin', '/admin/interactions', '/admin/mappings', '/admin/own-sites']) {
    const response = await fetch(`${base}${path}`, { headers: authHeaders() });
    assert.equal(response.status, 200, path);
    const html = await response.text();
    assert.equal(html.includes('api/authors'), false, path);
    assert.equal(html.includes('/admin/authors'), false, path);
  }
});
