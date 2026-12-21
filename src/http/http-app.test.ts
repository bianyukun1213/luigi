import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CollectingLogger } from '../fixtures/test-doubles.ts';
import { AdminAuthenticator } from './admin/auth.ts';
import type { AdminAppSurface } from './app.ts';
import { buildHttpApp } from './app.ts';
import type { SourcePageRenderer } from './http-server.ts';

/**
 * Focused Fastify configuration checks through `inject()`: the shared plugins,
 * the strict Ajv policy, the native body limit and the temporary raw
 * administration fallback. Real listener behavior lives in the HTTP tests.
 */

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

test('the shared Cookie and URL-encoded form plugins are registered in the root scope', async (t) => {
  const app = buildHttpApp({ pipeline: missingPages });
  t.after(() => app.close());
  app.get('/__test/cookies', async (request) => ({ cookies: request.cookies }));
  app.post('/__test/form', async (request) => ({ body: request.body }));

  const cookies = await app.inject({
    method: 'GET',
    url: '/__test/cookies',
    headers: { cookie: 'luigi_admin=token; other=value' },
  });
  assert.equal(cookies.statusCode, 200);
  assert.deepEqual(cookies.json(), { cookies: { luigi_admin: 'token', other: 'value' } });

  const form = await app.inject({
    method: 'POST',
    url: '/__test/form',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'scope=all&scope=default',
  });
  assert.equal(form.statusCode, 200);
  assert.deepEqual(form.json(), { body: { scope: ['all', 'default'] } });
});

test('Ajv coercion is disabled: JSON fields must have their declared types and validation failures use the standard envelope', async (t) => {
  const logger = new CollectingLogger();
  const app = buildHttpApp({ pipeline: missingPages, logger });
  t.after(() => app.close());
  app.post<{
    Body: { force: boolean; name: string; count: number };
  }>(
    '/__test/strict',
    {
      schema: {
        body: {
          type: 'object',
          required: ['force', 'name', 'count'],
          properties: {
            force: { type: 'boolean' },
            name: { type: 'string' },
            count: { type: 'number' },
          },
        },
      },
    },
    async (request) => ({
      force: request.body.force,
      name: request.body.name,
      count: request.body.count,
    }),
  );

  for (const invalid of [
    { force: 'true', name: 'a', count: 1 },
    { force: 1, name: 'a', count: 1 },
    { force: true, name: 5, count: 1 },
    { force: true, name: 'a', count: '1' },
  ]) {
    const rejected = await app.inject({
      method: 'POST',
      url: '/__test/strict',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(invalid),
    });
    assert.equal(rejected.statusCode, 400, `${JSON.stringify(invalid)} is rejected`);
    const body = rejected.json() as {
      statusCode: number;
      code: string;
      error: string;
      message: string;
      validation?: unknown[];
    };
    assert.equal(body.statusCode, 400);
    assert.equal(body.code, 'FST_ERR_VALIDATION');
    assert.equal(body.error, 'Bad Request');
    assert.equal(typeof body.message, 'string');
    assert.ok(Array.isArray(body.validation) && body.validation.length > 0);
  }
  assert.deepEqual(
    logger.entries.filter((entry) => entry.level === 'error'),
    [],
    'expected validation failures are not logged as unexpected server errors',
  );

  const accepted = await app.inject({
    method: 'POST',
    url: '/__test/strict',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ force: true, name: 'a', count: 1, extra: 'ignored' }),
  });
  assert.equal(accepted.statusCode, 200);
  assert.deepEqual(accepted.json(), { force: true, name: 'a', count: 1 });
});

test('the native 1,048,576-byte body limit applies to JSON and URL-encoded form bodies', async (t) => {
  const app = buildHttpApp({ pipeline: missingPages });
  t.after(() => app.close());
  app.post('/__test/body', async (request) => {
    const body = request.body as { a: string };
    return { length: body.a.length };
  });

  const limit = 1_048_576;
  const cases: readonly [string, (bytes: number) => string, number][] = [
    ['application/json', (bytes) => `{"a":"${'x'.repeat(bytes - 8)}"}`, 8],
    ['application/x-www-form-urlencoded', (bytes) => `a=${'x'.repeat(bytes - 2)}`, 2],
  ];
  for (const [contentType, payloadOf, overhead] of cases) {
    const atLimit = await app.inject({
      method: 'POST',
      url: '/__test/body',
      headers: { 'content-type': contentType },
      payload: payloadOf(limit),
    });
    assert.equal(atLimit.statusCode, 200, `${contentType} accepts a body of exactly the native limit`);
    assert.deepEqual(atLimit.json(), { length: limit - overhead });

    const overLimit = await app.inject({
      method: 'POST',
      url: '/__test/body',
      headers: { 'content-type': contentType },
      payload: payloadOf(limit + 1),
    });
    assert.equal(overLimit.statusCode, 413, `${contentType} refuses one byte over the native limit`);
    const body = overLimit.json() as { statusCode: number; code: string; error: string };
    assert.equal(body.statusCode, 413);
    assert.equal(body.code, 'FST_ERR_CTP_BODY_TOO_LARGE');
    assert.equal(body.error, 'Payload Too Large');
  }
});

test('one temporary raw fallback hands unmatched administration requests to the old handler before Fastify parses them', async (t) => {
  const logger = new CollectingLogger();
  const seen: { method: string; url: string; contentType: string | undefined; body: string }[] = [];
  const admin: AdminAppSurface = {
    adminRoot: '/admin',
    ownSites: [],
    auth: new AdminAuthenticator('unused-token', '/admin'),
    async listAccountViews() {
      return [];
    },
    async listAccountPageViews() {
      return [];
    },
    listExtensionViews() {
      return [];
    },
    async listAuthorViews() {
      return [];
    },
    async refreshAuthorByReference() {
      throw new Error('the legacy fallback test does not refresh authors');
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
    async listInteractionViews() {
      return [];
    },
    async getInteractionView() {
      return undefined;
    },
    async listExaminedViews() {
      return [];
    },
    async resendTarget() {
      return { kind: 'not-found' as const };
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
      throw Object.assign(new Error('no such scheduled task'), { statusCode: 404 });
    },
    async handle(request, response) {
      const url = request.url ?? '';
      if (!(url === '/admin' || url.startsWith('/admin/') || url.startsWith('/admin?'))) return false;
      if (url === '/admin/declined') return false;
      let body = '';
      for await (const chunk of request) {
        body += typeof chunk === 'string' ? chunk : (chunk as Buffer).toString('utf8');
      }
      seen.push({
        method: request.method ?? '',
        url,
        contentType: request.headers['content-type'],
        body,
      });
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      response.end(`${request.method} ${url} ${body}`);
      return true;
    },
  };
  const app = buildHttpApp({ pipeline: missingPages, logger, admin });
  t.after(() => app.close());

  const malformedJson = await app.inject({
    method: 'POST',
    url: '/admin/api/anything',
    headers: { 'content-type': 'application/json' },
    payload: '{not json',
  });
  assert.equal(malformedJson.statusCode, 200);
  assert.equal(malformedJson.body, 'POST /admin/api/anything {not json');
  assert.equal(seen.at(-1)?.contentType, 'application/json');

  const form = await app.inject({
    method: 'POST',
    url: '/admin/api/unmatched-form',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'scope=global&authorIdentity=%40bob',
  });
  assert.equal(form.statusCode, 200);
  assert.equal(form.body, 'POST /admin/api/unmatched-form scope=global&authorIdentity=%40bob');

  const malformedAdminPath = await app.inject({ method: 'GET', url: '/admin/%E0%A4%A' });
  assert.equal(malformedAdminPath.statusCode, 400, 'a malformed URL is a framework error for other paths');
  const malformedBody = malformedAdminPath.json() as {
    statusCode: number;
    code: string;
    error: string;
  };
  assert.equal(malformedBody.statusCode, 400);
  assert.equal(malformedBody.code, 'FST_ERR_BAD_URL');
  assert.equal(malformedBody.error, 'Bad Request');
  assert.equal(seen.length, 2);

  const declined = await app.inject({ method: 'GET', url: '/admin/declined' });
  assert.equal(declined.statusCode, 404);
  assert.deepEqual(Object.keys(declined.json() as object).sort(), ['error', 'message', 'statusCode']);
  assert.equal(seen.length, 2);

  const miss = await app.inject({ method: 'GET', url: '/not-admin/nope' });
  assert.equal(miss.statusCode, 404);
  assert.equal((miss.json() as { error: string }).error, 'Not Found');
  assert.equal(seen.length, 2, 'non-administration misses stay with Fastify');
  assert.equal(
    logger.entries.some((entry) => entry.level === 'error'),
    false,
    'a 404 is not an unexpected server error',
  );
});
