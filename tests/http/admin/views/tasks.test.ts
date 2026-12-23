import { test } from 'node:test';
import assert from 'node:assert/strict';

import { taskJson } from '../../../../src/http/admin/views/tasks.ts';

/**
 * The Tasks wire view: the scheduling-owned TaskView becomes the schema-derived
 * TaskJson resource with explicit nulls for absent values.
 */

const AT = new Date('2026-01-01T00:00:00.000Z');
const DUE = new Date('2026-01-01T00:05:00.000Z');

test('taskJson exposes forceSupported and disabledReason (null when absent) with the other agreed fields', () => {
  const json = taskJson({
    id: 'avatars',
    label: 'Avatar work',
    enabled: true,
    forceSupported: false,
    kind: 'due-driven',
    intervalMs: 30_000,
    running: true,
    pendingWake: true,
    pendingForce: false,
    nextCheckAt: undefined,
    nextDueAt: DUE,
    lastStartedAt: AT,
    lastFinishedAt: undefined,
    lastSummary: '1 attempted',
    lastError: undefined,
    disabledReason: 'Avatar storage is not configured.',
  });

  assert.deepEqual(Object.keys(json), [
    'id',
    'label',
    'enabled',
    'forceSupported',
    'kind',
    'intervalMs',
    'running',
    'pendingWake',
    'pendingForce',
    'nextCheckAt',
    'nextDueAt',
    'lastStartedAt',
    'lastFinishedAt',
    'lastSummary',
    'lastError',
    'disabledReason',
  ]);
  assert.equal(json.forceSupported, false);
  assert.equal(json.disabledReason, 'Avatar storage is not configured.');
  assert.equal(json.nextCheckAt, null);
  assert.equal(json.nextDueAt, DUE.toISOString());
  assert.equal(json.lastStartedAt, AT.toISOString());
  assert.equal(json.lastFinishedAt, null);
  assert.equal(json.lastSummary, '1 attempted');
  assert.equal(json.lastError, null);

  const noReason = taskJson({
    id: 'poll',
    label: 'Account poll',
    enabled: true,
    forceSupported: true,
    kind: 'due-driven',
    intervalMs: 30_000,
    running: false,
    pendingWake: false,
    pendingForce: false,
    nextCheckAt: undefined,
    nextDueAt: undefined,
    lastStartedAt: undefined,
    lastFinishedAt: undefined,
    lastSummary: undefined,
    lastError: undefined,
    disabledReason: null,
  });
  assert.equal(noReason.forceSupported, true);
  assert.equal(noReason.disabledReason, null);
});
