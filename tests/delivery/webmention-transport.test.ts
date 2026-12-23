import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';

import { isLoopbackAddress } from '../../src/core/address-guard.ts';
import { InMemoryEndpointCache } from '../../src/delivery/endpoint-cache.ts';
import { WebmentionTransport, type WebmentionTransportOptions } from '../../src/delivery/webmention-transport.ts';
import type { DeliveryOutcome } from '../../src/delivery/transport.ts';
import { CollectingLogger, FakeClock } from '../support/doubles/test-doubles.ts';
import {
  always,
  byPath,
  formParams,
  htmlWithLink,
  linkHeader,
  never,
  startServer,
  withDeadline,
  type LocalServer,
} from '../support/harness/local-server.ts';

const SOURCE = 'https://luigi.example/i/opaque-1';
async function serve(t: TestContext, responder: Parameters<typeof startServer>[1]): Promise<LocalServer> {
  return withDeadline(startServer(t, responder));
}

/**
 * The transport under test, pointed at the local server.
 *
 * `isLoopbackAddress` stands in for the production `isPublicAddress`, and the
 * resolver is fixed to the IPv4 answer the local server binds, so a request that
 * ignored the pin would fail to connect rather than quietly succeed.
 */
function transport(
  options: Partial<WebmentionTransportOptions> = {},
): { readonly transport: WebmentionTransport; readonly clock: FakeClock } {
  const clock = new FakeClock();
  return {
    clock,
    transport: new WebmentionTransport({
      clock,
      isAddressAllowed: isLoopbackAddress,
      lookup: async () => ['127.0.0.1'],
      ...options,
    }),
  };
}

async function deliver(
  instance: WebmentionTransport,
  target: string,
  source = SOURCE,
): Promise<DeliveryOutcome> {
  return withDeadline(
    instance.deliver({ source, target }, { signal: new AbortController().signal, logger: new CollectingLogger() }),
  );
}

test('an endpoint advertised only in a Link header is discovered', async (t) => {
  const server = await serve(t,
    always(200, htmlWithLink('/never-this-one'), { link: linkHeader('/from-the-header') }),
  );
  const { transport: instance } = transport();

  const outcome = await deliver(instance, `${server.origin}/post/1`);

  assert.equal(outcome.kind, 'sent');
  assert.equal(outcome.kind === 'sent' ? outcome.endpoint : undefined, `${server.origin}/from-the-header`);
});

test('a destination advertising both forms resolves to the Link header', async (t) => {
  const server = await serve(t,
    always(200, htmlWithLink('/from-the-element'), { link: linkHeader('/from-the-header') }),
  );
  const { transport: instance } = transport();

  const outcome = await deliver(instance, `${server.origin}/post/2`);

  assert.equal(outcome.kind === 'sent' ? outcome.endpoint : undefined, `${server.origin}/from-the-header`);
});

test('a Link header with another relation is ignored', async (t) => {
  const server = await serve(t,
    always(200, htmlWithLink('/from-the-element'), { link: linkHeader('/wrong', 'preconnect') }),
  );
  const { transport: instance } = transport();

  const outcome = await deliver(instance, `${server.origin}/post/3`);

  assert.equal(outcome.kind === 'sent' ? outcome.endpoint : undefined, `${server.origin}/from-the-element`);
});

test('two elements advertising the endpoint resolve to the first in document order', async (t) => {
  const body = [
    '<!DOCTYPE html><html><head>',
    '<link rel="webmention" href="/first">',
    '<link rel="webmention" href="/second">',
    '</head><body>',
    '<a rel="webmention" href="/third">mention</a>',
    '<a rel="webmention" href="/fourth">mention</a>',
    '</body></html>',
  ].join('');
  const server = await serve(t, always(200, body));
  const { transport: instance } = transport();

  const outcome = await deliver(instance, `${server.origin}/post/4`);

  assert.equal(outcome.kind === 'sent' ? outcome.endpoint : undefined, `${server.origin}/first`);
});

test('a relative endpoint resolves against the target, not the source', async (t) => {
  const server = await serve(t, always(200, '<link rel="webmention" href="../../webmention">'));
  const { transport: instance } = transport();

  const outcome = await deliver(instance, `${server.origin}/a/b/post/5`);

  assert.equal(outcome.kind === 'sent' ? outcome.endpoint : undefined, `${server.origin}/a/webmention`);
});

test('an endpoint carrying query parameters receives them intact', async (t) => {
  const endpoint = '/receiver?key=abc&mode=full';
  const server = await serve(t,
    byPath({
      '/post/6': always(200, htmlWithLink(endpoint)),
      [endpoint]: always(202),
    }),
  );
  const { transport: instance } = transport();

  const outcome = await deliver(instance, `${server.origin}/post/6`);

  const posted = server.seen('POST', endpoint);
  assert.equal(outcome.kind, 'sent');
  assert.equal(posted.length, 1, 'the endpoint was posted to with its query string intact');
});

test('the POST is form-encoded and carries exactly the source and target', async (t) => {
  const target = '/post/7?utm_source=x';
  const server = await serve(t,
    byPath({ [target]: always(200, htmlWithLink('/wm')), '/wm': always(200) }),
  );
  const { transport: instance } = transport();

  await deliver(instance, `${server.origin}${target}`);

  const [posted] = server.seen('POST', '/wm');
  assert.ok(posted !== undefined, 'the endpoint was posted to');
  assert.match(posted.headers['content-type'] ?? '', /^application\/x-www-form-urlencoded\b/);
  assert.deepEqual(formParams(posted.body), {
    source: SOURCE,
    target: `${server.origin}${target}`,
  });
  assert.ok(posted.body.includes(encodeURIComponent(SOURCE)), 'the source travels verbatim');
});

test('200, 201 and 202 are all success, and a 201 keeps its status URL', async (t) => {
  const ok = await statusCase(t, 200);
  const created = await statusCase(t, 201, { location: '/status/9' });
  const accepted = await statusCase(t, 202);

  assert.equal(ok.status, 200);
  assert.equal(created.status, 201);
  assert.equal(
    created.statusUrl,
    `${created.origin}/status/9`,
    'a 201 status URL is retained, and a relative one means what it says',
  );
  assert.equal(accepted.status, 202);
});

/** One target, one endpoint, one answer: each in its own domain, so its own cache. */
async function statusCase(
  t: TestContext,
  status: number,
  headers: Record<string, string> = {},
): Promise<{ readonly origin: string; readonly status?: number; readonly statusUrl?: string }> {
  const server = await serve(t,
    byPath({ '/post/8': always(200, htmlWithLink('/wm')), '/wm': always(status, '', headers) }),
  );
  const { transport: instance } = transport();

  const outcome = await deliver(instance, `${server.origin}/post/8`);
  return {
    origin: server.origin,
    status: outcome.kind === 'sent' ? outcome.statusCode : undefined,
    statusUrl: outcome.kind === 'sent' ? outcome.statusUrl : undefined,
  };
}

test('a target page that answers 404 is recorded as failed, and the mention is retried', async (t) => {
  let answerWith = 404;
  const server = await serve(t,
    byPath({
      '/post/11': (_request, response) => {
        if (answerWith === 404) {
          response.writeHead(404, { 'content-type': 'text/plain' });
          response.end('no such post');
          return;
        }
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(htmlWithLink('/wm'));
      },
      '/wm': always(200),
    }),
  );
  const { transport: instance } = transport();
  const target = `${server.origin}/post/11`;

  const missing = await deliver(instance, target);

  assert.equal(missing.kind, 'failed');
  assert.equal(missing.kind === 'failed' ? missing.reason : undefined, 'client-error');
  assert.equal(missing.kind === 'failed' ? missing.statusCode : undefined, 404);
  assert.equal(server.seen('POST').length, 0);

  // The receiver's post appears, and the next attempt delivers: a failed target
  // is one a retry can still recover, which is why it is recorded rather than
  // abandoned.
  answerWith = 200;
  const retried = await deliver(instance, target);

  assert.equal(retried.kind, 'sent');
  assert.equal(server.seen('POST', '/wm').length, 1);
});

test('an advertisement is read whatever the destination calls the document', async (t) => {
  const server = await serve(t,
    byPath({
      '/plain': (_request, response) => {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end(htmlWithLink('/wm'));
      },
      '/wm': always(200),
    }),
  );
  const { transport: instance } = transport();

  const plain = await deliver(instance, `${server.origin}/plain`);

  assert.equal(plain.kind, 'sent', 'a misconfigured content type does not hide the endpoint');
  assert.equal(plain.kind === 'sent' ? plain.endpoint : undefined, `${server.origin}/wm`);
});

test('a page that answers 200 without advertising an endpoint is skipped, not failed', async (t) => {
  const server = await serve(t, always(200, '<html><body>a site that accepts no mentions</body></html>'));
  const { transport: instance } = transport();

  const outcome = await deliver(instance, `${server.origin}/post/30`);

  assert.equal(outcome.kind, 'skipped');
  assert.equal(outcome.kind === 'skipped' ? outcome.reason : undefined, 'no-endpoint');
});

test('a destination whose endpoint refuses the mention is failed', async (t) => {
  const server = await serve(t,
    byPath({ '/post/11': always(200, htmlWithLink('/wm')), '/wm': always(404) }),
  );
  const { transport: instance } = transport();

  const outcome = await deliver(instance, `${server.origin}/post/11`);

  assert.equal(outcome.kind, 'failed');
  assert.equal(outcome.kind === 'failed' ? outcome.reason : undefined, 'client-error');
  assert.equal(outcome.kind === 'failed' ? outcome.statusCode : undefined, 404);
  assert.equal(outcome.kind === 'failed' ? outcome.endpoint : undefined, `${server.origin}/wm`);
});

test('a destination that times out is an error worth retrying', async (t) => {
  const server = await serve(t, never());
  const { transport: instance } = transport({ requestTimeoutMs: 250 });

  const outcome = await deliver(instance, `${server.origin}/slow`);

  assert.equal(outcome.kind, 'error');
  assert.equal(outcome.kind === 'error' ? outcome.reason : undefined, 'timeout');
});

test('a 5xx from the endpoint is an error, and a 429 carries the destination retry hint', async (t) => {
  const broke = await refusalCase(t, 500);
  const limited = await refusalCase(t, 429, { 'retry-after': '120' });

  assert.equal(broke.reason, 'server-error');
  assert.equal(limited.reason, 'rate-limited');
  assert.equal(limited.retryAfterMs, 120_000, 'the destination asked for two minutes');
});

/** One target, one endpoint, one refusal: each in its own domain, so its own cache. */
async function refusalCase(
  t: TestContext,
  status: number,
  headers: Record<string, string> = {},
): Promise<{ readonly reason?: string; readonly retryAfterMs?: number }> {
  const server = await serve(t,
    byPath({ '/post/12': always(200, htmlWithLink('/wm')), '/wm': always(status, '', headers) }),
  );
  const { transport: instance } = transport();

  const outcome = await deliver(instance, `${server.origin}/post/12`);
  return outcome.kind === 'error'
    ? { reason: outcome.reason, retryAfterMs: outcome.retryAfterMs }
    : { reason: outcome.kind === 'failed' ? outcome.reason : undefined };
}

test('a second delivery to the same domain reuses the cached endpoint, and the cache expires', async (t) => {
  const server = await serve(t,
    byPath({
      '/post/14': always(200, htmlWithLink('/wm'), { 'cache-control': 'max-age=600' }),
      '/post/15': always(200, htmlWithLink('/wm'), { 'cache-control': 'max-age=600' }),
      '/post/16': always(200, htmlWithLink('/wm'), { 'cache-control': 'max-age=600' }),
      '/wm': always(200),
    }),
  );
  const { transport: instance, clock } = transport({ endpointTtlMs: 3_600_000 });

  await deliver(instance, `${server.origin}/post/14`);
  await deliver(instance, `${server.origin}/post/15`);

  assert.equal(server.seen('GET').length, 1, 'the second target on the domain reused the endpoint');
  assert.equal(server.seen('POST').length, 2, 'both mentions were still delivered');

  // The destination's own ten minutes, which is shorter than the transport's hour.
  clock.advance(600_001);
  await deliver(instance, `${server.origin}/post/16`);

  assert.equal(server.seen('GET').length, 2, 'the cache expired and discovery ran again');
});

test('a home page does not share the domain’s entry', async (t) => {
  const server = await serve(t,
    byPath({
      '/': always(200, htmlWithLink('/wm/home')),
      '/post/29': always(200, htmlWithLink('/wm/post')),
      '/wm/home': always(200),
      '/wm/post': always(200),
    }),
  );
  const { transport: instance } = transport();

  const home = await deliver(instance, `${server.origin}/`);
  const post = await deliver(instance, `${server.origin}/post/29`);

  assert.equal(home.kind === 'sent' ? home.endpoint : undefined, `${server.origin}/wm/home`);
  assert.equal(post.kind === 'sent' ? post.endpoint : undefined, `${server.origin}/wm/post`);
  assert.equal(server.seen('GET').length, 2, 'a home page is its own key');
});

test('a destination that forbids caching is re-discovered every time', async (t) => {
  const server = await serve(t,
    byPath({
      '/post/17': always(200, htmlWithLink('/wm'), { 'cache-control': 'no-store' }),
      '/wm': always(200),
    }),
  );
  const { transport: instance } = transport();
  const target = `${server.origin}/post/17`;

  await deliver(instance, target);
  await deliver(instance, target);

  assert.equal(server.seen('GET').length, 2, 'the destination said not to reuse the answer');
});

test('a destination that says nothing gets the transport’s own time to live', async (t) => {
  const server = await serve(t,
    byPath({ '/post/19': always(200, htmlWithLink('/wm')), '/wm': always(200) }),
  );
  const { transport: instance, clock } = transport({ endpointTtlMs: 60_000 });
  const target = `${server.origin}/post/19`;

  await deliver(instance, target);
  await deliver(instance, target);
  assert.equal(server.seen('GET').length, 1, 'a silent destination is cached too');

  clock.advance(60_001);
  await deliver(instance, target);
  assert.equal(server.seen('GET').length, 2, 'and its entry expires on the transport’s clock');
});

test('an endpoint resolving to a refused address is never contacted', async (t) => {
  const server = await serve(t, always(200, htmlWithLink('http://10.0.0.1/webmention')));
  const { transport: instance } = transport();

  const outcome = await deliver(instance, `${server.origin}/post/21`);

  assert.equal(outcome.kind, 'failed');
  assert.equal(outcome.kind === 'failed' ? outcome.reason : undefined, 'ineligible-address');
  assert.equal(server.seen('POST').length, 0, 'nothing was sent');
});

test('a target on a refused address is never contacted', async (t) => {
  const server = await serve(t, always(200, htmlWithLink('/wm')));
  const { transport: instance } = transport({
    isAddressAllowed: (address) => address !== '127.0.0.1',
  });

  const outcome = await deliver(instance, `${server.origin}/post/22`);

  assert.equal(outcome.kind === 'failed' ? outcome.reason : undefined, 'ineligible-address');
  assert.equal(server.seen('GET').length, 0, 'discovery did not reach the destination');
});

test('the POST does not follow a redirect', async (t) => {
  const server = await serve(t,
    byPath({
      '/post/23': always(200, htmlWithLink('/wm')),
      '/wm': always(302, '', { location: '/moved' }),
      '/moved': always(200),
    }),
  );
  const { transport: instance } = transport();

  const outcome = await deliver(instance, `${server.origin}/post/23`);

  assert.equal(outcome.kind, 'failed');
  assert.equal(
    outcome.kind === 'failed' ? outcome.error : undefined,
    `the endpoint redirected to ${server.origin}/moved; a POST is not followed`,
  );
  assert.equal(server.seen('POST', '/moved').length, 0, 'the redirect was not followed');
});

test('a redirect to a refused address is refused rather than followed', async (t) => {
  const server = await serve(t,
    byPath({
      '/post/24': always(200, htmlWithLink('/wm')),
      '/wm': always(302, '', { location: 'http://10.0.0.1/moved' }),
    }),
  );
  const { transport: instance } = transport();

  const outcome = await deliver(instance, `${server.origin}/post/24`);

  assert.equal(outcome.kind, 'failed');
  assert.equal(
    outcome.kind === 'failed' ? outcome.reason : undefined,
    'client-error',
    'the POST is never followed, so the refusal is the redirect itself',
  );
  assert.equal(server.seen('GET', '/moved').length, 0, 'the redirect was not followed');
});

test('discovery follows a redirect, re-checking the address of each hop', async (t) => {
  const server = await serve(t,
    byPath({
      '/post/25': always(301, '', { location: '/moved' }),
      '/moved': always(200, htmlWithLink('/wm')),
      '/wm': always(200),
    }),
  );
  const { transport: instance } = transport();

  const outcome = await deliver(instance, `${server.origin}/post/25`);

  assert.equal(outcome.kind, 'sent');
  assert.equal(server.seen('GET', '/moved').length, 1);
});

test('a body larger than the ceiling is abandoned rather than buffered', async (t) => {
  const padding = 'x'.repeat(200_000);
  const server = await serve(t,
    byPath({ '/post/26': always(200, htmlWithLink('/wm', `<!-- ${padding} -->`)) }),
  );
  const { transport: instance } = transport({ discoverySizeLimitBytes: 4_096 });

  const outcome = await deliver(instance, `${server.origin}/post/26`);

  assert.equal(outcome.kind, 'failed');
  assert.equal(outcome.kind === 'failed' ? outcome.reason : undefined, 'oversized-response');
  assert.equal(server.seen('POST').length, 0);
});

test('an endpoint that answers with an oversized body is still a success', async (t) => {
  const server = await serve(t,
    byPath({
      '/post/27': always(200, htmlWithLink('/wm')),
      '/wm': always(200, 'y'.repeat(100_000)),
    }),
  );
  const { transport: instance } = transport({ responseSizeLimitBytes: 1_024 });

  const outcome = await deliver(instance, `${server.origin}/post/27`);

  assert.equal(outcome.kind, 'sent', 'the status line is the whole answer we need');
});

test('a host that does not resolve is a DNS failure, and nothing is sent anywhere else', async () => {
  // A resolver that fails, so the test does not depend on what this network does
  // with a name that should not exist.
  const instance = new WebmentionTransport({
    isAddressAllowed: isLoopbackAddress,
    lookup: async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    },
  });

  const outcome = await deliver(instance, 'http://no-such-host.invalid/post');

  assert.equal(outcome.kind, 'failed');
  assert.equal(outcome.kind === 'failed' ? outcome.reason : undefined, 'dns');
});

test('a non-HTTP scheme is skipped as malformed', async () => {
  const { transport: instance } = transport();

  const outcome = await deliver(instance, 'ftp://own.example/post');

  assert.equal(outcome.kind, 'skipped');
  assert.equal(outcome.kind === 'skipped' ? outcome.reason : undefined, 'malformed-url');
});

test('the transport records discovery in the endpoint cache it was handed', async (t) => {
  const server = await serve(t,
    byPath({ '/post/28': always(200, htmlWithLink('/wm')), '/wm': always(200) }),
  );
  const cache = new InMemoryEndpointCache();
  const { transport: instance } = transport({ cache });

  await deliver(instance, `${server.origin}/post/28`);

  assert.deepEqual(cache.keys(), [server.origin], 'the entry belongs to the receiver');
});
