import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createTcpServer, type Socket } from 'node:net';

import { isLoopbackAddress, isPublicAddress } from '../core/address-guard.ts';
import { createGuardedFetch, ProxyError, RequestRefusedError } from './guarded-fetch.ts';
import { startConnectProxy } from '../fixtures/connect-proxy.ts';
import { startTlsServer, trustTestCertificate } from '../fixtures/local-tls.ts';
import {
  always,
  byPath,
  formParams,
  htmlWithLink,
  linkHeader,
  startServer,
  withDeadline,
} from '../fixtures/local-server.ts';

/**
 * The client's own rules, at the seam where they live: what address a request
 * goes to, which schemes and addresses are refused, and whether a redirect is
 * re-checked rather than trusted.
 */

const signal = (): AbortSignal => new AbortController().signal;
const SIZE = 1_048_576;
const restoreCertificates = trustTestCertificate();
after(() => restoreCertificates());

function localClient(): ReturnType<typeof createGuardedFetch> {
  return createGuardedFetch({
    isAddressAllowed: isLoopbackAddress,
    lookup: async () => ['127.0.0.1'],
    maxRedirects: 3,
  });
}

test('a request is made to the address that was checked, not to the hostname again', async () => {
  const server = await startServer(always(200, 'the reachable one'));
  const client = localClient();

  try {
    // The server is on the IPv4 loopback, and the name resolves to it because the
    // injected resolver says so. If the client re-resolved the name, this machine
    // answers `::1` first and the request would fail to connect.
    const response = await withDeadline(
      client.fetchDocument(`${server.origin.replace('localhost', 'rebind.test')}/post`, {
        signal: signal(),
        sizeLimitBytes: SIZE,
      }),
    );
    assert.equal(response.status, 200);
    assert.equal(response.body, 'the reachable one');
  } finally {
    await server.close();
  }
});

test('a hostname resolving to a refused address is refused before anything is sent', async () => {
  const server = await startServer(always(200, 'should not be read'));
  const client = createGuardedFetch({
    isAddressAllowed: isPublicAddress,
    lookup: async () => ['127.0.0.1'],
  });

  try {
    await assert.rejects(
      () =>
        withDeadline(
          client.fetchDocument(`${server.origin}/post`, { signal: signal(), sizeLimitBytes: SIZE }),
        ),
      (error: unknown) => error instanceof RequestRefusedError && error.reason === 'address',
    );
    assert.equal(server.requests.length, 0, 'the connection was never opened');
  } finally {
    await server.close();
  }
});

test('one refused answer among several refuses the request', async () => {
  const server = await startServer(always(200, 'public answer, private answer'));
  const client = createGuardedFetch({
    isAddressAllowed: isPublicAddress,
    lookup: async () => ['93.184.216.34', '127.0.0.1'],
  });

  try {
    await assert.rejects(
      () =>
        withDeadline(
          client.fetchDocument(`${server.origin}/post`, { signal: signal(), sizeLimitBytes: SIZE }),
        ),
      (error: unknown) => error instanceof RequestRefusedError && error.reason === 'address',
    );
    assert.equal(server.requests.length, 0);
  } finally {
    await server.close();
  }
});

test('a scheme that is not HTTP or HTTPS is refused', async () => {
  const client = localClient();

  await assert.rejects(
    () => client.fetchDocument('ftp://own.example/post', { signal: signal(), sizeLimitBytes: SIZE }),
    (error: unknown) => error instanceof RequestRefusedError && error.reason === 'scheme',
  );
  await assert.rejects(
    () => client.postForm('file:///etc/passwd', { source: 'a' }, { signal: signal(), sizeLimitBytes: SIZE }),
    (error: unknown) => error instanceof RequestRefusedError && error.reason === 'scheme',
  );
});

test('following a redirect re-checks the address of the hop it lands on', async () => {
  const server = await startServer(
    byPath({ '/start': always(302, '', { location: 'http://10.0.0.1/private' }) }),
  );
  const client = localClient();

  try {
    await assert.rejects(
      () =>
        withDeadline(client.fetchDocument(`${server.origin}/start`, { signal: signal(), sizeLimitBytes: SIZE })),
      (error: unknown) => error instanceof RequestRefusedError && error.reason === 'address',
    );
    assert.equal(server.seen('GET', '/private').length, 0);
  } finally {
    await server.close();
  }
});

test('a redirect loop is refused rather than followed forever', async () => {
  const server = await startServer(always(302, '', { location: '/loop' }));
  const client = localClient();

  try {
    await assert.rejects(
      () =>
        withDeadline(client.fetchDocument(`${server.origin}/loop`, { signal: signal(), sizeLimitBytes: SIZE })),
      (error: unknown) => error instanceof RequestRefusedError,
    );
  } finally {
    await server.close();
  }
});

test('a form POST carries the form and stops at the redirect', async () => {
  const server = await startServer(
    byPath({ '/endpoint': always(307, '', { location: '/elsewhere' }), '/elsewhere': always(200) }),
  );
  const client = localClient();

  try {
    const response = await withDeadline(
      client.postForm(
        `${server.origin}/endpoint`,
        { source: 'https://luigi.example/i/1', target: 'https://own.example/post/1' },
        { signal: signal(), sizeLimitBytes: SIZE },
      ),
    );

    assert.equal(response.status, 307);
    assert.equal(response.headers['location'], '/elsewhere');
    assert.equal(server.seen('POST', '/elsewhere').length, 0, 'the POST was not redirected');
    assert.equal(server.seen('POST', '/endpoint').length, 1);
  } finally {
    await server.close();
  }
});

test('a body over the ceiling is cut off and reported as incomplete', async () => {
  const server = await startServer(always(200, 'z'.repeat(50_000)));
  const client = localClient();

  try {
    const response = await withDeadline(
      client.fetchDocument(`${server.origin}/big`, { signal: signal(), sizeLimitBytes: 1_024 }),
    );

    assert.equal(response.status, 200, 'the status line was already read');
    assert.equal(response.complete, false);
    assert.ok(response.body.length <= 1_024 + 65_536, 'the body was not buffered in full');
  } finally {
    await server.close();
  }
});

test('a response within the ceiling is complete', async () => {
  const server = await startServer(always(200, htmlWithLink('/wm'), { link: linkHeader('/from-header') }));
  const client = localClient();

  try {
    const response = await withDeadline(
      client.fetchDocument(`${server.origin}/post`, { signal: signal(), sizeLimitBytes: SIZE }),
    );

    assert.equal(response.complete, true);
    assert.match(response.headers['link'] ?? '', /from-header/);
  } finally {
    await server.close();
  }
});

test('a proxied HTTPS request is tunnelled through the proxy, which resolves the target', async () => {
  const target = await startTlsServer(always(200, 'through the tunnel'));
  const targetPort = Number(new URL(target.origin).port);
  let lookups = 0;
  const proxy = await startConnectProxy({
    route: () => ({ host: '127.0.0.1', port: targetPort }),
  });
  const proxyPort = Number(new URL(proxy.url).port);
  const client = createGuardedFetch({
    proxy: { host: '127.0.0.1', port: proxyPort },
    lookup: async () => {
      lookups += 1;
      throw new Error('the target hostname must be resolved by the proxy');
    },
  });

  try {
    const response = await withDeadline(
      client.fetchDocument(`${target.origin}/tunneled?x=1`, {
        signal: signal(),
        sizeLimitBytes: SIZE,
      }),
    );

    assert.equal(response.status, 200);
    assert.equal(response.body, 'through the tunnel');
    assert.equal(response.url, `${target.origin}/tunneled?x=1`);
    assert.deepEqual(proxy.connects.map((entry) => entry.authority), [`example.test:${targetPort}`]);
    assert.equal(target.requests[0]?.headers.host, `example.test:${targetPort}`);
    assert.equal(target.requests[0]?.path, '/tunneled?x=1');
    assert.deepEqual(target.servernames, ['example.test']);
    assert.equal(lookups, 0, 'the target was never resolved locally');
  } finally {
    await proxy.close();
    await target.close();
  }
});

test('a proxied plain-HTTP form POST travels through the tunnel', async () => {
  const target = await startServer(always(200, 'accepted'));
  const targetPort = Number(new URL(target.origin).port);
  const proxy = await startConnectProxy({
    route: () => ({ host: '127.0.0.1', port: targetPort }),
  });
  const proxyPort = Number(new URL(proxy.url).port);
  const client = createGuardedFetch({
    proxy: { host: '127.0.0.1', port: proxyPort },
    lookup: async () => {
      throw new Error('the target hostname must be resolved by the proxy');
    },
  });

  try {
    const response = await withDeadline(
      client.postForm(
        `http://example.test:${targetPort}/inbox`,
        { source: 'https://silo.example/@a/1', target: 'https://own.example/post/1' },
        { signal: signal(), sizeLimitBytes: SIZE },
      ),
    );

    assert.equal(response.status, 200);
    assert.equal(response.body, 'accepted');
    assert.deepEqual(proxy.connects.map((entry) => entry.authority), [`example.test:${targetPort}`]);
    assert.equal(target.requests[0]?.method, 'POST');
    assert.equal(target.requests[0]?.headers.host, `example.test:${targetPort}`);
    assert.equal(target.requests[0]?.headers['content-type'], 'application/x-www-form-urlencoded');
    assert.deepEqual(formParams(target.requests[0]?.body ?? ''), {
      source: 'https://silo.example/@a/1',
      target: 'https://own.example/post/1',
    });
  } finally {
    await proxy.close();
    await target.close();
  }
});

test('a proxied HTTPS request to an IP literal verifies the certificate against that IP', async () => {
  const target = await startTlsServer(always(200, 'by address'));
  const targetPort = Number(new URL(target.origin).port);
  const proxy = await startConnectProxy({
    route: () => ({ host: '127.0.0.1', port: targetPort }),
  });
  const proxyPort = Number(new URL(proxy.url).port);
  const client = createGuardedFetch({ proxy: { host: '127.0.0.1', port: proxyPort } });

  try {
    const response = await withDeadline(
      client.fetchDocument(`https://127.0.0.1:${targetPort}/by-address`, {
        signal: signal(),
        sizeLimitBytes: SIZE,
      }),
    );

    assert.equal(response.status, 200);
    assert.equal(response.body, 'by address');
    assert.deepEqual(proxy.connects.map((entry) => entry.authority), [`127.0.0.1:${targetPort}`]);
    assert.deepEqual(target.servernames, [], 'an IP literal sends no SNI name');
  } finally {
    await proxy.close();
    await target.close();
  }
});

test('a proxied request leaves the default port out of Host for HTTPS and HTTP', async () => {
  const tlsTarget = await startTlsServer(always(200, 'tls default port'));
  const tlsPort = Number(new URL(tlsTarget.origin).port);
  const httpTarget = await startServer(always(200, 'http default port'));
  const httpPort = Number(new URL(httpTarget.origin).port);
  const proxy = await startConnectProxy({
    route: (authority) => {
      if (authority === 'example.test:443') return { host: '127.0.0.1', port: tlsPort };
      if (authority === 'example.test:80') return { host: '127.0.0.1', port: httpPort };
      return undefined;
    },
  });
  const proxyPort = Number(new URL(proxy.url).port);
  const client = createGuardedFetch({ proxy: { host: '127.0.0.1', port: proxyPort } });

  try {
    const secure = await withDeadline(
      client.fetchDocument('https://example.test/secure', {
        signal: signal(),
        sizeLimitBytes: SIZE,
      }),
    );
    const plain = await withDeadline(
      client.fetchDocument('http://example.test/plain', {
        signal: signal(),
        sizeLimitBytes: SIZE,
      }),
    );

    assert.equal(secure.status, 200);
    assert.equal(secure.body, 'tls default port');
    assert.equal(plain.status, 200);
    assert.equal(plain.body, 'http default port');
    assert.deepEqual(proxy.connects.map((entry) => entry.authority), [
      'example.test:443',
      'example.test:80',
    ]);
    assert.equal(tlsTarget.requests[0]?.headers.host, 'example.test');
    assert.equal(httpTarget.requests[0]?.headers.host, 'example.test');
  } finally {
    await proxy.close();
    await tlsTarget.close();
    await httpTarget.close();
  }
});

test('a proxied request follows a redirect through a fresh tunnel', async () => {
  const target = await startTlsServer(
    byPath({ '/start': always(302, '', { location: '/next' }), '/next': always(200, 'landed') }),
  );
  const targetPort = Number(new URL(target.origin).port);
  let lookups = 0;
  const proxy = await startConnectProxy({
    route: () => ({ host: '127.0.0.1', port: targetPort }),
  });
  const proxyPort = Number(new URL(proxy.url).port);
  const client = createGuardedFetch({
    proxy: { host: '127.0.0.1', port: proxyPort },
    lookup: async () => {
      lookups += 1;
      throw new Error('the target hostname must be resolved by the proxy');
    },
  });

  try {
    const response = await withDeadline(
      client.fetchDocument(`${target.origin}/start`, { signal: signal(), sizeLimitBytes: SIZE }),
    );

    assert.equal(response.status, 200);
    assert.equal(response.body, 'landed');
    assert.deepEqual(proxy.connects.map((entry) => entry.authority), [
      `example.test:${targetPort}`,
      `example.test:${targetPort}`,
    ]);
    assert.equal(lookups, 0);
  } finally {
    await proxy.close();
    await target.close();
  }
});

test('a proxied redirect to a non-HTTP scheme is refused before opening another tunnel', async () => {
  const target = await startTlsServer(always(302, '', { location: 'ftp://example.test/file' }));
  const targetPort = Number(new URL(target.origin).port);
  const proxy = await startConnectProxy({
    route: () => ({ host: '127.0.0.1', port: targetPort }),
  });
  const proxyPort = Number(new URL(proxy.url).port);
  const client = createGuardedFetch({ proxy: { host: '127.0.0.1', port: proxyPort } });

  try {
    await assert.rejects(
      () =>
        withDeadline(
          client.fetchDocument(`${target.origin}/start`, { signal: signal(), sizeLimitBytes: SIZE }),
        ),
      (error: unknown) => error instanceof RequestRefusedError && error.reason === 'scheme',
    );
    assert.equal(proxy.connects.length, 1);
  } finally {
    await proxy.close();
    await target.close();
  }
});

test('a refused CONNECT reports the proxy status and never reaches the target', async () => {
  const target = await startServer(always(200, 'should not be read'));
  const targetPort = Number(new URL(target.origin).port);
  const proxy = await startConnectProxy({ route: () => undefined, refusalStatus: 407 });
  const proxyPort = Number(new URL(proxy.url).port);
  const client = createGuardedFetch({ proxy: { host: '127.0.0.1', port: proxyPort } });

  try {
    await assert.rejects(
      () =>
        withDeadline(
          client.fetchDocument(`http://example.test:${targetPort}/private`, {
            signal: signal(),
            sizeLimitBytes: SIZE,
          }),
        ),
      (error: unknown) =>
        error instanceof ProxyError &&
        error.status === 407 &&
        /407/.test(error.message) &&
        error.message.includes(`example.test:${targetPort}`),
    );
    assert.equal(proxy.connects.length, 1);
    assert.equal(target.requests.length, 0);
  } finally {
    await proxy.close();
    await target.close();
  }
});

test('aborting while the proxy holds the CONNECT rejects and closes the socket', async () => {
  const proxy = await startConnectProxy({ route: () => undefined, hold: true });
  const proxyPort = Number(new URL(proxy.url).port);
  const client = createGuardedFetch({ proxy: { host: '127.0.0.1', port: proxyPort } });
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('stop waiting for the proxy')), 50);

  try {
    await assert.rejects(
      () =>
        withDeadline(
          client.fetchDocument('https://example.test/post', {
            signal: controller.signal,
            sizeLimitBytes: SIZE,
          }),
        ),
      /stop waiting for the proxy/,
    );
    assert.equal(proxy.connects.length, 1);
  } finally {
    await proxy.close();
  }
});

test('aborting during a tunnelled TLS handshake rejects and closes the socket', async () => {
  const sockets = new Set<Socket>();
  const silent = createTcpServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  const silentPort = (silent.address() as { port: number }).port;
  const proxy = await startConnectProxy({
    route: () => ({ host: '127.0.0.1', port: silentPort }),
  });
  const proxyPort = Number(new URL(proxy.url).port);
  const client = createGuardedFetch({ proxy: { host: '127.0.0.1', port: proxyPort } });
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('stop waiting for TLS')), 50);

  try {
    await assert.rejects(
      () =>
        withDeadline(
          client.fetchDocument('https://example.test/post', {
            signal: controller.signal,
            sizeLimitBytes: SIZE,
          }),
        ),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    );
    assert.equal(proxy.connects.length, 1);
  } finally {
    await proxy.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => silent.close(() => resolve()));
  }
});
