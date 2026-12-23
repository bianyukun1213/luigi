import { test } from 'node:test';
import assert from 'node:assert/strict';

import { canonicalDomain, domainOf, isOwnSiteUrl, ownSiteDomainsFrom } from '../../src/core/own-sites.ts';

test('a URL is on an own site when its hostname is a configured domain', () => {
  const own = ownSiteDomainsFrom(['own.example']);

  assert.equal(isOwnSiteUrl('https://own.example/post/1', own), true);
  assert.equal(isOwnSiteUrl('http://own.example/', own), true);
  assert.equal(isOwnSiteUrl('https://own.example:8443/post', own), true, 'the same host');
});

test('a subdomain is not the configured domain', () => {
  const own = ownSiteDomainsFrom(['own.example']);

  assert.equal(isOwnSiteUrl('https://blog.own.example/post', own), false);
  assert.equal(isOwnSiteUrl('https://own.example.evil.test/post', own), false);
});

test('a URL on someone else site is not a target, whatever its scheme', () => {
  const own = ownSiteDomainsFrom(['own.example']);

  assert.equal(isOwnSiteUrl('https://friend.example/post', own), false);
  assert.equal(isOwnSiteUrl('mailto:alice@own.example', own), false);
  assert.equal(isOwnSiteUrl('not a url', own), false);
});

test('a domain is canonicalized however it was written', () => {
  assert.equal(canonicalDomain('own.example'), 'own.example');
  assert.equal(canonicalDomain('  Own.Example  '), 'own.example');
  assert.equal(canonicalDomain('https://own.example/'), 'own.example');
  assert.equal(canonicalDomain('https://own.example:8443/post'), 'own.example');
  assert.equal(canonicalDomain('own.example.'), 'own.example');
  assert.equal(canonicalDomain(''), null);
  assert.equal(canonicalDomain('   '), null);
});

test('the configured set is canonical, so an oddly written domain still matches', () => {
  const own = ownSiteDomainsFrom(['https://Own.Example/', 'second.example.', 'own.example']);

  assert.deepEqual([...own].sort(), ['own.example', 'second.example']);
  assert.equal(isOwnSiteUrl('https://own.example/post/1', own), true);
  assert.equal(isOwnSiteUrl('https://second.example/post/2', own), true);
});

test('domainOf refuses anything that is not an absolute http(s) URL', () => {
  assert.equal(domainOf('https://own.example/post'), 'own.example');
  assert.equal(domainOf('/post/1'), null);
  assert.equal(domainOf('ftp://own.example/post'), null);
});
