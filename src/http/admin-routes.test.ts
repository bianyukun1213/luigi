import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CollectingLogger, fields } from '../fixtures/test-doubles.ts';
import { MappingImportError } from '../core/syndication-mappings.ts';
import type { SyndicationMappingRecord } from '../repository/interface.ts';
import type { TaskDescriptor } from '../scheduling/task-registry.ts';
import type { AdminAuthorView } from './admin/authors.ts';
import { AdminAuthenticator, ADMIN_COOKIE_NAME } from './admin/auth.ts';
import { AdminHttpError } from './admin/errors.ts';
import type { AdminResendOutcome, AdminRouteSurface } from './admin/surface.ts';
import type { AdminAccountView } from './admin/accounts.ts';
import type { AdminExaminedView, AdminInteractionView } from './admin-views.ts';
import { buildHttpApp } from './app.ts';
import type { SourcePageRenderer } from './app.ts';

/**
 * The protected Fastify administration plugin owns login, the pages and the
 * JSON routes, with Luigi's credential check in onRequest and Fastify's native
 * routing for misses.
 */

const TOKEN = 'management-secret';
const ADMIN_ROOT = '/admin';

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

const account: AdminAccountView = {
  id: 'rec-1',
  extensionId: 'fake',
  extensionName: 'Fake Application',
  identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
  lastPolledAt: new Date('2026-01-01T00:00:00.000Z'),
  lastDeliveryAt: new Date('2026-01-01T00:05:00.000Z'),
  lastDeliveryState: 'sent',
  pollIntervalMs: 300_000,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  connected: true,
};

const storedMapping: SyndicationMappingRecord = {
  id: 'mapping-1',
  siloCopyUrl: 'https://fake.example/@bob/1',
  ownSiteUrl: 'https://own.example/post/1',
  manual: true,
  discovered: false,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-02T00:00:00.000Z'),
};

const discoveryRunAt = new Date('2026-01-03T04:05:06.000Z');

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
  extensionName: 'Fake Application',
  accountIdentity: { accountId: '@alice@fake.example', displayName: 'Alice' },
};

interface AdminStub {
  readonly admin: AdminRouteSurface;
  readonly interactionScopes: string[];
  readonly interactionIds: string[];
  readonly resendIds: string[];
  readonly importCalls: unknown[];
}

function adminStub(
  adminRoot = ADMIN_ROOT,
  resendOutcomes: Readonly<Record<string, AdminResendOutcome>> = {},
): AdminStub {
  const interactionScopes: string[] = [];
  const interactionIds: string[] = [];
  const resendIds: string[] = [];
  const importCalls: unknown[] = [];
  let importSequence = 0;
  const admin = {
    adminRoot,
    ownSites: ['own.example', 'second.example'],
    auth: new AdminAuthenticator(TOKEN, adminRoot),
    async listAccountViews(): Promise<AdminAccountView[]> {
      return [account];
    },
    async getAccountView(id: string): Promise<AdminAccountView | undefined> {
      return id === account.id ? account : undefined;
    },
    async listAccountPageViews(): Promise<AdminAccountView[]> {
      return [account];
    },
    listExtensionViews() {
      return [
        {
          id: 'fake',
          displayName: 'Fake Application',
          credentialFlow: { kind: 'pasteToken' as const, label: 'Token', hint: 'Paste a token.' },
        },
      ];
    },
    async listAuthorViews(): Promise<AdminAuthorView[]> {
      return [];
    },
    async getAuthorView() {
      return undefined;
    },
    async refreshAuthor() {
      throw new AdminHttpError(404, 'no such author: stub-author');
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
    async blocklistPage() {
      return { status: 200, entries: [], scopes: [], state: {} };
    },
    async listInteractionViews(scope: 'default' | 'all'): Promise<AdminInteractionView[]> {
      interactionScopes.push(scope);
      return [interactionView];
    },
    async getInteractionView(id: string): Promise<AdminInteractionView | undefined> {
      interactionIds.push(id);
      return id === interactionRecord.id ? interactionView : undefined;
    },
    async listExaminedViews(): Promise<AdminExaminedView[]> {
      return [examinedView];
    },
    async resendTarget(id: string): Promise<AdminResendOutcome> {
      resendIds.push(id);
      return (
        resendOutcomes[id] ?? {
          kind: 'resent',
          location: `${adminRoot}/interactions/${interactionRecord.id}`,
        }
      );
    },
    async listSyndicationMappings(): Promise<SyndicationMappingRecord[]> {
      return [storedMapping];
    },
    async getDiscoveryState(): Promise<{ lastRunAt?: Date }> {
      return { lastRunAt: discoveryRunAt };
    },
    async importSyndicationMappings(document: unknown): Promise<SyndicationMappingRecord[]> {
      importCalls.push(document);
      if (
        typeof document === 'object' &&
        document !== null &&
        !Array.isArray(document) &&
        (document as { reject?: unknown }).reject === true
      ) {
        throw new MappingImportError(
          'mapping 1: ownSiteUrl must be an absolute http(s) URL: "mailto:alice@own.example"',
        );
      }
      const entries = Array.isArray(document)
        ? document
        : (document as { mappings?: unknown } | undefined)?.mappings;
      const pairs = Array.isArray(entries)
        ? (entries as Array<{ siloCopyUrl: string; ownSiteUrl: string }>)
        : [];
      importSequence += 1;
      return pairs.map((pair, index) => ({
        id: `imported-${importSequence}-${index}`,
        siloCopyUrl: pair.siloCopyUrl,
        ownSiteUrl: pair.ownSiteUrl,
        manual: true,
        discovered: false,
        createdAt: new Date('2026-01-04T00:00:00.000Z'),
        updatedAt: new Date('2026-01-04T00:00:00.000Z'),
      }));
    },
    async listTaskViews() {
      return [];
    },
    triggerTask(): never {
      throw Object.assign(new Error('no such scheduled task'), { statusCode: 404 });
    },
  };
  return { admin, interactionScopes, interactionIds, resendIds, importCalls };
}

function cookiePair(setCookie: string | undefined): string {
  return (setCookie ?? '').split(';')[0] ?? '';
}

test('registered administration routes run through the protected Fastify plugin', async (t) => {
  const { admin } = adminStub();
  const app = buildHttpApp({ pipeline: missingPages, admin, logger: undefined });
  t.after(() => app.close());

  for (const path of [
    '/admin',
    '/admin/own-sites',
    '/admin/api/health',
    '/admin/api/extensions',
    '/admin/api/silo-accounts',
  ]) {
    const unauthenticated = await app.inject({ method: 'GET', url: path });
    assert.equal(unauthenticated.statusCode, 401, `${path} needs a credential`);
    assert.equal(unauthenticated.headers['content-type'], 'application/json; charset=utf-8');
    assert.deepEqual(unauthenticated.json(), {
      statusCode: 401,
      error: 'Unauthorized',
      message: 'unauthorized',
    });
    assert.equal((await app.inject({ url: path, method: 'HEAD' })).statusCode, 401);
  }
  const accounts = await app.inject({
    method: 'GET',
    url: '/admin',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(accounts.statusCode, 200);
  assert.match(accounts.headers['content-type'] ?? '', /^text\/html; charset=utf-8$/);
  assert.match(accounts.body, /<h1>Silo accounts<\/h1>/);

  const ownSites = await app.inject({
    method: 'GET',
    url: '/admin/own-sites',
    headers: { authorization: TOKEN },
  });
  assert.equal(ownSites.statusCode, 200);
  assert.match(ownSites.headers['content-type'] ?? '', /^text\/html; charset=utf-8$/);
  assert.match(ownSites.body, /data-own-sites-root/);
  assert.match(ownSites.body, /<script type="module" src="\/admin\/client\/own-sites\.js"><\/script>/);
  assert.equal(ownSites.body.includes('own.example'), false, 'the shell carries no server-rendered domains');

  const ownSitesApi = await app.inject({
    method: 'GET',
    url: '/admin/api/own-sites',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(ownSitesApi.statusCode, 200);
  assert.match(ownSitesApi.headers['content-type'] ?? '', /^application\/json; charset=utf-8$/);
  assert.deepEqual(ownSitesApi.json(), {
    items: [{ domain: 'own.example' }, { domain: 'second.example' }],
  });
  const ownSitesApiHead = await app.inject({
    method: 'HEAD',
    url: '/admin/api/own-sites',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(ownSitesApiHead.statusCode, 200);
  assert.equal(ownSitesApiHead.body, '');

  const health = await app.inject({
    method: 'GET',
    url: '/admin/api/health',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(health.statusCode, 200);
  assert.match(health.headers['content-type'] ?? '', /^application\/json; charset=utf-8$/);
  assert.deepEqual(health.json(), { status: 'ok' });
  const healthHead = await app.inject({
    method: 'HEAD',
    url: '/admin/api/health',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(healthHead.statusCode, 200);
  assert.equal(healthHead.body, '');

  const extensions = await app.inject({
    method: 'GET',
    url: '/admin/api/extensions',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(extensions.statusCode, 200);
  assert.deepEqual(extensions.json(), {
    items: [
      {
        id: 'fake',
        displayName: 'Fake Application',
        credentialFlow: { kind: 'pasteToken', label: 'Token', hint: 'Paste a token.' },
      },
    ],
  });

  const accountList = await app.inject({
    method: 'GET',
    url: '/admin/api/silo-accounts',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(accountList.statusCode, 200);
  assert.deepEqual(
    accountList.json(),
    JSON.parse(JSON.stringify({ items: [account] })) as unknown,
  );
});

test('native admin client modules are served under the admin root behind admin auth', async (t) => {
  const { admin } = adminStub();
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const authorization = { authorization: `Bearer ${TOKEN}` };
  const cookie = `${ADMIN_COOKIE_NAME}=${encodeURIComponent(TOKEN)}`;

  for (const path of [
    '/admin/client/own-sites.js',
    '/admin/client/mappings.js',
    '/admin/client/shared.js',
  ]) {
    const anonymous = await app.inject({ method: 'GET', url: path });
    assert.equal(anonymous.statusCode, 401, `${path} needs a credential`);
    assert.deepEqual(anonymous.json(), {
      statusCode: 401,
      error: 'Unauthorized',
      message: 'unauthorized',
    });

    const page = await app.inject({ method: 'GET', url: path, headers: authorization });
    assert.equal(page.statusCode, 200, `${path} is served to a bearer credential`);
    assert.equal(page.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(page.body.includes(TOKEN), false, 'client source never carries the management token');
  }

  const shared = await app.inject({
    method: 'GET',
    url: '/admin/client/shared.js',
    headers: { cookie },
  });
  assert.equal(shared.statusCode, 200, 'the module route accepts the admin cookie');
  assert.match(shared.body, /export async function fetchAdminJson/);
  assert.match(shared.body, /credentials: 'same-origin'/);
  assert.equal(/\.innerHTML\s*=/.test(shared.body), false, 'client rendering uses DOM text APIs');

  const ownSites = await app.inject({
    method: 'GET',
    url: '/admin/client/own-sites.js',
    headers: authorization,
  });
  assert.match(ownSites.body, /from '\.\/shared\.js'/);
  assert.match(ownSites.body, /\/api\/own-sites/);

  const mappings = await app.inject({
    method: 'GET',
    url: '/admin/client/mappings.js',
    headers: authorization,
  });
  assert.match(mappings.body, /from '\.\/shared\.js'/);
  assert.match(mappings.body, /\/api\/syndication-mappings/);
  assert.match(mappings.body, /\/api\/syndication-mappings\/imports/);
  assert.equal(/\.innerHTML\s*=/.test(mappings.body), false, 'client rendering uses DOM text APIs');

  const head = await app.inject({
    method: 'HEAD',
    url: '/admin/client/own-sites.js',
    headers: authorization,
  });
  assert.equal(head.statusCode, 200);
  assert.equal(head.body, '');

  for (const path of [
    '/admin/client/missing.js',
    '/admin/client/own-sites.css',
    '/admin/client/%2e%2e%2fown-sites.js',
    '/admin/client/sub%2f..%2fown-sites.js',
  ]) {
    const missing = await app.inject({ method: 'GET', url: path, headers: authorization });
    assert.equal(missing.statusCode, 404, `${path} is not a client module`);
  }
});

test('the management link sets Luigi cookie attributes and redirects token-free from the admin root', async (t) => {
  const { admin } = adminStub();
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());

  const entry = await app.inject({
    method: 'GET',
    url: `/admin?token=${encodeURIComponent(TOKEN)}&scope=all`,
    headers: { accept: 'text/html' },
  });
  assert.equal(entry.statusCode, 302);
  assert.equal(entry.headers.location, '/admin?scope=all');
  assert.equal(entry.body, '');
  const setCookie = String(entry.headers['set-cookie'] ?? '');
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.match(setCookie, /Path=\/admin(?:;|$)/i);
  const cookie = cookiePair(setCookie);
  assert.equal(cookie, `${ADMIN_COOKIE_NAME}=${encodeURIComponent(TOKEN)}`);

  const withCookie = await app.inject({
    method: 'GET',
    url: '/admin',
    headers: { cookie },
  });
  assert.equal(withCookie.statusCode, 200);

  const badQueryWithCookie = await app.inject({
    method: 'GET',
    url: '/admin?token=wrong',
    headers: { cookie },
  });
  assert.equal(badQueryWithCookie.statusCode, 200, 'a bad query token does not defeat the cookie');
  assert.equal(badQueryWithCookie.headers.location, undefined);

  const badQueryWithBearer = await app.inject({
    method: 'GET',
    url: '/admin?token=wrong',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(badQueryWithBearer.statusCode, 200, 'a bad query token does not defeat a bearer token');

  const badQueryAlone = await app.inject({ method: 'GET', url: '/admin?token=wrong' });
  assert.equal(badQueryAlone.statusCode, 401);

  const bearer = await app.inject({
    method: 'GET',
    url: '/admin/api/health',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(bearer.statusCode, 200);

  const wrongBearerWithCookie = await app.inject({
    method: 'GET',
    url: '/admin/own-sites',
    headers: { authorization: 'Bearer wrong', cookie },
  });
  assert.equal(wrongBearerWithCookie.statusCode, 200, 'a bad header does not defeat the cookie');

  const wrongCookie = await app.inject({
    method: 'GET',
    url: '/admin/own-sites',
    headers: { cookie: `${ADMIN_COOKIE_NAME}=wrong` },
  });
  assert.equal(wrongCookie.statusCode, 401);

  const headEntry = await app.inject({
    method: 'HEAD',
    url: `/admin?token=${encodeURIComponent(TOKEN)}`,
  });
  assert.equal(headEntry.statusCode, 302);
  assert.equal(headEntry.headers.location, '/admin');
  assert.equal(headEntry.body, '');

});

test('the mappings shell and syndication-mapping API run through protected Fastify routes', async (t) => {
  const { admin, importCalls } = adminStub();
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const authorization = { authorization: `Bearer ${TOKEN}` };

  for (const request of [
    { method: 'GET' as const, url: '/admin/mappings' },
    { method: 'HEAD' as const, url: '/admin/mappings' },
    { method: 'GET' as const, url: '/admin/api/syndication-mappings' },
    { method: 'POST' as const, url: '/admin/api/syndication-mappings/imports' },
  ]) {
    const unauthenticated = await app.inject(request);
    assert.equal(unauthenticated.statusCode, 401, `${request.method} ${request.url} needs a credential`);
    if (request.method !== 'HEAD') {
      assert.deepEqual(unauthenticated.json(), {
        statusCode: 401,
        error: 'Unauthorized',
        message: 'unauthorized',
      });
    }
  }
  const anonymousMalformed = await app.inject({
    method: 'POST',
    url: '/admin/api/syndication-mappings/imports',
    headers: { 'content-type': 'application/json' },
    payload: '{not json',
  });
  assert.equal(anonymousMalformed.statusCode, 401, 'authentication runs before JSON parsing');
  assert.equal(anonymousMalformed.json().code, undefined);
  assert.equal(importCalls.length, 0, 'anonymous input never reaches the surface import');

  for (const legacy of [
    { method: 'GET' as const, url: '/admin/api/mappings' },
    { method: 'POST' as const, url: '/admin/api/mappings/import' },
  ]) {
    const response = await app.inject({ ...legacy, headers: authorization });
    assert.equal(response.statusCode, 404, `${legacy.method} ${legacy.url} is removed`);
    assert.equal(response.headers['allow'], undefined);
  }
  assert.equal(importCalls.length, 0, 'removed RPC routes never reach the surface import');

  const page = await app.inject({ method: 'GET', url: '/admin/mappings', headers: authorization });
  assert.equal(page.statusCode, 200);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.match(page.body, /<h1>Syndication mappings<\/h1>/);
  assert.match(page.body, /data-mappings-root/);
  assert.match(page.body, /<script type="module" src="\/admin\/client\/mappings\.js"><\/script>/);
  assert.equal(page.body.includes('data-mapping-id'), false, 'the shell carries no mapping rows');
  assert.equal(page.body.includes(storedMapping.ownSiteUrl), false, 'the shell carries no mapping data');
  assert.equal(page.body.includes('Last discovery run'), false, 'the shell carries no discovery data');
  assert.match(page.body, /class="tab active"[^>]*aria-current="page"[^>]*href="\/admin\/mappings"|href="\/admin\/mappings"[^>]*aria-current="page"/);

  const pageHead = await app.inject({ method: 'HEAD', url: '/admin/mappings', headers: authorization });
  assert.equal(pageHead.statusCode, 200);
  assert.equal(pageHead.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(pageHead.body, '');

  const listed = await app.inject({
    method: 'GET',
    url: '/admin/api/syndication-mappings',
    headers: authorization,
  });
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.headers['content-type'], 'application/json; charset=utf-8');
  assert.deepEqual(listed.json(), JSON.parse(JSON.stringify({
    items: [{
      id: storedMapping.id,
      siloCopyUrl: storedMapping.siloCopyUrl,
      ownSiteUrl: storedMapping.ownSiteUrl,
      manual: storedMapping.manual,
      discovered: storedMapping.discovered,
      active: true,
      createdAt: storedMapping.createdAt,
      updatedAt: storedMapping.updatedAt,
    }],
    activeCount: 1,
    lastDiscoveryAt: discoveryRunAt.toISOString(),
  })) as unknown);

  const listedHead = await app.inject({
    method: 'HEAD',
    url: '/admin/api/syndication-mappings',
    headers: authorization,
  });
  assert.equal(listedHead.statusCode, 200);
  assert.equal(listedHead.body, '');

  const importBody = {
    mappings: [{ siloCopyUrl: 'https://fake.example/@bob/2', ownSiteUrl: 'https://own.example/post/2' }],
  };
  const imported = await app.inject({
    method: 'POST',
    url: '/admin/api/syndication-mappings/imports',
    headers: { ...authorization, 'content-type': 'application/json' },
    payload: JSON.stringify(importBody),
  });
  assert.equal(imported.statusCode, 200);
  assert.equal(imported.headers['content-type'], 'application/json; charset=utf-8');
  assert.deepEqual(imported.json(), {
    imported: 1,
    items: [
      {
        id: 'imported-1-0',
        siloCopyUrl: 'https://fake.example/@bob/2',
        ownSiteUrl: 'https://own.example/post/2',
        manual: true,
        discovered: false,
        active: true,
        createdAt: '2026-01-04T00:00:00.000Z',
        updatedAt: '2026-01-04T00:00:00.000Z',
      },
    ],
  });
  assert.deepEqual(importCalls, [importBody]);

  const bareBody = [
    { siloCopyUrl: 'https://fake.example/@bob/3', ownSiteUrl: 'https://own.example/post/3' },
  ];
  const bareImported = await app.inject({
    method: 'POST',
    url: '/admin/api/syndication-mappings/imports',
    headers: { ...authorization, 'content-type': 'application/json' },
    payload: JSON.stringify(bareBody),
  });
  assert.equal(bareImported.statusCode, 200, 'a bare array of mapping pairs is accepted');
  const bareImportedBody = bareImported.json() as {
    imported: number;
    items: Array<Record<string, unknown>>;
  };
  assert.equal(bareImportedBody.imported, 1);
  assert.equal(bareImportedBody.items[0]?.['siloCopyUrl'], 'https://fake.example/@bob/3');
  assert.equal(bareImportedBody.items[0]?.['active'], true);
  assert.deepEqual(importCalls.slice(-1), [bareBody]);

  const zeroImported = await app.inject({
    method: 'POST',
    url: '/admin/api/syndication-mappings/imports',
    headers: { ...authorization, 'content-type': 'application/json' },
    payload: '[]',
  });
  assert.equal(zeroImported.statusCode, 200);
  assert.deepEqual(zeroImported.json(), { imported: 0, items: [] });
  assert.deepEqual(importCalls.slice(-1), [[]]);

  const unsupportedMedia = await app.inject({
    method: 'POST',
    url: '/admin/api/syndication-mappings/imports',
    headers: { ...authorization, 'content-type': 'application/xml' },
    payload: '<mappings/>',
  });
  assert.equal(unsupportedMedia.statusCode, 415);
  const unsupportedBody = unsupportedMedia.json() as {
    statusCode: number;
    code: string;
    error: string;
    message: string;
  };
  assert.equal(unsupportedBody.statusCode, 415);
  assert.equal(unsupportedBody.code, 'FST_ERR_CTP_INVALID_MEDIA_TYPE');
  assert.equal(unsupportedBody.error, 'Unsupported Media Type');
  assert.equal(typeof unsupportedBody.message, 'string');
  assert.equal(importCalls.length, 3, 'an unsupported media type never reaches the surface import');

  const invalidJson = await app.inject({
    method: 'POST',
    url: '/admin/api/syndication-mappings/imports',
    headers: { ...authorization, 'content-type': 'application/json' },
    payload: '{not json',
  });
  assert.equal(invalidJson.statusCode, 400);
  const invalidJsonBody = invalidJson.json() as {
    statusCode: number;
    code: string;
    error: string;
    message: string;
  };
  assert.equal(invalidJsonBody.statusCode, 400);
  assert.equal(invalidJsonBody.code, 'FST_ERR_CTP_INVALID_JSON_BODY');
  assert.equal(invalidJsonBody.error, 'Bad Request');
  assert.equal(typeof invalidJsonBody.message, 'string');

  const emptyJson = await app.inject({
    method: 'POST',
    url: '/admin/api/syndication-mappings/imports',
    headers: { ...authorization, 'content-type': 'application/json' },
    payload: '',
  });
  assert.equal(emptyJson.statusCode, 400);
  const emptyJsonBody = emptyJson.json() as { code: string };
  assert.equal(emptyJsonBody.code, 'FST_ERR_CTP_EMPTY_JSON_BODY');
  assert.equal(importCalls.length, 3, 'parser failures never reach the surface import');

  const rejected = await app.inject({
    method: 'POST',
    url: '/admin/api/syndication-mappings/imports',
    headers: { ...authorization, 'content-type': 'application/json' },
    payload: JSON.stringify({ reject: true }),
  });
  assert.equal(rejected.statusCode, 400);
  assert.deepEqual(rejected.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: 'mapping 1: ownSiteUrl must be an absolute http(s) URL: "mailto:alice@own.example"',
  });
  assert.equal(importCalls.length, 4, 'the domain parser rejection came from the surface import');

});

test('the mapping import route enforces the 1 MiB request limit', async (t) => {
  const { admin, importCalls } = adminStub();
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const limit = 1_048_576;
  const json = '{"mappings":[]}';
  const atLimit = ' '.repeat(limit - Buffer.byteLength(json)) + json;
  assert.equal(Buffer.byteLength(atLimit), limit);

  const accepted = await app.inject({
    method: 'POST',
    url: '/admin/api/syndication-mappings/imports',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    payload: atLimit,
  });
  assert.equal(accepted.statusCode, 200, 'a body of exactly the limit is parsed');
  assert.deepEqual(accepted.json(), { imported: 0, items: [] });
  assert.equal(importCalls.length, 1);

  const overLimit = `${atLimit} `;
  assert.equal(Buffer.byteLength(overLimit), limit + 1);
  const rejected = await app.inject({
    method: 'POST',
    url: '/admin/api/syndication-mappings/imports',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    payload: overLimit,
  });
  assert.equal(rejected.statusCode, 413);
  const rejectedBody = rejected.json() as {
    statusCode: number;
    code: string;
    error: string;
    message: string;
  };
  assert.equal(rejectedBody.statusCode, 413);
  assert.equal(rejectedBody.code, 'FST_ERR_CTP_BODY_TOO_LARGE');
  assert.equal(rejectedBody.error, 'Payload Too Large');
  assert.equal(typeof rejectedBody.message, 'string');
  assert.equal(importCalls.length, 1, 'an oversized body never reaches the surface import');
});

test('a prefixed administration root keeps its paths on the Fastify routes and cookie scope', async (t) => {
  const { admin } = adminStub('/luigi/admin');
  const app = buildHttpApp({ pipeline: missingPages, admin, basePath: '/luigi/' });
  t.after(() => app.close());

  const entry = await app.inject({
    method: 'GET',
    url: `/luigi/admin?token=${encodeURIComponent(TOKEN)}`,
  });
  assert.equal(entry.statusCode, 302);
  assert.equal(entry.headers.location, '/luigi/admin');
  const setCookie = String(entry.headers['set-cookie'] ?? '');
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.match(setCookie, /Path=\/luigi\/admin(?:;|$)/i);
  const cookie = cookiePair(setCookie);

  const accountsPage = await app.inject({
    method: 'GET',
    url: '/luigi/admin',
    headers: { cookie },
  });
  assert.equal(accountsPage.statusCode, 200);
  assert.match(accountsPage.body, /href="\/luigi\/admin\/own-sites"/);
  assert.match(accountsPage.body, /href="\/luigi\/admin\/interactions"/);
  assert.equal(accountsPage.body.includes('href="/admin'), false);

  const ownSites = await app.inject({
    method: 'GET',
    url: '/luigi/admin/own-sites',
    headers: { cookie },
  });
  assert.equal(ownSites.statusCode, 200);
  assert.match(ownSites.body, /href="\/luigi\/admin\/own-sites"[^>]*aria-current="page"|aria-current="page"[^>]*href="\/luigi\/admin\/own-sites"/);
  assert.match(ownSites.body, /<script type="module" src="\/luigi\/admin\/client\/own-sites\.js"><\/script>/);
  assert.equal(ownSites.body.includes('own.example'), false, 'the shell carries no configured domains');

  const ownSitesApi = await app.inject({
    method: 'GET',
    url: '/luigi/admin/api/own-sites',
    headers: { cookie },
  });
  assert.equal(ownSitesApi.statusCode, 200);
  assert.deepEqual(ownSitesApi.json(), {
    items: [{ domain: 'own.example' }, { domain: 'second.example' }],
  });

  const prefixedModule = await app.inject({
    method: 'GET',
    url: '/luigi/admin/client/own-sites.js',
    headers: { cookie },
  });
  assert.equal(prefixedModule.statusCode, 200);
  assert.equal(prefixedModule.headers['content-type'], 'text/javascript; charset=utf-8');
  const unprefixedModule = await app.inject({
    method: 'GET',
    url: '/admin/client/own-sites.js',
    headers: { cookie },
  });
  assert.equal(unprefixedModule.statusCode, 404);
  const unprefixedOwnSitesApi = await app.inject({
    method: 'GET',
    url: '/admin/api/own-sites',
    headers: { cookie },
  });
  assert.equal(unprefixedOwnSitesApi.statusCode, 404);

  const health = await app.inject({
    method: 'GET',
    url: '/luigi/admin/api/health',
    headers: { cookie },
  });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { status: 'ok' });

  const mappingsPage = await app.inject({
    method: 'GET',
    url: '/luigi/admin/mappings',
    headers: { cookie },
  });
  assert.equal(mappingsPage.statusCode, 200);
  assert.match(mappingsPage.body, /data-mappings-root/);
  assert.match(mappingsPage.body, /<script type="module" src="\/luigi\/admin\/client\/mappings\.js"><\/script>/);
  assert.equal(mappingsPage.body.includes('data-mapping-id'), false);
  assert.match(mappingsPage.body, /href="\/luigi\/admin\/mappings"[^>]*aria-current="page"|aria-current="page"[^>]*href="\/luigi\/admin\/mappings"/);
  assert.equal(mappingsPage.body.includes('href="/admin'), false);

  const mappingList = await app.inject({
    method: 'GET',
    url: '/luigi/admin/api/syndication-mappings',
    headers: { cookie },
  });
  assert.equal(mappingList.statusCode, 200);
  const mappingListBody = mappingList.json() as {
    items: Array<Record<string, unknown>>;
    activeCount: number;
    lastDiscoveryAt: string;
  };
  assert.equal(mappingListBody.items.length, 1);
  assert.equal(mappingListBody.items[0]?.['active'], true);
  assert.equal(mappingListBody.activeCount, 1);
  assert.equal(mappingListBody.lastDiscoveryAt, discoveryRunAt.toISOString());

  const imported = await app.inject({
    method: 'POST',
    url: '/luigi/admin/api/syndication-mappings/imports',
    headers: { cookie, 'content-type': 'application/json' },
    payload: JSON.stringify({
      mappings: [{ siloCopyUrl: 'https://fake.example/@bob/3', ownSiteUrl: 'https://own.example/post/3' }],
    }),
  });
  assert.equal(imported.statusCode, 200);
  assert.equal((imported.json() as { imported: number }).imported, 1);

  const unprefixed = await app.inject({
    method: 'GET',
    url: '/admin/api/health',
    headers: { cookie },
  });
  assert.equal(unprefixed.statusCode, 404);
  const unprefixedOwnSites = await app.inject({
    method: 'GET',
    url: '/admin/own-sites',
    headers: { cookie },
  });
  assert.equal(unprefixedOwnSites.statusCode, 404);
  const unprefixedMappings = await app.inject({
    method: 'GET',
    url: '/admin/mappings',
    headers: { cookie },
  });
  assert.equal(unprefixedMappings.statusCode, 404);
  const unprefixedMappingList = await app.inject({
    method: 'GET',
    url: '/admin/api/syndication-mappings',
    headers: { cookie },
  });
  assert.equal(unprefixedMappingList.statusCode, 404);
  const removedPrefixedMappingList = await app.inject({
    method: 'GET',
    url: '/luigi/admin/api/mappings',
    headers: { cookie },
  });
  assert.equal(removedPrefixedMappingList.statusCode, 404);
});

test('the interactions list, detail and resend are protected Fastify routes with standard errors', async (t) => {
  const { admin, interactionScopes, interactionIds, resendIds } = adminStub(
    ADMIN_ROOT,
    {
      'skipped-target': {
        kind: 'not-resendable',
        message:
          'target skipped-target is skipped; only failed, errored, or sent targets can be resent',
      },
      'missing-target': { kind: 'not-found' },
    },
  );
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const auth = { authorization: `Bearer ${TOKEN}` };

  for (const path of [
    '/admin/interactions',
    `/admin/interactions/${interactionRecord.id}`,
    '/admin/targets/target-1/resend',
  ]) {
    const method = path.endsWith('/resend') ? 'POST' : 'GET';
    const response = await app.inject({ method, url: path });
    assert.equal(response.statusCode, 401, `${method} ${path} needs a credential`);
  }
  assert.deepEqual(interactionScopes, []);
  assert.deepEqual(interactionIds, []);
  assert.deepEqual(resendIds, []);

  const list = await app.inject({ method: 'GET', url: '/admin/interactions', headers: auth });
  assert.equal(list.statusCode, 200);
  assert.match(list.headers['content-type'] ?? '', /^text\/html; charset=utf-8$/);
  assert.match(list.body, /data-interaction-id="interaction-1"/);
  assert.match(list.body, /href="\/admin\/interactions\/interaction-1"/);
  assert.match(list.body, /data-silo-item-id="examined-1"/);
  assert.match(list.body, /aria-label="Interaction scope"/);
  assert.deepEqual(interactionScopes, ['default']);

  await app.inject({ method: 'GET', url: '/admin/interactions?scope=all', headers: auth });
  assert.equal(interactionScopes.at(-1), 'all');
  for (const query of [
    'scope=all&scope=all',
    'scope=all&scope=default',
    'scope=ALL',
    'scope=',
    'scope=default',
    'scope%5B%5D=all',
    'scope%5B0%5D=all',
  ]) {
    const response = await app.inject({
      method: 'GET',
      url: `/admin/interactions?${query}`,
      headers: auth,
    });
    assert.equal(response.statusCode, 200, query);
    assert.equal(interactionScopes.at(-1), 'default', `${query} falls back to the default scope`);
  }

  const detail = await app.inject({
    method: 'GET',
    url: `/admin/interactions/${interactionRecord.id}`,
    headers: auth,
  });
  assert.equal(detail.statusCode, 200);
  assert.match(detail.body, /data-target-id="target-1"/);
  assert.match(detail.body, /action="\/admin\/targets\/target-1\/resend"/);
  assert.deepEqual(interactionIds, [interactionRecord.id]);

  const missingInteraction = await app.inject({
    method: 'GET',
    url: '/admin/interactions/missing-interaction',
    headers: auth,
  });
  assert.equal(missingInteraction.statusCode, 404);
  assert.deepEqual(missingInteraction.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such interaction: missing-interaction',
  });

  const resent = await app.inject({
    method: 'POST',
    url: '/admin/targets/target-1/resend',
    headers: auth,
  });
  assert.equal(resent.statusCode, 303);
  assert.equal(resent.headers.location, `/admin/interactions/${interactionRecord.id}`);
  assert.equal(resent.body, '');

  const notResendable = await app.inject({
    method: 'POST',
    url: '/admin/targets/skipped-target/resend',
    headers: auth,
  });
  assert.equal(notResendable.statusCode, 409);
  assert.deepEqual(notResendable.json(), {
    statusCode: 409,
    error: 'Conflict',
    message:
      'target skipped-target is skipped; only failed, errored, or sent targets can be resent',
  });

  const missingTarget = await app.inject({
    method: 'POST',
    url: '/admin/targets/missing-target/resend',
    headers: auth,
  });
  assert.equal(missingTarget.statusCode, 404);
  assert.deepEqual(missingTarget.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such target: missing-target',
  });

  const unsupportedMethod = await app.inject({
    method: 'GET',
    url: '/admin/targets/target-1/resend',
    headers: auth,
  });
  assert.equal(unsupportedMethod.statusCode, 404);
  assert.deepEqual(unsupportedMethod.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'Route GET:/admin/targets/target-1/resend not found',
  });
  assert.deepEqual(resendIds, ['target-1', 'skipped-target', 'missing-target']);
});

test('prefixed interaction pages and resend actions keep the configured administration root', async (t) => {
  const { admin, interactionScopes } = adminStub('/luigi/admin');
  const app = buildHttpApp({ pipeline: missingPages, admin, basePath: '/luigi/' });
  t.after(() => app.close());
  const auth = { authorization: `Bearer ${TOKEN}` };

  const list = await app.inject({ method: 'GET', url: '/luigi/admin/interactions?scope=all', headers: auth });
  assert.equal(list.statusCode, 200);
  assert.match(list.body, /href="\/luigi\/admin\/interactions"/);
  assert.match(list.body, /href="\/luigi\/admin\/interactions\?scope=all"/);
  assert.equal(list.body.includes('href="/admin'), false);
  assert.equal(interactionScopes.at(-1), 'all');

  const detail = await app.inject({
    method: 'GET',
    url: `/luigi/admin/interactions/${interactionRecord.id}`,
    headers: auth,
  });
  assert.equal(detail.statusCode, 200);
  assert.match(detail.body, /action="\/luigi\/admin\/targets\/target-1\/resend"/);

  const resent = await app.inject({
    method: 'POST',
    url: '/luigi/admin/targets/target-1/resend',
    headers: auth,
  });
  assert.equal(resent.statusCode, 303);
  assert.equal(resent.headers.location, `/luigi/admin/interactions/${interactionRecord.id}`);

  const unprefixed = await app.inject({
    method: 'GET',
    url: '/admin/interactions',
    headers: auth,
  });
  assert.equal(unprefixed.statusCode, 404);
});

const AUTHOR_VIEW: AdminAuthorView = {
  id: 'author-1',
  extensionId: 'fake',
  authorNativeId: 'twin-a',
  authorIdentity: 'fake:twin-a',
  displayName: 'Twin A',
  handle: '@twin@fake.example',
  profileUrl: 'https://fake.example/@twin-a',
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
};

test('Luigi-originated 4xx failures keep their public message on author item reads and refreshes', async (t) => {
  const logger = new CollectingLogger();
  const { admin } = adminStub();
  const app = buildHttpApp({
    pipeline: missingPages,
    logger,
    admin: {
      ...admin,
      async getAuthorView(authorId: string) {
        if (authorId === 'missing') throw new AdminHttpError(404, 'no such author: missing');
        return AUTHOR_VIEW;
      },
      async refreshAuthor(authorId: string) {
        if (authorId === 'missing') throw new AdminHttpError(404, 'no such author: missing');
        throw new AdminHttpError(400, 'author cannot be refreshed');
      },
    },
  });
  t.after(() => app.close());
  const auth = { authorization: `Bearer ${TOKEN}` };

  const item = await app.inject({
    method: 'GET',
    url: '/admin/api/authors/author-1',
    headers: auth,
  });
  assert.equal(item.statusCode, 200);
  assert.deepEqual(item.json(), AUTHOR_VIEW);

  const missingItem = await app.inject({
    method: 'GET',
    url: '/admin/api/authors/missing',
    headers: auth,
  });
  assert.equal(missingItem.statusCode, 404);
  assert.deepEqual(missingItem.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such author: missing',
  });

  const missingRefresh = await app.inject({
    method: 'POST',
    url: '/admin/api/authors/missing/refreshes',
    headers: auth,
  });
  assert.equal(missingRefresh.statusCode, 404);
  assert.deepEqual(missingRefresh.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such author: missing',
  });

  const refusedRefresh = await app.inject({
    method: 'POST',
    url: '/admin/api/authors/author-1/refreshes',
    headers: auth,
  });
  assert.equal(refusedRefresh.statusCode, 400);
  assert.deepEqual(refusedRefresh.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: 'author cannot be refreshed',
  });

  assert.deepEqual(
    logger.entries.filter((entry) => entry.level === 'error'),
    [],
    'intentional 4xx failures are not logged as unexpected server errors',
  );
});

test('an unexpected author failure returns only the generic 500 envelope and logs the full error once per request', async (t) => {
  const logger = new CollectingLogger();
  const secret = 'silo credential leaked in an exception';
  const { admin } = adminStub();
  const failure = Object.assign(new Error(secret), {
    candidates: [{ id: 'leaked-candidate', detail: secret }],
  });
  const app = buildHttpApp({
    pipeline: missingPages,
    logger,
    admin: {
      ...admin,
      async listAuthorViews() {
        throw failure;
      },
      async getAuthorView() {
        throw failure;
      },
      async refreshAuthor() {
        throw failure;
      },
    },
  });
  t.after(() => app.close());

  const requests = [
    await app.inject({
      method: 'GET',
      url: '/admin/api/authors',
      headers: { authorization: `Bearer ${TOKEN}` },
    }),
    await app.inject({
      method: 'GET',
      url: '/admin/api/authors/author-1',
      headers: { authorization: `Bearer ${TOKEN}` },
    }),
    await app.inject({
      method: 'POST',
      url: '/admin/api/authors/author-1/refreshes',
      headers: { authorization: `Bearer ${TOKEN}` },
    }),
  ];
  for (const response of requests) {
    assert.equal(response.statusCode, 500);
    const body = response.json() as Record<string, unknown>;
    assert.deepEqual(body, {
      statusCode: 500,
      error: 'Internal Server Error',
      message: 'internal server error',
    });
    assert.equal(JSON.stringify(body).includes(secret), false);
    assert.equal(JSON.stringify(body).includes('leaked-candidate'), false);
  }

  const failures = logger.entries.filter((entry) => entry.message === 'http request failed');
  assert.equal(failures.length, 3, 'the full failure is logged once per failed request');
  for (const entry of failures) {
    assert.equal(entry.level, 'error');
    const logged = String(fields(entry)['error']);
    assert.ok(logged.includes(secret), 'the log holds the actual error detail');
    assert.ok(logged.includes('Error'), 'the log holds the error type');
  }
});

test('the task run resource enforces strict JSON force, removes the old form and RPC routes and surfaces task errors', async (t) => {
  const { admin } = adminStub();
  const calls: Array<{ id: string; options: unknown }> = [];
  let failure: { statusCode: number; message: string } | undefined;
  const descriptor: TaskDescriptor = {
    id: 'poll',
    label: 'Account poll',
    enabled: true,
    forceSupported: true,
    kind: 'due-driven',
    intervalMs: 30_000,
    loop: {
      status() {
        return {
          running: false,
          pendingWake: false,
          pendingForce: false,
          nextCheckAt: new Date('2026-01-01T00:00:30.000Z'),
          lastStartedAt: undefined,
          lastFinishedAt: undefined,
          lastOutcome: undefined,
          lastError: undefined,
        };
      },
      wake() {},
    },
  };
  admin.triggerTask = (id: string, options?: { force?: boolean }) => {
    calls.push({ id, options });
    if (failure !== undefined) {
      throw Object.assign(new Error(failure.message), { statusCode: failure.statusCode });
    }
    return descriptor;
  };
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const authorization = { authorization: `Bearer ${TOKEN}` };
  const post = (url: string, headers: Record<string, string> = {}, payload?: string) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...authorization, ...headers },
      ...(payload === undefined ? {} : { payload }),
    });

  // No body and no content type is an ordinary run.
  const noBody = await post('/admin/api/tasks/poll/runs');
  assert.equal(noBody.statusCode, 202);
  assert.deepEqual(Object.keys(noBody.json() as object), ['task']);
  const noBodyTask = (noBody.json() as { task: { id: string; running: boolean; nextCheckAt: string } }).task;
  assert.equal(noBodyTask.id, 'poll');
  assert.equal(noBodyTask.running, false);
  assert.equal(noBodyTask.nextCheckAt, '2026-01-01T00:00:30.000Z');
  assert.deepEqual(calls.at(-1), { id: 'poll', options: { force: false } });

  for (const [payload, force] of [
    ['{}', false],
    ['{"force":false,"extra":"ignored"}', false],
    ['{"force":true}', true],
  ] as const) {
    const before = calls.length;
    const response = await post(
      '/admin/api/tasks/poll/runs',
      { 'content-type': 'application/json' },
      payload,
    );
    assert.equal(response.statusCode, 202);
    assert.equal(response.json().task.id, 'poll');
    assert.equal(calls.length, before + 1);
    assert.deepEqual(calls.at(-1), { id: 'poll', options: { force } });
  }

  // Non-boolean JSON force is rejected by Ajv before the surface is called.
  const beforeRejected = calls.length;
  for (const payload of ['{"force":"true"}', '{"force":1}', '{"force":null}']) {
    const rejected = await post(
      '/admin/api/tasks/poll/runs',
      { 'content-type': 'application/json' },
      payload,
    );
    assert.equal(rejected.statusCode, 400);
    const body = rejected.json() as { code: string; validation?: unknown[]; message: string };
    assert.equal(body.code, 'FST_ERR_VALIDATION');
    assert.ok(Array.isArray(body.validation) && body.validation.length > 0);
    assert.match(body.message, /force/);
  }
  assert.equal(calls.length, beforeRejected, 'validation refuses the request before the trigger');

  // A surface task error keeps its public status and message in the standard envelope.
  failure = { statusCode: 400, message: 'scheduled task does not support force: poll' };
  const unsupported = await post(
    '/admin/api/tasks/poll/runs',
    { 'content-type': 'application/json' },
    '{"force":true}',
  );
  assert.equal(unsupported.statusCode, 400);
  assert.deepEqual(unsupported.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: 'scheduled task does not support force: poll',
  });
  failure = undefined;

  // The old HTML form route and old RPC shape are gone without redirects.
  const callsBeforeRemoved = calls.length;
  for (const [url, payload] of [
    ['/admin/tasks/poll/run', 'force=on'],
    ['/admin/tasks/poll/run', ''],
    ['/admin/api/tasks/poll/run', '{}'],
  ] as const) {
    const removed = await post(url, { 'content-type': 'application/x-www-form-urlencoded' }, payload);
    assert.equal(removed.statusCode, 404, `${url} is removed`);
    assert.equal(removed.headers.location, undefined);
  }
  const removedNoBody = await post('/admin/tasks/poll/run');
  assert.equal(removedNoBody.statusCode, 404);
  assert.equal(calls.length, callsBeforeRemoved, 'removed routes never reach the task surface');

  failure = { statusCode: 404, message: 'no such scheduled task: nope' };
  const unknown = await post('/admin/api/tasks/nope/runs');
  assert.equal(unknown.statusCode, 404);
  assert.deepEqual(unknown.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such scheduled task: nope',
  });
  failure = { statusCode: 409, message: 'scheduled task is disabled: poll' };
  const disabled = await post('/admin/api/tasks/poll/runs');
  assert.equal(disabled.statusCode, 409);
  assert.deepEqual(disabled.json(), {
    statusCode: 409,
    error: 'Conflict',
    message: 'scheduled task is disabled: poll',
  });
});

test('unmatched administration paths answer the standard 404 without credentials and protected routes authenticate before parsing', async (t) => {
  const { admin } = adminStub();
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());

  for (const url of ['/admin/declined', '/admin/api/anything', '/admin/api/unknown/deeper']) {
    for (const headers of [{}, { authorization: `Bearer ${TOKEN}` }]) {
      const miss = await app.inject({ method: 'GET', url, headers });
      assert.equal(miss.statusCode, 404, `${url} has no registered route`);
      assert.equal(miss.headers['allow'], undefined, `${url}: no Allow header`);
      assert.deepEqual(miss.json(), {
        statusCode: 404,
        error: 'Not Found',
        message: `Route GET:${url} not found`,
      });
    }
    const unsupported = await app.inject({ method: 'POST', url });
    assert.equal(unsupported.statusCode, 404, `POST ${url} is an unsupported method`);
    assert.equal(unsupported.headers['allow'], undefined);
  }

  // The framework still reports a malformed URL as its standard 400 envelope.
  const malformedUrl = await app.inject({ method: 'GET', url: '/admin/%E0%A4%A' });
  assert.equal(malformedUrl.statusCode, 400);
  const malformedBody = malformedUrl.json() as {
    statusCode: number;
    code: string;
    error: string;
    message: string;
  };
  assert.equal(malformedBody.statusCode, 400);
  assert.equal(malformedBody.code, 'FST_ERR_BAD_URL');
  assert.equal(malformedBody.error, 'Bad Request');
  assert.equal(typeof malformedBody.message, 'string');

  // Registered protected routes authenticate in onRequest, ahead of every
  // parser, validator or size limit. Malformed, empty, unsupported-media-type
  // and oversized bodies all get the ordinary 401 without credentials.
  const anonymousRequests: readonly { url: string; headers: Record<string, string>; payload: string }[] = [
    {
      url: '/admin/api/syndication-mappings/imports',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    },
    {
      url: '/admin/api/syndication-mappings/imports',
      headers: { 'content-type': 'application/json' },
      payload: '',
    },
    {
      url: '/admin/api/syndication-mappings/imports',
      headers: { 'content-type': 'application/xml' },
      payload: '<mappings/>',
    },
    {
      url: '/admin/api/syndication-mappings/imports',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ mappings: [], padding: 'x'.repeat(1_048_576) }),
    },
    {
      url: '/admin/blocklist',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: `scope=${'x'.repeat(1_048_576)}`,
    },
  ];
  for (const request of anonymousRequests) {
    const anonymous = await app.inject({ method: 'POST', ...request });
    assert.equal(anonymous.statusCode, 401, `${request.url} authenticates before parsing`);
    assert.equal(anonymous.headers['content-type'], 'application/json; charset=utf-8');
    assert.deepEqual(anonymous.json(), {
      statusCode: 401,
      error: 'Unauthorized',
      message: 'unauthorized',
    });
  }
});
