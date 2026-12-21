import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import type {
  AuthorProfileResult,
  ExtensionContext,
  SiloIdentity,
} from '../extension/interface.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { item, link } from '../fixtures/harness.ts';
import { ADMIN_TOKEN, authHeaders, runningService } from '../fixtures/running-service.ts';

/**
 * Ticket 05's authenticated `POST /api/authors/refresh` and the refresh state
 * on `GET /api/authors`, through the running service with a fake extension.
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
  body: unknown,
  headers: Record<string, string> = authHeaders(),
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/admin/api/authors/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

async function listAuthors(
  base: string,
  query = '',
): Promise<{ status: number; body: { count: number; authors: Array<Record<string, unknown>> } }> {
  const response = await fetch(`${base}/admin/api/authors${query}`, { headers: authHeaders() });
  return {
    status: response.status,
    body: (await response.json()) as { count: number; authors: Array<Record<string, unknown>> },
  };
}

test('POST /api/authors/refresh uses the existing admin authentication and accepts only POST', async (t) => {
  const started = await startedService(t);
  const body = { extensionId: 'fake', author: 'bob-native' };

  const unauthenticated = await fetch(`${started.base}/admin/api/authors/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(unauthenticated.status, 401);
  assert.deepEqual(await unauthenticated.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });

  const wrongToken = await refresh(started.base, body, {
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
  const withCookie = await refresh(started.base, body, { cookie });
  // No authors exist yet: the cookie got past authentication to the clear
  // unknown-extension / unknown-author answer rather than 401.
  assert.equal(withCookie.status, 404);
  assert.deepEqual(withCookie.body, {
    statusCode: 404,
    error: 'Not Found',
    message:
      'no author matches "bob-native" in extension "fake" ' +
      '(looked up by author native id, author identity and current stored handle)',
  });

  for (const method of ['GET', 'PUT', 'DELETE']) {
    const response = await fetch(`${started.base}/admin/api/authors/refresh`, {
      method,
      headers: authHeaders(),
    });
    assert.equal(response.status, 404, method);
    assert.equal(response.headers.get('allow'), null, method);
    assert.deepEqual(await response.json(), {
      statusCode: 404,
      error: 'Not Found',
      message: `Route ${method}:/admin/api/authors/refresh not found`,
    });
  }
  const head = await fetch(`${started.base}/admin/api/authors/refresh`, {
    method: 'HEAD',
    headers: authHeaders(),
  });
  assert.equal(head.status, 404);
  assert.equal(head.headers.get('allow'), null);
  assert.equal(await head.text(), '');

  // No request reaches a silo for an invalid body.
  assert.equal(started.lookups.length, 0);
});

test('POST /api/authors/refresh resolves native id, canonical identity and current stored handle, reports the summary and lists only current values with refresh state', async (t) => {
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

  // 1. By author native id.
  const byNative = await refresh(base, { extensionId: 'fake', author: 'bob-native' });
  assert.equal(byNative.status, 200);
  assert.equal(byNative.body['ok'], true);
  assert.equal(byNative.body['outcome'], 'updated');
  assert.equal(byNative.body['trigger'], 'manual');
  assert.equal(byNative.body['extensionId'], 'fake');
  assert.equal(byNative.body['authorId'], author.id);
  assert.equal(byNative.body['authorNativeId'], 'bob-native');
  assert.equal(byNative.body['authorIdentity'], 'fake:bob');
  assert.equal(byNative.body['updatedPages'], 2);
  assert.equal(byNative.body['profileChanged'], true);
  assert.equal((byNative.body['avatar'] as Record<string, unknown>)['outcome'], 'skipped');
  assert.equal(byNative.body['reason'], null);
  const refreshedAuthor = byNative.body['author'] as Record<string, unknown>;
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
  const visible = await listAuthors(base, '?extension=fake');
  assert.equal(visible.status, 200);
  assert.deepEqual(
    visible.body.authors.map((entry) => entry['authorNativeId']),
    ['bob-native', 'carol-native'],
  );
  const listedBob = visible.body.authors[0] as Record<string, unknown>;
  assert.deepEqual(listedBob, refreshedAuthor);
  assert.equal((visible.body.authors[1] as Record<string, unknown>)['displayName'], 'Carol C.');
  assert.equal(JSON.stringify(visible.body).includes('Bob B.'), false, 'only current values are listed');
  assert.equal(JSON.stringify(visible.body).includes('@bob@fake.example'), false);
  assert.equal('aliases' in listedBob, false);

  // 2. By canonical author identity.
  clock.advance(60_000);
  const identityAt = clock.now();
  started.setLookup(() => ({ kind: 'ok', profile: ROBERT_PROFILE }));
  const byIdentity = await refresh(base, { extensionId: 'fake', author: 'fake:bob' });
  assert.equal(byIdentity.status, 200);
  assert.equal(byIdentity.body['ok'], true);
  assert.equal(byIdentity.body['outcome'], 'updated');
  assert.equal(byIdentity.body['updatedPages'], 2);
  assert.equal((byIdentity.body['author'] as Record<string, unknown>)['displayName'], 'Robert');
  assert.equal((byIdentity.body['author'] as Record<string, unknown>)['handle'], '@robert@fake.example');
  assert.equal(lookups.length, 2);
  assert.equal(
    ((byIdentity.body['author'] as Record<string, unknown>)['refresh'] as Record<string, unknown>)['lastSuccessAt'],
    identityAt.toISOString(),
  );

  // 3. By the current stored handle.
  clock.advance(60_000);
  const handleAt = clock.now();
  started.setLookup(() => ({
    kind: 'ok',
    profile: { displayName: 'Rob', handle: '@rob@fake.example', profileUrl: 'https://fake.example/@rob' },
  }));
  const byHandle = await refresh(base, { extensionId: 'fake', author: '@robert@fake.example' });
  assert.equal(byHandle.status, 200);
  assert.equal(byHandle.body['ok'], true);
  assert.equal(byHandle.body['outcome'], 'updated');
  assert.equal(byHandle.body['updatedPages'], 2);
  const rob = byHandle.body['author'] as Record<string, unknown>;
  assert.equal(rob['displayName'], 'Rob');
  assert.equal(rob['handle'], '@rob@fake.example');
  assert.equal((rob['refresh'] as Record<string, unknown>)['lastSuccessAt'], handleAt.toISOString());

  // The old handle is no longer a current reference; the current one is.
  const staleHandle = await refresh(base, { extensionId: 'fake', author: '@robert@fake.example' });
  assert.equal(staleHandle.status, 404);
  assert.deepEqual(Object.keys(staleHandle.body).sort(), ['error', 'message', 'statusCode']);
  assert.equal(staleHandle.body['statusCode'], 404);
  assert.equal(staleHandle.body['error'], 'Not Found');
  assert.match(String(staleHandle.body['message']), /no author matches/);
  assert.equal(lookups.length, 3);

  // A later refresh with the same profile is a successful unchanged summary.
  clock.advance(60_000);
  const unchanged = await refresh(base, { extensionId: 'fake', author: '@rob@fake.example' });
  assert.equal(unchanged.status, 200);
  assert.equal(unchanged.body['ok'], true);
  assert.equal(unchanged.body['outcome'], 'unchanged');
  assert.equal(unchanged.body['updatedPages'], 0);
  assert.equal(unchanged.body['profileChanged'], false);
  assert.equal(unchanged.body['reason'], null);
  assert.equal(lookups.length, 4);
});

test('unknown and ambiguous author references fail clearly without any silo lookup', async (t) => {
  const started = await startedService(t);
  const { service, base, lookups } = started;
  await seed(started);

  const unknownAuthor = await refresh(base, { extensionId: 'fake', author: 'nobody' });
  assert.equal(unknownAuthor.status, 404);
  assert.equal(unknownAuthor.body['statusCode'], 404);
  assert.equal(unknownAuthor.body['error'], 'Not Found');
  assert.match(String(unknownAuthor.body['message']), /no author matches/);
  assert.match(String(unknownAuthor.body['message']), /nobody/);
  assert.equal(Object.hasOwn(unknownAuthor.body, 'candidates'), false);
  assert.equal(lookups.length, 0);

  const unknownExtension = await refresh(base, { extensionId: 'missing', author: 'bob-native' });
  assert.equal(unknownExtension.status, 404);
  assert.deepEqual(unknownExtension.body, {
    statusCode: 404,
    error: 'Not Found',
    message: 'no extension registered: missing',
  });
  assert.equal(lookups.length, 0);

  const wrongExtension = await refresh(base, { extensionId: 'fake', author: 'fake:carol-missing' });
  assert.equal(wrongExtension.status, 404);
  assert.equal(lookups.length, 0);

  // Two authors sharing the stored current handle: 409 with both candidates.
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
  const ambiguous = await refresh(base, { extensionId: 'fake', author: '@twin@fake.example' });
  assert.equal(ambiguous.status, 409);
  assert.deepEqual(Object.keys(ambiguous.body).sort(), [
    'candidates',
    'error',
    'message',
    'statusCode',
  ]);
  assert.equal(ambiguous.body['statusCode'], 409);
  assert.equal(ambiguous.body['error'], 'Conflict');
  assert.match(String(ambiguous.body['message']), /ambiguous/);
  assert.match(String(ambiguous.body['message']), /twin-a/);
  assert.match(String(ambiguous.body['message']), /twin-b/);
  const candidates = ambiguous.body['candidates'] as Array<Record<string, unknown>>;
  assert.equal(Array.isArray(candidates), true);
  assert.deepEqual(
    candidates.map((candidate) => candidate['id']),
    twins.map((twin) => twin.id),
  );
  assert.deepEqual(
    candidates.map((candidate) => candidate['authorNativeId']),
    ['twin-a', 'twin-b'],
  );
  assert.equal(lookups.length, 0);

  // A stable native id still resolves one of the twins even while the handle
  // is ambiguous; this author has no live page, so it is rejected clearly.
  const byNative = await refresh(base, { extensionId: 'fake', author: 'twin-b' });
  assert.equal(byNative.status, 200);
  assert.equal(byNative.body['ok'], false);
  assert.equal(byNative.body['outcome'], 'rejected');
  assert.match(String(byNative.body['reason']), /live source page/);
  assert.equal(lookups.length, 0);

  // Missing or wrong-type fields are strict schema validation failures with
  // the standard envelope and its validation detail.
  for (const body of [
    {},
    { extensionId: 'fake' },
    { author: 'bob-native' },
    { extensionId: 'fake', author: 42 },
    { extensionId: 42, author: 'bob-native' },
    { extensionId: 'fake', author: null },
    { extensionId: 'fake', author: true },
    { extensionId: ['fake'], author: 'bob-native' },
  ]) {
    const response = await refresh(base, body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.body['statusCode'], 400, JSON.stringify(body));
    assert.equal(response.body['error'], 'Bad Request', JSON.stringify(body));
    assert.equal(response.body['code'], 'FST_ERR_VALIDATION', JSON.stringify(body));
    assert.equal(typeof response.body['message'], 'string', JSON.stringify(body));
    assert.ok(
      Array.isArray(response.body['validation']) && response.body['validation'].length > 0,
      `${JSON.stringify(body)} carries the validation detail`,
    );
  }
  // An absent body misses both required fields in the same validation envelope.
  const noBody = await fetch(`${base}/admin/api/authors/refresh`, {
    method: 'POST',
    headers: authHeaders(),
  });
  assert.equal(noBody.status, 400);
  const noBodyJson = (await noBody.json()) as Record<string, unknown>;
  assert.equal(noBodyJson['statusCode'], 400);
  assert.equal(noBodyJson['error'], 'Bad Request');
  assert.equal(noBodyJson['code'], 'FST_ERR_VALIDATION');
  assert.ok(Array.isArray(noBodyJson['validation']) && noBodyJson['validation'].length > 0);
  // Present but blank strings are application-level public 400s.
  for (const [body, field] of [
    [{ extensionId: 'fake', author: '' }, 'author'],
    [{ extensionId: 'fake', author: '   ' }, 'author'],
    [{ extensionId: '', author: 'bob-native' }, 'extensionId'],
    [{ extensionId: '   ', author: 'bob-native' }, 'extensionId'],
  ] as const) {
    const response = await refresh(base, body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.deepEqual(response.body, {
      statusCode: 400,
      error: 'Bad Request',
      message: `${field} is required and must be a non-empty string`,
    });
  }
  const notJson = await fetch(`${base}/admin/api/authors/refresh`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: 'not json',
  });
  assert.equal(notJson.status, 400);
  assert.deepEqual(await notJson.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: "Body is not valid JSON but content-type is set to 'application/json'",
    code: 'FST_ERR_CTP_INVALID_JSON_BODY',
  });
  assert.equal(lookups.length, 0);
});

test('POST /api/authors/refresh trims both required fields and ignores extra JSON fields', async (t) => {
  const started = await startedService(t);
  const { service, base, clock, lookups } = started;
  await seed(started);
  clock.advance(60_000);
  started.setLookup(() => ({ kind: 'ok', profile: RENAMED_PROFILE }));

  const response = await refresh(base, {
    extensionId: '  fake  ',
    author: '  bob-native  ',
    harmlessMetadata: { note: 'ignored' },
  });
  assert.equal(response.status, 200);
  assert.equal(response.body['ok'], true);
  assert.equal(response.body['outcome'], 'updated');
  assert.equal(response.body['extensionId'], 'fake');
  assert.equal(response.body['authorNativeId'], 'bob-native');
  assert.equal(response.body['profileChanged'], true);
  assert.equal(lookups.length, 1);
  assert.equal(lookups[0]?.nativeId, 'bob-native');
  for (const interaction of await service.repository.listInteractionsByAuthor(
    String(response.body['authorId']),
  )) {
    assert.equal(interaction.authorDisplayName, 'Bobby');
  }
  const stored = await service.repository.findAuthorByNativeId('fake', 'bob-native');
  assert.equal(stored?.displayName, 'Bobby');
  assert.equal(stored?.refresh.lastSuccessAt?.getTime(), clock.now().getTime());
});

test('unavailable and transient-failure refreshes return a summary with the reason, keep snapshots and show their refresh state on the listing', async (t) => {
  const started = await startedService(t);
  const { service, base, clock, lookups } = started;
  await seed(started);
  const author = await service.repository.findAuthorByNativeId('fake', 'bob-native');
  assert.ok(author !== undefined);
  const beforeSnapshots = await service.repository.listInteractionsByAuthor(author.id);

  clock.advance(60_000);
  const unavailableAt = clock.now();
  started.setLookup(() => ({ kind: 'unavailable' }));
  const unavailable = await refresh(base, { extensionId: 'fake', author: 'bob-native' });
  assert.equal(unavailable.status, 200);
  assert.equal(unavailable.body['ok'], false);
  assert.equal(unavailable.body['outcome'], 'unavailable');
  assert.equal(unavailable.body['updatedPages'], 0);
  assert.equal(unavailable.body['profileChanged'], false);
  assert.equal((unavailable.body['avatar'] as Record<string, unknown>)['outcome'], 'skipped');
  assert.match(String(unavailable.body['reason']), /unavailable/);
  let listed = await listAuthors(base, '?extension=fake');
  let listedBob = listed.body.authors[0] as Record<string, unknown>;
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

  // Manual retry bypasses the unavailable mark; a thrown error is temporary.
  clock.advance(60_000);
  const failedAt = clock.now();
  started.setLookup(() => {
    throw new Error('silo answered 503');
  });
  const failed = await refresh(base, { extensionId: 'fake', author: 'bob-native' });
  assert.equal(failed.status, 200);
  assert.equal(failed.body['ok'], false);
  assert.equal(failed.body['outcome'], 'failed');
  assert.equal(failed.body['updatedPages'], 0);
  assert.equal(failed.body['reason'], 'silo answered 503');
  assert.equal((failed.body['avatar'] as Record<string, unknown>)['outcome'], 'skipped');
  listed = await listAuthors(base, '?extension=fake');
  listedBob = listed.body.authors[0] as Record<string, unknown>;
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
  const success = await refresh(base, { extensionId: 'fake', author: 'bob-native' });
  assert.equal(success.status, 200);
  assert.equal(success.body['ok'], true);
  assert.equal(success.body['outcome'], 'updated');
  assert.equal(success.body['updatedPages'], 2);
  assert.equal(success.body['reason'], null);
  listed = await listAuthors(base, '?extension=fake');
  listedBob = listed.body.authors[0] as Record<string, unknown>;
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
  const retry = await refresh(base, { extensionId: 'fake', author: 'bob-native' });
  assert.equal(retry.body['outcome'], 'failed');
  listed = await listAuthors(base, '?extension=fake');
  listedBob = listed.body.authors[0] as Record<string, unknown>;
  const refreshState = listedBob['refresh'] as Record<string, unknown>;
  assert.equal(refreshState['state'], 'retrying');
  assert.equal(refreshState['consecutiveFailures'], 1);
  assert.equal(refreshState['lastError'], 'again a 503');
  assert.equal(refreshState['unavailableAt'], null);
  assert.equal(refreshState['nextDueAt'], new Date(retryAt.getTime() + 60_000).toISOString());
});

test('the existing admin HTML pages and routes stay unchanged and expose no authors view', async (t) => {
  const started = await startedService(t);
  await seed(started);
  for (const path of ['/admin', '/admin/interactions', '/admin/mappings', '/admin/own-sites']) {
    const response = await fetch(`${started.base}${path}`, { headers: authHeaders() });
    assert.equal(response.status, 200, path);
    const html = await response.text();
    assert.equal(html.includes('api/authors'), false, path);
    assert.equal(html.includes('/admin/authors'), false, path);
    assert.equal(html.includes('api/authors/refresh'), false, path);
  }
  const missing = await fetch(`${started.base}/admin/authors`, { headers: authHeaders() });
  assert.equal(missing.status, 404);
});
