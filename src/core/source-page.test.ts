import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mf2 } from 'microformats-parser';
import { parse } from 'parse5';

import type { InteractionType } from './interaction-types.ts';
import { INTERACTION_TYPES } from './interaction-types.ts';
import {
  renderSourcePage,
  renderUnavailableSourcePage,
  sourcePageEtag,
  type SourcePageView,
} from './source-page.ts';

const SOURCE_URL = 'https://luigi.example/i/7fK2pQ9vLmZ0aB1cD3eF4g';

function view(overrides: Partial<SourcePageView> = {}): SourcePageView {
  return {
    sourceUrl: SOURCE_URL,
    kind: 'in-reply-to',
    body: 'What a lovely post.',
    authorIdentity: '@bob@fake.example',
    publishedAt: new Date('2026-02-03T04:05:06.000Z'),
    targetUrls: ['https://own.example/post/1'],
    state: 'live',
    ...overrides,
  };
}

function propertiesOf(html: string): Record<string, unknown> {
  const parsed = mf2(html, { baseUrl: SOURCE_URL });
  const item = parsed.items[0];
  assert.ok(item !== undefined, 'the page carries an h-entry');
  assert.deepEqual(item.type, ['h-entry']);
  return item.properties;
}

interface TreeNode {
  nodeName?: string;
  tagName?: string;
  value?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: TreeNode[];
}

function parsedTree(html: string): TreeNode {
  return parse(html) as unknown as TreeNode;
}

function attributeOf(node: TreeNode, name: string): string | undefined {
  return node.attrs?.find((attribute) => attribute.name === name)?.value;
}

function classesOf(node: TreeNode): string[] {
  return (attributeOf(node, 'class') ?? '').split(/\s+/).filter((name) => name !== '');
}

function textOf(node: TreeNode): string {
  if (node.nodeName === '#text') return node.value ?? '';
  return (node.childNodes ?? []).map(textOf).join('');
}

/** The attributes parse5 read back for every element with this tag name. */
function attributesOfTag(html: string, tagName: string): Record<string, string>[] {
  const found: Record<string, string>[] = [];
  const visit = (node: TreeNode): void => {
    if (node.tagName === tagName) {
      found.push(Object.fromEntries((node.attrs ?? []).map((a) => [a.name, a.value])));
    }
    for (const child of node.childNodes ?? []) visit(child);
  };
  visit(parsedTree(html));
  return found;
}

function elementsWithClass(html: string, className: string): TreeNode[] {
  const found: TreeNode[] = [];
  const visit = (node: TreeNode): void => {
    if (classesOf(node).includes(className)) found.push(node);
    for (const child of node.childNodes ?? []) visit(child);
  };
  visit(parsedTree(html));
  return found;
}

function elementsOfTag(html: string, tagName: string): TreeNode[] {
  const found: TreeNode[] = [];
  const visit = (node: TreeNode): void => {
    if (node.tagName === tagName) found.push(node);
    for (const child of node.childNodes ?? []) visit(child);
  };
  visit(parsedTree(html));
  return found;
}

function styleTextOf(html: string): string {
  const styles = elementsOfTag(html, 'style');
  assert.equal(styles.length, 1, 'the page carries one inline style element');
  return textOf(styles[0] as TreeNode);
}

function viewportContentOf(html: string): string | undefined {
  const viewports = attributesOfTag(html, 'meta').filter(
    (meta) => (meta.name ?? '').toLowerCase() === 'viewport',
  );
  assert.equal(viewports.length, 1, 'the page carries one viewport declaration');
  return viewports[0]?.content;
}

function visibleBodyTextOf(html: string): string {
  const bodies = elementsOfTag(html, 'body');
  assert.equal(bodies.length, 1, 'the page has one body');
  return textOf(bodies[0] as TreeNode).replace(/\s+/g, ' ').trim();
}

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

function colourOf(value: string | undefined): Rgb | undefined {
  if (value === undefined) return undefined;
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim());
  if (match === null) return undefined;
  const hex = match[1] ?? '';
  const full = hex.length === 3 ? [...hex].map((digit) => digit + digit).join('') : hex;
  return {
    r: Number.parseInt(full.slice(0, 2), 16),
    g: Number.parseInt(full.slice(2, 4), 16),
    b: Number.parseInt(full.slice(4, 6), 16),
  };
}

function relativeLuminance(colour: Rgb): number {
  const channel = (value: number): number => {
    const scaled = value / 255;
    return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(colour.r) + 0.7152 * channel(colour.g) + 0.0722 * channel(colour.b);
}

function contrastRatio(first: Rgb, second: Rgb): number {
  const lighter = Math.max(relativeLuminance(first), relativeLuminance(second));
  const darker = Math.min(relativeLuminance(first), relativeLuminance(second));
  return (lighter + 0.05) / (darker + 0.05);
}

function customPropertiesOf(scope: string): Map<string, string> {
  const blocks = [...scope.matchAll(/:root\s*\{([^}]*)\}/g)];
  assert.ok(blocks.length > 0, 'the colour scope has a :root block');
  const properties = new Map<string, string>();
  for (const declaration of (blocks[0]?.[1] ?? '').split(';')) {
    const match = /^\s*(--[\w-]+)\s*:\s*([\s\S]+?)\s*$/.exec(declaration);
    if (match !== null) properties.set(match[1] ?? '', match[2] ?? '');
  }
  return properties;
}

function canonicalOf(html: string): string {
  const canonical = attributesOfTag(html, 'link').filter((link) => link.rel === 'canonical');
  assert.equal(canonical.length, 1, 'the page has one canonical link');
  const href = canonical[0]?.href;
  assert.ok(href !== undefined, 'the canonical link has an href');
  return href;
}

function refreshContentOf(html: string): string | undefined {
  const refreshes = attributesOfTag(html, 'meta').filter(
    (meta) => (meta['http-equiv'] ?? '').toLowerCase() === 'refresh',
  );
  assert.ok(refreshes.length <= 1, 'the page carries at most one refresh declaration');
  return refreshes[0]?.content;
}

function refreshDestinationOf(html: string): string | undefined {
  const content = refreshContentOf(html);
  if (content === undefined) return undefined;
  const match = /^0;url=(.*)$/.exec(content);
  assert.ok(match !== null, `the refresh has zero delay and a destination: ${content}`);
  return match[1];
}

/** Every visible entry-level u-url anchor, skipping the nested author h-card. */
function entryUrlAnchors(html: string): { href: string; rel: string | undefined; text: string }[] {
  const found: { href: string; rel: string | undefined; text: string }[] = [];
  const visit = (node: TreeNode): void => {
    if (classesOf(node).includes('h-card')) return;
    if (node.tagName === 'a' && classesOf(node).includes('u-url')) {
      found.push({
        href: attributeOf(node, 'href') ?? '',
        rel: attributeOf(node, 'rel'),
        text: textOf(node),
      });
    }
    for (const child of node.childNodes ?? []) visit(child);
  };
  visit(parsedTree(html));
  return found;
}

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
      renderSourcePage(view({ kind: type, targetUrls: ['https://own.example/post/1'] })),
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
        kind: 'like-of',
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
    // Twice over: the attribute reads as the URL, and a parser resolves it to
    // the same URL.
    assert.ok(html.includes(`href="${target.replace(/&/g, '&amp;')}"`), `raw href for ${target}`);
    assert.deepEqual(propertiesOf(html)['in-reply-to'], [target], `parsed href for ${target}`);
  }
});

test('the body is text, so nothing a silo sends becomes markup on the page', () => {
  const html = renderSourcePage(view({ body: '<script>alert(1)</script> <b>bold</b>' }));

  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('&lt;b&gt;bold&lt;/b&gt;'));
});

test('an interaction with no target still renders, naming no page', () => {
  const html = renderSourcePage(view({ targetUrls: [] }));

  assert.equal(propertiesOf(html)['in-reply-to'], undefined);
  assert.ok(html.includes('h-entry'));
});

test('a tombstoned page reports gone and links no target', () => {
  const html = renderSourcePage(view({ state: 'tombstone' }));
  const properties = propertiesOf(html);

  assert.equal(properties['in-reply-to'], undefined);
  assert.match(html, /deleted on the application/);
  assert.ok(!html.includes('href="https://own.example/post/1"'));
});

test('a live page with a usable silo permalink identifies and refreshes to it', () => {
  const siloUrl = 'https://fake.example/@bob/123';
  const html = renderSourcePage(view({ siloUrl }));
  const properties = propertiesOf(html);

  assert.deepEqual(properties.url, [siloUrl], 'the entry-level u-url is the silo permalink');
  assert.equal(canonicalOf(html), siloUrl, 'canonical names the same preferred address');
  assert.equal(refreshContentOf(html), `0;url=${siloUrl}`, 'the refresh has zero delay');
  assert.equal(refreshDestinationOf(html), siloUrl);
  assert.deepEqual(entryUrlAnchors(html), [
    { href: siloUrl, rel: 'nofollow', text: 'fake.example' },
  ]);
  assert.ok(
    html.includes(
      '<p>Happened on <a class="u-url" href="https://fake.example/@bob/123" rel="nofollow">fake.example</a>.</p>',
    ),
    'the existing Happened on anchor is promoted to the entry u-url',
  );
  assert.equal(html.includes(`href="${SOURCE_URL}"`), false, 'the standalone self anchor is gone');
  assert.equal(html.includes(`rel="canonical" href="${SOURCE_URL}"`), false);
  assert.ok(html.includes('<meta name="robots" content="noindex">'));
});

test('a usable silo permalink may be HTTP or HTTPS, is trimmed, and keeps its path, query, and fragment verbatim', () => {
  for (const stored of [
    'http://plain.example/@bob/123?x=1&y=2#top',
    'https://fake.example:8443/@bob/123?single#frag',
    '  https://unreachable.invalid/@bob/123?x=1&y=%20+2#frag  ',
  ]) {
    const trimmedUrl = stored.trim();
    const html = renderSourcePage(view({ siloUrl: stored }));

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

test('a silo permalink is escaped in link, canonical, and refresh contexts without changing the value a parser reads back', () => {
  const siloUrl = 'https://fake.example/@bob/1?q="><script>alert(1)</script>&x=1';
  const escaped = siloUrl
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  const html = renderSourcePage(view({ siloUrl }));

  assert.equal(html.includes('<script>'), false, 'no silo-controlled string becomes markup');
  assert.equal(canonicalOf(html), siloUrl);
  assert.equal(refreshDestinationOf(html), siloUrl);
  assert.ok(html.includes(`<link rel="canonical" href="${escaped}">`));
  assert.ok(html.includes(`<meta http-equiv="refresh" content="0;url=${escaped}">`));
  assert.ok(html.includes(`<a class="u-url" href="${escaped}" rel="nofollow">fake.example</a>`));
  assert.deepEqual(entryUrlAnchors(html), [
    { href: siloUrl, rel: 'nofollow', text: 'fake.example' },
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

  for (const siloUrl of unusable) {
    const html = renderSourcePage(view({ siloUrl }));
    assert.equal(html, fallback, JSON.stringify(siloUrl));
    assert.equal(refreshContentOf(html), undefined, JSON.stringify(siloUrl));
    assert.equal(canonicalOf(html), SOURCE_URL, JSON.stringify(siloUrl));
    assert.deepEqual(propertiesOf(html).url, [SOURCE_URL], JSON.stringify(siloUrl));
    assert.deepEqual(
      entryUrlAnchors(html),
      [{ href: SOURCE_URL, rel: undefined, text: 'luigi.example' }],
      JSON.stringify(siloUrl),
    );
    assert.equal(html.includes('Happened on'), false, JSON.stringify(siloUrl));
  }
});

test('every interaction type and a targetless live page identify and refresh to the silo permalink', () => {
  const siloUrl = 'https://fake.example/@bob/77?x=1#frag';
  const cases: { kind: InteractionType; targetUrls: string[] }[] = [
    ...INTERACTION_TYPES.map((kind) => ({ kind, targetUrls: ['https://own.example/post/1'] })),
    { kind: 'in-reply-to', targetUrls: [] },
  ];

  for (const { kind, targetUrls } of cases) {
    const html = renderSourcePage(view({ kind, targetUrls, siloUrl }));
    const properties = propertiesOf(html);
    assert.deepEqual(properties.url, [siloUrl], kind);
    assert.equal(canonicalOf(html), siloUrl, kind);
    assert.equal(refreshDestinationOf(html), siloUrl, kind);
    if (targetUrls.length === 0) {
      assert.equal(properties['in-reply-to'], undefined, kind);
      assert.ok(html.includes('This interaction names no page on your own sites.'), kind);
    }
  }
});

test('a tombstone never refreshes to or links a usable stored silo permalink', () => {
  const siloUrl = 'https://fake.example/@bob/123';
  const tombstone = renderSourcePage(view({ state: 'tombstone', siloUrl }));

  assert.equal(
    tombstone,
    renderSourcePage(view({ state: 'tombstone' })),
    'a tombstone keeps its established self-identifying shape',
  );
  assert.equal(refreshContentOf(tombstone), undefined);
  assert.equal(canonicalOf(tombstone), SOURCE_URL);
  assert.deepEqual(propertiesOf(tombstone).url, [SOURCE_URL]);
  assert.equal(tombstone.includes(siloUrl), false, 'no silo link or host text appears');
  assert.equal(tombstone.includes('@bob/123'), false);
  assert.deepEqual(entryUrlAnchors(tombstone), [
    { href: SOURCE_URL, rel: undefined, text: 'luigi.example' },
  ]);
  assert.equal(tombstone.includes('Happened on'), false);
  assert.equal(tombstone.includes('href="https://own.example/post/1"'), false);
  assert.match(tombstone, /deleted on the application/);
});

test('the temporarily unavailable page has no h-entry, no refresh, and keeps its self canonical', () => {
  const html = renderUnavailableSourcePage(SOURCE_URL);

  assert.equal(refreshContentOf(html), undefined);
  assert.equal(canonicalOf(html), SOURCE_URL);
  assert.equal(html.includes('h-entry'), false);
  assert.equal(html.includes('u-url'), false);
  assert.deepEqual(entryUrlAnchors(html), []);
  assert.match(html, /temporarily unavailable/i);
  assert.ok(html.includes('<title>Source temporarily unavailable</title>'));
  assert.deepEqual(mf2(html, { baseUrl: SOURCE_URL }).items, []);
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

function titleOf(html: string): string {
  const match = /<title>([\s\S]*?)<\/title>/.exec(html);
  assert.ok(match !== null, 'the page has a title');
  return match[1] ?? '';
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
  assert.match(
    html,
    /<p class="p-author h-card"><a class="u-url p-name" href="https:\/\/fake\.example\/@bob">Bob B\.<\/a>/,
  );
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
    assert.equal(html.includes('href="javascript:'), false);
    assert.match(html, /<span class="p-name">Bob<\/span>/);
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

  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('<b>@bob</b>'), false);
  assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;friends&#39;'));
  assert.ok(html.includes('&lt;b&gt;@bob&lt;/b&gt; &amp; &quot;co&quot;'));
  assert.ok(html.includes('href="https://fake.example/@bob?x=1&amp;y=2"'));
  assert.ok(titleOf(html).includes('&lt;script&gt;'), 'the title is escaped too');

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
  assert.ok(tombstone.includes('was deleted on the application'));
  assert.equal(tombstone.includes('href="https://own.example/post/1"'), false);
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
  const siloUrl = 'https://fake.example/@bob/123';
  const html = renderSourcePage(
    view({
      authorDisplayName: 'Bob',
      authorHandle: '@bob',
      authorProfileUrl: 'https://fake.example/@bob',
      targetUrls: [awkward],
      siloUrl,
    }),
  );
  const properties = propertiesOf(html);

  assert.deepEqual(properties['in-reply-to'], [awkward]);
  assert.deepEqual(properties.url, [siloUrl]);
  assert.deepEqual(properties.published, ['2026-02-03T04:05:06.000Z']);
  assert.deepEqual(authorPropertiesOf(html).url, ['https://fake.example/@bob']);
  assert.equal(titleOf(html), 'Interaction from Bob');
  assert.ok(html.includes('<meta name="robots" content="noindex">'));
  assert.ok(html.includes('<div class="e-content">What a lovely post.</div>'));
  assert.ok(html.includes(`href="${awkward.replace(/&/g, '&amp;')}"`));
});

test('the ETag follows the final bytes when the stored silo address changes the page form', () => {
  const fallback = renderSourcePage(view());
  const firstSilo = renderSourcePage(view({ siloUrl: 'https://fake.example/@bob/1' }));
  const secondSilo = renderSourcePage(view({ siloUrl: 'https://fake.example/@bob/2' }));
  const sameTrimmed = renderSourcePage(view({ siloUrl: '  https://fake.example/@bob/1  ' }));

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
  assert.ok(
    html.includes(
      '<p class="p-author h-card"><a class="u-url p-name" href="https://fake.example/@bob"><img class="u-photo" src="https://avatars.example.com/avatars/abc123.jpg" alt=""> Bob B.</a>',
    ),
    'both the avatar and the name are inside the profile link',
  );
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
  assert.ok(
    html.includes(
      '<p class="p-author h-card"><img class="u-photo" src="https://avatars.example.com/a.jpg" alt=""> <span class="p-name">Bob</span>',
    ),
  );
  assert.equal(html.includes('<a class="u-url p-name"'), false);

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

  assert.equal(html.includes('<img src=x'), false);
  assert.equal(html.includes('onerror=alert(1)>'), false);
  assert.ok(html.includes('href="https://fake.example/@bob?x=1&amp;y=2"'));
  assert.ok(html.includes('src="https://avatars.example.com/a.jpg?x=1&amp;y=&quot;quoted&quot;"'));
  assert.match(
    html,
    /<a class="u-url p-name" href="https:\/\/fake\.example\/@bob\?x=1&amp;y=2"><img class="u-photo" src="https:\/\/avatars\.example\.com\/a\.jpg\?x=1&amp;y=&quot;quoted&quot;" alt=""> /,
  );

  const author = authorPropertiesOf(html);
  assert.deepEqual(author.name, [name]);
  assert.deepEqual(author.url, [profileUrl]);
  assert.deepEqual(author.photo, [avatarUrl]);
});

test('an absent, empty, or non-http(s) avatar URL renders no image element', () => {
  const withoutAvatar = renderSourcePage(view({ authorDisplayName: 'Bob' }));
  assert.equal(withoutAvatar.includes('<img'), false);
  assert.deepEqual(elementsWithClass(withoutAvatar, 'u-photo'), []);
  for (const authorAvatarUrl of ['', '   ', 'javascript:alert(1)', 'data:image/png;base64,AAAA', '/relative.jpg']) {
    const html = renderSourcePage(view({ authorDisplayName: 'Bob', authorAvatarUrl }));
    assert.equal(html.includes('<img'), false, JSON.stringify(authorAvatarUrl));
    assert.deepEqual(elementsWithClass(html, 'u-photo'), [], JSON.stringify(authorAvatarUrl));
    assert.equal(html, withoutAvatar, 'an unusable avatar leaves the page byte-identical');
  }
});

test('avatar URLs are escaped as attribute values and survive a tombstone with the author card', () => {
  const awkward = 'https://avatars.example.com/a.jpg?x=1&y="quoted"';
  const html = renderSourcePage(
    view({ authorDisplayName: 'Bob', authorAvatarUrl: awkward, state: 'tombstone' }),
  );
  assert.ok(html.includes('src="https://avatars.example.com/a.jpg?x=1&amp;y=&quot;quoted&quot;"'));
  assert.equal(html.includes('src="https://avatars.example.com/a.jpg?x=1&y="quoted""'), false);
  assert.deepEqual(authorPropertiesOf(html)['photo'], [awkward]);
  assert.equal(titleOf(html), 'Interaction from Bob (deleted)');
  assert.ok(html.includes('was deleted on the application'));
});

test('adding an avatar changes the ETag over the exact rendered bytes', () => {
  const before = renderSourcePage(view({ authorDisplayName: 'Bob' }));
  const after = renderSourcePage(
    view({ authorDisplayName: 'Bob', authorAvatarUrl: 'https://avatars.example.com/a.jpg' }),
  );
  assert.notEqual(sourcePageEtag(before), sourcePageEtag(after));
  assert.equal(sourcePageEtag(after), sourcePageEtag(after));
});

test('every public source page state shares one inline stylesheet and responsive viewport', () => {
  const states: Record<string, string> = {
    'live with a silo permalink': renderSourcePage(
      view({ siloUrl: 'https://fake.example/@bob/123' }),
    ),
    'live fallback': renderSourcePage(view()),
    tombstone: renderSourcePage(view({ state: 'tombstone' })),
    unavailable: renderUnavailableSourcePage(SOURCE_URL),
  };
  const styles = new Set<string>();

  for (const [name, html] of Object.entries(states)) {
    assert.equal(
      viewportContentOf(html),
      'width=device-width, initial-scale=1',
      `${name} declares a responsive viewport`,
    );
    const style = styleTextOf(html);
    assert.ok(style.trim().length > 0, `${name} carries an inline stylesheet`);
    styles.add(style);
  }

  assert.equal(styles.size, 1, 'every state carries the same stylesheet');
});

test('the shared stylesheet centers a narrow bordered card with fluid spacing that lets long content wrap', () => {
  const css = styleTextOf(renderSourcePage(view()));

  assert.match(css, /max-width\s*:\s*[\d.]+(?:rem|em|ch)\b/, 'the reading column is width-limited');
  assert.ok(
    /margin\s*:\s*0\s+auto/.test(css) || /justify-content\s*:\s*center/.test(css),
    'the reading card is centered horizontally',
  );
  const backgroundVars = new Set(
    [...css.matchAll(/background(?:-color)?\s*:\s*var\((--[\w-]+)\)/g)].map((match) => match[1]),
  );
  assert.ok(backgroundVars.size >= 2, 'the page and paper surfaces use separate colour variables');
  assert.match(css, /border\s*:\s*[^;]*var\(--/, 'the card has a themed hairline border');
  assert.match(css, /border-radius\s*:\s*[\d.]+(?:rem|em|px)\b/, 'the card has a small corner radius');
  assert.match(css, /padding[^;]*vw[^;]*;/, 'the page padding responds to the viewport width');
  assert.match(css, /overflow-wrap\s*:\s*(?:anywhere|break-word)\b/, 'long words and links can wrap');
});

test('the stylesheet uses local system typography, quieter metadata, blue links, and visible keyboard focus', () => {
  const css = styleTextOf(renderSourcePage(view()));

  assert.match(css, /font-family\s*:\s*[^;]*system-ui[^;]*;/, 'a local system sans-serif stack');
  assert.doesNotMatch(css, /@font-face|@import|url\(/i, 'no downloaded font or imported resource');

  const fontSizes = [...css.matchAll(/font-size\s*:\s*([^;]+);/g)].flatMap((match) =>
    [...(match[1] ?? '').matchAll(/([\d.]+)rem\b/g)].map((size) => Number(size[1])),
  );
  assert.ok(fontSizes.length > 0, 'typography sets explicit sizes');
  assert.ok(Math.max(...fontSizes) >= 1.2, 'the interaction body is larger than default text');
  assert.ok(Math.min(...fontSizes) <= 0.95, 'author and time metadata are quieter');
  assert.match(css, /line-height\s*:\s*1\.[5-9]/, 'reading text has comfortable line height');

  const foregroundVars = new Set(
    [...css.matchAll(/(?:^|[;{\s])color\s*:\s*var\((--[\w-]+)\)/g)].map((match) => match[1]),
  );
  assert.ok(foregroundVars.size >= 3, 'body, metadata, and links use distinct text colours');
  assert.match(css, /text-decoration\s*:\s*underline/, 'links are underlined as well as coloured');
  assert.match(css, /\ba\b[^{}]*:hover[^{}]*\{[^}]*color\s*:/, 'links respond on hover');
  assert.match(
    css,
    /:focus-visible\s*\{[^}]*outline\s*:\s*[^;]+;/,
    'keyboard focus has a visible outline',
  );
});

test('a dark-mode media query automatically switches shared colour variables with readable contrast', () => {
  const html = renderSourcePage(view({ siloUrl: 'https://fake.example/@bob/123' }));
  const css = styleTextOf(html);
  const darkAt = css.search(/@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)/);
  assert.ok(darkAt >= 0, 'the stylesheet follows the system dark preference automatically');
  const light = customPropertiesOf(css.slice(0, darkAt));
  const dark = customPropertiesOf(css.slice(darkAt));

  const backgroundVars = [
    ...new Set(
      [...css.matchAll(/background(?:-color)?\s*:\s*var\((--[\w-]+)\)/g)].map(
        (match) => match[1] ?? '',
      ),
    ),
  ];
  const textVars = [
    ...new Set(
      [...css.matchAll(/(?:^|[;{\s])color\s*:\s*var\((--[\w-]+)\)/g)].map(
        (match) => match[1] ?? '',
      ),
    ),
  ];
  assert.ok(backgroundVars.length >= 2, 'page and card surfaces come from colour variables');
  assert.ok(textVars.length >= 3, 'different text roles come from colour variables');

  const changed = [...dark.keys()].filter(
    (name) => light.has(name) && dark.get(name) !== light.get(name),
  );
  assert.ok(changed.length >= 2, 'dark mode overrides shared colour variables');

  const luminanceOf = (scope: Map<string, string>, name: string): number => {
    const colour = colourOf(scope.get(name));
    assert.ok(colour !== undefined, `${name} is a concrete colour in both themes`);
    return relativeLuminance(colour);
  };

  for (const name of backgroundVars) {
    assert.ok(light.has(name) && dark.has(name), `${name} is defined in both themes`);
    const lightSurface = colourOf(light.get(name));
    const darkSurface = colourOf(dark.get(name));
    assert.ok(lightSurface !== undefined && darkSurface !== undefined);
    assert.ok(
      relativeLuminance(lightSurface) > 0.75,
      `${name} is a pale background in the light appearance`,
    );
    assert.ok(
      relativeLuminance(darkSurface) < 0.08,
      `${name} is a dark background in the dark appearance`,
    );
  }
  const lightSurfaces = backgroundVars.map((name) => luminanceOf(light, name));
  const darkSurfaces = backgroundVars.map((name) => luminanceOf(dark, name));
  assert.ok(
    Math.max(...lightSurfaces) > Math.min(...lightSurfaces),
    'the light card is lighter than the page behind it',
  );
  assert.ok(
    Math.max(...darkSurfaces) > Math.min(...darkSurfaces),
    'the dark card is slightly lighter than the page behind it',
  );
  assert.ok(
    Math.max(...darkSurfaces) < Math.min(...lightSurfaces),
    'the dark appearance is darker than the light appearance',
  );

  for (const scope of [light, dark]) {
    for (const textName of textVars) {
      const textColour = colourOf(scope.get(textName));
      assert.ok(textColour !== undefined, `${textName} is a concrete text colour`);
      for (const backgroundName of backgroundVars) {
        const background = colourOf(scope.get(backgroundName));
        assert.ok(background !== undefined);
        assert.ok(
          contrastRatio(textColour, background) >= 4.5,
          `${textName} on ${backgroundName} keeps readable contrast`,
        );
      }
    }
  }

  const brighterBlue = textVars.some((name) => {
    const lightColour = colourOf(light.get(name));
    const darkColour = colourOf(dark.get(name));
    return (
      lightColour !== undefined &&
      darkColour !== undefined &&
      lightColour.b > lightColour.r &&
      darkColour.b > darkColour.r &&
      relativeLuminance(darkColour) > relativeLuminance(lightColour)
    );
  });
  assert.ok(brighterBlue, 'the blue link colour is brighter in dark mode');

  assert.equal(html.includes('<script'), false, 'no script switches the theme');
  for (const control of ['button', 'input', 'select', 'form']) {
    assert.deepEqual(elementsOfTag(html, control), [], `no ${control} toggles the theme`);
  }
});

test('the styling is self-contained: the existing avatar is the only possible image and nothing is fetched or animated', () => {
  const withAvatar = renderSourcePage(
    view({
      authorDisplayName: 'Bob',
      authorAvatarUrl: 'https://avatars.example.com/a.jpg',
    }),
  );
  const withoutAvatar = renderSourcePage(view());
  const css = styleTextOf(withAvatar);

  assert.doesNotMatch(css, /@import|@font-face|url\s*\(/i, 'no imported stylesheet, font, or asset');
  assert.doesNotMatch(css, /@keyframes|\banimation(?:-name)?\s*:|\btransition\s*:/, 'no animation');
  assert.doesNotMatch(css, /(?:^|[;{\s])content\s*:/, 'the style adds no generated copy');

  const images = attributesOfTag(withAvatar, 'img');
  assert.equal(images.length, 1, 'the existing avatar is the only image');
  assert.equal(images[0]?.src, 'https://avatars.example.com/a.jpg');
  assert.equal(attributesOfTag(withoutAvatar, 'img').length, 0);

  for (const [name, html] of Object.entries({
    'with avatar': withAvatar,
    'without avatar': withoutAvatar,
    tombstone: renderSourcePage(view({ state: 'tombstone' })),
    unavailable: renderUnavailableSourcePage(SOURCE_URL),
  })) {
    assert.deepEqual(
      attributesOfTag(html, 'link').map((link) => link.rel),
      ['canonical'],
      `${name} links no stylesheet`,
    );
    for (const tag of ['script', 'iframe', 'object', 'embed', 'svg']) {
      assert.deepEqual(elementsOfTag(html, tag), [], `${name} carries no ${tag} element`);
    }
  }
});

test('an existing author avatar is styled as a small circle while an absent avatar leaves no placeholder', () => {
  const css = styleTextOf(renderSourcePage(view()));
  const avatarRule = /\.u-photo\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(avatarRule, /border-radius\s*:\s*50%/, 'the avatar is a circle');
  assert.match(avatarRule, /object-fit\s*:\s*cover/, 'the avatar fills its circle without distortion');
  const dimensions = [
    ...avatarRule.matchAll(/(?:^|[;\s])(?:width|height)\s*:\s*([^;]+);/g),
  ].map((match) => (match[1] ?? '').trim());
  assert.equal(dimensions.length, 2, 'the avatar has a width and a height');
  assert.equal(dimensions[0], dimensions[1], 'the avatar is square before the circle clip');
  const numeric = /^([\d.]+)(rem|em)$/.exec(dimensions[0] ?? '');
  assert.ok(numeric !== null && Number(numeric[1]) <= 4, 'the avatar stays small');

  const withAvatar = renderSourcePage(
    view({
      authorDisplayName: 'Bob',
      authorAvatarUrl: 'https://avatars.example.com/a.jpg',
    }),
  );
  assert.deepEqual(
    elementsWithClass(withAvatar, 'u-photo').map((node) => attributeOf(node, 'src')),
    ['https://avatars.example.com/a.jpg'],
  );

  const withoutAvatar = renderSourcePage(view({ authorDisplayName: 'Bob' }));
  assert.equal(attributesOfTag(withoutAvatar, 'img').length, 0);
  assert.deepEqual(elementsWithClass(withoutAvatar, 'u-photo'), []);
  assert.ok(visibleBodyTextOf(withoutAvatar).includes('Bob'), 'the author presentation stays intact');
});

test('presentational wrappers preserve the visible wording and order of every public page state', () => {
  const timestamp = '2026-02-03T04:05:06.000Z';
  const cases: { name: string; html: string; text: string }[] = [
    {
      name: 'live with a silo permalink',
      html: renderSourcePage(view({ siloUrl: 'https://fake.example/@bob/123' })),
      text: `${timestamp} @bob@fake.example What a lovely post. Happened on fake.example. own.example`,
    },
    {
      name: 'live fallback',
      html: renderSourcePage(view()),
      text: `${timestamp} @bob@fake.example luigi.example What a lovely post. own.example`,
    },
    {
      name: 'tombstone',
      html: renderSourcePage(view({ state: 'tombstone' })),
      text: `${timestamp} @bob@fake.example luigi.example This interaction was deleted on the application it came from.`,
    },
    {
      name: 'unavailable',
      html: renderUnavailableSourcePage(SOURCE_URL),
      text: 'This interaction is temporarily unavailable on the application it came from. Try again later.',
    },
  ];

  for (const { name, html, text } of cases) {
    assert.equal(visibleBodyTextOf(html), text, `${name} keeps its visible wording and order`);
    for (const tag of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']) {
      assert.deepEqual(elementsOfTag(html, tag), [], `${name} adds no visible heading`);
    }
  }
});
