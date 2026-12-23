import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { isLoopbackAddress } from '../../src/core/address-guard.ts';
import { createSafeFetch } from '../../src/delivery/extension-fetch.ts';
import { createGuardedFetch } from '../../src/delivery/guarded-fetch.ts';
import { item, walkthrough } from '../support/harness/harness.ts';
import type { Walkthrough } from '../support/harness/harness.ts';
import { startServer } from '../support/harness/local-server.ts';
import type { LocalServer, Responder } from '../support/harness/local-server.ts';
import type { RenderedSourcePage } from '../../src/core/pipeline.ts';
import { LuigiHttpServer } from '../../src/http/http-server.ts';
import { ScriptedTransport } from '../support/doubles/test-doubles.ts';
import { DiscoveryCrawler } from '../../src/crawler/discovery-crawler.ts';

/**
 * Ticket 11: the mapping store fills itself by crawling the user's own site.
 *
 * The fixtures are real local HTTP pages, so feed discovery, own-site page
 * fallback, negative caching, re-checking and paging are observed at the
 * crawler's public seam: the mappings in the repository, the delivered
 * Webmentions, and the requests the site actually receives.
 */

const COPY_1 = 'https://silo.example/copy/1';
const COPY_2 = 'https://silo.example/copy/2';

interface Page {
  readonly status?: number;
  readonly body?: string;
  readonly headers?: Record<string, string>;
}

interface Site {
  readonly server: LocalServer;
  readonly origin: string;
  page(path: string, page: string | Page | Responder): void;
}

async function site(t: TestContext): Promise<Site> {
  const routes = new Map<string, string | Page | Responder>();
  const server = await startServer(t, (request, response) => {
    const path = new URL(request.path, 'http://localhost').pathname;
    const route = routes.get(request.path) ?? routes.get(path);
    if (route === undefined) {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('not found');
      return;
    }
    if (typeof route === 'function') {
      route(request, response);
      return;
    }
    if (typeof route === 'string') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(route);
      return;
    }
    response.writeHead(route.status ?? 200, {
      'content-type': 'text/html; charset=utf-8',
      ...route.headers,
    });
    response.end(route.body ?? '');
  });
  return {
    server,
    origin: server.origin,
    page(path, page) {
      routes.set(path, page);
    },
  };
}

function loopbackFetch(sizeLimitBytes = 2_000_000): typeof globalThis.fetch {
  const guarded = createGuardedFetch({
    isAddressAllowed: isLoopbackAddress,
    lookup: async () => ['127.0.0.1'],
  });
  return createSafeFetch(guarded, { timeoutMs: 10_000, sizeLimitBytes });
}

function feedPage(entries: readonly string[], next?: string): string {
  return (
    '<!doctype html><html><body><div class="h-feed">' +
    entries.join('') +
    (next === undefined ? '' : `<a rel="next" href="${next}">Older posts</a>`) +
    '</div></body></html>'
  );
}

function hEntry(
  origin: string,
  path: string,
  options: { syndication?: readonly string[]; updated?: string; published?: string } = {},
): string {
  return (
    '<article class="h-entry">' +
    `<a class="u-url" href="${origin}${path}">${path}</a>` +
    (options.published === undefined
      ? ''
      : `<time class="dt-published" datetime="${options.published}">published</time>`) +
    (options.updated === undefined
      ? ''
      : `<time class="dt-updated" datetime="${options.updated}">updated</time>`) +
    (options.syndication ?? [])
      .map((url) => `<a class="u-syndication" href="${url}">copy</a>`)
      .join('') +
    '</article>'
  );
}

async function crawlerFor(
  siteFixture: Site,
  w: Walkthrough,
  options: { fetch?: typeof globalThis.fetch } = {},
): Promise<DiscoveryCrawler> {
  return new DiscoveryCrawler({
    pipeline: w.pipeline,
    repository: w.repo,
    ownSites: ['127.0.0.1'],
    identityPages: [`${siteFixture.origin}/`],
    fetch: options.fetch ?? loopbackFetch(),
    clock: w.clock,
    logger: w.logger,
  });
}

function ownSitePageGets(server: LocalServer): string[] {
  return server
    .seen('GET')
    .map((request) => request.path)
    .filter((path) => path.startsWith('/posts/'));
}

test('a feed discovered through rel=feed fills the mapping store and promotes the targetless like into a delivered page and target', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
  );
  const post = `${siteFixture.origin}/posts/1`;
  siteFixture.page('/feed', feedPage([hEntry(siteFixture.origin, '/posts/1', { syndication: [COPY_1] })]));
  siteFixture.page('/posts/1', '<!doctype html><html><body>the post</body></html>');

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  w.extension.setItems([
    item({ id: 'like-1', classified: 'like-of', siloPermalink: COPY_1, links: [] }),
  ]);
  const before = await w.pipeline.recordPoll(w.account.id);
  assert.equal(before.targetsCreated.length, 0, 'the like carries no link to the own site');

  const result = await (await crawlerFor(siteFixture, w)).run();
  assert.ok(result.mappingsSeen >= 1);

  const mappings = await w.repo.listSyndicationMappings();
  assert.equal(mappings.length, 1);
  assert.equal(mappings[0]?.siloCopyUrl, COPY_1);
  assert.equal(mappings[0]?.ownSiteUrl, post);
  assert.equal(mappings[0]?.discovered, true);
  assert.equal(mappings[0]?.manual, false);
  assert.deepEqual(ownSitePageGets(siteFixture.server), [], 'the feed copy already carried the link');

  const [interaction] = await w.repo.listInteractions(w.account.id);
  assert.ok(interaction !== undefined);
  const sourcePage = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(sourcePage !== undefined, 'mapping discovery promotes the targetless interaction');
  assert.equal(sourcePage.state, 'live');
  const targets = await w.repo.listTargets(sourcePage.id);
  assert.equal(targets.length, 1);
  assert.equal(targets[0]?.targetUrl, post);
  assert.equal(targets[0]?.state, 'sent');
  assert.equal(targets[0]?.attempts, 1);
  const scripted = w.transport as ScriptedTransport;
  assert.deepEqual(
    scripted.requests.map((request) => [request.source, request.target]),
    [[`${w.baseUrl}/i/${sourcePage.opaqueId}`, post]],
  );

  // A subsequent unchanged poll sees the promoted page and duplicates nothing.
  const after = await w.pipeline.recordPoll(w.account.id);
  assert.equal(after.created, 0);
  assert.equal(after.updated, 0);
  assert.equal(after.unchanged, 1);
  assert.deepEqual(after.sourcePagesMinted, []);
  assert.deepEqual(after.targetsCreated, []);
  assert.equal(scripted.requests.length, 1);
  assert.equal((await w.repo.findSourcePageByInteraction(interaction.id))?.opaqueId, sourcePage.opaqueId);
  assert.deepEqual(await w.repo.listTargets(sourcePage.id), targets);
});

test('a feed discovered only through an alternate Atom link is found and used', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head>' +
      '<link rel="alternate" type="application/atom+xml" href="/atom.xml">' +
      '</head><body></body></html>',
  );
  const post = `${siteFixture.origin}/posts/atom`;
  siteFixture.page('/atom.xml', {
    headers: { 'content-type': 'application/atom+xml' },
    body:
      '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">' +
      '<title>Posts</title><entry>' +
      `<id>urn:post:1</id><title>One</title>` +
      `<link rel="alternate" href="${post}"/>` +
      `<link rel="syndication" href="${COPY_1}"/>` +
      '<updated>2026-01-02T00:00:00Z</updated>' +
      '</entry></feed>',
  });

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  await (await crawlerFor(siteFixture, w)).run();

  const mappings = await w.repo.listSyndicationMappings({ activeOnly: true });
  assert.equal(mappings.length, 1);
  assert.equal(mappings[0]?.ownSiteUrl, post);
  assert.equal(mappings[0]?.siloCopyUrl, COPY_1);
  assert.deepEqual(ownSitePageGets(siteFixture.server), []);
});

test('a feed discovered only through an alternate HTML link is found and used', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head>' +
      '<link rel="alternate" type="text/html" href="/alt-feed">' +
      '</head><body></body></html>',
  );
  siteFixture.page(
    '/alt-feed',
    feedPage([hEntry(siteFixture.origin, '/posts/alt', { syndication: [COPY_1] })]),
  );

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  await (await crawlerFor(siteFixture, w)).run();

  const mappings = await w.repo.listSyndicationMappings({ activeOnly: true });
  assert.equal(mappings.length, 1);
  assert.equal(mappings[0]?.ownSiteUrl, `${siteFixture.origin}/posts/alt`);
});

test('an entry with no syndication link in its feed copy is mapped by fetching its own-site post URL', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
  );
  siteFixture.page('/feed', feedPage([hEntry(siteFixture.origin, '/posts/fallback')]));
  siteFixture.page(
    '/posts/fallback',
    '<!doctype html><html><body><article class="h-entry">' +
      `<a class="u-url" href="${siteFixture.origin}/posts/fallback">post</a>` +
      '<a class="u-syndication" href="' +
      COPY_2 +
      '">copy</a></article></body></html>',
  );

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  await (await crawlerFor(siteFixture, w)).run();

  const mappings = await w.repo.listSyndicationMappings({ activeOnly: true });
  assert.equal(mappings.length, 1);
  assert.equal(mappings[0]?.ownSiteUrl, `${siteFixture.origin}/posts/fallback`);
  assert.equal(mappings[0]?.siloCopyUrl, COPY_2);
  assert.deepEqual(ownSitePageGets(siteFixture.server), ['/posts/fallback']);
});

test('an own-site page fallback reads only the requested entry syndication, not a related entry on the same page', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
  );
  siteFixture.page('/feed', feedPage([hEntry(siteFixture.origin, '/posts/mine')]));
  const other = `${siteFixture.origin}/posts/other`;
  siteFixture.page(
    '/posts/mine',
    '<!doctype html><html><body>' +
      '<article class="h-entry">' +
      `<a class="u-url" href="${siteFixture.origin}/posts/mine">mine</a>` +
      `<a class="u-syndication" href="${COPY_1}">copy</a>` +
      '</article>' +
      '<article class="h-entry">' +
      `<a class="u-url" href="${other}">other</a>` +
      `<a class="u-syndication" href="${COPY_2}">unrelated copy</a>` +
      '</article>' +
      '</body></html>',
  );

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  await (await crawlerFor(siteFixture, w)).run();

  const mappings = await w.repo.listSyndicationMappings({ activeOnly: true });
  assert.equal(mappings.length, 1);
  assert.equal(mappings[0]?.ownSiteUrl, `${siteFixture.origin}/posts/mine`);
  assert.equal(mappings[0]?.siloCopyUrl, COPY_1);
});

test('feed entries are fetched in order of update, then publication', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
  );
  siteFixture.page(
    '/feed',
    feedPage([
      hEntry(siteFixture.origin, '/posts/c', { published: '2026-01-02T00:00:00Z' }),
      hEntry(siteFixture.origin, '/posts/a', {
        published: '2026-01-01T00:00:00Z',
        updated: '2026-01-04T00:00:00Z',
      }),
      hEntry(siteFixture.origin, '/posts/b', { published: '2026-01-03T00:00:00Z' }),
    ]),
  );
  for (const path of ['/posts/a', '/posts/b', '/posts/c']) {
    siteFixture.page(path, '<!doctype html><html><body>no links</body></html>');
  }

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  await (await crawlerFor(siteFixture, w)).run();

  assert.deepEqual(ownSitePageGets(siteFixture.server), ['/posts/a', '/posts/b', '/posts/c']);
});

test('a page once found to have no syndication link is not fetched again, and a feed link that appears later is picked up', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
  );
  siteFixture.page('/feed', feedPage([hEntry(siteFixture.origin, '/posts/negative')]));
  siteFixture.page('/posts/negative', '<!doctype html><html><body>nothing yet</body></html>');

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  const crawler = await crawlerFor(siteFixture, w);
  await crawler.run();
  assert.equal((await w.repo.listSyndicationMappings()).length, 0);
  assert.deepEqual(ownSitePageGets(siteFixture.server), ['/posts/negative']);

  await crawler.run();
  assert.deepEqual(
    ownSitePageGets(siteFixture.server),
    ['/posts/negative'],
    'the negative result prevented the second own-site page fetch',
  );

  // Syndicating the post later updates its feed entry, which carries the link
  // without another own-site page request.
  siteFixture.page(
    '/feed',
    feedPage([
      hEntry(siteFixture.origin, '/posts/negative', { syndication: [COPY_1] }),
    ]),
  );
  await crawler.run();
  const mappings = await w.repo.listSyndicationMappings({ activeOnly: true });
  assert.equal(mappings.length, 1);
  assert.equal(mappings[0]?.siloCopyUrl, COPY_1);
  assert.deepEqual(ownSitePageGets(siteFixture.server), ['/posts/negative']);
});

test('a forced run re-fetches a negative-cached own-site page with an unchanged feed version and records its new reading', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
  );
  const postPath = '/posts/forced';
  const post = `${siteFixture.origin}${postPath}`;
  const feed = feedPage([
    hEntry(siteFixture.origin, postPath, {
      published: '2026-01-01T00:00:00Z',
      updated: '2026-01-02T00:00:00Z',
    }),
  ]);
  siteFixture.page('/feed', feed);
  const postPage = (copy?: string): string =>
    '<!doctype html><html><body><article class="h-entry">' +
    `<a class="u-url" href="${post}">post</a>` +
    (copy === undefined ? '' : `<a class="u-syndication" href="${copy}">copy</a>`) +
    '</article></body></html>';
  siteFixture.page(postPath, postPage());

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  const crawler = await crawlerFor(siteFixture, w);
  await crawler.run();
  assert.deepEqual(ownSitePageGets(siteFixture.server), [postPath]);
  const negative = await w.repo.getCrawledPage(post);
  assert.equal(negative?.hasSyndication, false);
  assert.ok(negative?.feedVersion !== undefined, 'the negative reading remembers the feed version');

  await crawler.run();
  assert.deepEqual(
    ownSitePageGets(siteFixture.server),
    [postPath],
    'an ordinary run with the same feed version still skips the negative page',
  );

  // The own-site page now carries a syndication link while the feed copy, and its
  // version, stay unchanged. Only a forced run sets the negative reading aside.
  siteFixture.page(postPath, postPage(COPY_1));
  w.clock.advance(60_000);
  const forcedAt = w.clock.now();
  const forced = await crawler.run({ force: true });

  assert.equal(forced.ownSitePagesFetched, 1, 'the forced pass fetched the own-site page again');
  assert.deepEqual(
    ownSitePageGets(siteFixture.server),
    [postPath, postPath],
    'the forced run fetched and parsed the negative-cached own-site page again',
  );
  const mappings = await w.repo.listSyndicationMappings({ activeOnly: true });
  assert.equal(mappings.length, 1);
  assert.equal(mappings[0]?.ownSiteUrl, post);
  assert.equal(mappings[0]?.siloCopyUrl, COPY_1);
  const reading = await w.repo.getCrawledPage(post);
  assert.equal(reading?.hasSyndication, true, 'the forced pass recorded its new positive reading');
  assert.equal(reading?.lastExaminedAt.getTime(), forcedAt.getTime());
  assert.equal(reading?.feedVersion, negative?.feedVersion, 'the unchanged feed version was carried forward');
  assert.deepEqual(
    (await w.repo.getDiscoveryState()).lastRunAt,
    forcedAt,
    'the forced pass records the discovery run time',
  );
  assert.equal(forced.ranAt.getTime(), forcedAt.getTime());
});

test('a newly published post that is syndicated for the following run is picked up', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
  );
  siteFixture.page(
    '/feed',
    feedPage([hEntry(siteFixture.origin, '/posts/old', { syndication: [COPY_1] })]),
  );

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  const crawler = await crawlerFor(siteFixture, w);
  await crawler.run();
  assert.equal((await w.repo.listSyndicationMappings({ activeOnly: true })).length, 1);

  siteFixture.page(
    '/feed',
    feedPage([
      hEntry(siteFixture.origin, '/posts/new', { syndication: [COPY_2] }),
      hEntry(siteFixture.origin, '/posts/old', { syndication: [COPY_1] }),
    ]),
  );
  await crawler.run();

  const mappings = await w.repo.listSyndicationMappings({ activeOnly: true });
  assert.deepEqual(
    mappings.map((mapping) => [mapping.ownSiteUrl, mapping.siloCopyUrl]).sort(),
    [
      [`${siteFixture.origin}/posts/new`, COPY_2],
      [`${siteFixture.origin}/posts/old`, COPY_1],
    ].sort(),
  );
});

test('a changed feed update stamp re-checks a negative page and picks up a syndication added only to the own-site page', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
  );
  const postPath = '/posts/updated';
  siteFixture.page(
    '/feed',
    feedPage([
      hEntry(siteFixture.origin, postPath, {
        updated: '2026-01-02T00:00:00Z',
        published: '2026-01-01T00:00:00Z',
      }),
    ]),
  );
  siteFixture.page(
    postPath,
    '<!doctype html><html><body><article class="h-entry">no copy yet</article></body></html>',
  );

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  const crawler = await crawlerFor(siteFixture, w);
  await crawler.run();
  await crawler.run();
  assert.deepEqual(ownSitePageGets(siteFixture.server), [postPath]);

  // The own-site page now carries a syndication link, and the feed entry's update
  // stamp changed. That makes the earlier negative reading stale even though
  // the feed copy itself still has no u-syndication.
  siteFixture.page('/feed', feedPage([
    hEntry(siteFixture.origin, postPath, {
      updated: '2026-01-03T00:00:00Z',
      published: '2026-01-01T00:00:00Z',
    }),
  ]));
  siteFixture.page(
    postPath,
    '<!doctype html><html><body><article class="h-entry">' +
      `<a class="u-syndication" href="${COPY_1}">copy</a>` +
      '</article></body></html>',
  );
  await crawler.run();

  const mappings = await w.repo.listSyndicationMappings({ activeOnly: true });
  assert.equal(mappings.length, 1);
  assert.equal(mappings[0]?.siloCopyUrl, COPY_1);
  assert.deepEqual(ownSitePageGets(siteFixture.server), [postPath, postPath]);
});

test('a changed own-site post mapping is updated, and a mapping that disappears stops being used while records survive', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
  );
  siteFixture.page('/feed', feedPage([hEntry(siteFixture.origin, '/posts/changing')]));
  const post = `${siteFixture.origin}/posts/changing`;
  const page = (copy?: string): string =>
    '<!doctype html><html><body><article class="h-entry">' +
    `<a class="u-url" href="${post}">post</a>` +
    (copy === undefined ? '' : `<a class="u-syndication" href="${copy}">copy</a>`) +
    '</article></body></html>';
  siteFixture.page('/posts/changing', page(COPY_1));

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  const crawler = await crawlerFor(siteFixture, w);
  await crawler.run();

  w.extension.setItems([
    item({ id: 'like-1', classified: 'like-of', siloPermalink: COPY_1, links: [] }),
  ]);
  await w.pipeline.recordPoll(w.account.id);
  const [interactionBefore] = await w.repo.listInteractions(w.account.id);
  assert.ok(interactionBefore !== undefined);
  const sourcePageBefore = await w.repo.findSourcePageByInteraction(interactionBefore.id);
  assert.ok(sourcePageBefore !== undefined);
  const targetsBefore = await w.repo.listTargets(sourcePageBefore.id);
  assert.equal(targetsBefore.length, 1);
  assert.equal(targetsBefore[0]?.targetUrl, post);

  // The page re-checks even though the feed copy carries no link, because this
  // post previously had one. Its mapping moves to another copy.
  siteFixture.page('/posts/changing', page(COPY_2));
  await crawler.run();
  let mappings = await w.repo.listSyndicationMappings();
  assert.equal(mappings.length, 2);
  assert.equal(mappings.find((m) => m.siloCopyUrl === COPY_1)?.discovered, false);
  assert.equal(mappings.find((m) => m.siloCopyUrl === COPY_2)?.discovered, true);
  assert.deepEqual(
    (await w.repo.listSyndicationMappings({ activeOnly: true })).map((m) => m.siloCopyUrl),
    [COPY_2],
  );

  // Removing the link from the page retracts the discovered claim. The mapping
  // row, interaction, source page and target row all survive.
  siteFixture.page('/posts/changing', page());
  await crawler.run();
  mappings = await w.repo.listSyndicationMappings();
  assert.equal(mappings.length, 2);
  assert.equal(mappings.every((m) => !m.discovered), true, 'no discovered claim remains active');
  assert.equal((await w.repo.listSyndicationMappings({ activeOnly: true })).length, 0);
  assert.ok((await w.repo.getInteraction(interactionBefore.id)) !== undefined);
  assert.ok((await w.repo.getSourcePage(sourcePageBefore.id)) !== undefined);
  assert.equal((await w.repo.listTargets(sourcePageBefore.id)).length, 1);
});

test('a changed feed copy updates the mapping on the next run without fetching the own-site page', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
  );
  siteFixture.page(
    '/feed',
    feedPage([hEntry(siteFixture.origin, '/posts/feed-change', { syndication: [COPY_1] })]),
  );

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  const crawler = await crawlerFor(siteFixture, w);
  await crawler.run();

  siteFixture.page(
    '/feed',
    feedPage([hEntry(siteFixture.origin, '/posts/feed-change', { syndication: [COPY_2] })]),
  );
  await crawler.run();

  const mappings = await w.repo.listSyndicationMappings();
  assert.equal(mappings.find((m) => m.siloCopyUrl === COPY_1)?.discovered, false);
  assert.equal(mappings.find((m) => m.siloCopyUrl === COPY_2)?.discovered, true);
  assert.deepEqual(ownSitePageGets(siteFixture.server), []);
});

test('a post that disappears from the feed is re-checked and its mapping stops being used', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
  );
  siteFixture.page(
    '/feed',
    feedPage([hEntry(siteFixture.origin, '/posts/gone', { syndication: [COPY_1] })]),
  );
  const gonePage = (copy?: string): string =>
    '<!doctype html><html><body><article class="h-entry">' +
    (copy === undefined ? '' : `<a class="u-syndication" href="${copy}">copy</a>`) +
    '</article></body></html>';
  siteFixture.page('/posts/gone', gonePage(COPY_1));

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  const crawler = await crawlerFor(siteFixture, w);
  await crawler.run();
  assert.equal((await w.repo.listSyndicationMappings({ activeOnly: true })).length, 1);

  siteFixture.page('/feed', feedPage([]));
  siteFixture.page('/posts/gone', gonePage());
  await crawler.run();

  assert.equal((await w.repo.listSyndicationMappings({ activeOnly: true })).length, 0);
  const mappings = await w.repo.listSyndicationMappings();
  assert.equal(mappings.length, 1, 'the retracted mapping record is kept');
  assert.equal(mappings[0]?.discovered, false);
  assert.deepEqual(ownSitePageGets(siteFixture.server), ['/posts/gone']);
});

test('a forced run re-examines a previously negative page during removed-mapping reconciliation and applies its new reading', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
  );
  const postPath = '/posts/reconciled';
  const post = `${siteFixture.origin}${postPath}`;
  siteFixture.page(
    '/feed',
    feedPage([
      hEntry(siteFixture.origin, postPath, {
        published: '2026-01-01T00:00:00Z',
        updated: '2026-01-02T00:00:00Z',
      }),
    ]),
  );
  const postPage = (copy?: string): string =>
    '<!doctype html><html><body><article class="h-entry">' +
    (copy === undefined ? '' : `<a class="u-syndication" href="${copy}">copy</a>`) +
    '</article></body></html>';
  siteFixture.page(postPath, postPage());

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  const crawler = await crawlerFor(siteFixture, w);
  await crawler.run();
  const negative = await w.repo.getCrawledPage(post);
  assert.equal(negative?.hasSyndication, false, 'the first run persisted a negative reading');

  // A discovered claim exists for the post while its last examined reading is
  // negative. The post then disappears from the feed, so only the
  // removed-mapping reconciliation path can reach it again.
  await w.pipeline.syncDiscoveredSyndicationMappings(post, [COPY_1]);
  siteFixture.page('/feed', feedPage([]));
  siteFixture.page(postPath, postPage(COPY_2));

  w.clock.advance(60_000);
  const forcedAt = w.clock.now();
  const forced = await crawler.run({ force: true });
  assert.equal(forced.ownSitePagesFetched, 1, 'the forced reconciliation fetched the negative page again');
  assert.deepEqual(ownSitePageGets(siteFixture.server), [postPath, postPath]);
  assert.equal(siteFixture.server.seen('GET', '/').length, 2, 'the identity page was read normally');
  assert.equal(siteFixture.server.seen('GET', '/feed').length, 2, 'the feed was read normally');

  const mappings = await w.repo.listSyndicationMappings();
  assert.equal(mappings.find((mapping) => mapping.siloCopyUrl === COPY_1)?.discovered, false);
  assert.equal(mappings.find((mapping) => mapping.siloCopyUrl === COPY_2)?.discovered, true);
  assert.deepEqual(
    (await w.repo.listSyndicationMappings({ activeOnly: true })).map((mapping) => [
      mapping.ownSiteUrl,
      mapping.siloCopyUrl,
    ]),
    [[post, COPY_2]],
    'the forced reconciliation updated the discovered mapping',
  );
  const reading = await w.repo.getCrawledPage(post);
  assert.equal(reading?.hasSyndication, true, 'the forced reconciliation recorded its new reading');
  assert.equal(reading?.lastExaminedAt.getTime(), forcedAt.getTime());
  assert.deepEqual((await w.repo.getDiscoveryState()).lastRunAt, forcedAt);
});

test('an ordinary run still skips a previously negative page during removed-mapping reconciliation', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
  );
  const postPath = '/posts/reconciled';
  const post = `${siteFixture.origin}${postPath}`;
  siteFixture.page(
    '/feed',
    feedPage([
      hEntry(siteFixture.origin, postPath, {
        published: '2026-01-01T00:00:00Z',
        updated: '2026-01-02T00:00:00Z',
      }),
    ]),
  );
  const postPage = (copy?: string): string =>
    '<!doctype html><html><body><article class="h-entry">' +
    (copy === undefined ? '' : `<a class="u-syndication" href="${copy}">copy</a>`) +
    '</article></body></html>';
  siteFixture.page(postPath, postPage());

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  const crawler = await crawlerFor(siteFixture, w);
  await crawler.run();
  await w.pipeline.syncDiscoveredSyndicationMappings(post, [COPY_1]);
  siteFixture.page('/feed', feedPage([]));
  siteFixture.page(postPath, postPage(COPY_2));

  w.clock.advance(60_000);
  const ranAt = w.clock.now();
  const ordinary = await crawler.run();
  assert.equal(ordinary.ownSitePagesFetched, 0, 'the ordinary reconciliation kept the negative-result skip');
  assert.deepEqual(
    ownSitePageGets(siteFixture.server),
    [postPath],
    'only the earlier run fetched the own-site page',
  );
  assert.equal((await w.repo.listSyndicationMappings({ activeOnly: true })).length, 0);
  const mappings = await w.repo.listSyndicationMappings();
  assert.equal(mappings.length, 1, 'the reconciled claim was retracted without a fetch');
  assert.equal(mappings[0]?.siloCopyUrl, COPY_1);
  assert.equal(mappings[0]?.discovered, false);
  assert.equal((await w.repo.getCrawledPage(post))?.hasSyndication, false);
  assert.deepEqual((await w.repo.getDiscoveryState()).lastRunAt, ranAt);
});

test('a forced run still updates and retracts discovered mappings, and its negative reading governs later ordinary runs', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
  );
  const postPath = '/posts/forced-mapping';
  const post = `${siteFixture.origin}${postPath}`;
  siteFixture.page('/feed', feedPage([hEntry(siteFixture.origin, postPath)]));
  const postPage = (copy?: string): string =>
    '<!doctype html><html><body><article class="h-entry">' +
    `<a class="u-url" href="${post}">post</a>` +
    (copy === undefined ? '' : `<a class="u-syndication" href="${copy}">copy</a>`) +
    '</article></body></html>';
  siteFixture.page(postPath, postPage(COPY_1));

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  const crawler = await crawlerFor(siteFixture, w);
  await crawler.run();
  assert.deepEqual(
    (await w.repo.listSyndicationMappings({ activeOnly: true })).map((mapping) => mapping.siloCopyUrl),
    [COPY_1],
  );

  // The fallback own-site page now names a different copy; the forced pass re-reads
  // it and moves the discovered claim.
  siteFixture.page(postPath, postPage(COPY_2));
  await crawler.run({ force: true });
  let mappings = await w.repo.listSyndicationMappings();
  assert.equal(mappings.find((mapping) => mapping.siloCopyUrl === COPY_1)?.discovered, false);
  assert.equal(mappings.find((mapping) => mapping.siloCopyUrl === COPY_2)?.discovered, true);
  assert.deepEqual(
    (await w.repo.listSyndicationMappings({ activeOnly: true })).map((mapping) => mapping.siloCopyUrl),
    [COPY_2],
  );
  assert.deepEqual(ownSitePageGets(siteFixture.server), [postPath, postPath]);

  // Removing the link retracts the discovered claim under force and records a
  // new negative reading.
  w.clock.advance(60_000);
  const negativeAt = w.clock.now();
  siteFixture.page(postPath, postPage());
  const forcedNegative = await crawler.run({ force: true });
  assert.equal(forcedNegative.ownSitePagesFetched, 1);
  mappings = await w.repo.listSyndicationMappings();
  assert.equal(mappings.length, 2, 'the retracted mapping records are kept');
  assert.equal(mappings.every((mapping) => !mapping.discovered), true);
  assert.equal((await w.repo.listSyndicationMappings({ activeOnly: true })).length, 0);
  const reading = await w.repo.getCrawledPage(post);
  assert.equal(reading?.hasSyndication, false);
  assert.equal(reading?.lastExaminedAt.getTime(), negativeAt.getTime());
  assert.deepEqual(ownSitePageGets(siteFixture.server), [postPath, postPath, postPath]);

  // The forced pass's negative reading is what a later ordinary run consults,
  // so the unchanged page is skipped while the feed is still read as usual.
  w.clock.advance(60_000);
  const ordinaryAt = w.clock.now();
  const ordinary = await crawler.run();
  assert.equal(ordinary.ownSitePagesFetched, 0, 'the ordinary run kept the new negative reading');
  assert.deepEqual(ownSitePageGets(siteFixture.server), [postPath, postPath, postPath]);
  assert.equal(siteFixture.server.seen('GET', '/feed').length, 4, 'every pass still read the feed');
  assert.deepEqual((await w.repo.getDiscoveryState()).lastRunAt, ordinaryAt);
  assert.equal((await w.repo.getCrawledPage(post))?.lastExaminedAt.getTime(), negativeAt.getTime());
});

test('a forced run still follows paginated feeds and re-checks each page fallback own-site page', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed?page=1"></head><body></body></html>',
  );
  const firstPath = '/posts/page-one';
  const secondPath = '/posts/page-two';
  siteFixture.page(
    '/feed?page=1',
    feedPage([hEntry(siteFixture.origin, firstPath)], '/feed?page=2'),
  );
  siteFixture.page(
    '/feed?page=2',
    feedPage([hEntry(siteFixture.origin, secondPath, { syndication: [COPY_2] })]),
  );
  siteFixture.page(firstPath, '<!doctype html><html><body>no links yet</body></html>');

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  const crawler = await crawlerFor(siteFixture, w);
  await crawler.run();
  assert.deepEqual(ownSitePageGets(siteFixture.server), [firstPath]);
  assert.equal(siteFixture.server.seen('GET', '/feed?page=1').length, 1);
  assert.equal(siteFixture.server.seen('GET', '/feed?page=2').length, 1);
  assert.deepEqual(
    (await w.repo.listSyndicationMappings({ activeOnly: true })).map((mapping) => [
      mapping.ownSiteUrl,
      mapping.siloCopyUrl,
    ]),
    [[`${siteFixture.origin}${secondPath}`, COPY_2]],
  );

  siteFixture.page(
    firstPath,
    '<!doctype html><html><body><article class="h-entry">' +
      `<a class="u-syndication" href="${COPY_1}">copy</a>` +
      '</article></body></html>',
  );
  await crawler.run({ force: true });
  assert.deepEqual(
    ownSitePageGets(siteFixture.server),
    [firstPath, firstPath],
    'the forced pass re-fetched the paged feed page fallback own-site page',
  );
  assert.equal(siteFixture.server.seen('GET', '/feed?page=1').length, 2);
  assert.equal(siteFixture.server.seen('GET', '/feed?page=2').length, 2);
  assert.deepEqual(
    (await w.repo.listSyndicationMappings({ activeOnly: true }))
      .map((mapping) => [mapping.ownSiteUrl, mapping.siloCopyUrl])
      .sort(),
    [
      [`${siteFixture.origin}${firstPath}`, COPY_1],
      [`${siteFixture.origin}${secondPath}`, COPY_2],
    ].sort(),
  );
});

test('an alternate RSS feed is parsed and a Link header rel=next pages it', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head>' +
      '<link rel="alternate" type="application/rss+xml" href="/rss">' +
      '</head><body></body></html>',
  );
  const rssItem = (path: string, copy: string): string =>
    `<item><title>Post</title><link>${siteFixture.origin}${path}</link>` +
    `<syndication>${copy}</syndication>` +
    '<pubDate>Fri, 02 Jan 2026 00:00:00 GMT</pubDate></item>';
  siteFixture.page('/rss', {
    headers: {
      'content-type': 'application/rss+xml',
      link: '</rss?page=2>; rel="next"',
    },
    body: '<?xml version="1.0"?><rss version="2.0"><channel><title>Posts</title>' +
      rssItem('/posts/rss-one', COPY_1) +
      '</channel></rss>',
  });
  siteFixture.page('/rss?page=2', {
    headers: { 'content-type': 'application/rss+xml' },
    body: '<?xml version="1.0"?><rss version="2.0"><channel><title>Posts</title>' +
      rssItem('/posts/rss-two', COPY_2) +
      '</channel></rss>',
  });

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  await (await crawlerFor(siteFixture, w)).run();

  const mappings = await w.repo.listSyndicationMappings({ activeOnly: true });
  assert.deepEqual(
    mappings.map((mapping) => [mapping.ownSiteUrl, mapping.siloCopyUrl]).sort(),
    [
      [`${siteFixture.origin}/posts/rss-one`, COPY_1],
      [`${siteFixture.origin}/posts/rss-two`, COPY_2],
    ].sort(),
  );
});

test('a feed that needs paging is followed through rel=next, with every page processed', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed?page=1"></head><body></body></html>',
  );
  siteFixture.page(
    '/feed?page=1',
    feedPage(
      [hEntry(siteFixture.origin, '/posts/one', { syndication: [COPY_1] })],
      '/feed?page=2',
    ),
  );
  siteFixture.page(
    '/feed?page=2',
    feedPage([hEntry(siteFixture.origin, '/posts/two', { syndication: [COPY_2] })]),
  );

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  await (await crawlerFor(siteFixture, w)).run();

  const mappings = await w.repo.listSyndicationMappings({ activeOnly: true });
  assert.deepEqual(
    mappings.map((mapping) => [mapping.ownSiteUrl, mapping.siloCopyUrl]).sort(),
    [
      [`${siteFixture.origin}/posts/one`, COPY_1],
      [`${siteFixture.origin}/posts/two`, COPY_2],
    ].sort(),
  );
  assert.equal(siteFixture.server.seen('GET', '/feed?page=1').length, 1);
  assert.equal(siteFixture.server.seen('GET', '/feed?page=2').length, 1);
});

test('feed parsing runs on a worker thread, leaving a concurrently served source page responsive', async (t) => {
  const siteFixture = await site(t);
  siteFixture.page(
    '/',
    '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
  );
  // Many entries sharing one own-site URL make the parse large while the crawler
  // still has only one mapping to write. The parser therefore spends real CPU
  // without the test also becoming a bulk database benchmark.
  const repeated = hEntry(siteFixture.origin, '/posts/large', { syndication: [COPY_1] });
  const entryCount = 8_000;
  siteFixture.page(
    '/feed',
    feedPage(Array(entryCount).fill(repeated)),
  );

  let localBaseUrl = '';
  const sourcePage = (): RenderedSourcePage => ({
    opaqueId: 'one',
    sourceUrl: 'https://public.example/i/one',
    state: 'live',
    statusCode: 200,
    contentType: 'text/html; charset=utf-8',
    html: '<!doctype html><html><body>still responsive</body></html>',
    etag: '"one"',
  });
  const http = new LuigiHttpServer({
    pipeline: { renderSourcePage: async () => sourcePage() },
    host: '127.0.0.1',
    port: 0,
  });
  t.after(() => http.close());
  const bound = await http.start();
  localBaseUrl = `http://127.0.0.1:${bound.port}`;

  const w = await walkthrough({ ownSites: ['127.0.0.1'] });
  const crawler = await crawlerFor(siteFixture, w, {
    fetch: loopbackFetch(32_000_000),
  });

  let probing = true;
  let maxProbeMs = 0;
  const probe = (async () => {
    while (probing) {
      const started = performance.now();
      const response = await fetch(`${localBaseUrl}/i/one`);
      await response.text();
      maxProbeMs = Math.max(maxProbeMs, performance.now() - started);
      await delay(2);
    }
  })();

  const startedCrawl = performance.now();
  let crawlFailed: unknown;
  let crawlResult: Awaited<ReturnType<DiscoveryCrawler['run']>> | undefined;
  try {
    crawlResult = await crawler.run();
  } catch (error) {
    crawlFailed = error;
  } finally {
    probing = false;
    await probe;
  }
  if (crawlFailed !== undefined) throw crawlFailed;
  assert.ok(crawlResult !== undefined);
  const crawlMs = performance.now() - startedCrawl;

  assert.ok(crawlMs > 50, `the large feed took ${crawlMs.toFixed(1)}ms to parse`);
  assert.ok(
    maxProbeMs < Math.max(100, crawlMs / 2),
    `a source page took up to ${maxProbeMs.toFixed(1)}ms while the feed was parsed`,
  );
  const mappings = await w.repo.listSyndicationMappings({ activeOnly: true });
  assert.equal(mappings.length, 1);
  assert.equal(mappings[0]?.siloCopyUrl, COPY_1);
});
