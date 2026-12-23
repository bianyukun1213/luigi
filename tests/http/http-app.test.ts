import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CollectingLogger } from '../support/doubles/test-doubles.ts';
import { buildHttpApp } from '../../src/http/app.ts';
import type { SourcePageRenderer } from '../../src/http/http-server.ts';

/**
 * Focused Fastify configuration checks through `inject()`: the shared plugins,
 * the strict Ajv policy and the native body limit. Real listener behavior
 * lives in the HTTP tests.
 */

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

test('the shared Cookie plugin is registered in the root scope and URL-encoded form bodies have no parser', async (t) => {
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
  assert.equal(form.statusCode, 415, 'no management route accepts URL-encoded forms');
  const error = form.json() as { statusCode: number; code: string; error: string };
  assert.equal(error.statusCode, 415);
  assert.equal(error.code, 'FST_ERR_CTP_INVALID_MEDIA_TYPE');
  assert.equal(error.error, 'Unsupported Media Type');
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

test('the native 1,048,576-byte body limit applies to JSON bodies', async (t) => {
  const app = buildHttpApp({ pipeline: missingPages });
  t.after(() => app.close());
  app.post('/__test/body', async (request) => {
    const body = request.body as { a: string };
    return { length: body.a.length };
  });

  const limit = 1_048_576;
  const cases: readonly [string, (bytes: number) => string, number][] = [
    ['application/json', (bytes) => `{"a":"${'x'.repeat(bytes - 8)}"}`, 8],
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
