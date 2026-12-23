import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { ServerResponse } from 'node:http';

import { renderSourcePageHtml } from '../../../src/http/source-page-renderer.ts';
import { InvalidClassificationError } from '../../../src/core/errors.ts';
import { Pipeline } from '../../../src/core/pipeline.ts';
import { ExtensionRegistry } from '../../../src/extension/registry.ts';
import { SiloError } from '../../../src/extension/interface.ts';
import type { SiloIdentity } from '../../../src/extension/interface.ts';
import { AdminSurface } from '../../../src/http/admin.ts';
import { LuigiHttpServer } from '../../../src/http/http-server.ts';
import { createExtensionRegistry } from '../../../src/extensions/index.ts';
import {
  REQUIRED_COMMAND_MESSAGES,
  REQUIRED_EXTENSION_ID,
} from '../fixtures/command-message-fixtures.ts';
import { InMemoryRepository } from './in-memory-repository.ts';
import { PollScheduler } from '../../../src/scheduling/poll-scheduler.ts';
import { startServer } from '../harness/local-server.ts';
import type { LocalServer } from '../harness/local-server.ts';
import { BASE_URL, countingIds, testCredentialCipher, walkthrough } from '../harness/harness.ts';
import { CollectingLogger, FakeClock, ScriptedTransport, settle } from './test-doubles.ts';
import { hasElementWithClass } from '../assertions/html-dom.ts';
import {
  REFERENCE_CAPABILITIES,
  REFERENCE_POLL_BOUNDS,
  referenceClassify,
  referenceExtension,
  referenceNormalize,
} from './reference-extension.ts';
import type { ReferenceItem } from './reference-extension.ts';
import {
  HOSTILE_INTERACTION_TYPE,
  HOSTILE_ITEM_ID,
  hostileBypassItem,
  hostileExtension,
  hostileInvalidTypeItem,
  hostileUrlItem,
} from './hostile-extension.ts';

/**
 * Ticket 08: the two invariant fixtures.
 *
 * The `hostile` fixture simulates the prior art's shortcuts and must be refused
 * by the core. The `reference` fixture is a clean application whose credential
 * flow, capability profile, error mapping, and poll bounds differ from the
 * shipped applications; the core must honour every declaration.
 */

const OWN = 'https://own.example';
const ADMIN_TOKEN = 'management-secret';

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

const REFERENCE_IDENTITY: SiloIdentity = {
  accountId: '@alice@reference.example',
  displayName: 'Alice on the reference application',
  profileUrl: 'https://reference.example/@alice',
};

interface ReferenceApiState {
  readonly token: string;
  readonly identity: SiloIdentity;
  items: ReferenceItem[];
  nextCursor?: string;
  /** When set, the item listing fails with this HTTP status. */
  itemsStatus?: number;
  /** Optional retry hint sent with a failing item listing. */
  itemsRetryAfter?: string;
}

function respondJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

/**
 * A recorded reference API: an identity route, a cursor-paged item listing,
 * a single-item lookup, and an authorization route that redirects back with
 * a code. It stands in for the silo the extension talks to.
 */
async function startReferenceApi(t: TestContext, state: ReferenceApiState): Promise<LocalServer> {
  const server = await startServer(t, (request, response) => {
    const url = new URL(request.path, 'http://localhost');

    if (url.pathname === '/api/authorize') {
      const redirectUri = url.searchParams.get('redirect_uri');
      if (redirectUri === null) {
        respondJson(response, 400, { error: 'missing redirect_uri' });
        return;
      }
      const callback = new URL(redirectUri);
      callback.searchParams.set('code', state.token);
      const returnedState = url.searchParams.get('state');
      if (returnedState !== null) callback.searchParams.set('state', returnedState);
      response.writeHead(302, { location: callback.toString() });
      response.end();
      return;
    }

    if (url.pathname === '/api/me' || url.pathname.startsWith('/api/items')) {
      if (request.headers.authorization !== `Bearer ${state.token}`) {
        respondJson(response, 401, { error: 'unauthorized' });
        return;
      }
    }

    if (url.pathname === '/api/me') {
      respondJson(response, 200, state.identity);
      return;
    }

    if (url.pathname === '/api/items') {
      if (state.itemsStatus !== undefined) {
        respondJson(
          response,
          state.itemsStatus,
          { error: 'listing failed' },
          state.itemsRetryAfter === undefined ? {} : { 'retry-after': state.itemsRetryAfter },
        );
        return;
      }
      respondJson(
        response,
        200,
        state.nextCursor === undefined
          ? { items: state.items }
          : { items: state.items, nextCursor: state.nextCursor },
      );
      return;
    }

    const single = /^\/api\/items\/(.+)$/.exec(url.pathname);
    if (single !== null) {
      const id = decodeURIComponent(single[1] ?? '');
      const found = state.items.find((entry) => entry.id === id);
      if (found === undefined) {
        respondJson(response, 404, { error: 'deleted' });
        return;
      }
      respondJson(response, 200, found);
      return;
    }

    respondJson(response, 404, { error: 'not found' });
  });
  return server;
}

function recordedItem(overrides: Partial<ReferenceItem> = {}): ReferenceItem {
  const id = overrides.id ?? 'recorded-1';
  return {
    id,
    kind: 'reply',
    actor: '@bob@reference.example',
    body: 'A reply recorded from the reference application.',
    permalink: `https://reference.example/api/items/${encodeURIComponent(id)}`,
    publishedAt: '2026-02-01T10:00:00.000Z',
    audience: 'public',
    subject: `${OWN}/posts/1`,
    ...overrides,
  };
}

interface ReferenceWorld {
  readonly server: LocalServer;
  readonly state: ReferenceApiState;
  readonly extension: ReturnType<typeof referenceExtension>;
  readonly repo: InMemoryRepository;
  readonly registry: ExtensionRegistry;
  readonly transport: ScriptedTransport;
  readonly pipeline: Pipeline;
  readonly clock: FakeClock;
  readonly logger: CollectingLogger;
}

async function referenceWorld(
  t: TestContext,
  state: ReferenceApiState,
): Promise<ReferenceWorld> {
  const server = await startReferenceApi(t, state);
  const extension = referenceExtension({ apiBaseUrl: `${server.origin}/api` });
  const clock = new FakeClock();
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(extension);
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    baseUrl: BASE_URL,
    ownSites: ['own.example'],
    clock,
    logger,
    mintOpaqueId: countingIds('opaque'),
    fetch: globalThis.fetch,
    credentialCipher: testCredentialCipher(),
    sourcePageRenderer: renderSourcePageHtml,
  });
  return { server, state, extension, repo, registry, transport, pipeline, clock, logger };
}

async function connectReference(world: ReferenceWorld) {
  return world.pipeline.connectAccount({
    extensionId: 'reference',
    credential: world.state.token,
  });
}

function lastAuthorization(server: LocalServer, path: string): string | undefined {
  return server.requests.filter((request) => request.path === path).at(-1)?.headers.authorization;
}

test('the reference fixture maps recorded API items with pure classify and normalize', () => {
  const expected: Readonly<Record<string, string | null>> = {
    reply: 'in-reply-to',
    like: 'like-of',
    reshare: 'repost-of',
    bookmark: 'bookmark-of',
    mention: 'mention-of',
    rsvp: 'rsvp',
    noise: null,
    unknown: null,
  };

  for (const [kind, classification] of Object.entries(expected)) {
    assert.equal(
      referenceClassify(recordedItem({ kind }), REFERENCE_IDENTITY),
      classification,
      `${kind} is classified as ${String(classification)}`,
    );
  }
  assert.equal(
    referenceClassify(
      recordedItem({ kind: 'post', actor: REFERENCE_IDENTITY.accountId }),
      REFERENCE_IDENTITY,
    ),
    'silo-post',
  );
  assert.equal(
    referenceClassify(recordedItem({ kind: 'post', actor: '@someone@reference.example' }), REFERENCE_IDENTITY),
    null,
  );

  const recorded = recordedItem();
  const first = referenceNormalize(recorded, REFERENCE_IDENTITY);
  const second = referenceNormalize(recorded, REFERENCE_IDENTITY);
  assert.deepEqual(first, second, 'the same recorded response always normalizes the same way');
  assert.equal(first.authorIdentity, '@bob@reference.example');
  assert.equal(first.body, recorded.body);
  assert.equal(first.siloPermalink, recorded.permalink);
  assert.equal(first.publishedAt.toISOString(), recorded.publishedAt);
  assert.deepEqual(first.links, [{ url: `${OWN}/posts/1`, role: 'reply-to' }]);
  assert.equal(first.isPublic, true);

  assert.equal(referenceNormalize(recordedItem({ audience: 'followers' }), REFERENCE_IDENTITY).isPublic, false);
  const withoutSubject = recordedItem();
  assert.deepEqual(
    referenceNormalize({ ...withoutSubject, subject: undefined }, REFERENCE_IDENTITY).links,
    [],
  );
});

test('the reference fixture canonicalizes only URLs on its own application origin', () => {
  const extension = referenceExtension({ apiBaseUrl: 'https://reference.example/api' });
  const recorded = recordedItem();

  assert.equal(
    extension.canonicalizeSiloUrl(recorded.permalink, REFERENCE_IDENTITY),
    recorded.id,
    'its own item permalink round-trips to the stable silo item id',
  );
  assert.equal(
    extension.canonicalizeSiloUrl(
      'https://reference.example/api/items/a%2Fb',
      REFERENCE_IDENTITY,
    ),
    'a/b',
  );
  assert.equal(
    extension.canonicalizeSiloUrl('https://elsewhere.example/api/items/recorded-1', REFERENCE_IDENTITY),
    null,
  );
  assert.equal(
    extension.canonicalizeSiloUrl('https://reference.example/records/recorded-1', REFERENCE_IDENTITY),
    null,
  );
});

test('the reference fixture declares a redirect flow, a distinct capability profile, wide bounds, and its own error mapping', () => {
  const extension = referenceExtension({ apiBaseUrl: 'https://reference.example/api' });

  assert.equal(extension.credentialFlow.kind, 'redirect');
  if (extension.credentialFlow.kind !== 'redirect') return;
  assert.equal(extension.credentialFlow.startUrl, 'https://reference.example/api/authorize');
  assert.deepEqual(extension.credentialFlow.scopes, ['read:profile', 'read:items']);
  assert.deepEqual(extension.capabilities, REFERENCE_CAPABILITIES);
  assert.deepEqual(REFERENCE_CAPABILITIES, {
    canEnumerateReactions: true,
    canBackfillHistory: false,
    supportsSingleItemFetch: true,
  });
  assert.deepEqual(extension.pollBounds, REFERENCE_POLL_BOUNDS);
  assert.equal(REFERENCE_POLL_BOUNDS.minMs, 1_000);
  assert.equal(REFERENCE_POLL_BOUNDS.maxMs, 30 * 24 * 60 * 60 * 1_000);

  assert.equal(extension.classifyError(new SiloError('unauthorized', 401)), 'disable');
  assert.equal(extension.classifyError(new SiloError('forbidden', 403)), 'disable');
  assert.equal(extension.classifyError(new SiloError('too early', 425)), 'rateLimited');
  assert.equal(extension.classifyError(new SiloError('slow down', 429)), 'rateLimited');
  assert.equal(extension.classifyError(new SiloError('conflict', 409)), 'transient');
  assert.equal(extension.classifyError(new SiloError('unavailable', 503)), 'transient');
  assert.equal(extension.classifyError(new SiloError('gone', 404)), 'permanent');
  assert.equal(extension.classifyError(new Error('network failure')), 'transient');
});

test('the reference fixture declaration differs from every shipped extension that is registered', () => {
  const shipped = createExtensionRegistry({
    [REQUIRED_EXTENSION_ID]: { commandMessages: REQUIRED_COMMAND_MESSAGES },
  });
  for (const id of shipped.ids()) {
    const extension = shipped.get(id);
    assert.ok(extension !== undefined);
    assert.notDeepEqual(
      extension.capabilities,
      REFERENCE_CAPABILITIES,
      `${id} has a capability profile unlike the reference fixture`,
    );
    assert.ok(
      REFERENCE_POLL_BOUNDS.minMs < extension.pollBounds.minMs &&
        REFERENCE_POLL_BOUNDS.maxMs > extension.pollBounds.maxMs,
      `${id} sits strictly inside the reference fixture's poll range`,
    );
  }
});

test('the reference fixture connects through the redirect flow it declares and uses the injected client', async (t) => {
  const state: ReferenceApiState = { token: 'authorization-code-1', identity: REFERENCE_IDENTITY, items: [] };
  const world = await referenceWorld(t, state);

  let localBaseUrl = '';
  const admin = new AdminSurface({
    pipeline: world.pipeline,
    repository: world.repo,
    registry: world.registry,
    token: ADMIN_TOKEN,
    ownSites: ['own.example'],
    localBaseUrl: () => localBaseUrl,
  });
  const http = new LuigiHttpServer({
    pipeline: world.pipeline,
    host: '127.0.0.1',
    port: 0,
    admin,
  });
  t.after(() => http.close());
  const bound = await http.start();
  localBaseUrl = `http://127.0.0.1:${bound.port}`;

  const headers = { authorization: `Bearer ${ADMIN_TOKEN}` };
  const listed = (await (
    await fetch(`${localBaseUrl}/admin/api/extensions`, { headers })
  ).json()) as { items: { id: string; credentialFlow: unknown }[] };
  const advertised = listed.items.find((entry) => entry.id === 'reference');
  assert.ok(advertised !== undefined);
  assert.deepEqual(advertised.credentialFlow, world.extension.credentialFlow);

  const startedResponse = await fetch(`${localBaseUrl}/admin/api/authorization-flows`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'reference' }),
  });
  assert.equal(startedResponse.status, 201);
  const started = (await startedResponse.json()) as {
    id: string;
    authorizationUrl: string;
  };
  const authorizationUrl = new URL(started.authorizationUrl);
  assert.equal(
    authorizationUrl.origin + authorizationUrl.pathname,
    world.extension.credentialFlow.kind === 'redirect'
      ? world.extension.credentialFlow.startUrl
      : '',
  );
  assert.equal(authorizationUrl.searchParams.get('response_type'), 'code');
  assert.equal(authorizationUrl.searchParams.get('scope'), 'read:profile read:items');
  assert.equal(authorizationUrl.searchParams.get('redirect_uri'), `${localBaseUrl}/admin/oauth/callback`);
  assert.ok(authorizationUrl.searchParams.get('state'));

  const authorizeResponse = await fetch(authorizationUrl, { redirect: 'manual' });
  assert.equal(authorizeResponse.status, 302);
  const callbackLocation = authorizeResponse.headers.get('location');
  assert.ok(callbackLocation !== null);
  const callback = await fetch(callbackLocation);
  assert.equal(callback.status, 200);
  assert.match(await callback.text(), /Account connected/);

  const status = (await (
    await fetch(`${localBaseUrl}/admin/api/authorization-flows/${encodeURIComponent(started.id)}`, {
      headers,
    })
  ).json()) as { status: string; account?: { identity: { accountId: string } } };
  assert.equal(status.status, 'completed');
  assert.equal(status.account?.identity.accountId, REFERENCE_IDENTITY.accountId);

  const accounts = await world.repo.listSiloAccounts();
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0]?.extensionId, 'reference');
  assert.equal(accounts[0]?.identity.accountId, REFERENCE_IDENTITY.accountId);
  assert.equal(testCredentialCipher().decrypt(accounts[0]?.credential ?? ''), state.token);
  assert.equal(lastAuthorization(world.server, '/api/me'), `Bearer ${state.token}`);
});

test('the reference fixture poll runs through the shared pipeline with the decrypted credential and its cursor', async (t) => {
  const state: ReferenceApiState = {
    token: 'reference-credential-1',
    identity: REFERENCE_IDENTITY,
    items: [
      recordedItem({ id: 'reply-1' }),
      recordedItem({
        id: 'like-1',
        kind: 'like',
        actor: '@carol@reference.example',
        body: '',
      }),
      recordedItem({ id: 'reshare-1', kind: 'reshare' }),
      recordedItem({ id: 'bookmark-1', kind: 'bookmark' }),
      recordedItem({ id: 'mention-1', kind: 'mention' }),
      recordedItem({ id: 'rsvp-1', kind: 'rsvp' }),
      recordedItem({
        id: 'silo-post-1',
        kind: 'post',
        actor: REFERENCE_IDENTITY.accountId,
        body: 'My silo post',
        subject: undefined,
      }),
      recordedItem({ id: 'noise-1', kind: 'noise', body: 'Not an interaction' }),
    ],
    nextCursor: 'cursor-after-first',
  };
  const world = await referenceWorld(t, state);
  const account = await connectReference(world);

  assert.equal(account.identity.accountId, REFERENCE_IDENTITY.accountId);
  assert.equal(testCredentialCipher().decrypt(account.credential), state.token);
  assert.equal(lastAuthorization(world.server, '/api/me'), `Bearer ${state.token}`);

  const first = await world.pipeline.recordPoll(account.id);
  assert.equal(first.fetched, 8);
  assert.equal(first.created, 6);
  assert.equal(first.siloPosts, 1);
  assert.equal(first.dropped, 1);
  assert.equal(lastAuthorization(world.server, '/api/items'), `Bearer ${state.token}`);
  assert.equal((await world.repo.getSiloAccount(account.id))?.cursor, 'cursor-after-first');
  assert.equal(await world.repo.findInteractionBySiloItem(account.id, 'silo-post-1'), undefined);
  const siloPost = await world.repo.findSiloPostBySiloItem(account.id, 'silo-post-1');
  assert.ok(siloPost !== undefined);
  assert.equal(siloPost.body, 'My silo post');
  const kinds = new Map<string, string>();
  for (const id of ['reply-1', 'like-1', 'reshare-1', 'bookmark-1', 'mention-1', 'rsvp-1']) {
    const record = await world.repo.findInteractionBySiloItem(account.id, id);
    assert.ok(record !== undefined);
    kinds.set(id, record.type);
  }
  assert.deepEqual([...kinds.values()], [
    'in-reply-to',
    'like-of',
    'repost-of',
    'bookmark-of',
    'mention-of',
    'rsvp',
  ]);

  const interaction = await world.repo.findInteractionBySiloItem(account.id, 'reply-1');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.type, 'in-reply-to');
  assert.equal(interaction.body, recordedItem().body);
  assert.deepEqual(interaction.links, [{ url: `${OWN}/posts/1`, role: 'reply-to' }]);
  const page = await world.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const rendered = await world.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(hasElementWithClass(rendered.html, 'u-in-reply-to'));
  assert.ok(rendered.html.includes(recordedItem().body));
  await waitFor(
    () => world.logger.entries.some((entry) => entry.message === 'source page refresh finished'),
    'the background source page refresh',
  );
  assert.equal(
    lastAuthorization(world.server, '/api/items/reply-1'),
    `Bearer ${state.token}`,
    'the single-item fetch reuses the decrypted credential',
  );
  const targets = await world.repo.listTargets(page.id);
  assert.equal(targets.length, 1);
  assert.equal(targets[0]?.targetUrl, `${OWN}/posts/1`);
  assert.equal(targets[0]?.state, 'sent');
  assert.equal(world.transport.requests.length, 6);

  const second = await world.pipeline.recordPoll(account.id);
  assert.equal(second.created, 0);
  assert.equal(second.updated, 0);
  assert.equal(second.unchanged, 6);
  const secondListing = world.server.requests
    .filter((request) => request.method === 'GET' && request.path.startsWith('/api/items?'))
    .at(-1);
  assert.match(secondListing?.path ?? '', /[?&]cursor=cursor-after-first\b/);
});

test('the reference fixture single-item capability is honoured when a source page is rendered', async (t) => {
  const state: ReferenceApiState = {
    token: 'reference-credential-2',
    identity: REFERENCE_IDENTITY,
    items: [recordedItem({ id: 'reply-1', body: 'The first body' })],
  };
  const world = await referenceWorld(t, state);
  const account = await connectReference(world);
  const poll = await world.pipeline.recordPoll(account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const sourceUrl = world.pipeline.sourceUrl(page.opaqueId);
  assert.equal(world.transport.requests.length, 1);

  state.items = [recordedItem({ id: 'reply-1', body: 'The body edited in the application' })];
  const triggeringEdit = await world.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(triggeringEdit !== undefined);
  assert.equal(triggeringEdit.statusCode, 200);
  assert.ok(triggeringEdit.html.includes('The first body'), 'the triggering response is the stored snapshot');
  await waitFor(
    () => world.logger.entries.filter((entry) => entry.message === 'source page refresh finished').length >= 1,
    'the edit refresh to finish',
  );
  const edited = await world.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(edited !== undefined);
  assert.equal(edited.sourceUrl, sourceUrl);
  assert.equal(edited.statusCode, 200);
  assert.ok(edited.html.includes('The body edited in the application'));
  assert.equal(world.server.seen('GET', '/api/items/reply-1').length >= 1, true);
  assert.equal(world.transport.requests.length, 2, 'the edit re-notified the target');
  await settle();
  assert.equal(
    world.logger.entries.filter((entry) => entry.message === 'source page refresh finished').length,
    1,
    'the read above happened inside the TTL and enqueued no second refresh',
  );

  // The ticket #26 refresh TTL since the edit refresh finished has passed.
  world.clock.advance(10 * 60 * 1_000);
  state.items = [];
  const triggeringDelete = await world.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(triggeringDelete !== undefined);
  assert.equal(triggeringDelete.statusCode, 200, 'the triggering response is the stored snapshot');
  await waitFor(
    () => world.logger.entries.filter((entry) => entry.message === 'source page refresh finished').length >= 2,
    'the deletion refresh to finish',
  );
  const gone = await world.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(gone !== undefined);
  assert.equal(gone.statusCode, 410);
  assert.equal(gone.state, 'tombstone');
  assert.equal(gone.sourceUrl, sourceUrl);
  assert.equal(world.transport.requests.length, 3, 'deletion re-notified the target');
  await settle();
});

test('the reference fixture poll bounds and error mapping shape the cadence from its floor to its ceiling', async (t) => {
  const state: ReferenceApiState = {
    token: 'reference-credential-3',
    identity: REFERENCE_IDENTITY,
    items: [recordedItem({ id: 'reply-1' })],
  };
  const world = await referenceWorld(t, state);
  const account = await connectReference(world);
  const scheduler = new PollScheduler({
    repo: world.repo,
    registry: world.registry,
    clock: world.clock,
    logger: world.logger,
    poll: (siloAccountId) => world.pipeline.recordPoll(siloAccountId),
    random: () => 0,
  });

  const firstNow = world.clock.now();
  const first = await scheduler.tick(firstNow);
  assert.deepEqual(
    first.runs.map((run) => run.outcome),
    ['new-interactions'],
  );
  let stored = await world.repo.getSiloAccount(account.id);
  assert.equal(stored?.pollIntervalMs, REFERENCE_POLL_BOUNDS.minMs);
  assert.ok(stored?.nextPollAt !== undefined);
  assert.equal(stored.nextPollAt.getTime() - firstNow.getTime(), REFERENCE_POLL_BOUNDS.minMs);

  state.itemsStatus = 409;
  world.clock.set(stored.nextPollAt);
  const transientAt = world.clock.now();
  const transient = await scheduler.tick(transientAt);
  assert.deepEqual(
    transient.runs.map((run) => run.outcome),
    ['failed'],
  );
  stored = await world.repo.getSiloAccount(account.id);
  assert.equal(stored?.pollIntervalMs, 2_000, 'a declared transient conflict backs off by growth');
  assert.ok(stored?.nextPollAt !== undefined);
  assert.equal(stored.nextPollAt.getTime() - transientAt.getTime(), 2_000);

  state.itemsStatus = 425;
  state.itemsRetryAfter = '5';
  world.clock.set(stored.nextPollAt);
  const throttledAt = world.clock.now();
  const throttled = await scheduler.tick(throttledAt);
  assert.deepEqual(
    throttled.runs.map((run) => run.outcome),
    ['rate-limited'],
  );
  stored = await world.repo.getSiloAccount(account.id);
  assert.equal(stored?.pollIntervalMs, 5_000, 'the declared rate-limit status honours Retry-After');
  assert.ok(stored?.nextPollAt !== undefined);
  assert.equal(stored.nextPollAt.getTime() - throttledAt.getTime(), 5_000);

  state.itemsStatus = 400;
  state.itemsRetryAfter = undefined;
  world.clock.set(stored.nextPollAt);
  const failedAt = world.clock.now();
  const failed = await scheduler.tick(failedAt);
  assert.deepEqual(
    failed.runs.map((run) => run.outcome),
    ['failed'],
  );
  stored = await world.repo.getSiloAccount(account.id);
  assert.equal(stored?.pollIntervalMs, REFERENCE_POLL_BOUNDS.maxMs);
  assert.ok(stored?.nextPollAt !== undefined);
  assert.equal(stored.nextPollAt.getTime() - failedAt.getTime(), REFERENCE_POLL_BOUNDS.maxMs);
});

test('the hostile fixture cannot influence a permanent source-page URL through its identifier encoding', async () => {
  const hostile = hostileUrlItem();
  assert.ok(hostile.id.includes('%2F'), 'the fixture really tries encoded identifier material');
  assert.ok(hostile.attemptedSourceUrl?.includes('/i/forged'));

  const transport = new ScriptedTransport();
  const w = await walkthrough({
    extension: hostileExtension({ items: [hostile] }),
    mintOpaqueId: countingIds('opaque'),
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 1);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  assert.equal(page.opaqueId, 'opaque-1', 'the core mints the URL segment independently');
  assert.match(page.opaqueId, /^[A-Za-z0-9_-]+$/);
  assert.equal(w.pipeline.sourceUrl(page.opaqueId), `${BASE_URL}/i/${page.opaqueId}`);
  assert.equal(w.pipeline.sourceUrl(page.opaqueId).includes('forged'), false);
  assert.equal(w.pipeline.sourceUrl(page.opaqueId).includes('stolen'), false);

  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.equal(rendered.statusCode, 200);
  assert.equal(rendered.sourceUrl, `${BASE_URL}/i/${page.opaqueId}`);
  assert.equal(transport.requests[0]?.source, rendered.sourceUrl);

  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, hostile.id);
  assert.ok(interaction !== undefined);
  assert.equal(interaction.siloItemId, HOSTILE_ITEM_ID);

  w.extension.setItems([hostileUrlItem({ body: 'Edited body' })]);
  const edited = await w.pipeline.recordPoll(w.account.id);
  assert.equal(edited.updated, 1);
  const afterEdit = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.equal(afterEdit?.opaqueId, page.opaqueId);
  const renderedAfterEdit = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(renderedAfterEdit?.sourceUrl, rendered.sourceUrl);
});

test('the hostile fixture cannot skip shared post-processing; its interaction is processed normally', async () => {
  const bypass = hostileBypassItem();
  assert.equal(bypass.skipSharedPostProcessing, true);
  const transport = new ScriptedTransport();
  const w = await walkthrough({ extension: hostileExtension({ items: [bypass] }), transport });

  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 1);
  assert.equal(poll.dropped, 0);

  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, bypass.id);
  assert.ok(interaction !== undefined);
  assert.equal(interaction.type, 'in-reply-to');
  assert.equal(interaction.body, bypass.normalized.body);
  const page = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(hasElementWithClass(rendered.html, 'u-in-reply-to'));
  assert.ok(rendered.html.includes(bypass.normalized.body));
  const targets = await w.repo.listTargets(page.id);
  assert.equal(targets.length, 1);
  assert.equal(targets[0]?.targetUrl, `${OWN}/posts/1`);
  assert.equal(targets[0]?.state, 'sent');
  assert.equal(transport.requests.length, 1);
  assert.equal(transport.requests[0]?.target, `${OWN}/posts/1`);
});

test('the hostile fixture type outside the closed vocabulary is rejected before rendering', async () => {
  const transport = new ScriptedTransport();
  const invalid = hostileInvalidTypeItem();
  assert.equal(invalid.classification, HOSTILE_INTERACTION_TYPE);
  const w = await walkthrough({
    extension: hostileExtension({ items: [invalid] }),
    transport,
  });

  await assert.rejects(
    () => w.pipeline.recordPoll(w.account.id),
    (error: unknown) => {
      assert.ok(error instanceof InvalidClassificationError);
      assert.equal(error.extensionId, 'hostile');
      assert.equal(error.value, HOSTILE_INTERACTION_TYPE);
      return true;
    },
  );
  assert.deepEqual(await w.repo.listInteractions(w.account.id), []);
  assert.equal(transport.requests.length, 0);
});
