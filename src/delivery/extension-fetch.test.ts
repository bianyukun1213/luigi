import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isLoopbackAddress } from '../core/address-guard.ts';
import { always, byPath, startServer, type LocalServer } from '../fixtures/local-server.ts';
import { createSafeFetch } from './extension-fetch.ts';
import { createGuardedFetch } from './guarded-fetch.ts';

/**
 * The small standard-fetch adapter extensions receive. It delegates every
 * request to the guarded client, so these prove the adapter keeps headers,
 * bodies, and the GET/POST restriction intact.
 */

test('the extension fetch performs guarded GET and form POST requests', async () => {
  let server: LocalServer | undefined;
  try {
    server = await startServer(
      byPath({
        '/doc': (request, response) => {
          response.writeHead(200, { 'content-type': 'text/plain' });
          response.end(`authorization=${request.headers['authorization'] ?? ''}`);
        },
        '/form': always(201, 'accepted'),
      }),
    );

    const guarded = createGuardedFetch({
      isAddressAllowed: isLoopbackAddress,
      lookup: async () => ['127.0.0.1'],
    });
    const safeFetch = createSafeFetch(guarded, { timeoutMs: 2_000 });

    const get = await safeFetch(`${server.origin}/doc`, {
      headers: { authorization: 'Bearer test-token' },
    });
    assert.equal(get.status, 200);
    assert.equal(await get.text(), 'authorization=Bearer test-token');
    assert.match(server.seen('GET', '/doc')[0]?.headers['user-agent'] ?? '', /^luigi\//);

    const post = await safeFetch(`${server.origin}/form`, {
      method: 'POST',
      body: new URLSearchParams({ source: 'https://luigi.example/i/one', target: 'https://own.example/1' }),
    });
    assert.equal(post.status, 201);
    assert.equal(await post.text(), 'accepted');
    const sent = server.seen('POST', '/form')[0];
    assert.ok(sent !== undefined);
    assert.match(sent.headers['content-type'] ?? '', /application\/x-www-form-urlencoded/);
    assert.match(sent.body, /source=https%3A%2F%2Fluigi\.example%2Fi%2Fone/);

    await assert.rejects(
      safeFetch(`${server.origin}/doc`, { method: 'DELETE' }),
      /supports GET and form POST/,
    );
  } finally {
    await server?.close();
  }
});
