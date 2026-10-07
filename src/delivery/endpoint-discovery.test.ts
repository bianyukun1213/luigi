import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  cacheTtlMs,
  endpointFrom,
  findAdvertisedEndpoints,
  hasWebmentionRelation,
  parseLinkHeader,
  resolve,
} from './endpoint-discovery.ts';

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
