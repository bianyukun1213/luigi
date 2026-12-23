import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { DeliveryState, TargetRecord } from '../../src/repository/interface.ts';
import {
  describeTargetReason,
  sourcePageResource,
  targetResource,
} from '../../src/http/admin/views/interactions.ts';

/**
 * Ticket 49: the JSON resource builders keep the existing target explanation
 * wording and the delivery state policy the core resend gate shares.
 */

const CREATED = new Date('2026-02-03T04:05:06.000Z');
const LAST_ATTEMPT = new Date('2026-02-03T04:10:00.000Z');
const NEXT_ATTEMPT = new Date('2026-02-03T04:20:00.000Z');

function target(overrides: Partial<TargetRecord> = {}): TargetRecord {
  return {
    id: 'target-1',
    sourcePageId: 'page-1',
    targetUrl: 'https://own.example/post/1',
    state: 'failed',
    attempts: 1,
    lastAttemptAt: LAST_ATTEMPT,
    endpoint: 'https://own.example/webmention',
    statusCode: 404,
    lastReason: 'client-error',
    lastError: 'the endpoint answered 404',
    createdAt: CREATED,
    updatedAt: LAST_ATTEMPT,
    ...overrides,
  };
}

test('every target delivery state keeps its existing explanation', () => {
  const cases: readonly [DeliveryState, string | undefined, string][] = [
    ['sent', undefined, 'the destination accepted it (2xx).'],
    ['unsent', undefined, 'due for delivery; no attempt has finished yet.'],
    ['skipped', 'no-endpoint', 'no Webmention endpoint was found for this target.'],
    ['failed', 'malformed-url', 'the target URL is malformed, so there is no URL to send to.'],
    ['skipped', 'delivery-disabled', 'delivery is disabled in this configuration.'],
    ['failed', 'client-error', 'the destination rejected it (client error).'],
    ['error', 'dns', 'the destination host name did not resolve (DNS failure).'],
    ['failed', 'ineligible-address', 'the destination address is not permitted for delivery.'],
    ['error', 'oversized-response', 'the response from the destination was too large.'],
    ['error', 'server-error', 'the destination was temporarily unreachable (server error).'],
    ['error', 'timeout', 'the destination was temporarily unreachable (timed out).'],
    ['error', 'rate-limited', 'the destination was temporarily unreachable (rate limited).'],
    ['error', undefined, 'the destination was temporarily unreachable; a retry is scheduled.'],
    ['failed', undefined, 'the destination rejected it.'],
    ['skipped', undefined, 'delivery was skipped.'],
  ];
  for (const [state, lastReason, expected] of cases) {
    assert.equal(
      describeTargetReason(target({ state, lastReason })),
      expected,
      `${state} ${lastReason ?? ''}`,
    );
  }
});

test('target resources carry only failed, error and sent resend labels and the full delivery facts', () => {
  const expectedLabels: readonly [DeliveryState, boolean, string | null][] = [
    ['failed', true, 'Resend'],
    ['error', true, 'Resend'],
    ['sent', true, 'Re-send anyway'],
    ['skipped', false, null],
    ['unsent', false, null],
  ];
  for (const [state, resendable, label] of expectedLabels) {
    const resource = targetResource(
      target({
        state,
        lastReason: state === 'failed' || state === 'error' ? 'server-error' : undefined,
        nextAttemptAt: state === 'error' ? NEXT_ATTEMPT : undefined,
        statusCode: state === 'failed' ? undefined : 200,
      }),
    );
    assert.equal(resource.resendable, resendable, state);
    assert.equal(resource.resendLabel, label, state);
    assert.equal(resource.state, state);
    assert.equal(resource.attempts, 1);
    assert.equal(resource.targetUrl, 'https://own.example/post/1');
    assert.equal(resource.createdAt, CREATED.toISOString());
    assert.equal(resource.updatedAt, LAST_ATTEMPT.toISOString());
    assert.equal(resource.lastAttemptAt, LAST_ATTEMPT.toISOString());
    assert.equal(
      resource.nextAttemptAt,
      state === 'error' ? NEXT_ATTEMPT.toISOString() : null,
    );
    assert.equal(
      resource.statusCode,
      state === 'failed' ? null : 200,
    );
    assert.equal(resource.statusUrl, null);
    assert.equal(resource.reasonText, describeTargetReason(target({
      state,
      lastReason: state === 'failed' || state === 'error' ? 'server-error' : undefined,
    })));
  }

  const failed = targetResource(target());
  assert.equal(failed.lastReason, 'client-error');
  assert.equal(failed.lastError, 'the endpoint answered 404');
  assert.equal(failed.endpoint, 'https://own.example/webmention');
  assert.equal(failed.statusCode, 404);
  assert.equal(failed.nextAttemptAt, null);
});

test('source page resources expose the read-only tombstone cause for both origins and null while live', () => {
  const base = {
    id: 'page-1',
    interactionId: 'interaction-1',
    opaqueId: 'opaque-1',
    createdAt: CREATED,
    updatedAt: CREATED,
  };
  const live = sourcePageResource({ ...base, state: 'live' }, 'https://public.example/i/opaque-1');
  assert.equal(live?.state, 'live');
  assert.equal(live?.tombstoneCause, null);
  assert.equal(live?.publicUrl, 'https://public.example/i/opaque-1');
  assert.equal(live?.localPath, '/i/opaque-1');

  const automatic = sourcePageResource(
    { ...base, state: 'tombstone', tombstoneCause: 'silo-deleted' },
    'https://public.example/i/opaque-1',
  );
  assert.equal(automatic?.state, 'tombstone');
  assert.equal(automatic?.tombstoneCause, 'silo-deleted');

  const operator = sourcePageResource(
    { ...base, state: 'tombstone', tombstoneCause: 'operator' },
    undefined,
  );
  assert.equal(operator?.state, 'tombstone');
  assert.equal(operator?.tombstoneCause, 'operator');
  assert.equal(operator?.publicUrl, null);
  assert.equal(sourcePageResource(undefined, undefined), null);
});
