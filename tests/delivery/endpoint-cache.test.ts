import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InMemoryEndpointCache } from '../../src/delivery/endpoint-cache.ts';
import { FakeClock } from '../support/doubles/test-doubles.ts';

test('a hit is remembered, and the absence of an endpoint is remembered too', () => {
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const cache = new InMemoryEndpointCache({ clock });

  cache.set({ cacheKey: 'https://own.example', endpoint: 'https://own.example/wm', ttlMs: 60_000 });
  cache.set({ cacheKey: 'https://quiet.example', ttlMs: 60_000 });

  assert.equal(cache.get('https://own.example')?.endpoint, 'https://own.example/wm');
  assert.deepEqual(cache.get('https://quiet.example'), {
    endpoint: undefined,
    expiresAt: new Date('2026-01-01T00:01:00.000Z'),
  });
});

test('an entry stops being an answer once its time to live passes', () => {
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const cache = new InMemoryEndpointCache({ clock });
  cache.set({ cacheKey: 'https://own.example', endpoint: 'https://own.example/wm', ttlMs: 60_000 });

  clock.advance(59_999);
  assert.ok(cache.get('https://own.example') !== undefined);

  clock.advance(1);
  assert.equal(cache.get('https://own.example'), undefined, 'the entry expired exactly on time');
  assert.deepEqual(cache.keys(), [], 'and was dropped rather than left to accumulate');
});

test('a destination that forbids caching is not remembered', () => {
  const cache = new InMemoryEndpointCache();

  cache.set({ cacheKey: 'https://own.example', endpoint: 'https://own.example/wm', ttlMs: 0 });
  assert.equal(cache.get('https://own.example'), undefined);
});

test('an entry can be forgotten, and the cache does not grow without a bound', () => {
  const cache = new InMemoryEndpointCache({ maxEntries: 2 });

  cache.set({ cacheKey: 'a', endpoint: 'https://a.example/wm', ttlMs: 60_000 });
  cache.set({ cacheKey: 'b', endpoint: 'https://b.example/wm', ttlMs: 60_000 });
  cache.forget('a');
  assert.deepEqual(cache.keys(), ['b']);

  cache.set({ cacheKey: 'c', endpoint: 'https://c.example/wm', ttlMs: 60_000 });
  cache.set({ cacheKey: 'd', endpoint: 'https://d.example/wm', ttlMs: 60_000 });
  assert.deepEqual(cache.keys(), ['c', 'd'], 'the oldest entry made room for the newest');
});
