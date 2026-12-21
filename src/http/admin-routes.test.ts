import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { CollectingLogger, fields } from '../fixtures/test-doubles.ts';
import { MappingImportError } from '../core/syndication-mappings.ts';
import type { SyndicationMappingRecord } from '../repository/interface.ts';
import type { TaskDescriptor } from '../scheduling/task-registry.ts';
import type { AdminAuthorView } from './admin/authors.ts';
import { AdminAuthenticator, ADMIN_COOKIE_NAME } from './admin/auth.ts';
import {
  AdminHttpError,
  AmbiguousAuthorReferenceError,
} from './admin/errors.ts';
import type { AdminResendOutcome, AdminRouteSurface } from './admin/surface.ts';
import type { AdminAccountView } from './admin/views/accounts.ts';
import type { AdminExaminedView, AdminInteractionView } from './admin-views.ts';
import { buildHttpApp } from './app.ts';
import type { SourcePageRenderer } from './app.ts';

/**
 * Ticket 34: the protected Fastify administration plugin owns login, the
 * accounts and own-sites pages and the read-only JSON routes. The temporary
 * raw legacy bridge is a not-found fallback: it sees only requests no
 * registered Fastify route matched.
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

interface LegacyCall {
  readonly method: string;
  readonly url: string;
  readonly contentType: string | undefined;
  readonly body: string;
}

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
  readonly admin: AdminRouteSurface & {
    handle(request: IncomingMessage, response: ServerResponse): Promise<boolean>;
  };
  readonly legacyCalls: LegacyCall[];
  readonly interactionScopes: string[];
  readonly interactionIds: string[];
  readonly resendIds: string[];
  readonly importCalls: unknown[];
}

function adminStub(
  adminRoot = ADMIN_ROOT,
  resendOutcomes: Readonly<Record<string, AdminResendOutcome>> = {},
): AdminStub {
  const legacyCalls: LegacyCall[] = [];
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
    async refreshAuthorByReference() {
      throw new AdminHttpError(404, 'no author matches the stub reference');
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
      throw new Error('the legacy fallback test never reaches the blocklist add operation');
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
    async handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
      const url = request.url ?? '';
      if (
        !(
          url === adminRoot ||
          url.startsWith(`${adminRoot}/`) ||
          url.startsWith(`${adminRoot}?`)
        )
      ) {
        return false;
      }
      const pathname = url.split('?', 1)[0] ?? '';
      if (
        pathname === `${adminRoot}/interactions` ||
        pathname.startsWith(`${adminRoot}/interactions/`) ||
        new RegExp(`^${adminRoot}/targets/[^/]+/resend$`).test(pathname)
      ) {
        // The real surface declines interaction-family paths so Fastify's
        // standard 404 answers misses and unsupported methods.
        return false;
      }
      if (
        pathname === `${adminRoot}/tasks` ||
        pathname.startsWith(`${adminRoot}/tasks/`) ||
        pathname === `${adminRoot}/api/tasks` ||
        pathname.startsWith(`${adminRoot}/api/tasks/`)
      ) {
        // Ticket 39 migrated the last family. The real surface declines task
        // paths as well, so an unsupported method is a plain Fastify 404.
        return false;
      }
      if (url === `${adminRoot}/declined`) return false;
      let body = '';
      for await (const chunk of request) {
        body += typeof chunk === 'string' ? chunk : (chunk as Buffer).toString('utf8');
      }
      legacyCalls.push({
        method: request.method ?? '',
        url,
        contentType: request.headers['content-type'],
        body,
      });
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('legacy');
      return true;
    },
  };
  return { admin, legacyCalls, interactionScopes, interactionIds, resendIds, importCalls };
}

function cookiePair(setCookie: string | undefined): string {
  return (setCookie ?? '').split(';')[0] ?? '';
}

test('registered administration routes run through Fastify while unmatched legacy requests stay raw on the fallback', async (t) => {
  const { admin, legacyCalls } = adminStub();
  const app = buildHttpApp({ pipeline: missingPages, admin, logger: undefined });
  t.after(() => app.close());

  for (const path of [
    '/admin',
    '/admin/own-sites',
    '/admin/api/health',
    '/admin/api/extensions',
    '/admin/api/accounts',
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
  assert.equal(legacyCalls.length, 0, 'no registered route is offered to the legacy bridge');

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
  assert.match(ownSites.body, /own\.example/);

  const health = await app.inject({
    method: 'GET',
    url: '/admin/api/health',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(health.statusCode, 200);
  assert.match(health.headers['content-type'] ?? '', /^application\/json; charset=utf-8$/);
  assert.deepEqual(health.json(), { ok: true });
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
    extensions: [
      {
        id: 'fake',
        displayName: 'Fake Application',
        credentialFlow: { kind: 'pasteToken', label: 'Token', hint: 'Paste a token.' },
      },
    ],
  });

  const accountList = await app.inject({
    method: 'GET',
    url: '/admin/api/accounts',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(accountList.statusCode, 200);
  assert.deepEqual(
    accountList.json(),
    JSON.parse(JSON.stringify({ accounts: [account] })) as unknown,
  );
  assert.equal(legacyCalls.length, 0);

  // The test double still stands in for an installed raw fallback. No real
  // protected family uses it now; an arbitrary unmatched path exercises the
  // plumbing, and the registered task paths below stay on Fastify.
  const legacy = await app.inject({
    method: 'POST',
    url: '/admin/api/anything',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'scope=global&authorIdentity=%40bob',
  });
  assert.equal(legacy.statusCode, 200);
  assert.equal(legacy.body, 'legacy');
  assert.equal(legacyCalls.length, 1);
  assert.equal(legacyCalls[0]?.contentType, 'application/x-www-form-urlencoded');
  assert.equal(legacyCalls[0]?.body, 'scope=global&authorIdentity=%40bob');

  const malformedLegacyJson = await app.inject({
    method: 'POST',
    url: '/admin/api/anything-else',
    headers: { 'content-type': 'application/json' },
    payload: '{not json',
  });
  assert.equal(malformedLegacyJson.statusCode, 200);
  assert.equal(legacyCalls.length, 2);
  assert.equal(legacyCalls[1]?.body, '{not json');

  const declined = await app.inject({ method: 'GET', url: '/admin/declined' });
  assert.equal(declined.statusCode, 404);
  assert.deepEqual(declined.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'Route GET:/admin/declined not found',
  });
  const miss = await app.inject({ method: 'GET', url: '/not-admin/nope' });
  assert.equal(miss.statusCode, 404);
  assert.deepEqual(miss.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'Route GET:/not-admin/nope not found',
  });
  assert.equal(legacyCalls.length, 2, 'declined and non-administration misses are not consumed');
});

test('the management link sets Luigi cookie attributes and redirects token-free from the admin root', async (t) => {
  const { admin, legacyCalls } = adminStub();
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

  assert.equal(legacyCalls.length, 0);
});

test('the mappings page, mapping list and mapping import run through protected Fastify routes', async (t) => {
  const { admin, legacyCalls, importCalls } = adminStub();
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const authorization = { authorization: `Bearer ${TOKEN}` };

  for (const request of [
    { method: 'GET' as const, url: '/admin/mappings' },
    { method: 'HEAD' as const, url: '/admin/mappings' },
    { method: 'GET' as const, url: '/admin/api/mappings' },
    { method: 'POST' as const, url: '/admin/api/mappings/import' },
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
    url: '/admin/api/mappings/import',
    headers: { 'content-type': 'application/json' },
    payload: '{not json',
  });
  assert.equal(anonymousMalformed.statusCode, 401, 'authentication runs before JSON parsing');
  assert.equal(anonymousMalformed.json().code, undefined);
  assert.equal(importCalls.length, 0, 'anonymous input never reaches the surface import');

  const page = await app.inject({ method: 'GET', url: '/admin/mappings', headers: authorization });
  assert.equal(page.statusCode, 200);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.match(page.body, /<h1>Syndication mappings<\/h1>/);
  assert.match(page.body, /data-mapping-id="mapping-1"/);
  assert.match(page.body, /data-active="true"/);
  assert.match(page.body, /https:\/\/own\.example\/post\/1/);
  assert.match(page.body, /https:\/\/fake\.example\/@bob\/1/);
  assert.match(page.body, /Last discovery run:/);
  assert.ok(page.body.includes(discoveryRunAt.toISOString()));
  assert.match(page.body, /class="tab active"[^>]*aria-current="page"[^>]*href="\/admin\/mappings"|href="\/admin\/mappings"[^>]*aria-current="page"/);

  const pageHead = await app.inject({ method: 'HEAD', url: '/admin/mappings', headers: authorization });
  assert.equal(pageHead.statusCode, 200);
  assert.equal(pageHead.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(pageHead.body, '');

  const listed = await app.inject({ method: 'GET', url: '/admin/api/mappings', headers: authorization });
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.headers['content-type'], 'application/json; charset=utf-8');
  assert.deepEqual(listed.json(), JSON.parse(JSON.stringify({
    count: 1,
    activeCount: 1,
    lastDiscoveryAt: discoveryRunAt.toISOString(),
    mappings: [storedMapping],
  })) as unknown);

  const listedHead = await app.inject({ method: 'HEAD', url: '/admin/api/mappings', headers: authorization });
  assert.equal(listedHead.statusCode, 200);
  assert.equal(listedHead.body, '');

  const importBody = {
    mappings: [{ siloCopyUrl: 'https://fake.example/@bob/2', ownSiteUrl: 'https://own.example/post/2' }],
  };
  const imported = await app.inject({
    method: 'POST',
    url: '/admin/api/mappings/import',
    headers: { ...authorization, 'content-type': 'application/json' },
    payload: JSON.stringify(importBody),
  });
  assert.equal(imported.statusCode, 200);
  assert.equal(imported.headers['content-type'], 'application/json; charset=utf-8');
  assert.deepEqual(imported.json(), {
    imported: 1,
    mappings: [
      {
        id: 'imported-1-0',
        siloCopyUrl: 'https://fake.example/@bob/2',
        ownSiteUrl: 'https://own.example/post/2',
        manual: true,
        discovered: false,
        createdAt: '2026-01-04T00:00:00.000Z',
        updatedAt: '2026-01-04T00:00:00.000Z',
      },
    ],
  });
  assert.deepEqual(importCalls, [importBody]);

  const unsupportedMedia = await app.inject({
    method: 'POST',
    url: '/admin/api/mappings/import',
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
  assert.equal(importCalls.length, 1, 'an unsupported media type never reaches the surface import');

  const invalidJson = await app.inject({
    method: 'POST',
    url: '/admin/api/mappings/import',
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
    url: '/admin/api/mappings/import',
    headers: { ...authorization, 'content-type': 'application/json' },
    payload: '',
  });
  assert.equal(emptyJson.statusCode, 400);
  const emptyJsonBody = emptyJson.json() as { code: string };
  assert.equal(emptyJsonBody.code, 'FST_ERR_CTP_EMPTY_JSON_BODY');
  assert.equal(importCalls.length, 1, 'parser failures never reach the surface import');

  const rejected = await app.inject({
    method: 'POST',
    url: '/admin/api/mappings/import',
    headers: { ...authorization, 'content-type': 'application/json' },
    payload: JSON.stringify({ reject: true }),
  });
  assert.equal(rejected.statusCode, 400);
  assert.deepEqual(rejected.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: 'mapping 1: ownSiteUrl must be an absolute http(s) URL: "mailto:alice@own.example"',
  });
  assert.equal(importCalls.length, 2, 'the domain parser rejection came from the surface import');

  assert.equal(legacyCalls.length, 0, 'no mapping request is offered to the legacy bridge');
});

test('a prefixed administration root keeps its paths on the Fastify routes and cookie scope', async (t) => {
  const { admin, legacyCalls } = adminStub('/luigi/admin');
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

  const health = await app.inject({
    method: 'GET',
    url: '/luigi/admin/api/health',
    headers: { cookie },
  });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { ok: true });

  const mappingsPage = await app.inject({
    method: 'GET',
    url: '/luigi/admin/mappings',
    headers: { cookie },
  });
  assert.equal(mappingsPage.statusCode, 200);
  assert.match(mappingsPage.body, /data-mapping-id="mapping-1"/);
  assert.match(mappingsPage.body, /href="\/luigi\/admin\/mappings"[^>]*aria-current="page"|aria-current="page"[^>]*href="\/luigi\/admin\/mappings"/);
  assert.equal(mappingsPage.body.includes('href="/admin'), false);

  const mappingList = await app.inject({
    method: 'GET',
    url: '/luigi/admin/api/mappings',
    headers: { cookie },
  });
  assert.equal(mappingList.statusCode, 200);
  assert.equal((mappingList.json() as { count: number }).count, 1);
  assert.equal((mappingList.json() as { lastDiscoveryAt: string }).lastDiscoveryAt, discoveryRunAt.toISOString());

  const imported = await app.inject({
    method: 'POST',
    url: '/luigi/admin/api/mappings/import',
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
    url: '/admin/api/mappings',
    headers: { cookie },
  });
  assert.equal(unprefixedMappingList.statusCode, 404);
  assert.equal(legacyCalls.length, 0);
});

test('the interactions list, detail and resend are Fastify routes and never reach the legacy bridge', async (t) => {
  const { admin, legacyCalls, interactionScopes, interactionIds, resendIds } = adminStub(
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
  assert.equal(legacyCalls.length, 0);

  const list = await app.inject({ method: 'GET', url: '/admin/interactions', headers: auth });
  assert.equal(list.statusCode, 200);
  assert.match(list.headers['content-type'] ?? '', /^text\/html; charset=utf-8$/);
  assert.match(list.body, /data-interaction-id="interaction-1"/);
  assert.match(list.body, /href="\/admin\/interactions\/interaction-1"/);
  assert.match(list.body, /data-silo-item-id="examined-1"/);
  assert.match(list.body, /aria-label="Interaction scope"/);
  assert.deepEqual(interactionScopes, ['default']);
  assert.equal(legacyCalls.length, 0);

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
  assert.equal(legacyCalls.length, 0);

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
  assert.equal(legacyCalls.length, 0, 'the legacy bridge does not swallow interaction misses');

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
  assert.equal(legacyCalls.length, 0, 'every interaction and resend request stays in Fastify');
});

test('prefixed interaction pages and resend actions keep the configured administration root', async (t) => {
  const { admin, legacyCalls, interactionScopes } = adminStub('/luigi/admin');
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
  assert.equal(legacyCalls.length, 0);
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

test('Luigi-originated 4xx failures keep their public message and only the approved ambiguous error carries candidates', async (t) => {
  const logger = new CollectingLogger();
  const { admin } = adminStub();
  let failure: Error = Object.assign(
    new AdminHttpError(404, 'no author matches "nobody" in extension "fake"'),
    { candidates: [AUTHOR_VIEW], detail: 'not part of the approved envelope' },
  );
  const app = buildHttpApp({
    pipeline: missingPages,
    logger,
    admin: {
      ...admin,
      async refreshAuthorByReference() {
        throw failure;
      },
    },
  });
  t.after(() => app.close());
  const refresh = () =>
    app.inject({
      method: 'POST',
      url: '/admin/api/authors/refresh',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ extensionId: 'fake', author: 'nobody' }),
    });

  const notFound = await refresh();
  assert.equal(notFound.statusCode, 404);
  assert.deepEqual(notFound.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no author matches "nobody" in extension "fake"',
  });

  failure = new AmbiguousAuthorReferenceError(
    'author reference "@twin@fake.example" in extension "fake" is ambiguous',
    [AUTHOR_VIEW],
  );
  const ambiguous = await refresh();
  assert.equal(ambiguous.statusCode, 409);
  assert.deepEqual(ambiguous.json(), {
    statusCode: 409,
    error: 'Conflict',
    message: 'author reference "@twin@fake.example" in extension "fake" is ambiguous',
    candidates: [AUTHOR_VIEW],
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
      async refreshAuthorByReference() {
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
      method: 'POST',
      url: '/admin/api/authors/refresh',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ extensionId: 'fake', author: 'bob-native' }),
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
  assert.equal(failures.length, 2, 'the full failure is logged once per failed request');
  for (const entry of failures) {
    assert.equal(entry.level, 'error');
    const logged = String(fields(entry)['error']);
    assert.ok(logged.includes(secret), 'the log holds the actual error detail');
    assert.ok(logged.includes('Error'), 'the log holds the error type');
  }
});

test('the task routes enforce strict JSON force, first-value form force and surface task errors', async (t) => {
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
  const noBody = await post('/admin/api/tasks/poll/run');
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
      '/admin/api/tasks/poll/run',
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
      '/admin/api/tasks/poll/run',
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
    '/admin/api/tasks/poll/run',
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

  // Form checkbox spellings keep their meaning and the first submitted value wins.
  for (const [payload, force] of [
    ['force=on&force=false', true],
    ['force=false&force=on', false],
    ['force=TRUE', true],
    ['force=0', false],
    ['force=no', false],
    ['force=off', false],
    ['force=yes', true],
    ['', false],
    ['other=1', false],
  ] as const) {
    const before = calls.length;
    const response = await post(
      '/admin/tasks/poll/run',
      { 'content-type': 'application/x-www-form-urlencoded' },
      payload,
    );
    assert.equal(response.statusCode, 303, `force form body ${JSON.stringify(payload)}`);
    assert.equal(response.headers.location, '/admin/tasks');
    assert.equal(response.body, '');
    assert.equal(calls.length, before + 1);
    assert.deepEqual(calls.at(-1), { id: 'poll', options: { force } });
  }

  // A form with no body and no content type is ordinary as well.
  const formNoBody = await post('/admin/tasks/poll/run');
  assert.equal(formNoBody.statusCode, 303);
  assert.equal(formNoBody.headers.location, '/admin/tasks');
  assert.deepEqual(calls.at(-1), { id: 'poll', options: { force: false } });

  failure = { statusCode: 404, message: 'no such scheduled task: nope' };
  const unknown = await post('/admin/tasks/nope/run');
  assert.equal(unknown.statusCode, 404);
  assert.deepEqual(unknown.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such scheduled task: nope',
  });
  failure = { statusCode: 409, message: 'scheduled task is disabled: poll' };
  const disabled = await post('/admin/tasks/poll/run');
  assert.equal(disabled.statusCode, 409);
  assert.deepEqual(disabled.json(), {
    statusCode: 409,
    error: 'Conflict',
    message: 'scheduled task is disabled: poll',
  });
});
