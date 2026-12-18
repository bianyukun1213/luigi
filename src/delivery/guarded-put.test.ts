import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isLoopbackAddress, isPublicAddress } from '../core/address-guard.ts';
import { startConnectProxy } from '../fixtures/connect-proxy.ts';
import { always, never, startServer, withDeadline } from '../fixtures/local-server.ts';
import { RESPONSE_TRUNCATED_HEADER } from './guarded-fetch.ts';
import { createGuardedFetch, RequestRefusedError } from './guarded-fetch.ts';
import { createSafeFetch } from './extension-fetch.ts';

const SIZE = 1_048_576;
const signal = (): AbortSignal => new AbortController().signal;

function localClient(): ReturnType<typeof createGuardedFetch> {
  return createGuardedFetch({
    isAddressAllowed: isLoopbackAddress,
    lookup: async () => ['127.0.0.1'],
  });
}

test('putObject sends the exact binary body and every signed header, with the real content-length', async () => {
  const responseBytes = Buffer.from([0x00, 0xff, 0xfe, 0x41, 0x42]);
  const server = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream' });
    response.end(responseBytes);
  });
  const body = Uint8Array.from([0x00, 0xff, 0x10, 0x20, 0x30]);
  const headers = {
    authorization:
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20260101/auto/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=deadbeef',
    'x-amz-content-sha256': 'abc123',
    'x-amz-date': '20260101T000000Z',
    'x-amz-security-token': 'session-token-value',
    'content-type': 'image/png',
    'cache-control': 'public, max-age=31536000, immutable',
    'content-length': '999',
  };
  try {
    const response = await withDeadline(
      localClient().putObject(`${server.origin}/bucket/avatars/key.png?x-id=PutObject`, {
        headers,
        body,
        signal: signal(),
        sizeLimitBytes: SIZE,
      }),
    );

    assert.equal(response.status, 200);
    assert.equal(response.complete, true);
    assert.deepEqual(Buffer.from(response.bytes), responseBytes);
    assert.equal(response.url, `${server.origin}/bucket/avatars/key.png?x-id=PutObject`);

    const sent = server.seen('PUT', '/bucket/avatars/key.png?x-id=PutObject')[0];
    assert.ok(sent !== undefined, 'the fake server saw the PUT');
    assert.deepEqual(sent.bodyBytes, Buffer.from(body));
    assert.equal(sent.headers['authorization'], headers.authorization);
    assert.equal(sent.headers['x-amz-content-sha256'], 'abc123');
    assert.equal(sent.headers['x-amz-date'], '20260101T000000Z');
    assert.equal(sent.headers['x-amz-security-token'], 'session-token-value');
    assert.equal(sent.headers['content-type'], 'image/png');
    assert.equal(sent.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(sent.headers['content-length'], String(body.byteLength), 'a stale content-length was replaced');
    assert.equal(sent.headers['transfer-encoding'], undefined, 'the body is not chunked');
  } finally {
    await server.close();
  }
});

test('putObject returns a redirect as the answer and never follows it', async () => {
  const server = await startServer(always(307, '', { location: '/followed' }));
  try {
    const response = await localClient().putObject(`${server.origin}/bucket/key`, {
      headers: {},
      body: Uint8Array.from([1, 2, 3]),
      signal: signal(),
      sizeLimitBytes: SIZE,
    });
    assert.equal(response.status, 307);
    assert.equal(response.headers['location'], '/followed');
    assert.equal(server.seen('PUT', '/followed').length, 0);
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test('putObject obeys the direct address guard before any socket is opened', async () => {
  const server = await startServer(always(200));
  try {
    const client = createGuardedFetch({
      isAddressAllowed: isPublicAddress,
      lookup: async () => ['127.0.0.1'],
    });
    await assert.rejects(
      () =>
        client.putObject(`${server.origin}/key`, {
          headers: {},
          body: Uint8Array.from([1]),
          signal: signal(),
          sizeLimitBytes: SIZE,
        }),
      (error: unknown) => error instanceof RequestRefusedError && error.reason === 'address',
    );
    assert.equal(server.requests.length, 0);
  } finally {
    await server.close();
  }
});

test('a refused scheme is refused before the direct guard or proxy is used', async () => {
  const client = localClient();
  await assert.rejects(
    () =>
      client.putObject('ftp://example.test/key', {
        headers: {},
        body: Uint8Array.from([1]),
        signal: signal(),
        sizeLimitBytes: SIZE,
      }),
    (error: unknown) => error instanceof RequestRefusedError && error.reason === 'scheme',
  );
});

test('putObject travels through the configured CONNECT proxy, which resolves the target', async () => {
  const server = await startServer((_request, response) => {
    response.writeHead(200);
    response.end();
  });
  const targetPort = Number(new URL(server.origin).port);
  let lookups = 0;
  const proxy = await startConnectProxy({
    route: () => ({ host: '127.0.0.1', port: targetPort }),
  });
  const proxyPort = Number(new URL(proxy.url).port);
  const client = createGuardedFetch({
    proxy: { host: '127.0.0.1', port: proxyPort },
    lookup: async () => {
      lookups += 1;
      throw new Error('the proxy must resolve the target');
    },
  });
  const body = Uint8Array.from([0xff, 0xd8, 0xff, 0x00, 0x7f]);
  try {
    const response = await withDeadline(
      client.putObject(`http://s3.example.test:${targetPort}/bucket/avatars/key.jpg`, {
        headers: {
          authorization: 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20260101/auto/s3/aws4_request',
          'x-amz-content-sha256': 'hash',
        },
        body,
        signal: signal(),
        sizeLimitBytes: SIZE,
      }),
    );
    assert.equal(response.status, 200);
    assert.deepEqual(proxy.connects.map((entry) => entry.authority), [`s3.example.test:${targetPort}`]);
    assert.equal(lookups, 0);
    const sent = server.seen('PUT', '/bucket/avatars/key.jpg')[0];
    assert.ok(sent !== undefined);
    assert.equal(sent.headers['host'], `s3.example.test:${targetPort}`);
    assert.equal(sent.headers['authorization'], 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20260101/auto/s3/aws4_request');
    assert.deepEqual(sent.bodyBytes, Buffer.from(body));
  } finally {
    await proxy.close();
    await server.close();
  }
});

test('putObject enforces its response ceiling and reports the incomplete body', async () => {
  const server = await startServer(always(200, 'z'.repeat(50_000)));
  try {
    const response = await withDeadline(
      localClient().putObject(`${server.origin}/big`, {
        headers: {},
        body: Uint8Array.from([1]),
        signal: signal(),
        sizeLimitBytes: 1_024,
      }),
    );
    assert.equal(response.status, 200);
    assert.equal(response.complete, false);
    assert.ok(response.bytes.byteLength <= 1_024);
  } finally {
    await server.close();
  }
});

test('putObject honours its abort signal while the server never answers', async () => {
  const server = await startServer(never());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('stop waiting for storage')), 40);
  try {
    await assert.rejects(
      () =>
        localClient().putObject(`${server.origin}/slow`, {
          headers: {},
          body: Uint8Array.from([1]),
          signal: controller.signal,
          sizeLimitBytes: SIZE,
        }),
      /stop waiting for storage|abort/i,
    );
  } finally {
    clearTimeout(timer);
    await server.close();
  }
});

test('the safe fetch returns exact binary GET bytes and marks a truncated response', async () => {
  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
  const server = await startServer((request, response) => {
    if (request.path === '/image') {
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end(imageBytes);
      return;
    }
    if (request.path === '/big') {
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end('z'.repeat(50_000));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  try {
    const guarded = localClient();
    const safeFetch = createSafeFetch(guarded, { timeoutMs: 2_000 });
    const image = await safeFetch(`${server.origin}/image`);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get(RESPONSE_TRUNCATED_HEADER), null);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), imageBytes);

    const bounded = createSafeFetch(guarded, { timeoutMs: 2_000, sizeLimitBytes: 1_024 });
    const big = await bounded(`${server.origin}/big`);
    assert.equal(big.status, 200);
    assert.equal(big.headers.get(RESPONSE_TRUNCATED_HEADER), '1');

    // Existing text callers still decode the UTF-8 view.
    const textServer = await startServer(always(200, 'still text', { 'content-type': 'text/plain' }));
    try {
      const response = await localClient().fetchDocument(`${textServer.origin}/`, {
        signal: signal(),
        sizeLimitBytes: SIZE,
      });
      assert.equal(response.body, 'still text');
    } finally {
      await textServer.close();
    }
  } finally {
    await server.close();
  }
});
