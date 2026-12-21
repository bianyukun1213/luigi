import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { AdminAuthenticator, ADMIN_COOKIE_NAME } from './admin/auth.ts';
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
}

function adminStub(
  adminRoot = ADMIN_ROOT,
  resendOutcomes: Readonly<Record<string, AdminResendOutcome>> = {},
): AdminStub {
  const legacyCalls: LegacyCall[] = [];
  const interactionScopes: string[] = [];
  const interactionIds: string[] = [];
  const resendIds: string[] = [];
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
  return { admin, legacyCalls, interactionScopes, interactionIds, resendIds };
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

  const legacy = await app.inject({
    method: 'POST',
    url: '/admin/blocklist',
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
    url: '/admin/api/anything',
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
