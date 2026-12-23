import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseLossWindow } from '../../src/core/loss-windows.ts';

test('a loss window accepts date or ISO bounds and copies them into ordered instants', () => {
  const parsed = parseLossWindow({
    from: '2026-01-01T00:00:00.000Z',
    to: '2026-01-01T01:00:00.000Z',
    reason: 'the silo discarded updates',
  });
  assert.ok(parsed.from instanceof Date);
  assert.ok(parsed.to instanceof Date);
  assert.equal(parsed.from.toISOString(), '2026-01-01T00:00:00.000Z');
  assert.equal(parsed.to.toISOString(), '2026-01-01T01:00:00.000Z');
  assert.equal(parsed.reason, 'the silo discarded updates');
});

test('a malformed or reversed loss window is refused', () => {
  for (const value of [
    null,
    [],
    {},
    { from: 'not a date', to: '2026-01-01T00:00:00.000Z', reason: 'x' },
    { from: '2026-01-01T02:00:00.000Z', to: '2026-01-01T01:00:00.000Z', reason: 'x' },
    { from: '2026-01-01T00:00:00.000Z', to: '2026-01-01T01:00:00.000Z', reason: 42 },
  ]) {
    assert.throws(() => parseLossWindow(value), /malformed loss window/);
  }
});
