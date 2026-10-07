import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isLoopbackAddress, isPublicAddress } from '../core/address-guard.ts';
import { createGuardedFetch, RequestRefusedError } from './guarded-fetch.ts';
import { always, byPath, htmlWithLink, linkHeader, startServer, withDeadline } from '../fixtures/local-server.ts';

/**
 * The client's own rules, at the seam where they live: what address a request
 * goes to, which schemes and addresses are refused, and whether a redirect is
 * re-checked rather than trusted.
 */

const signal = (): AbortSignal => new AbortController().signal;
const SIZE = 1_048_576;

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
