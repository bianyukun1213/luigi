import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import { CollectingLogger, fields } from '../fixtures/test-doubles.ts';
import type { SourcePageRenderer } from './http-server.ts';
import { LuigiHttpServer } from './http-server.ts';

/**
 * The real listener lifecycle: binding, the reported address, repeated starts,
 * idempotent shutdown and cleanup after a failed bind.
 */

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

function server(overrides: {
  host?: string;
  port?: number;
  logger?: CollectingLogger;
} = {}): LuigiHttpServer {
  return new LuigiHttpServer({
    pipeline: missingPages,
    host: overrides.host ?? '127.0.0.1',
    port: overrides.port ?? 0,
    ...(overrides.logger === undefined ? {} : { logger: overrides.logger }),
  });
}

test('start binds an ephemeral port, reports the assigned address, and a repeated start returns the same address', async (t) => {
  const http = server();
  t.after(() => http.close());

  const bound = await http.start();
  assert.equal(bound.host, '127.0.0.1');
  assert.ok(bound.port > 0);
  assert.equal((await fetch(`http://127.0.0.1:${bound.port}/i/unknown`)).status, 404);

  assert.deepEqual(await http.start(), bound, 'a running listener keeps its bound address');
  assert.equal((await fetch(`http://127.0.0.1:${bound.port}/i/unknown`)).status, 404);
});

test('a second start while the first is still binding is refused with the existing error', async (t) => {
  const http = server();
  t.after(() => http.close());

  const starting = http.start();
  await assert.rejects(http.start(), /already starting/);
  const bound = await starting;
  assert.ok(bound.port > 0);
  assert.deepEqual(await http.start(), bound);
});

test('close is idempotent, refuses new connections, and a later start serves again', async (t) => {
  const http = server();
  t.after(() => http.close());

  const first = await http.start();
  const firstUrl = `http://127.0.0.1:${first.port}/i/unknown`;
  assert.equal((await fetch(firstUrl)).status, 404);

  await http.close();
  await http.close();
  await assert.rejects(fetch(firstUrl), 'the closed listener accepts no connections');

  const second = await http.start();
  assert.ok(second.port > 0);
  assert.equal((await fetch(`http://127.0.0.1:${second.port}/i/unknown`)).status, 404);
});

test('close drops an existing open connection', async (t) => {
  const http = server();
  t.after(() => http.close());

  const bound = await http.start();
  const socket = connect({ host: '127.0.0.1', port: bound.port });
  socket.on('error', () => {});
  t.after(() => socket.destroy());
  await once(socket, 'connect');

  // An unfinished request holds the connection open; waiting for it to finish
  // would keep close from returning promptly.
  socket.write('GET /i/anything HTTP/1.1\r\nHost: 127.0.0.1\r\n');
  await delay(50);

  const closed = once(socket, 'close');
  const begun = Date.now();
  await http.close();
  await Promise.race([
    closed,
    delay(2_000).then(() => {
      throw new Error('close did not drop the open connection');
    }),
  ]);
  assert.ok(Date.now() - begun < 2_000);
});

test('a failed bind cleans up its half-started listener, logs the listener error, and a later start succeeds', async (t) => {
  const blocker = createServer();
  blocker.on('error', () => {});
  await new Promise<void>((resolve) => {
    blocker.listen(0, '127.0.0.1', () => resolve());
  });
  const occupied = (blocker.address() as AddressInfo).port;
  t.after(() => blocker.close());

  const logger = new CollectingLogger();
  const http = server({ port: occupied, logger });
  t.after(() => http.close());

  await assert.rejects(
    http.start(),
    (error: NodeJS.ErrnoException) => error.code === 'EADDRINUSE',
  );

  const listenerErrors = logger.entries.filter(
    (entry) => entry.level === 'error' && entry.message === 'http listener error',
  );
  assert.equal(listenerErrors.length, 1, 'the failed bind is logged once through the existing logger');
  assert.match(String(fields(listenerErrors[0]!)['error']), /EADDRINUSE/);
  await http.close();

  await new Promise<void>((resolve) => blocker.close(() => resolve()));
  const bound = await http.start();
  assert.equal(bound.port, occupied, 'the adapter can bind again after releasing the failed attempt');
  assert.equal((await fetch(`http://127.0.0.1:${bound.port}/i/unknown`)).status, 404);
});
