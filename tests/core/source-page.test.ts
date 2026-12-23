import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mf2 } from 'microformats-parser';

import type { InteractionType } from '../../src/core/interaction-types.ts';
import { INTERACTION_TYPES, MF2_PROPERTY } from '../../src/core/interaction-types.ts';
import type { SourcePageView } from '../../src/core/source-page.ts';
import { sourcePageEtag, sourcePagePresentation } from '../../src/core/source-page.ts';
import { renderSourcePageHtml } from '../../src/http/source-page-renderer.ts';
import { SOURCE_URL, sourcePageView as view } from '../support/fixtures/source-page.ts';
import {
  attributeOf,
  attributesOf,
  attributesOfTag,
  canonicalOf,
  elementsOf,
  elementsOfTag,
  elementsWithClass,
  entryUrlAnchors,
  hasClass,
  hasElementWithClass,
  refreshContentOf,
  refreshDestinationOf,
  textOf,
  titleOf,
  visibleBodyTextOf,
} from '../support/assertions/html-dom.ts';

/** The shared runtime path: core builds the model, the web layer renders it. */
function renderSourcePage(page: SourcePageView): string {
  return renderSourcePageHtml(sourcePagePresentation(page));
}

function hasRobotsNoindex(html: string): boolean {
  return attributesOfTag(html, 'meta').some(
    (meta) => (meta['name'] ?? '').toLowerCase() === 'robots' && meta['content'] === 'noindex',
  );
}

function linkHrefsOf(html: string): string[] {
  return attributesOfTag(html, 'a').flatMap((anchor) =>
    anchor['href'] === undefined ? [] : [anchor['href']],
  );
}

function propertiesOf(html: string): Record<string, unknown> {
  const parsed = mf2(html, { baseUrl: SOURCE_URL });
  const item = parsed.items[0];
  assert.ok(item !== undefined, 'the page carries an h-entry');
  assert.deepEqual(item.type, ['h-entry']);
  return item.properties;
}

test('core settles every source-page presentation decision before rendering', () => {
  const model = sourcePagePresentation(
    view({
      type: 'like-of',
      authorDisplayName: '  Bob  ',
      authorHandle: '  @bob@fake.example  ',
      authorProfileUrl: 'https://fake.example/@bob',
      authorAvatarUrl: 'https://avatars.example.com/a.jpg',
      siloPermalink: 'https://fake.example/@bob/123',
      body: 'Body',
      targetUrls: ['https://own.example/liked', 'https://own.example/mentioned'],
    }),
  );
  assert.deepEqual(model, {
    sourceUrl: SOURCE_URL,
    title: 'Interaction from Bob',
    state: 'live',
    statusCode: 200,
    destinationUrl: 'https://fake.example/@bob/123',
    destinationHost: 'fake.example',
    refresh: true,
    publishedAt: '2026-02-03T04:05:06.000Z',
    author: {
      name: 'Bob',
      nickname: '@bob@fake.example',
      profileUrl: 'https://fake.example/@bob',
      avatarUrl: 'https://avatars.example.com/a.jpg',
    },
    body: 'Body',
    targets: [
      { url: 'https://own.example/liked', property: 'u-like-of', host: 'own.example' },
      { url: 'https://own.example/mentioned', property: 'u-mention-of', host: 'own.example' },
    ],
  });

  const tombstone = sourcePagePresentation(
    view({
      state: 'tombstone',
      siloPermalink: 'https://fake.example/@bob/123',
      targetUrls: ['https://own.example/post/1'],
    }),
  );
  assert.equal(tombstone.title, 'Interaction from @bob@fake.example (deleted)');
  assert.equal(tombstone.state, 'tombstone');
  assert.equal(tombstone.statusCode, 410);
  assert.equal(tombstone.destinationUrl, SOURCE_URL);
  assert.equal(tombstone.destinationHost, 'luigi.example');
  assert.equal(tombstone.refresh, false);
  assert.equal(tombstone.body, '');
  assert.deepEqual(tombstone.targets, []);

  const fallback = sourcePagePresentation(view());
  assert.equal(fallback.title, 'Interaction from @bob@fake.example');
  assert.equal(fallback.statusCode, 200);
  assert.equal(fallback.destinationUrl, SOURCE_URL);
  assert.equal(fallback.destinationHost, 'luigi.example');
  assert.equal(fallback.refresh, false);
  assert.deepEqual(fallback.author, { name: '@bob@fake.example' });
  assert.deepEqual(fallback.targets, [
    { url: 'https://own.example/post/1', property: 'u-in-reply-to', host: 'own.example' },
  ]);

  const unusableProfiles = sourcePagePresentation(
    view({
      authorDisplayName: '   ',
      authorHandle: '   ',
      authorProfileUrl: 'javascript:alert(1)',
      authorAvatarUrl: '/relative.jpg',
    }),
  );
  assert.deepEqual(unusableProfiles.author, { name: '@bob@fake.example' });
});

test('each interaction type renders as its matching microformats2 property', () => {
  const expected: Readonly<Record<InteractionType, string>> = {
    'in-reply-to': 'in-reply-to',
    'like-of': 'like-of',
    'repost-of': 'repost-of',
    'bookmark-of': 'bookmark-of',
    'mention-of': 'mention-of',
    rsvp: 'rsvp',
  };

  for (const type of INTERACTION_TYPES) {
    const properties = propertiesOf(
      renderSourcePage(view({ type, targetUrls: ['https://own.example/post/1'] })),
    );

    assert.deepEqual(
      properties[expected[type]],
      ['https://own.example/post/1'],
      `${type} renders as ${expected[type]}`,
    );
  }
});

test('the page links every target, the second as a mention', () => {
  const properties = propertiesOf(
    renderSourcePage(
      view({
        type: 'like-of',
        targetUrls: ['https://own.example/liked', 'https://own.example/also-mentioned'],
      }),
    ),
  );

  assert.deepEqual(properties['like-of'], ['https://own.example/liked']);
  assert.deepEqual(properties['mention-of'], ['https://own.example/also-mentioned']);
});

test('a target URL reaches the page exactly as it was computed', () => {
  // Every one of these is a URL a receiver must be able to verify byte for byte:
  // an @ in a path, a percent-escape, a plus, an ampersand, a fragment, a non
  // ASCII path, and a query that looks like an escape.
  const awkward = [
    'https://own.example/@alice/post',
    'https://own.example/post%20with%20spaces',
    'https://own.example/a?x=1&y=%20+2',
    'https://own.example/a?x=1&y=2#frag',
    'https://own.example/über/post',
    'https://own.example/a?x=%2540',
  ];

  for (const target of awkward) {
    const html = renderSourcePage(view({ targetUrls: [target] }));
    // Twice over: the parsed attribute reads as the URL, and the microformats
    // property resolves to the same URL.
    assert.deepEqual(
      elementsWithClass(html, MF2_PROPERTY['in-reply-to']).map((anchor) =>
        attributeOf(anchor, 'href'),
      ),
      [target],
      `parsed href for ${target}`,
    );
    assert.deepEqual(propertiesOf(html)['in-reply-to'], [target], `parsed href for ${target}`);
  }
});

test('the body is text, so nothing a silo sends becomes markup on the page', () => {
  const body = '<script>alert(1)</script> <b>bold</b> & "quoted"';
  const html = renderSourcePage(view({ body }));

  assert.deepEqual(elementsOfTag(html, 'script'), []);
  assert.deepEqual(elementsOfTag(html, 'b'), []);
  assert.deepEqual(
    elementsWithClass(html, 'e-content').map((element) => textOf(element)),
    [body],
  );
  assert.ok(visibleBodyTextOf(html).includes(body), 'the body text parses back verbatim');
});

test('an interaction with no target still renders, naming no page', () => {
  const html = renderSourcePage(view({ targetUrls: [] }));

  assert.equal(propertiesOf(html)['in-reply-to'], undefined);
  assert.ok(hasElementWithClass(html, 'h-entry'));
});

test('a tombstoned page reports gone and links no target', () => {
  const html = renderSourcePage(view({ state: 'tombstone' }));
  const properties = propertiesOf(html);

  assert.equal(properties['in-reply-to'], undefined);
  assert.match(visibleBodyTextOf(html), /deleted on the application/);
  assert.deepEqual(linkHrefsOf(html), [SOURCE_URL]);
  assert.equal(hasRobotsNoindex(html), true);
});

test('a live page with a usable silo permalink identifies and refreshes to it', () => {
  const siloPermalink = 'https://fake.example/@bob/123';
  const html = renderSourcePage(view({ siloPermalink }));
  const properties = propertiesOf(html);

  assert.deepEqual(properties.url, [siloPermalink], 'the entry-level u-url is the silo permalink');
  assert.equal(canonicalOf(html), siloPermalink, 'canonical names the same preferred address');
  assert.equal(refreshContentOf(html), `0;url=${siloPermalink}`, 'the refresh has zero delay');
  assert.equal(refreshDestinationOf(html), siloPermalink);
  assert.deepEqual(entryUrlAnchors(html), [
    { href: siloPermalink, rel: 'nofollow', text: 'fake.example' },
  ]);
  assert.equal(hasRobotsNoindex(html), true);
});

test('a usable silo permalink may be HTTP or HTTPS, is trimmed, and keeps its path, query, and fragment verbatim', () => {
  for (const stored of [
    'http://plain.example/@bob/123?x=1&y=2#top',
    'https://fake.example:8443/@bob/123?single#frag',
    '  https://unreachable.invalid/@bob/123?x=1&y=%20+2#frag  ',
  ]) {
    const trimmedUrl = stored.trim();
    const html = renderSourcePage(view({ siloPermalink: stored }));

    assert.deepEqual(propertiesOf(html).url, [trimmedUrl], stored);
    assert.equal(canonicalOf(html), trimmedUrl, stored);
    assert.equal(refreshDestinationOf(html), trimmedUrl, stored);
    assert.deepEqual(
      entryUrlAnchors(html),
      [{ href: trimmedUrl, rel: 'nofollow', text: new URL(trimmedUrl).host }],
      stored,
    );
  }
});

test('a stored destination that routes back to the same source page never refreshes', () => {
  const sourceUrl = 'https://luigi.example/blog/i/abc';
  const fallback = renderSourcePage(view({ sourceUrl }));

  for (const siloPermalink of [
    sourceUrl,
    `${sourceUrl}?x=1#frag`,
    'https://luigi.example/i/abc',
    'https://luigi.example/i/abc?x=1#frag',
    'https://LUIGI.example:443/i/abc',
    'https://luigi.example./i/abc',
    'https://luigi.example/blog/i/%61bc',
    'https://luigi.example/i/a%62c',
  ]) {
    const html = renderSourcePage(view({ sourceUrl, siloPermalink }));
    assert.equal(html, fallback, JSON.stringify(siloPermalink));
    assert.equal(refreshContentOf(html), undefined, JSON.stringify(siloPermalink));
    assert.equal(canonicalOf(html), sourceUrl, JSON.stringify(siloPermalink));
  }
});

test('percent-encoded opaque-id routes are the same source page', () => {
  const sourceUrl = 'https://luigi.example/i/abc';
  const fallback = renderSourcePage(view({ sourceUrl }));

  for (const siloPermalink of [
    'https://luigi.example/i/%61bc',
    'https://luigi.example/i/a%62c',
    'https://luigi.example/i/%61%62%63',
    'https://luigi.example/i/%61bc?x=1#frag',
  ]) {
    assert.equal(renderSourcePage(view({ sourceUrl, siloPermalink })), fallback, siloPermalink);
  }
});

test('ambiguous stored addresses whose browser resolution differs from standalone parsing are rejected', () => {
  const rootSource = 'https://luigi.example/i/abc';
  const basePathSource = 'https://luigi.example/blog/i/abc';
  const cases: [string, string][] = [
    [rootSource, 'https:/i/abc'],
    [basePathSource, 'https:/i/abc'],
    [basePathSource, 'https:luigi.example/i/abc'],
    [basePathSource, 'https:fake.example/@bob'],
    [rootSource, 'https:fake.example/@bob'],
    [rootSource, 'https:/i/other'],
  ];

  for (const [sourceUrl, siloPermalink] of cases) {
    const html = renderSourcePage(view({ sourceUrl, siloPermalink }));
    assert.equal(html, renderSourcePage(view({ sourceUrl })), `${siloPermalink} against ${sourceUrl}`);
    assert.equal(refreshContentOf(html), undefined, `${siloPermalink} against ${sourceUrl}`);
  }
});

test('third-party and other-page destinations that happen to resemble the source route stay usable', () => {
  const sourceUrl = 'https://luigi.example/blog/i/abc';

  for (const siloPermalink of [
    'https://fake.example/i/abc',
    'https://luigi.example/i/other',
    'https://luigi.example/blog/i/other',
    'https://luigi.example/other/i/abc',
    'https://luigi.example/@bob/1',
  ]) {
    const html = renderSourcePage(view({ sourceUrl, siloPermalink }));
    assert.equal(refreshDestinationOf(html), siloPermalink, siloPermalink);
    assert.equal(canonicalOf(html), siloPermalink, siloPermalink);
    assert.deepEqual(propertiesOf(html).url, [siloPermalink], siloPermalink);
  }
});

test('a same-host destination on another port or scheme is usable when its path matches the source route', () => {
  const sourceUrl = 'https://luigi.example/i/abc';

  for (const siloPermalink of [
    'http://luigi.example/i/abc',
    'https://luigi.example:8443/i/abc',
    'http://luigi.example:8443/i/abc',
  ]) {
    const html = renderSourcePage(view({ sourceUrl, siloPermalink }));
    assert.equal(canonicalOf(html), siloPermalink, siloPermalink);
    assert.equal(refreshDestinationOf(html), siloPermalink, siloPermalink);
    assert.deepEqual(entryUrlAnchors(html), [
      { href: siloPermalink, rel: 'nofollow', text: new URL(siloPermalink).host },
    ], siloPermalink);
  }
});

test('a silo permalink is escaped in link, canonical, and refresh contexts without changing the value a parser reads back', () => {
  const siloPermalink = 'https://fake.example/@bob/1?q="><script>alert(1)</script>&x=1';
  const html = renderSourcePage(view({ siloPermalink }));

  assert.deepEqual(elementsOfTag(html, 'script'), [], 'no silo-controlled string becomes markup');
  assert.equal(canonicalOf(html), siloPermalink);
  assert.equal(refreshDestinationOf(html), siloPermalink);
  assert.deepEqual(
    attributesOfTag(html, 'link').filter((link) => link['rel'] === 'canonical'),
    [{ rel: 'canonical', href: siloPermalink }],
  );
  assert.deepEqual(
    attributesOfTag(html, 'meta').filter((meta) => meta['http-equiv'] === 'refresh'),
    [{ 'http-equiv': 'refresh', content: `0;url=${siloPermalink}` }],
  );
  assert.deepEqual(entryUrlAnchors(html), [
    { href: siloPermalink, rel: 'nofollow', text: 'fake.example' },
  ]);
});

test('a missing or unusable stored silo address falls back to the self-identifying page with no refresh', () => {
  const fallback = renderSourcePage(view());
  const unusable: (string | undefined)[] = [
    undefined,
    '',
    '   ',
    'not a url',
    '/@bob/123',
    '//fake.example/@bob/123',
    'fake.example/@bob/123',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'ftp://fake.example/@bob/123',
    'mailto:bob@fake.example',
    'https://user:secret@fake.example/@bob/123',
    'https://user@fake.example/@bob/123',
    'https://:secret@fake.example/@bob/123',
    SOURCE_URL,
    `${SOURCE_URL}?x=1`,
    `${SOURCE_URL}#frag`,
    'https://LUIGI.example/i/7fK2pQ9vLmZ0aB1cD3eF4g?x=1#frag',
    'https://luigi.example:443/i/7fK2pQ9vLmZ0aB1cD3eF4g',
  ];

  for (const siloPermalink of unusable) {
    const html = renderSourcePage(view({ siloPermalink }));
    assert.equal(html, fallback, JSON.stringify(siloPermalink));
    assert.equal(refreshContentOf(html), undefined, JSON.stringify(siloPermalink));
    assert.equal(canonicalOf(html), SOURCE_URL, JSON.stringify(siloPermalink));
    assert.deepEqual(propertiesOf(html).url, [SOURCE_URL], JSON.stringify(siloPermalink));
    assert.deepEqual(
      entryUrlAnchors(html),
      [{ href: SOURCE_URL, rel: undefined, text: 'luigi.example' }],
      JSON.stringify(siloPermalink),
    );
    assert.equal(
      visibleBodyTextOf(html).includes('Happened on'),
      false,
      JSON.stringify(siloPermalink),
    );
  }
});

test('every interaction type and a targetless live page identify and refresh to the silo permalink', () => {
  const siloPermalink = 'https://fake.example/@bob/77?x=1#frag';
  const cases: { type: InteractionType; targetUrls: string[] }[] = [
    ...INTERACTION_TYPES.map((type) => ({ type, targetUrls: ['https://own.example/post/1'] })),
    { type: 'in-reply-to', targetUrls: [] },
  ];

  for (const { type, targetUrls } of cases) {
    const html = renderSourcePage(view({ type, targetUrls, siloPermalink }));
    const properties = propertiesOf(html);
    assert.deepEqual(properties.url, [siloPermalink], type);
    assert.equal(canonicalOf(html), siloPermalink, type);
    assert.equal(refreshDestinationOf(html), siloPermalink, type);
    if (targetUrls.length === 0) {
      assert.equal(properties['in-reply-to'], undefined, type);
      assert.ok(
        visibleBodyTextOf(html).includes('This interaction names no page on your own sites.'),
        type,
      );
    }
  }
});

test('a tombstone never refreshes to or links a usable stored silo permalink', () => {
  const siloPermalink = 'https://fake.example/@bob/123';
  const tombstone = renderSourcePage(view({ state: 'tombstone', siloPermalink }));

  assert.equal(
    tombstone,
    renderSourcePage(view({ state: 'tombstone' })),
    'a tombstone keeps its established self-identifying shape',
  );
  assert.equal(refreshContentOf(tombstone), undefined);
  assert.equal(canonicalOf(tombstone), SOURCE_URL);
  assert.deepEqual(propertiesOf(tombstone).url, [SOURCE_URL]);
  assert.equal(
    linkHrefsOf(tombstone).includes(siloPermalink),
    false,
    'no silo link or host text appears',
  );
  assert.equal(visibleBodyTextOf(tombstone).includes('@bob/123'), false);
  assert.deepEqual(entryUrlAnchors(tombstone), [
    { href: SOURCE_URL, rel: undefined, text: 'luigi.example' },
  ]);
  assert.equal(visibleBodyTextOf(tombstone).includes('Happened on'), false);
  assert.equal(linkHrefsOf(tombstone).includes('https://own.example/post/1'), false);
  assert.match(visibleBodyTextOf(tombstone), /deleted on the application/);
});

/** The nested h-card the microformats parser finds in the author property. */
function authorPropertiesOf(html: string): Record<string, unknown[]> {
  const parsed = mf2(html, { baseUrl: SOURCE_URL });
  const item = parsed.items[0];
  assert.ok(item !== undefined);
  const author = item.properties.author?.[0] as
    | { type?: unknown; properties?: Record<string, unknown[]> }
    | undefined;
  assert.ok(author !== undefined && author.properties !== undefined, 'the author is a nested h-card');
  assert.deepEqual(author.type, ['h-card']);
  return author.properties;
}

function linkedNameAnchors(html: string) {
  return elementsOfTag(html, 'a').filter(
    (anchor) => hasClass(anchor, 'u-url') && hasClass(anchor, 'p-name'),
  );
}

test('an author profile renders as p-name, p-nickname and a linked u-url in the h-card', () => {
  const html = renderSourcePage(
    view({
      authorDisplayName: 'Bob B.',
      authorHandle: '@bob@fake.example',
      authorProfileUrl: 'https://fake.example/@bob',
    }),
  );
  const author = authorPropertiesOf(html);

  assert.deepEqual(author.name, ['Bob B.']);
  assert.deepEqual(author.nickname, ['@bob@fake.example']);
  assert.deepEqual(author.url, ['https://fake.example/@bob']);
  const links = linkedNameAnchors(html);
  assert.equal(links.length, 1);
  assert.equal(attributeOf(links[0]!, 'href'), 'https://fake.example/@bob');
});

test('the visible author falls back through display name, handle, then identity', () => {
  const identityOnly = renderSourcePage(
    view({ authorDisplayName: '   ', authorHandle: '', authorProfileUrl: '' }),
  );
  assert.deepEqual(authorPropertiesOf(identityOnly).name, ['@bob@fake.example']);

  const handleOnly = renderSourcePage(view({ authorHandle: '  @bob@fake.example  ' }));
  assert.deepEqual(authorPropertiesOf(handleOnly).name, ['@bob@fake.example']);
  assert.equal(authorPropertiesOf(handleOnly).nickname, undefined, 'the name is not repeated');

  const named = renderSourcePage(
    view({ authorDisplayName: '  Bob  ', authorHandle: '  @bob@fake.example  ' }),
  );
  assert.deepEqual(authorPropertiesOf(named).name, ['Bob']);
  assert.deepEqual(authorPropertiesOf(named).nickname, ['@bob@fake.example']);
  assert.deepEqual(authorPropertiesOf(named).url, undefined, 'a name alone is plain text');
});

test('a handle equal to the display name is omitted', () => {
  const html = renderSourcePage(view({ authorDisplayName: 'Bob', authorHandle: '  Bob  ' }));

  assert.deepEqual(authorPropertiesOf(html).name, ['Bob']);
  assert.equal(authorPropertiesOf(html).nickname, undefined);
  assert.deepEqual(elementsWithClass(html, 'p-nickname'), []);
});

test('only an absolute http(s) profile URL makes the name a link', () => {
  for (const profileUrl of [
    'javascript:alert(1)',
    'ftp://fake.example/@bob',
    '/@bob',
    'not a url',
    '',
    '   ',
  ]) {
    const html = renderSourcePage(
      view({ authorDisplayName: 'Bob', authorProfileUrl: profileUrl }),
    );
    const author = authorPropertiesOf(html);
    assert.deepEqual(author.name, ['Bob']);
    assert.equal(author.url, undefined, `${profileUrl} is ignored`);
    assert.equal(
      linkHrefsOf(html).some((href) => href.startsWith('javascript:')),
      false,
    );
    assert.equal(linkedNameAnchors(html).length, 0, 'the plain name is not a link');
  }

  for (const profileUrl of ['http://fake.example/@bob', 'https://fake.example/@bob']) {
    const author = authorPropertiesOf(
      renderSourcePage(view({ authorDisplayName: 'Bob', authorProfileUrl: profileUrl })),
    );
    assert.deepEqual(author.url, [profileUrl]);
  }
});

test('profile values are escaped as text and attributes and never become markup', () => {
  const name = `<script>alert("x")</script> & 'friends'`;
  const handle = `<b>@bob</b> & "co"`;
  const profileUrl = 'https://fake.example/@bob?x=1&y=2';
  const html = renderSourcePage(
    view({
      authorDisplayName: name,
      authorHandle: handle,
      authorProfileUrl: profileUrl,
    }),
  );

  assert.deepEqual(elementsOfTag(html, 'script'), []);
  assert.deepEqual(elementsOfTag(html, 'b'), []);
  assert.deepEqual(
    elementsOfTag(html, 'a').filter((anchor) => hasClass(anchor, 'p-name')).map((anchor) => attributeOf(anchor, 'href')),
    [profileUrl],
    'the profile URL parses back verbatim from the attribute',
  );
  assert.equal(
    titleOf(html),
    `Interaction from ${name}`,
    'the title is escaped as text and parses back verbatim',
  );
  assert.deepEqual(elementsOfTag(html, 'script'), [], 'no markup element appears in the title');

  const author = authorPropertiesOf(html);
  assert.deepEqual(author.name, [name]);
  assert.deepEqual(author.nickname, [handle]);
  assert.deepEqual(author.url, [profileUrl]);
});

test('live and tombstoned titles use the same visible-name fallback', () => {
  assert.equal(
    titleOf(renderSourcePage(view({ authorDisplayName: 'Bob' }))),
    'Interaction from Bob',
  );
  assert.equal(
    titleOf(renderSourcePage(view({ authorDisplayName: 'Bob', authorHandle: '@bob' }))),
    'Interaction from Bob',
  );
  assert.equal(
    titleOf(renderSourcePage(view({ authorDisplayName: '  ', authorHandle: '@bob' }))),
    'Interaction from @bob',
  );
  assert.equal(titleOf(renderSourcePage(view())), 'Interaction from @bob@fake.example');

  const tombstone = renderSourcePage(
    view({ state: 'tombstone', authorDisplayName: 'Bob', authorHandle: '@bob' }),
  );
  assert.equal(titleOf(tombstone), 'Interaction from Bob (deleted)');
  assert.deepEqual(authorPropertiesOf(tombstone).name, ['Bob']);
  assert.match(visibleBodyTextOf(tombstone), /was deleted on the application/);
  assert.equal(linkHrefsOf(tombstone).includes('https://own.example/post/1'), false);
});

test('a profile change produces a different ETag over the exact rendered bytes', () => {
  const original = renderSourcePage(view());
  const renamed = renderSourcePage(view({ authorDisplayName: 'Bob' }));
  const renamedAgain = renderSourcePage(view({ authorDisplayName: 'Bobby' }));
  const relinked = renderSourcePage(
    view({ authorDisplayName: 'Bobby', authorProfileUrl: 'https://fake.example/@bobby' }),
  );

  assert.notEqual(renamed, original);
  assert.notEqual(sourcePageEtag(renamed), sourcePageEtag(original));
  assert.notEqual(sourcePageEtag(renamedAgain), sourcePageEtag(renamed));
  assert.notEqual(sourcePageEtag(relinked), sourcePageEtag(renamedAgain));
  assert.equal(sourcePageEtag(renamedAgain), sourcePageEtag(renamedAgain));
});

test('exact target links and existing h-entry properties survive a profile', () => {
  const awkward = 'https://own.example/a?x=1&y=%20+2#frag';
  const siloPermalink = 'https://fake.example/@bob/123';
  const html = renderSourcePage(
    view({
      authorDisplayName: 'Bob',
      authorHandle: '@bob',
      authorProfileUrl: 'https://fake.example/@bob',
      targetUrls: [awkward],
      siloPermalink,
    }),
  );
  const properties = propertiesOf(html);

  assert.deepEqual(properties['in-reply-to'], [awkward]);
  assert.deepEqual(properties.url, [siloPermalink]);
  assert.deepEqual(properties.published, ['2026-02-03T04:05:06.000Z']);
  assert.deepEqual(authorPropertiesOf(html).url, ['https://fake.example/@bob']);
  assert.equal(titleOf(html), 'Interaction from Bob');
  assert.equal(hasRobotsNoindex(html), true);
  assert.deepEqual(
    elementsWithClass(html, 'e-content').map((element) => textOf(element)),
    ['What a lovely post.'],
  );
  assert.deepEqual(
    elementsWithClass(html, MF2_PROPERTY['in-reply-to']).map((anchor) =>
      attributeOf(anchor, 'href'),
    ),
    [awkward],
  );
});

test('the ETag follows the final bytes when the stored silo address changes the page form', () => {
  const fallback = renderSourcePage(view());
  const firstSilo = renderSourcePage(view({ siloPermalink: 'https://fake.example/@bob/1' }));
  const secondSilo = renderSourcePage(view({ siloPermalink: 'https://fake.example/@bob/2' }));
  const sameTrimmed = renderSourcePage(view({ siloPermalink: '  https://fake.example/@bob/1  ' }));

  assert.notEqual(firstSilo, fallback);
  assert.notEqual(sourcePageEtag(firstSilo), sourcePageEtag(fallback));
  assert.notEqual(sourcePageEtag(secondSilo), sourcePageEtag(firstSilo));
  assert.equal(sameTrimmed, firstSilo, 'trimming the stored value renders identical bytes');
  assert.equal(sourcePageEtag(sameTrimmed), sourcePageEtag(firstSilo));
});

test('a stored avatar URL renders as img.u-photo inside the author h-card alongside the profile text', () => {
  const html = renderSourcePage(
    view({
      authorDisplayName: 'Bob B.',
      authorHandle: '@bob@fake.example',
      authorProfileUrl: 'https://fake.example/@bob',
      authorAvatarUrl: 'https://avatars.example.com/avatars/abc123.jpg',
    }),
  );
  const author = authorPropertiesOf(html);
  assert.deepEqual(author['photo'], ['https://avatars.example.com/avatars/abc123.jpg']);
  assert.deepEqual(author['name'], ['Bob B.']);
  assert.deepEqual(author['nickname'], ['@bob@fake.example']);
  assert.deepEqual(author['url'], ['https://fake.example/@bob']);

  const elements = elementsOf(html);
  const link = elements.find(
    (element) =>
      element.tagName === 'a' && hasClass(element, 'u-url') && hasClass(element, 'p-name'),
  );
  assert.ok(link !== undefined, 'the author name is the profile link');
  assert.equal(attributeOf(link, 'href'), 'https://fake.example/@bob');
  const photos = elements.filter((element) => hasClass(element, 'u-photo'));
  assert.equal(photos.length, 1);
  const photo = photos[0]!;
  assert.equal(attributeOf(photo, 'src'), 'https://avatars.example.com/avatars/abc123.jpg');
  assert.equal(photo.parentNode, link, 'both the avatar and the name are inside the profile link');
  assert.equal(propertiesOf(html)['photo'], undefined, 'u-photo belongs to the nested h-card');
});

test('an avatar without a valid profile URL stays unlinked beside the plain p-name', () => {
  const html = renderSourcePage(
    view({
      authorDisplayName: 'Bob',
      authorHandle: '@bob@fake.example',
      authorAvatarUrl: 'https://avatars.example.com/a.jpg',
    }),
  );
  const author = authorPropertiesOf(html);
  assert.deepEqual(author.photo, ['https://avatars.example.com/a.jpg']);
  assert.deepEqual(author.name, ['Bob']);
  assert.deepEqual(author.nickname, ['@bob@fake.example']);
  assert.equal(author.url, undefined);
  const photos = elementsWithClass(html, 'u-photo');
  assert.equal(photos.length, 1);
  assert.equal(attributeOf(photos[0]!, 'src'), 'https://avatars.example.com/a.jpg');
  assert.deepEqual(
    elementsWithClass(html, 'p-name').map((element) => element.tagName),
    ['span'],
    'the plain author name is not a link',
  );
  assert.deepEqual(linkedNameAnchors(html), []);

  for (const authorProfileUrl of ['javascript:alert(1)', '/@bob', 'not a url']) {
    const unlinked = renderSourcePage(
      view({
        authorDisplayName: 'Bob',
        authorProfileUrl,
        authorAvatarUrl: 'https://avatars.example.com/a.jpg',
      }),
    );
    const parsed = authorPropertiesOf(unlinked);
    assert.deepEqual(parsed.photo, ['https://avatars.example.com/a.jpg']);
    assert.deepEqual(parsed.name, ['Bob']);
    assert.equal(parsed.url, undefined);
    assert.deepEqual(linkedNameAnchors(unlinked), []);
  }
});

test('a linked avatar and name are escaped as text and attributes and still parse as the exact values', () => {
  const name = 'Bob "quote" <img src=x onerror=alert(1)> & friends';
  const profileUrl = 'https://fake.example/@bob?x=1&y=2';
  const avatarUrl = 'https://avatars.example.com/a.jpg?x=1&y="quoted"';
  const html = renderSourcePage(
    view({
      authorDisplayName: name,
      authorProfileUrl: profileUrl,
      authorAvatarUrl: avatarUrl,
    }),
  );

  assert.deepEqual(elementsOfTag(html, 'script'), []);
  assert.deepEqual(elementsOfTag(html, 'img').map(attributesOf), [
    { class: 'u-photo', src: avatarUrl, alt: '' },
  ], 'the only image is the avatar with the exact source URL');
  assert.deepEqual(
    linkedNameAnchors(html).map((anchor) => attributeOf(anchor, 'href')),
    [profileUrl],
    'the profile link parses back to the exact URL',
  );

  const author = authorPropertiesOf(html);
  assert.deepEqual(author.name, [name]);
  assert.deepEqual(author.url, [profileUrl]);
  assert.deepEqual(author.photo, [avatarUrl]);
  assert.equal(linkedNameAnchors(html).length, 1);
});

test('an absent, empty, or non-http(s) avatar URL renders no image element', () => {
  const withoutAvatar = renderSourcePage(view({ authorDisplayName: 'Bob' }));
  assert.deepEqual(attributesOfTag(withoutAvatar, 'img'), []);
  assert.deepEqual(elementsWithClass(withoutAvatar, 'u-photo'), []);
  for (const authorAvatarUrl of ['', '   ', 'javascript:alert(1)', 'data:image/png;base64,AAAA', '/relative.jpg']) {
    const html = renderSourcePage(view({ authorDisplayName: 'Bob', authorAvatarUrl }));
    assert.deepEqual(attributesOfTag(html, 'img'), [], JSON.stringify(authorAvatarUrl));
    assert.deepEqual(elementsWithClass(html, 'u-photo'), [], JSON.stringify(authorAvatarUrl));
    assert.equal(html, withoutAvatar, 'an unusable avatar leaves the page byte-identical');
  }
});

test('avatar URLs are escaped as attribute values and survive a tombstone with the author card', () => {
  const awkward = 'https://avatars.example.com/a.jpg?x=1&y="quoted"';
  const html = renderSourcePage(
    view({ authorDisplayName: 'Bob', authorAvatarUrl: awkward, state: 'tombstone' }),
  );
  assert.deepEqual(elementsOfTag(html, 'img').map(attributesOf), [
    { class: 'u-photo', src: awkward, alt: '' },
  ]);
  assert.deepEqual(authorPropertiesOf(html)['photo'], [awkward]);
  assert.equal(titleOf(html), 'Interaction from Bob (deleted)');
  assert.match(visibleBodyTextOf(html), /was deleted on the application/);
});

test('adding an avatar changes the ETag over the exact rendered bytes', () => {
  const before = renderSourcePage(view({ authorDisplayName: 'Bob' }));
  const after = renderSourcePage(
    view({ authorDisplayName: 'Bob', authorAvatarUrl: 'https://avatars.example.com/a.jpg' }),
  );
  assert.notEqual(sourcePageEtag(before), sourcePageEtag(after));
  assert.equal(sourcePageEtag(after), sourcePageEtag(after));
});
