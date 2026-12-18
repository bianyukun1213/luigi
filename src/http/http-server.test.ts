import { test } from 'node:test';
import assert from 'node:assert/strict';

import { link, item, walkthrough } from '../fixtures/harness.ts';
import { LuigiHttpServer } from './http-server.ts';

/**
 * The public face of the listener: a source page one GET away with no token.
 * The full process test lives with the service.
 */

test('GET /i/<opaqueId> serves the microformats2 page without a token, and its URL uses publicUrl', async (t) => {
  const w = await walkthrough({
    items: [
      item({
        id: 'like-1',
        classified: 'like-of',
        links: [link('https://own.example/post/1')],
      }),
    ],
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);

  const server = new LuigiHttpServer({
    pipeline: w.pipeline,
    host: '127.0.0.1',
    port: 0,
  });
  t.after(() => server.close());
  const bound = await server.start();
  assert.equal(bound.host, '127.0.0.1');
  assert.ok(bound.port > 0);

  const response = await fetch(`http://127.0.0.1:${bound.port}/i/${page.opaqueId}`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
  const html = await response.text();
  assert.match(html, /class="u-like-of"/);
  assert.match(html, /href="https:\/\/own\.example\/post\/1"/);
  assert.ok(
    html.includes(`https://luigi.example/i/${page.opaqueId}`),
    'the canonical URL is built from publicUrl, not from the loopback listener',
  );

  const head = await fetch(`http://127.0.0.1:${bound.port}/i/${page.opaqueId}`, {
    method: 'HEAD',
  });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');

  const missing = await fetch(`http://127.0.0.1:${bound.port}/i/not-a-page`);
  assert.equal(missing.status, 404);
});

test('a tombstoned source page reports gone with 410', async (t) => {
  const w = await walkthrough({
    items: [item({ id: 'like-1', links: [link('https://own.example/post/1')] })],
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  await w.repo.updateSourcePage({ ...page, state: 'tombstone' });

  const server = new LuigiHttpServer({ pipeline: w.pipeline, host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  const bound = await server.start();

  const response = await fetch(`http://127.0.0.1:${bound.port}/i/${page.opaqueId}`);
  assert.equal(response.status, 410);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
});
