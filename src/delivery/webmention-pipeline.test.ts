import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { isLoopbackAddress } from '../core/address-guard.ts';
import { defaultDeliveryBackoff } from './delivery.ts';
import { WebmentionTransport } from './webmention-transport.ts';
import type { TargetRecord } from '../repository/interface.ts';
import { item, link, walkthrough, type Walkthrough } from '../fixtures/harness.ts';
import {
  always,
  byPath,
  htmlWithLink,
  startServer,
  withDeadline,
  type LocalServer,
} from '../fixtures/local-server.ts';

/**
 * The transport behind the pipeline, against a real receiver.
 *
 * The unit tests prove discovery and notification message by message; these prove
 * the integration the operator actually has: a poll creates a target, the target
 * is delivered to a receiver on the network, and the state machine records what
 * happened.
 */

const servers: LocalServer[] = [];

after(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

async function receiver(responder: Parameters<typeof startServer>[0]): Promise<LocalServer> {
  const server = await withDeadline(startServer(responder));
  servers.push(server);
  return server;
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function transport(): WebmentionTransport {
  return new WebmentionTransport({
    isAddressAllowed: isLoopbackAddress,
    lookup: async () => ['127.0.0.1'],
    requestTimeoutMs: 2_000,
  });
}

/** One poll of one like, whose only link is a post on the receiver. */
async function pollAgainst(
  origin: string,
  instance: WebmentionTransport,
): Promise<{ readonly w: Walkthrough; readonly target: TargetRecord }> {
  const w = await walkthrough({
    items: [item({ id: 'like-1', classified: 'like-of', links: [link(`${origin}/post/1`)] })],
    transport: instance,
    ownSites: [new URL(origin).host],
  });

  const poll = await withDeadline(w.pipeline.recordPoll(w.account.id));
  const created = poll.targetsCreated[0];
  assert.ok(created !== undefined, 'the poll created a target');

  const stored = await w.repo.getTarget(created.id);
  assert.ok(stored !== undefined, 'the target is stored');
  return { w, target: stored };
}

test('a poll delivers a mention to a real receiver, and the target is sent', async () => {
  const server = await receiver(
    byPath({
      '/post/1': always(200, htmlWithLink('/webmention')),
      '/webmention': always(201, '', { location: 'https://own.example/status/1' }),
    }),
  );
  const { target } = await pollAgainst(server.origin, transport());

  assert.equal(target.state, 'sent');
  assert.equal(target.statusCode, 201);
  assert.equal(target.statusUrl, 'https://own.example/status/1');
  assert.equal(target.endpoint, `${server.origin}/webmention`);
  assert.equal(target.attempts, 1);

  const [posted] = server.seen('POST', '/webmention');
  assert.ok(posted !== undefined);
  assert.match(posted.body, /source=/);
});

test('a receiver with no endpoint leaves the target skipped', async () => {
  const server = await receiver(always(200, '<html><body>no endpoint here</body></html>'));
  const { target } = await pollAgainst(server.origin, transport());

  assert.equal(target.state, 'skipped');
  assert.equal(target.lastReason, 'no-endpoint');
  assert.equal(server.seen('POST').length, 0);
});

test('a receiver that breaks is retried on the back-off, and succeeds', async () => {
  let answerWith = 503;
  const server = await receiver(
    byPath({
      '/post/1': always(200, htmlWithLink('/webmention')),
      '/webmention': (_request, response) => {
        response.writeHead(answerWith, { 'content-type': 'text/plain' });
        response.end('broken');
      },
    }),
  );
  const { w, target } = await pollAgainst(server.origin, transport());

  assert.equal(target.state, 'error');
  assert.equal(target.lastReason, 'server-error');

  answerWith = 200;
  const early = await w.pipeline.deliverPending();
  assert.equal(early.attempted, 0, 'not due until the back-off has elapsed');

  w.clock.advance(defaultDeliveryBackoff.baseMs + 1);
  const due = await withDeadline(w.pipeline.deliverPending());
  assert.equal(due.sent, 1);

  const sent = await w.repo.getTarget(target.id);
  assert.equal(sent?.state, 'sent');
  assert.equal(sent?.attempts, 2);
  assert.equal(server.seen('POST').length, 2);
});

test('a receiver that rejects the mention is failed and left for a human', async () => {
  const server = await receiver(
    byPath({
      '/post/1': always(200, htmlWithLink('/webmention')),
      '/webmention': always(400),
    }),
  );
  const { w, target } = await pollAgainst(server.origin, transport());

  assert.equal(target.state, 'failed');
  assert.equal(target.lastReason, 'client-error');
  assert.equal((await w.pipeline.deliverPending()).attempted, 0, 'a failed target is not retried on its own');
});

test('a target on an address this service may not reach is refused, and nothing is sent', async () => {
  const server = await receiver(
    always(200, '<html><head><link rel="webmention" href="http://10.0.0.1/webmention"></head></html>'),
  );
  const { target } = await pollAgainst(server.origin, transport());

  assert.equal(target.state, 'failed');
  assert.equal(target.lastReason, 'ineligible-address');
  assert.equal(server.seen('POST').length, 0);
});

/**
 * A receiver whose advertised endpoint can change after the first delivery.
 * The cache-control header asks for the endpoint answer to be reused, which is
 * what makes a re-notification's fresh discovery observable.
 */
async function receiverWithChangeableEndpoint(initial: string): Promise<{
  readonly server: LocalServer;
  advertise(endpoint: string): void;
}> {
  let advertised = initial;
  const server = await receiver(
    byPath({
      '/post/1': (_request, response) => {
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'max-age=600',
        });
        response.end(htmlWithLink(advertised));
      },
      '/wm-old': always(200),
      '/wm-new': always(200),
    }),
  );
  return {
    server,
    advertise(endpoint: string): void {
      advertised = endpoint;
    },
  };
}

test('deleting the subject rediscovers the endpoint instead of reusing the cached one', async () => {
  const { server, advertise } = await receiverWithChangeableEndpoint('/wm-old');
  const w = await walkthrough({
    items: [item({ id: 'like-1', classified: 'like-of', links: [link(`${server.origin}/post/1`)] })],
    transport: transport(),
    ownSites: [new URL(server.origin).host],
  });
  const poll = await withDeadline(w.pipeline.recordPoll(w.account.id));
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const [target] = await w.repo.listTargets(page.id);
  assert.ok(target !== undefined);
  assert.equal(target.state, 'sent');
  assert.equal(target.endpoint, `${server.origin}/wm-old`);
  assert.equal(server.seen('GET', '/post/1').length, 1);
  assert.equal(server.seen('POST', '/wm-old').length, 1);

  advertise('/wm-new');
  w.extension.setItems([]); // the silo now reports the item deleted
  const triggering = await withDeadline(w.pipeline.renderSourcePage(page.opaqueId));
  assert.ok(triggering !== undefined);
  assert.equal(triggering.state, 'live', 'the triggering request serves the stored snapshot');
  await waitFor(
    async () => (await w.repo.getTarget(target.id))?.attempts === 2,
    'the deletion refresh to re-deliver the target',
  );
  const rendered = await withDeadline(w.pipeline.renderSourcePage(page.opaqueId));
  assert.ok(rendered !== undefined);
  assert.equal(rendered.state, 'tombstone');

  const after = await w.repo.getTarget(target.id);
  assert.equal(after?.state, 'sent');
  assert.equal(after?.attempts, 2);
  assert.equal(after?.endpoint, `${server.origin}/wm-new`);
  assert.equal(server.seen('GET', '/post/1').length, 2, 'the endpoint was discovered again');
  assert.equal(server.seen('POST', '/wm-old').length, 1, 'the cached endpoint was not reused');
  assert.equal(server.seen('POST', '/wm-new').length, 1);
});

test('editing the interaction rediscovers the endpoint for every previously notified target', async () => {
  const { server, advertise } = await receiverWithChangeableEndpoint('/wm-old');
  const w = await walkthrough({
    items: [
      item({
        id: 'like-1',
        classified: 'like-of',
        body: 'before',
        links: [link(`${server.origin}/post/1`)],
      }),
    ],
    transport: transport(),
    ownSites: [new URL(server.origin).host],
  });
  const poll = await withDeadline(w.pipeline.recordPoll(w.account.id));
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const [target] = await w.repo.listTargets(page.id);
  assert.ok(target !== undefined);
  assert.equal(target.endpoint, `${server.origin}/wm-old`);

  advertise('/wm-new');
  w.extension.setItems([
    item({
      id: 'like-1',
      classified: 'like-of',
      body: 'after',
      links: [link(`${server.origin}/post/1`)],
    }),
  ]);
  const second = await withDeadline(w.pipeline.recordPoll(w.account.id));
  assert.equal(second.updated, 1);

  const after = await w.repo.getTarget(target.id);
  assert.equal(after?.state, 'sent');
  assert.equal(after?.attempts, 2);
  assert.equal(after?.endpoint, `${server.origin}/wm-new`);
  assert.equal(server.seen('GET', '/post/1').length, 2, 'the endpoint was discovered again');
  assert.equal(server.seen('POST', '/wm-old').length, 1, 'the cached endpoint was not reused');
  assert.equal(server.seen('POST', '/wm-new').length, 1);
});

test('an ordinary retry after a server error keeps using the cached endpoint', async () => {
  let advertised = '/wm-old';
  let oldPosts = 0;
  const server = await receiver(
    byPath({
      '/post/1': (_request, response) => {
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'max-age=600',
        });
        response.end(htmlWithLink(advertised));
      },
      '/wm-old': (_request, response) => {
        oldPosts += 1;
        if (oldPosts === 1) {
          response.writeHead(503, { 'content-type': 'text/plain' });
          response.end('broken');
          return;
        }
        response.writeHead(200);
        response.end();
      },
      '/wm-new': always(200),
    }),
  );
  const w = await walkthrough({
    items: [item({ id: 'like-1', classified: 'like-of', links: [link(`${server.origin}/post/1`)] })],
    transport: transport(),
    ownSites: [new URL(server.origin).host],
  });
  const poll = await withDeadline(w.pipeline.recordPoll(w.account.id));
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const [target] = await w.repo.listTargets(page.id);
  assert.ok(target !== undefined);
  assert.equal(target.state, 'error');
  assert.equal(target.endpoint, `${server.origin}/wm-old`);
  assert.equal(server.seen('GET', '/post/1').length, 1);
  assert.equal(oldPosts, 1);

  advertised = '/wm-new';
  w.clock.advance(defaultDeliveryBackoff.baseMs + 1);
  const retried = await withDeadline(w.pipeline.deliverPending());
  assert.equal(retried.sent, 1);

  const after = await w.repo.getTarget(target.id);
  assert.equal(after?.state, 'sent');
  assert.equal(after?.attempts, 2);
  assert.equal(after?.endpoint, `${server.origin}/wm-old`, 'the cached endpoint was reused');
  assert.equal(server.seen('GET', '/post/1').length, 1, 'no fresh discovery happened');
  assert.equal(server.seen('POST', '/wm-old').length, 2);
  assert.equal(server.seen('POST', '/wm-new').length, 0);
});
