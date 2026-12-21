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
 * Ticket 45: the Authors JSON resources on the authenticated local admin API:
 * the collection is `{items}`, one author is addressed by its server-issued
 * resource id, the `extensionId` filter is the only filter and the old
 * `extension` alias is gone.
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

interface AuthorListJson {
  readonly items: AuthorJson[];
}

async function listAuthors(
  base: string,
  query = '',
): Promise<{ status: number; body: AuthorListJson; raw: Record<string, unknown> }> {
  const response = await fetch(`${base}/admin/api/authors${query}`, { headers: authHeaders() });
  const raw = (await response.json()) as Record<string, unknown>;
  return { status: response.status, body: raw as unknown as AuthorListJson, raw };
}

test('the Authors page is a protected Eta shell with navigation and its native ES module client', async (t) => {
  const { base } = await startedService(t);

  const unauthenticated = await fetch(`${base}/admin/authors`);
  assert.equal(unauthenticated.status, 401);

  const page = await fetch(`${base}/admin/authors`, { headers: authHeaders() });
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  const html = await page.text();
  assert.match(html, /<h1>Authors<\/h1>/);
  assert.match(html, /data-authors-root/);
  assert.match(
    html,
    /<script type="module" src="\/admin\/client\/authors\.js"><\/script>/,
  );
  assert.match(html, /aria-current="page" href="\/admin\/authors">Authors<\/a>/);
  assert.equal(html.includes('/admin/api/authors'), false, 'the shell bakes in no author data');
  for (const tag of ['form', 'button', 'table', 'input', 'select']) {
    assert.equal(html.includes(`<${tag}`), false, `the shell carries no server-rendered ${tag}`);
  }

  // The shared navigation on every page links to the new Authors tab.
  const home = await fetch(`${base}/admin`, { headers: authHeaders() });
  assert.equal(home.status, 200);
  const homeHtml = await home.text();
  assert.ok(homeHtml.includes('href="/admin/authors">Authors</a>'));

  const moduleResponse = await fetch(`${base}/admin/client/authors.js`, {
    headers: authHeaders(),
  });
  assert.equal(moduleResponse.status, 200);
  assert.match(moduleResponse.headers.get('content-type') ?? '', /text\/javascript/);
  const source = await moduleResponse.text();
  assert.match(source, /from '\.\/shared\.js'/);
  assert.match(source, /\/api\/authors/);
  assert.match(source, /\/refreshes/);
  assert.equal((await fetch(`${base}/admin/client/authors.js`)).status, 401);
});

test('the authors API is guarded by the existing admin authentication and serves the collection shape', async (t) => {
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
  assert.deepEqual(await withCookie.json(), { items: [] });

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

  // An unsupported method is a Fastify route miss: authentication guards only
  // the registered GET route at this path.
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

test('the authors API lists current profiles, filters only by extensionId and survives all pages being tombstoned', async (t) => {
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
  assert.deepEqual(Object.keys(all.raw), ['items'], 'the collection is {items} with no legacy metadata');
  assert.equal(all.body.items.length, 3);
  assert.deepEqual(
    all.body.items.map((author) => `${author.extensionId} ${author.authorNativeId}`),
    ['chat 501', 'fake bob-native', 'fake carol-native'],
    'deterministic extension id then native id order',
  );

  const [chatAuthor, bob, carol] = all.body.items;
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

  // One author resource is read directly by its server-issued resource id.
  const itemResponse = await fetch(
    `${base}/admin/api/authors/${encodeURIComponent(bob.id)}`,
    { headers: authHeaders() },
  );
  assert.equal(itemResponse.status, 200);
  assert.deepEqual(await itemResponse.json(), bob);

  const itemUnauthenticated = await fetch(
    `${base}/admin/api/authors/${encodeURIComponent(bob.id)}`,
  );
  assert.equal(itemUnauthenticated.status, 401);
  assert.deepEqual(await itemUnauthenticated.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });

  for (const unknownId of ['no-such-author', 'bob-native', encodeURIComponent('fake:bob')]) {
    const missing = await fetch(`${base}/admin/api/authors/${unknownId}`, {
      headers: authHeaders(),
    });
    assert.equal(missing.status, 404, unknownId);
    assert.deepEqual(await missing.json(), {
      statusCode: 404,
      error: 'Not Found',
      message: `no such author: ${decodeURIComponent(unknownId)}`,
    });
  }

  const fakeOnly = await listAuthors(base, '?extensionId=fake');
  assert.equal(fakeOnly.status, 200);
  assert.deepEqual(Object.keys(fakeOnly.raw), ['items']);
  assert.equal(fakeOnly.body.items.length, 2);
  assert.deepEqual(
    fakeOnly.body.items.map((author) => author.authorNativeId),
    ['bob-native', 'carol-native'],
  );
  const chatOnly = await listAuthors(base, '?extensionId=chat');
  assert.equal(chatOnly.status, 200);
  assert.deepEqual(
    chatOnly.body.items.map((author) => author.authorIdentity),
    ['chat:501'],
  );
  const none = await listAuthors(base, '?extensionId=missing');
  assert.deepEqual(none.body, { items: [] });

  // The old `extension` query alias is gone: it no longer filters (and is not
  // rejected as a validation error either).
  const oldAliasIgnored = await listAuthors(base, '?extension=chat');
  assert.equal(oldAliasIgnored.status, 200);
  assert.equal(oldAliasIgnored.body.items.length, 3);
  const oldAliasWithNew = await listAuthors(base, '?extension=chat&extensionId=fake');
  assert.equal(oldAliasWithNew.status, 200);
  assert.deepEqual(
    oldAliasWithNew.body.items.map((author) => author.extensionId),
    ['fake', 'fake'],
  );
  const blankOldAlias = await listAuthors(base, '?extension=');
  assert.equal(blankOldAlias.status, 200);
  assert.equal(blankOldAlias.body.items.length, 3);

  // The extensionId filter trims surrounding whitespace and the first
  // submitted value wins.
  const trimmedExtension = await listAuthors(base, '?extensionId=%20fake%20');
  assert.equal(trimmedExtension.status, 200);
  assert.equal(trimmedExtension.body.items.length, 2);
  assert.deepEqual(
    trimmedExtension.body.items.map((author) => author.extensionId),
    ['fake', 'fake'],
  );
  const repeated = await listAuthors(base, '?extensionId=fake&extensionId=chat');
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.items.length, 2);
  assert.deepEqual(
    repeated.body.items.map((author) => author.extensionId),
    ['fake', 'fake'],
  );
  for (const query of ['?extensionId=', '?extensionId=%20', '?extensionId=%20%20']) {
    const blank = await fetch(`${base}/admin/api/authors${query}`, { headers: authHeaders() });
    assert.equal(blank.status, 400, query);
    assert.deepEqual(await blank.json(), {
      statusCode: 400,
      error: 'Bad Request',
      message: 'extensionId must be a non-empty string',
    });
  }

  // A later observation replaces the current profile values; both the listing
  // and the item expose only those current values, never the old name/handle.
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
  const afterRename = await listAuthors(base, '?extensionId=fake');
  const renamedBob = afterRename.body.items[0];
  assert.ok(renamedBob !== undefined);
  assert.equal(renamedBob.displayName, 'Bobby');
  assert.equal(renamedBob.handle, '@bobby@fake.example');
  assert.equal(renamedBob.profileUrl, 'https://fake.example/@bobby');
  assert.equal(renamedBob.authorIdentity, 'fake:bob');
  const renamedJson = JSON.stringify(renamedBob);
  assert.equal(renamedJson.includes('Bob B.'), false);
  assert.equal(renamedJson.includes('@bob@fake.example'), false);
  assert.equal('aliases' in renamedBob, false);

  const renamedItem = await fetch(
    `${base}/admin/api/authors/${encodeURIComponent(renamedBob.id)}`,
    { headers: authHeaders() },
  );
  assert.equal(renamedItem.status, 200);
  assert.deepEqual(await renamedItem.json(), renamedBob);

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
  assert.equal(afterTombstones.body.items.length, 3);
  assert.deepEqual(
    afterTombstones.body.items.map((author) => author.authorIdentity),
    ['chat:501', 'fake:bob', 'fake:carol'],
  );
  const retainedItem = await fetch(
    `${base}/admin/api/authors/${encodeURIComponent(bob.id)}`,
    { headers: authHeaders() },
  );
  assert.equal(retainedItem.status, 200);
  assert.equal(((await retainedItem.json()) as AuthorJson).authorIdentity, 'fake:bob');
});
