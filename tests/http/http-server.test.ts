import { test } from 'node:test';
import assert from 'node:assert/strict';

import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { link, item, walkthrough } from '../support/harness/harness.ts';
import { CollectingLogger, ScriptedTransport, fields, settle } from '../support/doubles/test-doubles.ts';
import { sourcePageEtag } from '../../src/core/source-page.ts';
import {
  attributeOf,
  attributesOfTag,
  canonicalOf,
  elementsWithClass,
  entryUrlAnchors,
  hasElementWithClass,
  refreshContentOf,
  refreshDestinationOf,
  textOf,
} from '../support/assertions/html-dom.ts';
import { LuigiHttpServer } from '../../src/http/http-server.ts';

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
        // A live page with no stored silo permalink keeps the self canonical.
        siloPermalink: '',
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
  const sourceUrl = `https://luigi.example/i/${page.opaqueId}`;
  assert.equal(response.headers.get('etag'), sourcePageEtag(html), 'the validator covers the styled bytes');
  assert.equal(response.headers.get('cache-control'), 'no-cache');
  assert.deepEqual(
    elementsWithClass(html, 'u-like-of').map((anchor) => attributeOf(anchor, 'href')),
    ['https://own.example/post/1'],
  );
  assert.equal(
    canonicalOf(html),
    sourceUrl,
    'the canonical URL is built from publicUrl, not from the loopback listener',
  );
  assert.equal(refreshContentOf(html), undefined, 'the fallback live page never refreshes');
  assert.deepEqual(entryUrlAnchors(html), [
    { href: sourceUrl, rel: undefined, text: 'luigi.example' },
  ]);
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
        siloPermalink: '',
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
  assert.equal(canonicalOf(html), `https://luigi.example/i/${page.opaqueId}`);

  const internal = await fetch(`http://127.0.0.1:${bound.port}/i/${page.opaqueId}`);
  assert.equal(internal.status, 200);
  assert.equal(await internal.text(), html);

  const prefixedHead = await fetch(`http://127.0.0.1:${bound.port}/luigi/i/${page.opaqueId}`, {
    method: 'HEAD',
  });
  assert.equal(prefixedHead.status, 200);
  assert.equal(prefixedHead.headers.get('etag'), sourcePageEtag(html));
  assert.equal(await prefixedHead.text(), '');

  await assertStandardNotFound(
    await fetch(`http://127.0.0.1:${bound.port}/luigi/i/not-a-page`),
    'a missing prefixed source page',
  );
  await assertStandardNotFound(
    await fetch(`http://127.0.0.1:${bound.port}/luigi/i/%E0%A4%A`),
    'a malformed prefixed source id',
  );
  await assertStandardNotFound(
    await fetch(`http://127.0.0.1:${bound.port}/luigi/i/${page.opaqueId}/extra`),
    'a deeper prefixed source path',
  );
});

test('a tombstoned source page reports gone with 410', async (t) => {
  const w = await walkthrough({
    items: [item({ id: 'like-1', links: [link('https://own.example/post/1')] })],
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  await w.repo.updateSourcePage({
    ...page,
    state: 'tombstone',
    tombstoneCause: 'silo-deleted',
  });

  const server = new LuigiHttpServer({ pipeline: w.pipeline, host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  const bound = await server.start();

  const response = await fetch(`http://127.0.0.1:${bound.port}/i/${page.opaqueId}`);
  assert.equal(response.status, 410);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
  const html = await response.text();
  assert.equal(response.headers.get('etag'), sourcePageEtag(html));
  assert.equal(refreshContentOf(html), undefined, 'a tombstone never refreshes');
  assert.equal(canonicalOf(html), `https://luigi.example/i/${page.opaqueId}`);
  assert.deepEqual(entryUrlAnchors(html), [
    {
      href: `https://luigi.example/i/${page.opaqueId}`,
      rel: undefined,
      text: 'luigi.example',
    },
  ]);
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
  assert.equal(canonicalOf(html), 'https://fake.example/@bob/1', 'the canonical link names the stored silo permalink');
  assert.equal(
    refreshDestinationOf(html),
    'https://fake.example/@bob/1',
    'browser navigation is the zero-delay HTML refresh',
  );
  assert.deepEqual(entryUrlAnchors(html), [
    { href: 'https://fake.example/@bob/1', rel: 'nofollow', text: 'fake.example' },
  ]);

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
  const siloPermalink = 'https://fake.example/@bob/1?x=1&y=2#frag';
  const extension = fakeExtension({
    items: [
      item({
        id: 'like-1',
        classified: 'like-of',
        body: 'stored body',
        siloPermalink,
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

  const server = new LuigiHttpServer({ pipeline: w.pipeline, host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  const bound = await server.start();
  const url = `http://127.0.0.1:${bound.port}/i/${page.opaqueId}`;

  const response = await fetch(url, { redirect: 'manual' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
  assert.equal(response.headers.get('location'), null);
  const html = await response.text();
  const etag = response.headers.get('etag') ?? '';
  assert.equal(etag, sourcePageEtag(html), 'the validator covers the exact served bytes');
  assert.equal(canonicalOf(html), siloPermalink);
  assert.equal(refreshDestinationOf(html), siloPermalink);
  assert.deepEqual(entryUrlAnchors(html), [
    { href: siloPermalink, rel: 'nofollow', text: 'fake.example' },
  ]);
  assert.deepEqual(
    elementsWithClass(html, 'u-like-of').map((anchor) => attributeOf(anchor, 'href')),
    ['https://own.example/post/1'],
    'the exact target link stays in the verification document',
  );
  assert.deepEqual(
    elementsWithClass(html, 'e-content').map((element) => textOf(element)),
    ['stored body'],
  );
  assert.ok(
    attributesOfTag(html, 'meta').some(
      (meta) => meta['name'] === 'robots' && meta['content'] === 'noindex',
    ),
    'the page asks robots not to index it',
  );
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
  await w.repo.updateInteraction({ ...interaction, siloPermalink: movedSilo });
  const moved = await fetch(url, { headers: { 'if-none-match': etag }, redirect: 'manual' });
  assert.equal(moved.status, 200, 'the old validator no longer matches the rendered page');
  assert.equal(moved.headers.get('location'), null);
  const movedHtml = await moved.text();
  const movedEtag = moved.headers.get('etag') ?? '';
  assert.equal(movedEtag, sourcePageEtag(movedHtml));
  assert.notEqual(movedEtag, etag);
  assert.equal(refreshDestinationOf(movedHtml), movedSilo);
  assert.equal(canonicalOf(movedHtml), movedSilo);

  const movedConditional = await fetch(url, { headers: { 'if-none-match': movedEtag } });
  assert.equal(movedConditional.status, 304);
  assert.equal(await movedConditional.text(), '');

  await w.repo.updateInteraction({ ...interaction, siloPermalink: 'javascript:alert(1)' });
  const fallback = await fetch(url, { redirect: 'manual' });
  assert.equal(fallback.status, 200);
  assert.equal(fallback.headers.get('location'), null);
  const fallbackHtml = await fallback.text();
  const fallbackEtag = fallback.headers.get('etag') ?? '';
  assert.equal(fallbackEtag, sourcePageEtag(fallbackHtml));
  assert.notEqual(fallbackEtag, movedEtag);
  assert.equal(refreshContentOf(fallbackHtml), undefined);
  assert.equal(fallbackHtml.includes('javascript:'), false);
  assert.equal(canonicalOf(fallbackHtml), sourceUrl);
  assert.deepEqual(entryUrlAnchors(fallbackHtml), [
    { href: sourceUrl, rel: undefined, text: 'luigi.example' },
  ]);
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
  assert.equal(matching.headers.get('cache-control'), 'no-cache');

  const weak = await fetch(url, { headers: { 'if-none-match': `W/${etag}` } });
  assert.equal(weak.status, 304, 'If-None-Match uses weak comparison');

  const listed = await fetch(url, {
    headers: { 'if-none-match': `"another-validator", ${etag}, "a-third"` },
  });
  assert.equal(listed.status, 304, 'one matching tag in a list is enough');
  assert.equal(listed.headers.get('etag'), etag);
  assert.equal(listed.headers.get('cache-control'), 'no-cache');

  const wildcard = await fetch(url, { headers: { 'if-none-match': '*' } });
  assert.equal(wildcard.status, 304, 'a wildcard matches an existing page');
  assert.equal(wildcard.headers.get('etag'), etag);
  assert.equal(wildcard.headers.get('cache-control'), 'no-cache');

  const mismatched = await fetch(url, { headers: { 'if-none-match': '"not-the-validator"' } });
  assert.equal(mismatched.status, 200);
  assert.equal(await mismatched.text(), originalHtml);

  const headMatching = await fetch(url, {
    method: 'HEAD',
    headers: { 'if-none-match': etag },
  });
  assert.equal(headMatching.status, 304);
  assert.equal(await headMatching.text(), '');
  await settle();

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
  await settle();

  // The ticket #26 refresh TTL since the first request's refresh has passed.
  w.clock.advance(10 * 60 * 1_000);
  w.extension.setItems([]);
  const triggering = await fetch(url, { redirect: 'manual' });
  assert.equal(triggering.status, 200, 'the request that triggers deletion serves the stored snapshot');
  assert.equal(await triggering.text(), editedHtml);
  await settle();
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

test('a temporarily unavailable subject keeps serving the live snapshot with 200 and notifies nothing', async (t) => {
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
  assert.equal(response.status, 200);
  assert.notEqual(response.status, 410);
  assert.equal(response.headers.get('location'), null);
  const body = await response.text();
  assert.doesNotMatch(body, /deleted on the application/);
  assert.equal(hasElementWithClass(body, 'h-entry'), true, 'the stored microformats2 snapshot is served');
  assert.equal(hasElementWithClass(body, 'u-url'), true);
  assert.equal(response.headers.get('etag'), sourcePageEtag(body));
  assert.equal(canonicalOf(body), 'https://fake.example/@bob/1');
  await settle();
  assert.equal(transport.requests.length, requestsBefore, 'nothing was notified');
  assert.equal((await w.repo.getSourcePage(page.id))?.state, 'live');
  assert.deepEqual(await w.repo.listTargets(page.id), targetBefore);

  unavailable = false;
  const healed = await fetch(url);
  assert.equal(healed.status, 200);
  assert.equal(await healed.text(), body);
  await settle();
  assert.equal(transport.requests.length, requestsBefore);
});

test('a live page and its tombstone keep their statuses and validators over their final bytes, and a failed refresh keeps the live validator', async (t) => {
  const original = item({
    id: 'like-1',
    classified: 'like-of',
    body: 'stored body',
    siloPermalink: '',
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
  const liveEtag = live.headers.get('etag') ?? '';
  assert.ok(liveEtag.length > 0, 'the live page offers a validator');
  assert.equal(live.headers.get('etag'), sourcePageEtag(liveHtml));
  await settle();

  await w.repo.updateSourcePage({
    ...page,
    state: 'tombstone',
    tombstoneCause: 'silo-deleted',
  });
  const tombstone = await fetch(url, { redirect: 'manual' });
  assert.equal(tombstone.status, 410);
  assert.equal(tombstone.headers.get('location'), null);
  const tombstoneHtml = await tombstone.text();
  const tombstoneEtag = tombstone.headers.get('etag') ?? '';
  assert.equal(tombstoneEtag, sourcePageEtag(tombstoneHtml));
  assert.notEqual(tombstoneEtag, liveEtag);
  const tombstoneConditional = await fetch(url, {
    headers: { 'if-none-match': tombstoneEtag },
  });
  assert.equal(tombstoneConditional.status, 304);
  assert.equal(await tombstoneConditional.text(), '');

  await w.repo.updateSourcePage({ ...page, state: 'live' });
  unavailable = true;
  const error = await fetch(url, { redirect: 'manual' });
  assert.equal(error.status, 200);
  assert.equal(error.headers.get('location'), null);
  assert.match(error.headers.get('content-type') ?? '', /^text\/html/);
  const errorHtml = await error.text();
  assert.equal(errorHtml, liveHtml, 'the last good live snapshot is served');
  assert.equal(error.headers.get('etag'), liveEtag);
  assert.equal(hasElementWithClass(errorHtml, 'h-entry'), true);
  await settle();
  assert.equal((await w.repo.getSourcePage(page.id))?.state, 'live');
});

/** A Fastify-native JSON 404: status, error label and message with no Allow. */
async function assertStandardNotFound(response: Response, what: string): Promise<void> {
  assert.equal(response.status, 404, what);
  assert.equal(response.headers.get('allow'), null, `${what}: no Allow header`);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  const body = (await response.json()) as {
    statusCode?: unknown;
    error?: unknown;
    message?: unknown;
  };
  assert.equal(body.statusCode, 404, what);
  assert.equal(body.error, 'Not Found', what);
  assert.equal(typeof body.message, 'string', what);
  assert.match(String(body.message), /not found/i, what);
  assert.equal(Object.hasOwn(body, 'code'), false, `${what}: a missing route is not a framework error`);
}

test('unknown paths, unsupported source methods and invalid ids use the standard JSON 404 without an Allow header', async (t) => {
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
  const base = `http://127.0.0.1:${bound.port}`;

  await assertStandardNotFound(await fetch(`${base}/no-such-path`), 'an unknown path');
  await assertStandardNotFound(await fetch(`${base}/i/not-a-page`), 'a missing source page');
  await assertStandardNotFound(await fetch(`${base}/i/%E0%A4%A`), 'a malformed source id');
  await assertStandardNotFound(await fetch(`${base}/i/${page.opaqueId}/extra`), 'a deeper source path');
  await assertStandardNotFound(await fetch(`${base}/i/`), 'an empty source id');
  await assertStandardNotFound(
    await fetch(`${base}/i/a%2Fb`),
    'a source id that decodes to a slash',
  );

  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    await assertStandardNotFound(
      await fetch(`${base}/i/${page.opaqueId}`, { method }),
      `${method} on a source page`,
    );
  }

  const live = await fetch(`${base}/i/${page.opaqueId}`);
  assert.equal(live.status, 200, 'the valid source route keeps working beside the misses');
  assert.equal(live.headers.get('allow'), null);
});

test('an unexpected source-page failure returns a generic standard 500 and logs the full error once', async (t) => {
  const logger = new CollectingLogger();
  const secret = 'database password leaked in an exception';
  const server = new LuigiHttpServer({
    pipeline: {
      async renderSourcePage() {
        throw new Error(secret);
      },
    },
    host: '127.0.0.1',
    port: 0,
    logger,
  });
  t.after(() => server.close());
  const bound = await server.start();

  const response = await fetch(`http://127.0.0.1:${bound.port}/i/any-page`);
  assert.equal(response.status, 500);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  const text = await response.text();
  assert.equal(text.includes(secret), false, 'the unexpected error message never reaches the client');
  assert.deepEqual(JSON.parse(text), {
    statusCode: 500,
    error: 'Internal Server Error',
    message: 'internal server error',
  });

  const failures = logger.entries.filter((entry) => entry.message === 'http request failed');
  assert.equal(failures.length, 1, 'the full failure is logged once');
  const failure = failures[0];
  assert.ok(failure !== undefined);
  assert.equal(failure.level, 'error');
  const logged = String(fields(failure)['error']);
  assert.ok(logged.includes(secret), 'the log holds the actual error detail');
  assert.ok(logged.includes('Error'), 'the log holds the error type');
});
