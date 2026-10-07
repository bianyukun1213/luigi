import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { LinkRef } from '../extension/interface.ts';
import { computeTargets } from './targets.ts';

const OWN = new Set(['own.example', 'second.example']);

function link(url: string, role: LinkRef['role'] = 'mentioned'): LinkRef {
  return { url, role };
}

test('links that point only at other people sites produce no target', () => {
  const targets = computeTargets(
    [
      link('https://friend.example/post/1', 'reply-to'),
      link('https://elsewhere.example/2', 'in-body'),
    ],
    OWN,
  );

  assert.deepEqual(targets, []);
});

test('an own-site link produces exactly one target', () => {
  const targets = computeTargets([link('https://own.example/post/1', 'reply-to')], OWN);

  assert.deepEqual(targets, [{ url: 'https://own.example/post/1', role: 'reply-to' }]);
});

test('the same own-site URL reached through two links is one target', () => {
  const targets = computeTargets(
    [
      link('https://own.example/post/1', 'mentioned'),
      link('https://own.example/post/1', 'reply-to'),
      link('https://friend.example/post/2', 'mentioned'),
    ],
    OWN,
  );

  assert.equal(targets.length, 1);
  assert.equal(targets[0]?.url, 'https://own.example/post/1');
});

test('two distinct own-site URLs on different domains produce two targets', () => {
  const targets = computeTargets(
    [link('https://own.example/a', 'reply-to'), link('https://second.example/b', 'in-body')],
    OWN,
  );

  assert.deepEqual(
    targets.map((target) => target.url),
    ['https://own.example/a', 'https://second.example/b'],
  );
});

test('a subdomain of an own domain is not the user own site', () => {
  const targets = computeTargets([link('https://blog.own.example/post', 'reply-to')], OWN);

  assert.deepEqual(targets, []);
});

test('the target URL is handed through byte for byte', () => {
  // The prior art's defect was a URL-encoding quirk split between the core and
  // the silo module. Nothing here decodes, re-encodes, or re-parses the URL.
  const awkward = 'https://own.example/post/%40alice?x=1&y=%20+2#frag';
  const targets = computeTargets([link(awkward, 'reply-to')], OWN);

  assert.equal(targets[0]?.url, awkward);
});

test('a non-http scheme cannot be a target', () => {
  const targets = computeTargets(
    [link('mailto:alice@own.example', 'mentioned'), link('javascript:alert(1)', 'in-body')],
    OWN,
  );

  assert.deepEqual(targets, []);
});

test('the interaction subject comes first, whichever order the silo listed it in', () => {
  const targets = computeTargets(
    [
      link('https://own.example/a-mentioned', 'mentioned'),
      link('https://own.example/b-replied', 'reply-to'),
      link('https://own.example/c-quoted', 'quoted-post'),
    ],
    OWN,
  );

  assert.deepEqual(
    targets.map((target) => target.role),
    ['reply-to', 'quoted-post', 'mentioned'],
  );
});
