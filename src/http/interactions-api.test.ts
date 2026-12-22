import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AdminAuthenticator } from './admin/auth.ts';
import { AdminHttpError } from './admin/errors.ts';
import type {
  AdminResendOutcome,
  AdminRouteSurface,
  AdminSourcePageTombstoneOutcome,
} from './admin/surface.ts';
import type { AdminAccountView } from './admin/accounts.ts';
import type {
  AdminExaminedView,
  AdminInteractionView,
} from './admin/views/interactions.ts';
import { buildHttpApp } from './app.ts';
import type { SourcePageRenderer } from './app.ts';

/**
 * Ticket 49: the RESTful interaction inspection and target resend resources.
 *
 * The route contract is exercised through the real Fastify plugin with an
 * administration-surface stub: paths, shapes, scope validation, auth order,
 * status codes and the removed legacy routes. The delivery state policy is
 * exercised separately against the real pipeline.
 */

const TOKEN = 'management-secret';
const ADMIN_ROOT = '/admin';

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

const account: AdminAccountView = {
  id: 'account-1',
  extensionId: 'fake',
  identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
  pollIntervalMs: 300_000,
  createdAt: '2026-01-01T00:00:00.000Z',
  connected: true,
};

const interactionRecord: AdminInteractionView['interaction'] = {
  id: 'interaction-1',
  siloAccountId: 'account-1',
  siloItemId: 'silo-item-1',
  type: 'like-of',
  authorIdentity: '@bob@fake.example',
  avatarVersion: 0,
  body: 'A recorded interaction.',
  siloPermalink: 'https://fake.example/@bob/1',
  publishedAt: new Date('2026-01-01T00:00:00.000Z'),
  links: [{ url: 'https://own.example/post/1', role: 'in-body' }],
  contentHash: 'hash-1',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

const interactionPage: NonNullable<AdminInteractionView['sourcePage']> = {
  id: 'page-1',
  interactionId: interactionRecord.id,
  opaqueId: 'opaque-1',
  state: 'live',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

const interactionTarget: AdminInteractionView['targets'][number] = {
  id: 'target-1',
  sourcePageId: interactionPage.id,
  targetUrl: 'https://own.example/post/1',
  state: 'failed',
  attempts: 1,
  lastAttemptAt: new Date('2026-01-01T00:05:00.000Z'),
  endpoint: 'https://own.example/webmention',
  statusCode: 404,
  lastReason: 'client-error',
  lastError: 'the endpoint answered 404',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:05:00.000Z'),
};

const interactionView: AdminInteractionView = {
  interaction: interactionRecord,
  extensionId: 'fake',
  extensionName: 'Fake Application',
  accountIdentity: { accountId: '@alice@fake.example', displayName: 'Alice' },
  sourcePage: interactionPage,
  sourceUrl: 'https://public.example/i/opaque-1',
  targets: [interactionTarget],
};

const waitingView: AdminInteractionView = {
  interaction: {
    ...interactionRecord,
    id: 'interaction-2',
    siloItemId: 'silo-item-2',
    goneAt: new Date('2026-01-02T00:00:00.000Z'),
    links: [],
  },
  extensionId: 'fake',
  extensionName: 'Fake Application',
  accountIdentity: { accountId: '@alice@fake.example', displayName: 'Alice' },
  targets: [],
};

const examinedView: AdminExaminedView = {
  item: {
    siloAccountId: 'account-1',
    siloItemId: 'examined-1',
    type: 'like-of',
    authorIdentity: '@carol@fake.example',
    body: 'A refused observation.',
    reason: 'not public on the silo',
    examinedAt: new Date('2026-01-01T00:00:00.000Z'),
  },
  extensionId: 'fake',
  extensionName: 'Fake Application',
  accountIdentity: { accountId: '@alice@fake.example', displayName: 'Alice' },
};

const resentTarget: AdminInteractionView['targets'][number] = {
  ...interactionTarget,
  state: 'sent',
  attempts: 2,
  statusCode: 200,
  lastAttemptAt: new Date('2026-01-01T00:06:00.000Z'),
  lastReason: undefined,
  lastError: undefined,
  updatedAt: new Date('2026-01-01T00:06:00.000Z'),
};

const expectedAccount = {
  extensionId: 'fake',
  extensionName: 'Fake Application',
  accountId: '@alice@fake.example',
  displayName: 'Alice',
};

const expectedSourcePage = {
  id: 'page-1',
  interactionId: 'interaction-1',
  opaqueId: 'opaque-1',
  state: 'live',
  tombstoneCause: null,
  localPath: '/i/opaque-1',
  publicUrl: 'https://public.example/i/opaque-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const expectedTarget = {
  id: 'target-1',
  sourcePageId: 'page-1',
  targetUrl: 'https://own.example/post/1',
  state: 'failed',
  attempts: 1,
  lastAttemptAt: '2026-01-01T00:05:00.000Z',
  nextAttemptAt: null,
  endpoint: 'https://own.example/webmention',
  statusCode: 404,
  statusUrl: null,
  lastReason: 'client-error',
  lastError: 'the endpoint answered 404',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:05:00.000Z',
  reasonText: 'the destination rejected it (client error).',
  resendable: true,
  resendLabel: 'Resend',
};

const expectedSummary = {
  id: 'interaction-1',
  type: 'like-of',
  authorIdentity: '@bob@fake.example',
  siloItemId: 'silo-item-1',
  body: 'A recorded interaction.',
  excerpt: 'A recorded interaction.',
  siloPermalink: 'https://fake.example/@bob/1',
  publishedAt: '2026-01-01T00:00:00.000Z',
  gone: false,
  goneAt: null,
  account: expectedAccount,
  targets: [{ id: 'target-1', state: 'failed', lastReason: 'client-error' }],
};

const expectedDetail = {
  ...expectedSummary,
  links: [{ url: 'https://own.example/post/1', role: 'in-body' }],
  sourcePage: expectedSourcePage,
  targets: [expectedTarget],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const expectedExamined = {
  siloAccountId: 'account-1',
  siloItemId: 'examined-1',
  type: 'like-of',
  authorIdentity: '@carol@fake.example',
  channelScope: null,
  body: 'A refused observation.',
  excerpt: 'A refused observation.',
  reason: 'not public on the silo',
  examinedAt: '2026-01-01T00:00:00.000Z',
  account: expectedAccount,
};

interface ApiStub {
  readonly admin: AdminRouteSurface;
  readonly scopes: string[];
  readonly detailIds: string[];
  readonly resendIds: string[];
  readonly tombstoneIds: string[];
}

function apiStub(
  adminRoot = ADMIN_ROOT,
  resendOutcomes: Readonly<Record<string, AdminResendOutcome>> = {},
  tombstoneOutcomes: Readonly<Record<string, AdminSourcePageTombstoneOutcome>> = {},
): ApiStub {
  const scopes: string[] = [];
  const detailIds: string[] = [];
  const resendIds: string[] = [];
  const tombstoneIds: string[] = [];
  const tombstonedPage = {
    ...interactionPage,
    state: 'tombstone' as const,
    tombstoneCause: 'operator' as const,
    updatedAt: new Date('2026-01-01T00:10:00.000Z'),
  };
  const admin: AdminRouteSurface = {
    adminRoot,
    ownSites: ['own.example'],
    auth: new AdminAuthenticator(TOKEN, adminRoot),
    async listAccountViews(): Promise<AdminAccountView[]> {
      return [account];
    },
    async getAccountView(id: string): Promise<AdminAccountView | undefined> {
      return id === account.id ? account : undefined;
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
      throw new Error('unexpected author refresh in the route-surface stub');
    },
    async connectAccount() {
      throw new Error('unexpected connect in the route-surface stub');
    },
    async disconnectAccount() {
      throw new Error('unexpected disconnect in the route-surface stub');
    },
    startRedirectFlow() {
      throw new Error('unexpected redirect start in the route-surface stub');
    },
    getRedirectFlow() {
      throw new Error('unexpected redirect status in the route-surface stub');
    },
    async completeOAuthCallback() {
      throw new Error('unexpected callback in the route-surface stub');
    },
    async listBlocklistEntries() {
      return [];
    },
    async addBlocklistEntry() {
      throw new Error('unexpected blocklist add in the route-surface stub');
    },
    async removeBlocklistEntry() {
      return false;
    },
    async listInteractionViews(scope): Promise<AdminInteractionView[]> {
      scopes.push(scope);
      return [interactionView];
    },
    async getInteractionView(id): Promise<AdminInteractionView | undefined> {
      detailIds.push(id);
      if (id === interactionRecord.id) return interactionView;
      if (id === waitingView.interaction.id) return waitingView;
      return undefined;
    },
    async listExaminedViews(): Promise<AdminExaminedView[]> {
      return [examinedView];
    },
    async resendTarget(id): Promise<AdminResendOutcome> {
      resendIds.push(id);
      return resendOutcomes[id] ?? { kind: 'resent', target: resentTarget };
    },
    async tombstoneSourcePage(id): Promise<AdminSourcePageTombstoneOutcome> {
      tombstoneIds.push(id);
      return (
        tombstoneOutcomes[id] ??
        (id === interactionPage.id
          ? {
              kind: 'tombstoned',
              page: tombstonedPage,
              publicUrl: 'https://public.example/i/opaque-1',
            }
          : { kind: 'not-found' })
      );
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
      throw new AdminHttpError(404, 'no such scheduled task');
    },
    async createHistoryImport() {
      throw new Error('unexpected history import in the route-surface stub');
    },
    getHistoryImport(): never {
      throw new Error('unexpected history import read in the route-surface stub');
    },
    async commitHistoryImport() {
      throw new Error('unexpected history import commit in the route-surface stub');
    },
  };
  return { admin, scopes, detailIds, resendIds, tombstoneIds };
}

function json(response: { json(): unknown }): unknown {
  return JSON.parse(JSON.stringify(response.json())) as unknown;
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

test('interaction API resources require admin credentials before reading, resending or tombstoning', async (t) => {
  const { admin, scopes, detailIds, resendIds, tombstoneIds } = apiStub();
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());

  const requests = [
    { method: 'GET' as const, url: '/admin/api/interactions' },
    { method: 'GET' as const, url: '/admin/api/interactions/interaction-1' },
    { method: 'GET' as const, url: '/admin/api/examined-interactions' },
    { method: 'POST' as const, url: '/admin/api/targets/target-1/resends' },
    { method: 'DELETE' as const, url: '/admin/api/source-pages/page-1' },
  ];
  for (const request of requests) {
    const response = await app.inject(request);
    assert.equal(response.statusCode, 401, `${request.method} ${request.url} needs a credential`);
    assert.deepEqual(json(response), {
      statusCode: 401,
      error: 'Unauthorized',
      message: 'unauthorized',
    });
  }
  assert.deepEqual(scopes, []);
  assert.deepEqual(detailIds, []);
  assert.deepEqual(resendIds, []);
  assert.deepEqual(tombstoneIds, []);

  const bearer = { authorization: `Bearer ${TOKEN}` };
  const cookie = `luigi_admin=${encodeURIComponent(TOKEN)}`;
  for (const request of requests) {
    for (const headers of [bearer, { cookie }]) {
      const response = await app.inject({ ...request, headers });
      assert.equal(
        response.statusCode,
        request.method === 'POST' ? 200 : 200,
        `${request.method} ${request.url} accepts an admin credential`,
      );
    }
  }
});

test('GET /api/interactions returns summaries for the chosen scope and validates scope', async (t) => {
  const { admin, scopes } = apiStub();
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const headers = { authorization: `Bearer ${TOKEN}` };

  const defaultList = await app.inject({
    method: 'GET',
    url: '/admin/api/interactions',
    headers,
  });
  assert.equal(defaultList.statusCode, 200);
  assert.equal(defaultList.headers['content-type'], 'application/json; charset=utf-8');
  assert.deepEqual(json(defaultList), { items: [expectedSummary], scope: 'default' });

  const allList = await app.inject({
    method: 'GET',
    url: '/admin/api/interactions?scope=all',
    headers,
  });
  assert.equal(allList.statusCode, 200);
  assert.deepEqual(json(allList), { items: [expectedSummary], scope: 'all' });

  const explicitDefault = await app.inject({
    method: 'GET',
    url: '/admin/api/interactions?scope=default',
    headers,
  });
  assert.equal(explicitDefault.statusCode, 200);
  assert.equal((json(explicitDefault) as { scope: string }).scope, 'default');
  assert.deepEqual(scopes, ['default', 'all', 'default']);

  for (const query of [
    'scope=ALL',
    'scope=',
    'scope=waiting',
    'scope=all&scope=default',
    'scope=all&scope=all',
    'scope%5B%5D=all',
    'scope%5B0%5D=all',
    'unexpected=1',
    'scope=all&unexpected=1',
  ]) {
    const response = await app.inject({
      method: 'GET',
      url: `/admin/api/interactions?${query}`,
      headers,
    });
    assert.equal(response.statusCode, 400, query);
    assert.ok(
      isStandardValidationError(response.json()),
      `${query} answers the standard validation envelope: ${response.body}`,
    );
    assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
  }
  assert.deepEqual(scopes, ['default', 'all', 'default']);

  const head = await app.inject({
    method: 'HEAD',
    url: '/admin/api/interactions?scope=all',
    headers,
  });
  assert.equal(head.statusCode, 200);
  assert.equal(head.body, '');
  assert.equal(head.headers['content-type'], 'application/json; charset=utf-8');
});

test('GET /api/interactions/{interactionId} embeds read-only sourcePage and targets and answers 404 for unknown ids', async (t) => {
  const { admin, detailIds } = apiStub();
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const headers = { authorization: `Bearer ${TOKEN}` };

  const detail = await app.inject({
    method: 'GET',
    url: '/admin/api/interactions/interaction-1',
    headers,
  });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.headers['content-type'], 'application/json; charset=utf-8');
  assert.deepEqual(json(detail), expectedDetail);

  const pageLess = await app.inject({
    method: 'GET',
    url: '/admin/api/interactions/interaction-2',
    headers,
  });
  assert.equal(pageLess.statusCode, 200);
  const pageLessBody = json(pageLess) as Record<string, unknown>;
  assert.equal(pageLessBody['sourcePage'], null);
  assert.deepEqual(pageLessBody['targets'], []);
  assert.equal(pageLessBody['gone'], true);
  assert.equal(pageLessBody['goneAt'], '2026-01-02T00:00:00.000Z');
  assert.equal('resends' in pageLessBody, false);

  const missing = await app.inject({
    method: 'GET',
    url: '/admin/api/interactions/missing-interaction',
    headers,
  });
  assert.equal(missing.statusCode, 404);
  assert.deepEqual(json(missing), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such interaction: missing-interaction',
  });
  assert.deepEqual(detailIds, ['interaction-1', 'interaction-2', 'missing-interaction']);

});

test('DELETE /api/source-pages/{pageId} returns the updated tombstone resource and answers 404 for pages that do not exist', async (t) => {
  const { admin, tombstoneIds } = apiStub(ADMIN_ROOT, {}, {
    'missing-page': { kind: 'not-found' },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const headers = { authorization: `Bearer ${TOKEN}` };

  const deleted = await app.inject({
    method: 'DELETE',
    url: '/admin/api/source-pages/page-1',
    headers,
  });
  assert.equal(deleted.statusCode, 200);
  assert.equal(deleted.headers['content-type'], 'application/json; charset=utf-8');
  assert.deepEqual(json(deleted), {
    ...expectedSourcePage,
    state: 'tombstone',
    tombstoneCause: 'operator',
    updatedAt: '2026-01-01T00:10:00.000Z',
  });

  const repeated = await app.inject({
    method: 'DELETE',
    url: '/admin/api/source-pages/page-1',
    headers,
  });
  assert.equal(repeated.statusCode, 200, 'repeated DELETE is an idempotent 200');
  assert.deepEqual(json(repeated), json(deleted));

  // Targetless and gone interactions have no source page resource at all.
  for (const missing of ['missing-page', waitingView.interaction.id]) {
    const response = await app.inject({
      method: 'DELETE',
      url: `/admin/api/source-pages/${missing}`,
      headers,
    });
    assert.equal(response.statusCode, 404, missing);
    assert.deepEqual(json(response), {
      statusCode: 404,
      error: 'Not Found',
      message: `no such source page: ${missing}`,
    });
  }

  // The method is DELETE only; GET on the item has no route.
  const wrongMethod = await app.inject({
    method: 'GET',
    url: '/admin/api/source-pages/page-1',
    headers,
  });
  assert.equal(wrongMethod.statusCode, 404);
  assert.deepEqual(tombstoneIds, [
    'page-1',
    'page-1',
    'missing-page',
    waitingView.interaction.id,
  ]);
});

test('GET /api/examined-interactions returns the examined-without-a-Webmention collection', async (t) => {
  const { admin } = apiStub();
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());

  const response = await app.inject({
    method: 'GET',
    url: '/admin/api/examined-interactions',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
  assert.deepEqual(json(response), { items: [expectedExamined] });
});

test('POST /api/targets/{targetId}/resends returns the target after the attempt and maps 404/409', async (t) => {
  const { admin, resendIds } = apiStub(ADMIN_ROOT, {
    'skipped-target': {
      kind: 'not-resendable',
      message:
        'target skipped-target is skipped; only failed, errored, or sent targets can be resent',
    },
    'missing-target': { kind: 'not-found' },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const headers = { authorization: `Bearer ${TOKEN}` };

  const resent = await app.inject({
    method: 'POST',
    url: '/admin/api/targets/target-1/resends',
    headers,
  });
  assert.equal(resent.statusCode, 200);
  assert.equal(resent.headers['content-type'], 'application/json; charset=utf-8');
  assert.deepEqual(json(resent), {
    ...expectedTarget,
    state: 'sent',
    attempts: 2,
    statusCode: 200,
    lastAttemptAt: '2026-01-01T00:06:00.000Z',
    lastReason: null,
    lastError: null,
    updatedAt: '2026-01-01T00:06:00.000Z',
    reasonText: 'the destination accepted it (2xx).',
    resendable: true,
    resendLabel: 'Re-send anyway',
  });

  const explicitEmptyObject = await app.inject({
    method: 'POST',
    url: '/admin/api/targets/target-1/resends',
    headers: { ...headers, 'content-type': 'application/json' },
    payload: '{}',
  });
  assert.equal(explicitEmptyObject.statusCode, 200);

  const notResendable = await app.inject({
    method: 'POST',
    url: '/admin/api/targets/skipped-target/resends',
    headers,
  });
  assert.equal(notResendable.statusCode, 409);
  assert.deepEqual(json(notResendable), {
    statusCode: 409,
    error: 'Conflict',
    message:
      'target skipped-target is skipped; only failed, errored, or sent targets can be resent',
  });

  const missingTarget = await app.inject({
    method: 'POST',
    url: '/admin/api/targets/missing-target/resends',
    headers,
  });
  assert.equal(missingTarget.statusCode, 404);
  assert.deepEqual(json(missingTarget), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such target: missing-target',
  });

  const wrongMethod = await app.inject({
    method: 'GET',
    url: '/admin/api/targets/target-1/resends',
    headers,
  });
  assert.equal(wrongMethod.statusCode, 404);
  assert.deepEqual(resendIds, ['target-1', 'target-1', 'skipped-target', 'missing-target']);
});

test('legacy interaction form routes are removed while the page URLs serve Eta shells', async (t) => {
  const { admin, scopes, detailIds, resendIds } = apiStub();
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const headers = { authorization: `Bearer ${TOKEN}` };

  const listPage = await app.inject({ method: 'GET', url: '/admin/interactions', headers });
  assert.equal(listPage.statusCode, 200);
  assert.equal(listPage.headers['content-type'], 'text/html; charset=utf-8');
  assert.match(listPage.body, /<div id="interactions-root" data-interactions-root><\/div>/);
  assert.match(listPage.body, /<script type="module" src="\/admin\/client\/interactions\.js"><\/script>/);
  assert.match(listPage.body, /luigi admin — Interactions/);
  assert.match(listPage.body, /class="tab active"[^>]*aria-current="page"[^>]*href="\/admin\/interactions"|href="\/admin\/interactions"[^>]*aria-current="page"/);
  assert.equal(listPage.body.includes('data-interaction-id='), false, 'the shell carries no interaction data');
  assert.equal(listPage.body.includes('A recorded interaction.'), false);
  assert.deepEqual(scopes, [], 'the shell does not query interaction data');

  const detailPage = await app.inject({
    method: 'GET',
    url: '/admin/interactions/interaction-1',
    headers,
  });
  assert.equal(detailPage.statusCode, 200);
  assert.match(detailPage.body, /<div id="interaction-detail-root" data-interaction-detail-root><\/div>/);
  assert.match(detailPage.body, /<script type="module" src="\/admin\/client\/interactions\.js"><\/script>/);
  assert.match(detailPage.body, /luigi admin — Interaction/);
  assert.equal(detailPage.body.includes('data-target-id='), false);
  assert.equal(detailPage.body.includes('A recorded interaction.'), false);
  assert.deepEqual(detailIds, [], 'the shell does not query the interaction');

  for (const missingPage of ['/admin/interactions/missing-interaction']) {
    const response = await app.inject({ method: 'GET', url: missingPage, headers });
    assert.equal(response.statusCode, 200, 'the detail shell is served and the client reads the API 404');
  }

  for (const legacy of [
    { method: 'POST' as const, url: '/admin/targets/target-1/resend' },
    { method: 'POST' as const, url: '/admin/targets/target-1/resends' },
  ]) {
    const response = await app.inject({ ...legacy, headers });
    assert.equal(response.statusCode, 404, `${legacy.method} ${legacy.url} is gone`);
    assert.equal(response.json().statusCode, 404);
    assert.match(response.json().message, /not found/i);
  }
  assert.deepEqual(resendIds, []);
});

test('prefixed interaction shells and API resources stay under the configured administration root', async (t) => {
  const { admin, scopes } = apiStub('/luigi/admin');
  const app = buildHttpApp({ pipeline: missingPages, admin, basePath: '/luigi/' });
  t.after(() => app.close());
  const headers = { authorization: `Bearer ${TOKEN}` };

  const shell = await app.inject({ method: 'GET', url: '/luigi/admin/interactions', headers });
  assert.equal(shell.statusCode, 200);
  assert.match(shell.body, /data-admin-root="\/luigi\/admin"/);
  assert.match(shell.body, /<script type="module" src="\/luigi\/admin\/client\/interactions\.js"><\/script>/);
  assert.equal(shell.body.includes('src="/admin/'), false);

  const detailShell = await app.inject({
    method: 'GET',
    url: '/luigi/admin/interactions/interaction-1',
    headers,
  });
  assert.equal(detailShell.statusCode, 200);
  assert.match(detailShell.body, /<script type="module" src="\/luigi\/admin\/client\/interactions\.js"><\/script>/);

  const list = await app.inject({
    method: 'GET',
    url: '/luigi/admin/api/interactions?scope=all',
    headers,
  });
  assert.equal(list.statusCode, 200);
  assert.equal((json(list) as { scope: string }).scope, 'all');
  assert.equal(scopes.at(-1), 'all');

  const resent = await app.inject({
    method: 'POST',
    url: '/luigi/admin/api/targets/target-1/resends',
    headers,
  });
  assert.equal(resent.statusCode, 200);

  for (const [method, url] of [
    ['GET', '/admin/api/interactions'],
    ['GET', '/admin/api/interactions/interaction-1'],
    ['GET', '/admin/api/examined-interactions'],
    ['POST', '/admin/api/targets/target-1/resends'],
    ['GET', '/admin/interactions'],
  ] as const) {
    const response = await app.inject({ method, url, headers });
    assert.equal(response.statusCode, 404, `${method} ${url} is outside the prefixed root`);
  }
});
