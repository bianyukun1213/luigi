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
    ownDomains: [new URL(origin).host],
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
