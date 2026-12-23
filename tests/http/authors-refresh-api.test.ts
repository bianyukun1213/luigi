import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import type {
  AuthorProfileResult,
  ExtensionContext,
  SiloIdentity,
} from '../../src/extension/interface.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { item, link } from '../support/harness/harness.ts';
import { ADMIN_TOKEN, authHeaders, runningService } from '../support/harness/running-service.ts';

/**
 * Ticket 45: `POST /api/authors/{authorId}/refreshes` refreshes one author by
 * its server-issued resource id with an empty body and answers `200` with the
 * full refresh result plus the updated author. Reference lookup by native id,
 * identity or handle and the old `POST /api/authors/refresh` endpoint are gone.
 */

const BOB_PROFILE = {
  displayName: 'Bob B.',
  handle: '@bob@fake.example',
  profileUrl: 'https://fake.example/@bob',
};
const RENAMED_PROFILE = {
  displayName: 'Bobby',
  handle: '@bobby@fake.example',
  profileUrl: 'https://fake.example/@bobby',
};
const ROBERT_PROFILE = {
  displayName: 'Robert',
  handle: '@robert@fake.example',
  profileUrl: 'https://fake.example/@robert',
};

interface LookupCall {
  readonly ctx: ExtensionContext;
  readonly identity: SiloIdentity;
  readonly nativeId: string;
  readonly credential: string;
}

type Lookup = (call: LookupCall) => AuthorProfileResult | Promise<AuthorProfileResult>;

async function startedService(t: TestContext) {
  const lookups: LookupCall[] = [];
  let lookup: Lookup = () => ({ kind: 'ok', profile: BOB_PROFILE });
  const running = runningService(t, {
    prefix: 'luigi-authors-refresh-api-',
    dormant: true,
    settle: true,
    // Keep the background loops dormant for the test: the fake clock is in the
    // past relative to real time, so a real timer could otherwise fire at once
    // and race the explicit refresh calls below.
    service: { deliveryIntervalMs: 60_000, random: () => 0.5 },
    extensions: () => ({
      fake: fakeExtension({
        id: 'fake',
        fetchAuthorProfile: async (ctx, identity, authorNativeId, credential) => {
          const call = { ctx, identity, nativeId: authorNativeId, credential };
          lookups.push(call);
          return lookup(call);
        },
      }),
    }),
  });
  const started = await running.start();
  return {
    ...started,
    lookups,
    setLookup(next: Lookup) {
      lookup = next;
    },
  };
}

type Started = Awaited<ReturnType<typeof startedService>>;

function bobItem(
  id: string,
  profile: Record<string, unknown> = BOB_PROFILE,
) {
  return item({
    id,
    classified: 'in-reply-to',
    nativeId: 'bob-native',
    author: 'fake:bob',
    links: [link(`https://own.example/post/${id}`)],
    body: `Reply ${id}`,
    profile,
  });
}

function carolItem() {
  return item({
    id: 'carol-1',
    classified: 'like-of',
    nativeId: 'carol-native',
    author: 'fake:carol',
    links: [link('https://own.example/post/carol')],
    profile: {
      displayName: 'Carol C.',
      handle: '@carol@fake.example',
      profileUrl: 'https://fake.example/@carol',
    },
  });
}

async function seed(started: Started): Promise<void> {
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'fake-credential',
  });
  started.fake.setItems([bobItem('reply-1'), bobItem('like-2'), carolItem()]);
  await started.service.pipeline.recordPoll(account.id);
}

async function refresh(
  base: string,
  authorId: string,
  headers: Record<string, string> = authHeaders(),
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(
    `${base}/admin/api/authors/${encodeURIComponent(authorId)}/refreshes`,
    { method: 'POST', headers },
  );
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

async function listAuthors(
  base: string,
  query = '',
): Promise<{ status: number; body: { items: Array<Record<string, unknown>> } }> {
  const response = await fetch(`${base}/admin/api/authors${query}`, { headers: authHeaders() });
  return {
    status: response.status,
    body: (await response.json()) as { items: Array<Record<string, unknown>> },
  };
}

test('POST /api/authors/{authorId}/refreshes uses the existing admin authentication and replaces the old refresh RPC', async (t) => {
  const started = await startedService(t);
  const unknownId = 'no-such-author';

  const unauthenticated = await fetch(
    `${started.base}/admin/api/authors/${unknownId}/refreshes`,
    { method: 'POST' },
  );
  assert.equal(unauthenticated.status, 401);
  assert.deepEqual(await unauthenticated.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });

  const wrongToken = await refresh(started.base, unknownId, {
    authorization: 'Bearer not-the-token',
  });
  assert.equal(wrongToken.status, 401);
  assert.deepEqual(wrongToken.body, {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });

  // The browser's existing admin cookie authenticates the endpoint too.
  const entry = await fetch(`${started.base}/admin?token=${encodeURIComponent(ADMIN_TOKEN)}`, {
    redirect: 'manual',
  });
  assert.equal(entry.status, 302);
  const cookie = entry.headers.get('set-cookie')?.split(';')[0] ?? '';
  assert.ok(cookie.startsWith('luigi_admin='));
  const withCookie = await refresh(started.base, unknownId, { cookie });
  assert.equal(withCookie.status, 404);
  assert.deepEqual(withCookie.body, {
    statusCode: 404,
    error: 'Not Found',
    message: `no such author: ${unknownId}`,
  });

  for (const method of ['GET', 'PUT', 'DELETE']) {
    const response = await fetch(
      `${started.base}/admin/api/authors/${unknownId}/refreshes`,
      { method, headers: authHeaders() },
    );
    assert.equal(response.status, 404, method);
    assert.equal(response.headers.get('allow'), null, method);
    assert.deepEqual(await response.json(), {
      statusCode: 404,
      error: 'Not Found',
      message: `Route ${method}:/admin/api/authors/${unknownId}/refreshes not found`,
    });
  }
  const head = await fetch(
    `${started.base}/admin/api/authors/${unknownId}/refreshes`,
    { method: 'HEAD', headers: authHeaders() },
  );
  assert.equal(head.status, 404);
  assert.equal(head.headers.get('allow'), null);
  assert.equal(await head.text(), '');

  // The old RPC refresh endpoint is gone, even with its old request body.
  const oldRefresh = await fetch(`${started.base}/admin/api/authors/refresh`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ extensionId: 'fake', author: 'bob-native' }),
  });
  assert.equal(oldRefresh.status, 404);
  assert.deepEqual(await oldRefresh.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'Route POST:/admin/api/authors/refresh not found',
  });

  // No request reaches a silo.
  assert.equal(started.lookups.length, 0);
});

test('POST /api/authors/{authorId}/refreshes refreshes by resource id, reports the full result and the updated author', async (t) => {
  const started = await startedService(t);
  const { service, base, clock, lookups } = started;
  await seed(started);
  const author = await service.repository.findAuthorByNativeId('fake', 'bob-native');
  assert.ok(author !== undefined);
  const beforeInteractions = await service.repository.listInteractionsByAuthor(author.id);
  assert.equal(beforeInteractions.length, 2);

  clock.advance(60_000);
  const startedAt = clock.now();
  started.setLookup(() => ({ kind: 'ok', profile: RENAMED_PROFILE }));

  const refreshed = await refresh(base, author.id);
  assert.equal(refreshed.status, 200);
  assert.deepEqual(Object.keys(refreshed.body).sort(), [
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
  ]);
  assert.equal(refreshed.body['ok'], true);
  assert.equal(refreshed.body['outcome'], 'updated');
  assert.equal(refreshed.body['trigger'], 'manual');
  assert.equal(refreshed.body['extensionId'], 'fake');
  assert.equal(refreshed.body['authorId'], author.id);
  assert.equal(refreshed.body['authorNativeId'], 'bob-native');
  assert.equal(refreshed.body['authorIdentity'], 'fake:bob');
  assert.equal(refreshed.body['updatedPages'], 2);
  assert.equal(refreshed.body['profileChanged'], true);
  assert.equal((refreshed.body['avatar'] as Record<string, unknown>)['outcome'], 'skipped');
  assert.equal(refreshed.body['reason'], null);
  const refreshedAuthor = refreshed.body['author'] as Record<string, unknown>;
  assert.equal(refreshedAuthor['id'], author.id);
  assert.equal(refreshedAuthor['displayName'], 'Bobby');
  assert.equal(refreshedAuthor['handle'], '@bobby@fake.example');
  assert.equal(refreshedAuthor['profileUrl'], 'https://fake.example/@bobby');
  assert.deepEqual(refreshedAuthor['refresh'], {
    state: 'scheduled',
    lastAttemptAt: startedAt.toISOString(),
    lastSuccessAt: startedAt.toISOString(),
    nextDueAt: new Date(startedAt.getTime() + 24 * 60 * 60 * 1_000).toISOString(),
    consecutiveFailures: 0,
    lastError: null,
    unavailableAt: null,
  });
  assert.equal(lookups.length, 1);
  assert.equal(lookups[0]?.nativeId, 'bob-native');
  assert.equal(lookups[0]?.credential, 'fake-credential');
  assert.equal(lookups[0]?.identity.accountId, '@alice@fake.example');
  assert.equal(lookups[0]?.ctx.avatarsEnabled, false);

  // The live snapshots of that author all carry the current profile.
  for (const interaction of await service.repository.listInteractionsByAuthor(author.id)) {
    assert.equal(interaction.authorDisplayName, 'Bobby');
    assert.equal(interaction.authorHandle, '@bobby@fake.example');
    assert.equal(interaction.authorProfileUrl, 'https://fake.example/@bobby');
  }
  const visible = await listAuthors(base, '?extensionId=fake');
  assert.equal(visible.status, 200);
  assert.deepEqual(
    visible.body.items.map((entry) => entry['authorNativeId']),
    ['bob-native', 'carol-native'],
  );
  const listedBob = visible.body.items[0] as Record<string, unknown>;
  assert.deepEqual(listedBob, refreshedAuthor);
  assert.equal((visible.body.items[1] as Record<string, unknown>)['displayName'], 'Carol C.');
  assert.equal(JSON.stringify(visible.body).includes('Bob B.'), false, 'only current values are listed');
  assert.equal(JSON.stringify(visible.body).includes('@bob@fake.example'), false);
  assert.equal('aliases' in listedBob, false);

  const itemResponse = await fetch(
    `${base}/admin/api/authors/${encodeURIComponent(author.id)}`,
    { headers: authHeaders() },
  );
  assert.equal(itemResponse.status, 200);
  assert.deepEqual(await itemResponse.json(), refreshedAuthor);

  // A second refresh by the same resource id uses the new current profile.
  clock.advance(60_000);
  const secondAt = clock.now();
  started.setLookup(() => ({ kind: 'ok', profile: ROBERT_PROFILE }));
  const second = await refresh(base, author.id);
  assert.equal(second.status, 200);
  assert.equal(second.body['ok'], true);
  assert.equal(second.body['outcome'], 'updated');
  assert.equal(second.body['updatedPages'], 2);
  assert.equal((second.body['author'] as Record<string, unknown>)['displayName'], 'Robert');
  assert.equal((second.body['author'] as Record<string, unknown>)['handle'], '@robert@fake.example');
  assert.equal(lookups.length, 2);
  assert.equal(
    ((second.body['author'] as Record<string, unknown>)['refresh'] as Record<string, unknown>)['lastSuccessAt'],
    secondAt.toISOString(),
  );

  // A later refresh with the same profile is a successful unchanged summary.
  clock.advance(60_000);
  const unchanged = await refresh(base, author.id);
  assert.equal(unchanged.status, 200);
  assert.equal(unchanged.body['ok'], true);
  assert.equal(unchanged.body['outcome'], 'unchanged');
  assert.equal(unchanged.body['updatedPages'], 0);
  assert.equal(unchanged.body['profileChanged'], false);
  assert.equal(unchanged.body['reason'], null);
  assert.equal(lookups.length, 3);
});

test('references and ambiguous handles are not author resource ids: unknown and page-less authors answer without a silo lookup', async (t) => {
  const started = await startedService(t);
  const { service, base, lookups } = started;
  await seed(started);
  const author = await service.repository.findAuthorByNativeId('fake', 'bob-native');
  assert.ok(author !== undefined);

  for (const reference of [
    author.authorNativeId,
    author.authorIdentity,
    '@bob@fake.example',
    'nobody',
  ]) {
    const response = await refresh(base, reference);
    assert.equal(response.status, 404, reference);
    assert.deepEqual(Object.keys(response.body).sort(), ['error', 'message', 'statusCode']);
    assert.equal(response.body['statusCode'], 404);
    assert.equal(response.body['error'], 'Not Found');
    assert.equal(response.body['message'], `no such author: ${reference}`);
    assert.equal(Object.hasOwn(response.body, 'candidates'), false);
  }
  assert.equal(lookups.length, 0);

  // Two authors sharing a handle never collide or answer 409: each is its own
  // resource id, and a handle is simply an unknown resource id.
  const twins = [
    await service.repository.createAuthor({
      extensionId: 'fake',
      authorNativeId: 'twin-a',
      authorIdentity: 'fake:twin-a',
      displayName: 'Twin A',
      handle: '@twin@fake.example',
    }),
    await service.repository.createAuthor({
      extensionId: 'fake',
      authorNativeId: 'twin-b',
      authorIdentity: 'fake:twin-b',
      displayName: 'Twin B',
      handle: '@twin@fake.example',
    }),
  ];
  const ambiguous = await refresh(base, '@twin@fake.example');
  assert.equal(ambiguous.status, 404);
  assert.deepEqual(ambiguous.body, {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such author: @twin@fake.example',
  });
  assert.equal(lookups.length, 0);

  // A recorded author with no live source page still accepts a refresh and
  // answers 200 with ok:false and the reason instead of a 404.
  for (const twin of twins) {
    const pageLess = await refresh(base, twin.id);
    assert.equal(pageLess.status, 200);
    assert.equal(pageLess.body['ok'], false);
    assert.equal(pageLess.body['outcome'], 'rejected');
    assert.equal(pageLess.body['updatedPages'], 0);
    assert.equal(pageLess.body['profileChanged'], false);
    assert.equal(pageLess.body['reason'], `author ${twin.authorNativeId} has no live source page to refresh`);
    const returned = pageLess.body['author'] as Record<string, unknown>;
    assert.equal(returned['id'], twin.id);
    assert.equal(returned['displayName'], twin.displayName);
    assert.deepEqual(returned['refresh'], {
      state: 'never',
      lastAttemptAt: null,
      lastSuccessAt: null,
      nextDueAt: null,
      consecutiveFailures: 0,
      lastError: null,
      unavailableAt: null,
    });
  }
  assert.equal(lookups.length, 0);

  // A body is not required; an empty JSON object is tolerated and ignored.
  const withEmptyObject = await fetch(
    `${base}/admin/api/authors/${encodeURIComponent(twins[0]!.id)}/refreshes`,
    {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: '{}',
    },
  );
  assert.equal(withEmptyObject.status, 200);
  assert.equal(((await withEmptyObject.json()) as Record<string, unknown>)['outcome'], 'rejected');

  // The refresh body is a closed empty object: an unknown field answers the
  // standard validation envelope before any refresh or silo lookup.
  const lookupsBeforeInvalidBody = lookups.length;
  const withUnknownField = await fetch(
    `${base}/admin/api/authors/${encodeURIComponent(twins[0]!.id)}/refreshes`,
    {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: '{"unexpected":true}',
    },
  );
  assert.equal(withUnknownField.status, 400);
  const validationError = (await withUnknownField.json()) as Record<string, unknown>;
  assert.equal(validationError['statusCode'], 400);
  assert.equal(validationError['error'], 'Bad Request');
  assert.equal(validationError['code'], 'FST_ERR_VALIDATION');
  assert.equal(typeof validationError['message'], 'string');
  assert.ok(
    Array.isArray(validationError['validation']) && validationError['validation'].length > 0,
  );
  assert.equal(lookups.length, lookupsBeforeInvalidBody);
});

test('unavailable and transient-failure refreshes return 200 with their reason and state, and manual retry by resource id clears the mark', async (t) => {
  const started = await startedService(t);
  const { service, base, clock, lookups } = started;
  await seed(started);
  const author = await service.repository.findAuthorByNativeId('fake', 'bob-native');
  assert.ok(author !== undefined);
  const beforeSnapshots = await service.repository.listInteractionsByAuthor(author.id);

  clock.advance(60_000);
  const unavailableAt = clock.now();
  started.setLookup(() => ({ kind: 'unavailable' }));
  const unavailable = await refresh(base, author.id);
  assert.equal(unavailable.status, 200);
  assert.equal(unavailable.body['ok'], false);
  assert.equal(unavailable.body['outcome'], 'unavailable');
  assert.equal(unavailable.body['updatedPages'], 0);
  assert.equal(unavailable.body['profileChanged'], false);
  assert.equal((unavailable.body['avatar'] as Record<string, unknown>)['outcome'], 'skipped');
  assert.match(String(unavailable.body['reason']), /unavailable/);
  assert.equal((unavailable.body['author'] as Record<string, unknown>)['id'], author.id);
  let listed = await listAuthors(base, '?extensionId=fake');
  let listedBob = listed.body.items[0] as Record<string, unknown>;
  assert.equal(listedBob['displayName'], 'Bob B.', 'every stored snapshot and profile value is kept');
  assert.equal(listedBob['handle'], '@bob@fake.example');
  assert.deepEqual(listedBob['refresh'], {
    state: 'unavailable',
    lastAttemptAt: unavailableAt.toISOString(),
    lastSuccessAt: null,
    nextDueAt: null,
    consecutiveFailures: 0,
    lastError: null,
    unavailableAt: unavailableAt.toISOString(),
  });
  for (const before of beforeSnapshots) {
    const after = await service.repository.getInteraction(before.id);
    assert.equal(after?.authorDisplayName, before.authorDisplayName);
    assert.equal(after?.authorHandle, before.authorHandle);
    assert.equal(after?.authorProfileUrl, before.authorProfileUrl);
  }
  assert.equal(lookups.length, 1);

  // Manual retry of the unavailable author by resource id bypasses the mark; a
  // thrown error is temporary.
  clock.advance(60_000);
  const failedAt = clock.now();
  started.setLookup(() => {
    throw new Error('silo answered 503');
  });
  const failed = await refresh(base, author.id);
  assert.equal(failed.status, 200);
  assert.equal(failed.body['ok'], false);
  assert.equal(failed.body['outcome'], 'failed');
  assert.equal(failed.body['updatedPages'], 0);
  assert.equal(failed.body['reason'], 'silo answered 503');
  assert.equal((failed.body['avatar'] as Record<string, unknown>)['outcome'], 'skipped');
  listed = await listAuthors(base, '?extensionId=fake');
  listedBob = listed.body.items[0] as Record<string, unknown>;
  assert.deepEqual(listedBob['refresh'], {
    state: 'unavailable',
    lastAttemptAt: failedAt.toISOString(),
    lastSuccessAt: null,
    nextDueAt: new Date(failedAt.getTime() + 60_000).toISOString(),
    consecutiveFailures: 1,
    lastError: 'silo answered 503',
    unavailableAt: unavailableAt.toISOString(),
  });
  assert.equal(lookups.length, 2);

  // A successful manual refresh clears the mark and the failure state and
  // resumes the schedule with the jittered due time.
  clock.advance(60_000);
  const successAt = clock.now();
  started.setLookup(() => ({ kind: 'ok', profile: RENAMED_PROFILE }));
  const success = await refresh(base, author.id);
  assert.equal(success.status, 200);
  assert.equal(success.body['ok'], true);
  assert.equal(success.body['outcome'], 'updated');
  assert.equal(success.body['updatedPages'], 2);
  assert.equal(success.body['reason'], null);
  listed = await listAuthors(base, '?extensionId=fake');
  listedBob = listed.body.items[0] as Record<string, unknown>;
  assert.deepEqual(listedBob['refresh'], {
    state: 'scheduled',
    lastAttemptAt: successAt.toISOString(),
    lastSuccessAt: successAt.toISOString(),
    nextDueAt: new Date(successAt.getTime() + 24 * 60 * 60 * 1_000).toISOString(),
    consecutiveFailures: 0,
    lastError: null,
    unavailableAt: null,
  });
  assert.equal(listedBob['displayName'], 'Bobby');
  for (const before of beforeSnapshots) {
    const after = await service.repository.getInteraction(before.id);
    assert.equal(after?.authorDisplayName, 'Bobby');
  }
  assert.equal(lookups.length, 3);

  // A transitory failure without an unavailable mark reports the retrying
  // state and its next due time.
  clock.advance(60_000);
  const retryAt = clock.now();
  started.setLookup(() => {
    throw new Error('again a 503');
  });
  const retry = await refresh(base, author.id);
  assert.equal(retry.status, 200);
  assert.equal(retry.body['ok'], false);
  assert.equal(retry.body['outcome'], 'failed');
  listed = await listAuthors(base, '?extensionId=fake');
  listedBob = listed.body.items[0] as Record<string, unknown>;
  const refreshState = listedBob['refresh'] as Record<string, unknown>;
  assert.equal(refreshState['state'], 'retrying');
  assert.equal(refreshState['consecutiveFailures'], 1);
  assert.equal(refreshState['lastError'], 'again a 503');
  assert.equal(refreshState['unavailableAt'], null);
  assert.equal(refreshState['nextDueAt'], new Date(retryAt.getTime() + 60_000).toISOString());
});

test('a deleted or unknown author resource id answers 404 without touching the refresh service', async (t) => {
  const started = await startedService(t);
  const { service, base, lookups } = started;
  await seed(started);
  const response = await refresh(base, '00000000-0000-4000-8000-000000000000');
  assert.equal(response.status, 404);
  assert.deepEqual(response.body, {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such author: 00000000-0000-4000-8000-000000000000',
  });
  assert.equal(lookups.length, 0);
  assert.equal((await service.repository.listAuthors()).length, 2);
});
