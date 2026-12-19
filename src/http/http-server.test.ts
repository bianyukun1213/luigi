import { test } from 'node:test';
import assert from 'node:assert/strict';

import { fakeExtension } from '../fixtures/fake-extension.ts';
import { link, item, walkthrough } from '../fixtures/harness.ts';
import { ScriptedTransport } from '../fixtures/test-doubles.ts';
import { sourcePageEtag } from '../core/source-page.ts';
import { LuigiHttpServer } from './http-server.ts';

/**
 * The public face of the listener: a source page one GET away with no token.
 * The full process test lives with the service.
 */

/** The inline reading stylesheet a public source page response carries. */
function inlineStyleOf(html: string): string {
  const match = /<style>\n([\s\S]*?)\n<\/style>/.exec(html);
  assert.ok(match !== null, 'the response carries its inline stylesheet');
  return match[1] ?? '';
}

/** Every public state declares the responsive viewport and carries the shared style. */
function assertReadingShell(html: string): string {
  assert.ok(
    html.includes('<meta name="viewport" content="width=device-width, initial-scale=1">'),
    'the response declares a responsive viewport',
  );
  const style = inlineStyleOf(html);
  assert.ok(style.includes('@media (prefers-color-scheme: dark)'), 'dark mode follows the system');
  return style;
}

test('GET /i/<opaqueId> serves the microformats2 page without a token, and its URL uses publicUrl', async (t) => {
  const w = await walkthrough({
    items: [
      item({
        id: 'like-1',
        classified: 'like-of',
        links: [link('https://own.example/post/1')],
        // A live page with no stored silo permalink keeps the self canonical.
        siloUrl: '',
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
  assertReadingShell(html);
  assert.equal(response.headers.get('etag'), sourcePageEtag(html), 'the validator covers the styled bytes');
  assert.match(html, /class="u-like-of"/);
  assert.match(html, /href="https:\/\/own\.example\/post\/1"/);
  assert.ok(
    html.includes(`https://luigi.example/i/${page.opaqueId}`),
    'the canonical URL is built from publicUrl, not from the loopback listener',
  );
  assert.equal(html.includes('http-equiv="refresh"'), false, 'the fallback live page never refreshes');
  assert.ok(
    html.includes(
      `<a class="u-url" href="https://luigi.example/i/${page.opaqueId}">luigi.example</a>`,
    ),
  );
  assert.equal(html.includes('Happened on'), false);

  const head = await fetch(`http://127.0.0.1:${bound.port}/i/${page.opaqueId}`, {
    method: 'HEAD',
  });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');

  const missing = await fetch(`http://127.0.0.1:${bound.port}/i/not-a-page`);
  assert.equal(missing.status, 404);
});

test('source pages are also served under a configured public base path, while internal /i/ remains available', async (t) => {
  const w = await walkthrough({
    items: [
      item({
        id: 'like-1',
        classified: 'like-of',
        links: [link('https://own.example/post/1')],
        // A fallback live page names its own public, base-path-prefixed URL.
        siloUrl: '',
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
    basePath: '/luigi/',
  });
  t.after(() => server.close());
  const bound = await server.start();

  const prefixed = await fetch(`http://127.0.0.1:${bound.port}/luigi/i/${page.opaqueId}`);
  assert.equal(prefixed.status, 200);
  const html = await prefixed.text();
  assert.ok(html.includes(`https://luigi.example/i/${page.opaqueId}`));

  const internal = await fetch(`http://127.0.0.1:${bound.port}/i/${page.opaqueId}`);
  assert.equal(internal.status, 200);
  assert.equal(await internal.text(), html);

  assert.equal(
    (await fetch(`http://127.0.0.1:${bound.port}/luigi/i/not-a-page`)).status,
    404,
  );
  assert.equal(
    (await fetch(`http://127.0.0.1:${bound.port}/luigi/i/${page.opaqueId}/extra`)).status,
    404,
  );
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
  const html = await response.text();
  assertReadingShell(html);
  assert.equal(response.headers.get('etag'), sourcePageEtag(html));
  assert.equal(html.includes('http-equiv="refresh"'), false, 'a tombstone never refreshes');
  assert.ok(
    html.includes(`<link rel="canonical" href="https://luigi.example/i/${page.opaqueId}">`),
  );
  assert.ok(
    html.includes(
      `<a class="u-url" href="https://luigi.example/i/${page.opaqueId}">luigi.example</a>`,
    ),
  );
  assert.equal(html.includes('Happened on'), false, 'a tombstone shows no silo link');
  assert.equal(html.includes('https://fake.example/@bob/1'), false);
  assert.equal(html.includes('https://own.example/post/1'), false);
});

test('a source page returns identical bytes at the same URL and never redirects for any request headers', async (t) => {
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

  const server = new LuigiHttpServer({ pipeline: w.pipeline, host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  const bound = await server.start();
  const url = `http://127.0.0.1:${bound.port}/i/${page.opaqueId}`;

  const first = await fetch(url, { redirect: 'manual' });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('location'), null);
  assert.match(first.headers.get('content-type') ?? '', /^text\/html/);
  const html = await first.text();
  assert.equal(first.headers.get('etag'), sourcePageEtag(html));
  assert.ok(
    html.includes('<link rel="canonical" href="https://fake.example/@bob/1">'),
    'the canonical link names the stored silo permalink',
  );
  assert.ok(
    html.includes('<meta http-equiv="refresh" content="0;url=https://fake.example/@bob/1">'),
    'browser navigation is the zero-delay HTML refresh',
  );
  assert.ok(
    html.includes(
      '<p>Happened on <a class="u-url" href="https://fake.example/@bob/1" rel="nofollow">fake.example</a>.</p>',
    ),
  );
  assert.equal(html.includes(`<a class="u-url" href="https://luigi.example/i/${page.opaqueId}"`), false);

  const second = await fetch(url, { redirect: 'manual' });
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('location'), null);
  assert.equal(await second.text(), html);
  assert.equal(second.url, first.url, 'the URL never changes between fetches');

  const headerVariants: Record<string, string>[] = [
    { accept: 'text/html' },
    { accept: 'application/json' },
    { accept: 'text/plain' },
    { 'accept-language': 'fr-CA' },
    { 'user-agent': 'receiver/1.0' },
    { 'x-forwarded-proto': 'https' },
    { cookie: 'browser=visitor' },
    { authorization: 'Bearer not-a-management-token' },
    { 'if-none-match': '"a-validator-that-does-not-match"' },
  ];
  for (const headers of headerVariants) {
    const response = await fetch(url, { headers, redirect: 'manual' });
    assert.equal(response.status, 200, `expected 200 for ${JSON.stringify(headers)}`);
    assert.equal(response.headers.get('location'), null);
    assert.equal(await response.text(), html);
  }

  const head = await fetch(url, { method: 'HEAD', redirect: 'manual' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('location'), null);
  assert.equal(await head.text(), '');
});

test('a live page with a usable stored silo permalink serves its refresh and final-byte validator across GET and HEAD', async (t) => {
  const siloUrl = 'https://fake.example/@bob/1?x=1&y=2#frag';
  const extension = fakeExtension({
    items: [
      item({
        id: 'like-1',
        classified: 'like-of',
        body: 'stored body',
        siloUrl,
        links: [link('https://own.example/post/1')],
      }),
    ],
    capabilities: {
      canEnumerateReactions: true,
      canBackfillHistory: true,
      supportsSingleItemFetch: false,
    },
  });
  const transport = new ScriptedTransport();
  const w = await walkthrough({ extension, transport });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const requestsBefore = transport.requests.length;
  const targetsBefore = await w.repo.listTargets(page.id);
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(interaction !== undefined);
  const sourceUrl = `https://luigi.example/i/${page.opaqueId}`;
  const escapedSilo = siloUrl.replace(/&/g, '&amp;');

  const server = new LuigiHttpServer({ pipeline: w.pipeline, host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  const bound = await server.start();
  const url = `http://127.0.0.1:${bound.port}/i/${page.opaqueId}`;

  const response = await fetch(url, { redirect: 'manual' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
  assert.equal(response.headers.get('location'), null);
  const html = await response.text();
  assertReadingShell(html);
  const etag = response.headers.get('etag') ?? '';
  assert.equal(etag, sourcePageEtag(html), 'the validator covers the exact served bytes');
  assert.ok(html.includes(`<link rel="canonical" href="${escapedSilo}">`));
  assert.ok(html.includes(`<meta http-equiv="refresh" content="0;url=${escapedSilo}">`));
  assert.ok(
    html.includes(
      `<p>Happened on <a class="u-url" href="${escapedSilo}" rel="nofollow">fake.example</a>.</p>`,
    ),
  );
  assert.equal(html.includes(`<a class="u-url" href="${sourceUrl}"`), false);
  assert.ok(
    html.includes('<a class="u-like-of" href="https://own.example/post/1">own.example</a>'),
    'the exact target link stays in the verification document',
  );
  assert.ok(html.includes('<div class="e-content">stored body</div>'));
  assert.ok(html.includes('<meta name="robots" content="noindex">'));
  assert.equal(transport.requests.length, requestsBefore, 'rendering makes no delivery attempt');
  assert.deepEqual(await w.repo.listTargets(page.id), targetsBefore);

  for (const accept of ['text/html', 'application/json', '*/*']) {
    const variant = await fetch(url, { headers: { accept }, redirect: 'manual' });
    assert.equal(variant.status, 200);
    assert.equal(variant.headers.get('location'), null);
    assert.equal(await variant.text(), html);
  }

  const head = await fetch(url, { method: 'HEAD', redirect: 'manual' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), response.headers.get('content-type'));
  assert.equal(head.headers.get('location'), null);
  assert.equal(head.headers.get('etag'), etag);
  assert.equal(await head.text(), '');

  const notModified = await fetch(url, { headers: { 'if-none-match': etag } });
  assert.equal(notModified.status, 304);
  assert.equal(await notModified.text(), '');

  const movedSilo = 'https://fake.example/@bob/2?x=9#moved';
  await w.repo.updateInteraction({ ...interaction, siloUrl: movedSilo });
  const moved = await fetch(url, { headers: { 'if-none-match': etag }, redirect: 'manual' });
  assert.equal(moved.status, 200, 'the old validator no longer matches the rendered page');
  assert.equal(moved.headers.get('location'), null);
  const movedHtml = await moved.text();
  const movedEtag = moved.headers.get('etag') ?? '';
  assert.equal(movedEtag, sourcePageEtag(movedHtml));
  assert.notEqual(movedEtag, etag);
  assert.ok(
    movedHtml.includes(
      '<meta http-equiv="refresh" content="0;url=https://fake.example/@bob/2?x=9#moved">',
    ),
  );
  assert.ok(
    movedHtml.includes(
      '<link rel="canonical" href="https://fake.example/@bob/2?x=9#moved">',
    ),
  );

  const movedConditional = await fetch(url, { headers: { 'if-none-match': movedEtag } });
  assert.equal(movedConditional.status, 304);
  assert.equal(await movedConditional.text(), '');

  await w.repo.updateInteraction({ ...interaction, siloUrl: 'javascript:alert(1)' });
  const fallback = await fetch(url, { redirect: 'manual' });
  assert.equal(fallback.status, 200);
  assert.equal(fallback.headers.get('location'), null);
  const fallbackHtml = await fallback.text();
  const fallbackEtag = fallback.headers.get('etag') ?? '';
  assert.equal(fallbackEtag, sourcePageEtag(fallbackHtml));
  assert.notEqual(fallbackEtag, movedEtag);
  assert.equal(fallbackHtml.includes('http-equiv="refresh"'), false);
  assert.equal(fallbackHtml.includes('javascript:'), false);
  assert.ok(fallbackHtml.includes(`<link rel="canonical" href="${sourceUrl}">`));
  assert.ok(
    fallbackHtml.includes(`<a class="u-url" href="${sourceUrl}">luigi.example</a>`),
  );
  assert.equal(fallbackHtml.includes('Happened on'), false);
  assert.equal(transport.requests.length, requestsBefore);
  assert.deepEqual(await w.repo.listTargets(page.id), targetsBefore);
});

test('a conditional request with a matching validator returns 304, and an edit or deletion changes the validator', async (t) => {
  const w = await walkthrough({
    items: [
      item({
        id: 'reply-1',
        classified: 'in-reply-to',
        body: 'original body',
        links: [link('https://own.example/post/1'), link('https://own.example/post/2')],
      }),
    ],
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);

  const server = new LuigiHttpServer({ pipeline: w.pipeline, host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  const bound = await server.start();
  const url = `http://127.0.0.1:${bound.port}/i/${page.opaqueId}`;

  const first = await fetch(url);
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag') ?? '';
  assert.ok(etag.length > 0, 'the page offers a validator');
  const originalHtml = await first.text();

  const matching = await fetch(url, { headers: { 'if-none-match': etag } });
  assert.equal(matching.status, 304);
  assert.equal(await matching.text(), '', 'not-modified carries no body');
  assert.equal(matching.headers.get('etag'), etag);

  const weak = await fetch(url, { headers: { 'if-none-match': `W/${etag}` } });
  assert.equal(weak.status, 304, 'If-None-Match uses weak comparison');

  const mismatched = await fetch(url, { headers: { 'if-none-match': '"not-the-validator"' } });
  assert.equal(mismatched.status, 200);
  assert.equal(await mismatched.text(), originalHtml);

  const headMatching = await fetch(url, {
    method: 'HEAD',
    headers: { 'if-none-match': etag },
  });
  assert.equal(headMatching.status, 304);
  assert.equal(await headMatching.text(), '');

  w.extension.setItems([
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      body: 'edited body',
      links: [link('https://own.example/post/1')],
    }),
  ]);
  await w.pipeline.recordPoll(w.account.id);

  const afterEdit = await fetch(url, { headers: { 'if-none-match': etag } });
  assert.equal(afterEdit.status, 200, 'the old validator no longer matches');
  const editedEtag = afterEdit.headers.get('etag') ?? '';
  assert.ok(editedEtag.length > 0);
  assert.notEqual(editedEtag, etag);
  const editedHtml = await afterEdit.text();
  assert.ok(editedHtml.includes('edited body'));
  assert.equal(editedHtml.includes('post/2'), false);

  w.extension.setItems([]);
  const gone = await fetch(url, { redirect: 'manual' });
  assert.equal(gone.status, 410);
  assert.equal(gone.headers.get('location'), null);
  assert.equal(gone.url, first.url, 'the tombstone stays at the permanent URL');
  const goneHtml = await gone.text();
  const goneEtag = gone.headers.get('etag') ?? '';
  assert.ok(goneEtag.length > 0);
  assert.notEqual(goneEtag, editedEtag);

  const goneConditional = await fetch(url, { headers: { 'if-none-match': goneEtag } });
  assert.equal(goneConditional.status, 304);
  assert.equal(await goneConditional.text(), '');

  const goneAgain = await fetch(url, { redirect: 'manual' });
  assert.equal(goneAgain.status, 410);
  assert.equal(await goneAgain.text(), goneHtml);
});

test('a source page whose subject is temporarily unavailable returns an error, not gone, and notifies nothing', async (t) => {
  const original = item({
    id: 'like-1',
    classified: 'like-of',
    links: [link('https://own.example/post/1')],
  });
  let unavailable = false;
  const extension = fakeExtension({
    items: [original],
    availability: () =>
      unavailable ? { kind: 'unavailable' } : { kind: 'ok', item: original },
  });
  const transport = new ScriptedTransport();
  const w = await walkthrough({ extension, transport });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const targetBefore = await w.repo.listTargets(page.id);
  const requestsBefore = transport.requests.length;

  const server = new LuigiHttpServer({ pipeline: w.pipeline, host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  const bound = await server.start();
  const url = `http://127.0.0.1:${bound.port}/i/${page.opaqueId}`;

  unavailable = true;
  const response = await fetch(url, { redirect: 'manual' });
  assert.equal(response.status, 503);
  assert.notEqual(response.status, 410);
  assert.equal(response.headers.get('location'), null);
  const body = await response.text();
  assertReadingShell(body);
  assert.doesNotMatch(body, /deleted on the application/);
  assert.match(body, /temporarily unavailable/i);
  assert.equal(body.includes('http-equiv="refresh"'), false, 'availability errors never refresh');
  assert.equal(body.includes('h-entry'), false);
  assert.equal(body.includes('u-url'), false);
  assert.ok(
    body.includes(`<link rel="canonical" href="https://luigi.example/i/${page.opaqueId}">`),
  );
  assert.equal(transport.requests.length, requestsBefore, 'nothing was notified');
  assert.equal((await w.repo.getSourcePage(page.id))?.state, 'live');
  assert.deepEqual(await w.repo.listTargets(page.id), targetBefore);

  unavailable = false;
  const healed = await fetch(url);
  assert.equal(healed.status, 200);
  assert.equal(transport.requests.length, requestsBefore);
});

test('a live page, its tombstone, and a temporarily unavailable response share the inline style and validator over their final bytes', async (t) => {
  const original = item({
    id: 'like-1',
    classified: 'like-of',
    body: 'stored body',
    siloUrl: '',
    links: [link('https://own.example/post/1')],
  });
  let unavailable = false;
  const extension = fakeExtension({
    items: [original],
    availability: () =>
      unavailable ? { kind: 'unavailable' } : { kind: 'ok', item: original },
  });
  const w = await walkthrough({ extension });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);

  const server = new LuigiHttpServer({ pipeline: w.pipeline, host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  const bound = await server.start();
  const url = `http://127.0.0.1:${bound.port}/i/${page.opaqueId}`;

  const live = await fetch(url, { redirect: 'manual' });
  assert.equal(live.status, 200);
  assert.match(live.headers.get('content-type') ?? '', /^text\/html/);
  assert.equal(live.headers.get('location'), null);
  const liveHtml = await live.text();
  const style = assertReadingShell(liveHtml);
  assert.equal(live.headers.get('etag'), sourcePageEtag(liveHtml));

  await w.repo.updateSourcePage({ ...page, state: 'tombstone' });
  const tombstone = await fetch(url, { redirect: 'manual' });
  assert.equal(tombstone.status, 410);
  assert.equal(tombstone.headers.get('location'), null);
  const tombstoneHtml = await tombstone.text();
  assert.equal(assertReadingShell(tombstoneHtml), style, 'the tombstone reuses the same style');
  assert.equal(tombstone.headers.get('etag'), sourcePageEtag(tombstoneHtml));
  const tombstoneConditional = await fetch(url, {
    headers: { 'if-none-match': sourcePageEtag(tombstoneHtml) },
  });
  assert.equal(tombstoneConditional.status, 304);
  assert.equal(await tombstoneConditional.text(), '');

  await w.repo.updateSourcePage({ ...page, state: 'live' });
  unavailable = true;
  const error = await fetch(url, { redirect: 'manual' });
  assert.equal(error.status, 503);
  assert.equal(error.headers.get('location'), null);
  const errorHtml = await error.text();
  assert.equal(assertReadingShell(errorHtml), style, 'the unavailable page reuses the same style');
  assert.equal(errorHtml.includes('h-entry'), false);
  assert.equal(errorHtml.includes('http-equiv="refresh"'), false);
  assert.equal((await w.repo.getSourcePage(page.id))?.state, 'live');
});
