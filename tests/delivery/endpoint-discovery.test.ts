import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  cacheTtlMs,
  endpointFrom,
  findAdvertisedEndpoints,
  hasWebmentionRelation,
  parseLinkHeader,
  resolve,
} from '../../src/delivery/endpoint-discovery.ts';

/**
 * Discovery's own rules, as pure functions over a page and a header.
 *
 * The order matters to receivers that advertise in both places, so the precedence
 * is asserted here rather than only through a request that happens to succeed.
 */

const BASE = 'https://own.example/post/1';

test('the Link header wins over the document', () => {
  const found = endpointFrom(
    '<https://own.example/from-header>; rel="webmention"',
    '<link rel="webmention" href="https://own.example/from-element">',
    BASE,
  );

  assert.deepEqual(found, { endpoint: 'https://own.example/from-header', source: 'header' });
});

test('a Link header carrying other relations, or several values, is read correctly', () => {
  const values = parseLinkHeader(
    '<https://own.example/a>; rel=preconnect; title="a, b", <https://own.example/wm>; rel="preconnect webmention"',
  );

  assert.equal(values.length, 2);
  assert.equal(values[0]?.params.get('title'), 'a, b', 'a comma inside a quoted parameter does not split the header');
  assert.equal(values[1]?.params.get('rel'), 'preconnect webmention');
});

test('a Link header with the legacy relation is accepted', () => {
  const found = endpointFrom('<https://own.example/wm>; rel="http://webmention.org/"', '', BASE);

  assert.equal(found?.endpoint, 'https://own.example/wm');
  assert.equal(hasWebmentionRelation('webmention'), true);
  assert.equal(hasWebmentionRelation('http://webmention.org/'), true);
  assert.equal(hasWebmentionRelation('noopener webmention'), true);
  assert.equal(hasWebmentionRelation('noopener'), false);
  assert.equal(hasWebmentionRelation('webmention-org'), false);
});

test('a header whose endpoint is unusable falls through to the document', () => {
  const found = endpointFrom(
    '<mailto:someone@own.example>; rel="webmention"',
    '<a rel="webmention" href="/wm">mention</a>',
    BASE,
  );

  assert.equal(found?.endpoint, 'https://own.example/wm');
});

test('the first element in document order is the answer', () => {
  const html =
    '<a rel="me" href="/me">me</a>' +
    '<link rel="webmention" href="/second">' +
    '<a rel="webmention" href="/third">third</a>';

  assert.deepEqual(findAdvertisedEndpoints(html), ['/second', '/third']);
});

test('a relative endpoint resolves against the target and loses its fragment', () => {
  assert.deepEqual(endpointFrom(undefined, '<a rel=webmention href="wm#frag">x</a>', BASE), {
    endpoint: 'https://own.example/post/wm',
    source: 'element',
  });
  assert.equal(resolve('/wm', 'https://other.example/a/b?x=1'), 'https://other.example/wm');
  assert.equal(resolve('mailto:x@y.example', BASE), undefined);
  assert.equal(resolve('javascript:alert(1)', BASE), undefined);
  assert.equal(resolve('http://[not-a-host/wm', BASE), undefined, 'a URL that cannot be parsed');
});

test('an attribute may be unquoted or single-quoted, and an empty href is skipped', () => {
  const html = '<a rel=webmention href=/unquoted>x</a><link rel="webmention" href="">';
  const single = '<a REL=\'webmention\' HREF=\'/single\'>x</a>';

  assert.deepEqual(findAdvertisedEndpoints(html), ['/unquoted']);
  assert.deepEqual(findAdvertisedEndpoints(single), ['/single']);
});

test('a document advertising nothing gives no endpoint', () => {
  assert.equal(endpointFrom(undefined, '<link rel="canonical" href="/x">', BASE), undefined);
  assert.equal(endpointFrom(undefined, '', BASE), undefined);
  assert.equal(endpointFrom(undefined, '<link rel="webmention">', BASE), undefined);
});

test('markup inside comments, scripts, styles and templates does not advertise an endpoint', () => {
  const html =
    '<!-- <link rel="webmention" href="/comment"> -->' +
    '<script>const tag = \'<link rel="webmention" href="/script">\';</script>' +
    '<style>.x::after { content: "<a rel=webmention href=/style>"; }</style>' +
    '<template><link rel="webmention" href="/template"><template><a rel=webmention href="/nested"></template></template>' +
    '<link rel="webmention" href="/real">';

  assert.deepEqual(findAdvertisedEndpoints(html), ['/real']);
  assert.deepEqual(endpointFrom(undefined, html, BASE), {
    endpoint: 'https://own.example/real',
    source: 'element',
  });
});

test('attribute values are HTML-decoded before relations and URLs are read', () => {
  const html =
    '<a rel="web&#109;ention" href="/wm?a=1&amp;b=2&#38;c=3">x</a>' +
    '<link rel="noopener&Tab;WEBMENTION" href="/tab">' +
    '<link rel="noopener&#x09;http://webmention.org/" href="/legacy">';

  assert.deepEqual(findAdvertisedEndpoints(html), [
    '/wm?a=1&b=2&c=3',
    '/tab',
    '/legacy',
  ]);
  assert.deepEqual(
    endpointFrom(undefined, '<a rel="webmention" href="/wm?a=1&amp;b=2#part">x</a>', BASE),
    {
      endpoint: 'https://own.example/wm?a=1&b=2',
      source: 'element',
    },
  );
});

test('a quoted attribute value may carry a greater-than sign', () => {
  assert.deepEqual(
    findAdvertisedEndpoints('<a rel="webmention" title="1 > 0" href="/quoted>">x</a>'),
    ['/quoted>'],
  );
  assert.deepEqual(
    endpointFrom(undefined, '<link rel="webmention" title="1 > 0" href="/wm">', BASE),
    {
      endpoint: 'https://own.example/wm',
      source: 'element',
    },
  );
});

test('relation matching is case-insensitive across tokens, including the legacy relation', () => {
  const html =
    '<LINK REL="stylesheet noopener WebMention" HREF="/modern">' +
    '<A Rel="nofollow   HTTP://WEBMENTION.ORG/" HREF="/legacy">x</A>' +
    '<link rel="webmentionish x-webmention" href="/partial">' +
    '<link rel="" href="/empty"><a href="/no-rel">x</a>';

  assert.deepEqual(findAdvertisedEndpoints(html), ['/modern', '/legacy']);
});

test('elements without a usable href are skipped in favour of later advertisements', () => {
  const html =
    '<link rel="webmention">' +
    '<link rel="webmention" href>' +
    '<link rel="webmention" href="">' +
    '<a rel="webmention" href="">empty</a>' +
    '<a rel="webmention" href="mailto:wm@own.example">unusable</a>' +
    '<link rel="webmention" href="/usable">';

  assert.deepEqual(findAdvertisedEndpoints(html), ['mailto:wm@own.example', '/usable']);
  assert.deepEqual(endpointFrom(undefined, html, BASE), {
    endpoint: 'https://own.example/usable',
    source: 'element',
  });
});

test('the first usable Link header value wins over HTML advertisements', () => {
  const header =
    '<https://own.example/me>; rel="me", ' +
    '<mailto:wm@own.example>; rel="webmention", ' +
    '<https://own.example/wm>; rel="webmention"';
  const html = '<link rel="webmention" href="/from-element">';

  assert.deepEqual(endpointFrom(header, html, BASE), {
    endpoint: 'https://own.example/wm',
    source: 'header',
  });
});

test('head and body advertisements are returned in parsed document order', () => {
  const html =
    '<html><head>' +
    '<link rel="me" href="/not-an-endpoint">' +
    '<link rel="webmention" href="/head">' +
    '</head><body>' +
    '<a rel="webmention" href="/body-anchor">x</a>' +
    '<link rel="webmention" href="/body-link">' +
    '</body></html>';

  assert.deepEqual(findAdvertisedEndpoints(html), ['/head', '/body-anchor', '/body-link']);
  assert.deepEqual(endpointFrom(undefined, html, BASE), {
    endpoint: 'https://own.example/head',
    source: 'element',
  });
});

test('malformed but parseable HTML yields only its real advertisements without throwing', () => {
  assert.deepEqual(findAdvertisedEndpoints('<div><a rel=webmention href="/unclosed">one'), [
    '/unclosed',
  ]);
  assert.deepEqual(
    findAdvertisedEndpoints('<<a rel=webmention href="/after-bogus-lt">one'),
    ['/after-bogus-lt'],
  );
  assert.deepEqual(
    findAdvertisedEndpoints(
      '<a rel=webmention href="/first">one<a rel=webmention href="/second">two',
    ),
    ['/first', '/second'],
  );
  assert.deepEqual(
    endpointFrom(
      undefined,
      '<a rel=webmention href="/first">one<a rel=webmention href="/second">two',
      BASE,
    ),
    { endpoint: 'https://own.example/first', source: 'element' },
  );

  assert.deepEqual(findAdvertisedEndpoints('<a rel=webmention href=/unterminated'), []);
  assert.deepEqual(findAdvertisedEndpoints('<a rel="webmention href="/still-in-quote>'), []);
  assert.deepEqual(findAdvertisedEndpoints('<!-- <link rel=webmention href=/comment>'), []);
  assert.deepEqual(
    findAdvertisedEndpoints('<script>const x = "<link rel=webmention href=/swallowed>";'),
    [],
  );
  assert.deepEqual(findAdvertisedEndpoints('<template><link rel=webmention href=/template>'), []);
  assert.equal(endpointFrom(undefined, '<link rel="webmention" href="/unterminated', BASE), undefined);
  assert.equal(endpointFrom(undefined, '<', BASE), undefined);
});

test('other raw-text elements are text, so their contents cannot advertise', () => {
  const html =
    '<textarea><link rel=webmention href=/textarea></textarea>' +
    '<title><a rel=webmention href=/title></a></title>' +
    '<noscript><link rel=webmention href=/noscript></noscript>' +
    '<iframe><a rel=webmention href=/iframe></a></iframe>' +
    '<xmp><link rel=webmention href=/xmp></xmp>' +
    '<noembed><a rel=webmention href=/noembed></a></noembed>' +
    '<a rel=webmention href=/real>x</a>';

  assert.deepEqual(findAdvertisedEndpoints(html), ['/real']);
});

test('duplicate attributes keep the first value, as HTML parsing specifies', () => {
  assert.deepEqual(
    findAdvertisedEndpoints('<link rel="me" rel="webmention" href="/first-rel">'),
    [],
  );
  assert.deepEqual(
    findAdvertisedEndpoints('<link rel="webmention" href="/first-href" href="/second-href">'),
    ['/first-href'],
  );
});

test('foreign-namespace lookalikes do not advertise as HTML link or anchor elements', () => {
  const html =
    '<svg><a rel="webmention" href="/svg-anchor"><text>x</text></a>' +
    '<link rel="webmention" href="/svg-link"></svg>' +
    '<math><a rel="webmention" href="/math-anchor"></a></math>' +
    '<a rel="webmention" href="/html">x</a>';

  assert.deepEqual(findAdvertisedEndpoints(html), ['/html']);
  assert.deepEqual(
    findAdvertisedEndpoints(
      '<svg><foreignObject><a rel=webmention href=/inside-foreign-object>x</a></foreignObject></svg>',
    ),
    ['/inside-foreign-object'],
  );
});

test('document order is the parsed tree order when the parser moves an element', () => {
  const html =
    '<table><tr><td><a rel="webmention" href="/in-cell">x</a></td></tr>' +
    '<link rel="webmention" href="/fostered"></table>';

  assert.deepEqual(findAdvertisedEndpoints(html), ['/fostered', '/in-cell']);
  assert.deepEqual(endpointFrom(undefined, html, BASE), {
    endpoint: 'https://own.example/fostered',
    source: 'element',
  });
});

test('deeply nested markup is walked without exhausting the call stack', () => {
  const depth = 20_000;
  const html = '<div>'.repeat(depth) + '<a rel=webmention href=/deep>x</a>' + '</div>'.repeat(depth);

  assert.deepEqual(findAdvertisedEndpoints(html), ['/deep']);
});

test('the destination’s cache headers decide how long an answer is reused', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const hour = 3_600_000;

  assert.equal(cacheTtlMs({ 'cache-control': 'max-age=600' }, hour, now), 600_000);
  assert.equal(cacheTtlMs({ 'cache-control': 's-maxage=120' }, hour, now), 120_000);
  assert.equal(cacheTtlMs({ 'cache-control': 'no-store' }, hour, now), 0);
  assert.equal(cacheTtlMs({ 'cache-control': 'no-cache' }, hour, now), 0);
  assert.equal(cacheTtlMs({ 'cache-control': 'max-age=0' }, hour, now), 0);
  assert.equal(cacheTtlMs({}, hour, now), hour, 'a silent destination gets the transport’s own answer');
  assert.equal(cacheTtlMs({ 'cache-control': 'max-age=99999' }, hour, now), hour, 'the transport’s TTL is the cap');
  assert.equal(
    cacheTtlMs({ expires: 'Thu, 01 Jan 2026 00:30:00 GMT' }, hour, now),
    1_800_000,
  );
  assert.equal(cacheTtlMs({ expires: 'not a date' }, hour, now), hour);
  assert.equal(cacheTtlMs({ expires: 'Thu, 01 Jan 2020 00:00:00 GMT' }, hour, now), 0, 'an expired answer');
});
