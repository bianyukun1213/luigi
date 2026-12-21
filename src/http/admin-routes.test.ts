import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { AdminAuthenticator, ADMIN_COOKIE_NAME } from './admin/auth.ts';
import type { AdminRouteSurface } from './admin/surface.ts';
import type { AdminAccountView } from './admin/views/accounts.ts';
import { buildHttpApp } from './app.ts';
import type { SourcePageRenderer } from './app.ts';
import type { TaskDescriptor } from '../scheduling/task-registry.ts';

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

interface AdminStub {
  readonly admin: AdminRouteSurface & {
    handle(request: IncomingMessage, response: ServerResponse): Promise<boolean>;
  };
  readonly legacyCalls: LegacyCall[];
}

function adminStub(adminRoot = ADMIN_ROOT): AdminStub {
  const legacyCalls: LegacyCall[] = [];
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
  return { admin, legacyCalls };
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
