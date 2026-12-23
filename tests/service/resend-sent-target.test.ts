import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TargetNotResendableError } from '../../src/core/pipeline.ts';
import type { TargetRecord } from '../../src/repository/interface.ts';
import { item, link } from '../support/harness/harness.ts';
import { runningService } from '../support/harness/running-service.ts';
import {
  ScriptedTransport,
  erroredOutcome,
  failedOutcome,
  sentOutcome,
  skippedOutcome,
} from '../support/doubles/test-doubles.ts';

/**
 * Ticket 27 and ticket 49 at the running-service seam: the operator's
 * `Re-send anyway` action for a `sent` target through the RESTful target
 * resend subresource over a real loopback HTTP listener, and the state policy
 * that keeps skipped targets non-resendable.
 */

const OWN = 'https://own.example';

interface TargetResource {
  readonly id: string;
  readonly targetUrl: string;
  readonly state: string;
  readonly attempts: number;
  readonly lastAttemptAt: string | null;
  readonly nextAttemptAt: string | null;
  readonly lastReason: string | null;
  readonly lastError: string | null;
  readonly statusCode: number | null;
  readonly resendable: boolean;
  readonly resendLabel: string | null;
  readonly reasonText: string;
}

interface InteractionDetail {
  readonly id: string;
  readonly targets: readonly TargetResource[];
}

async function getDetail(
  base: string,
  cookie: string,
  interactionId: string,
): Promise<InteractionDetail> {
  const response = await fetch(`${base}/admin/api/interactions/${encodeURIComponent(interactionId)}`, {
    headers: { cookie },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  return (await response.json()) as InteractionDetail;
}

test('a sent target resource offers Re-send anyway with a POST that attempts delivery immediately and returns the new outcome', async (t) => {
  const transport = new ScriptedTransport((_request, attempt) =>
    attempt === 1 ? sentOutcome(201) : erroredOutcome('server-error'),
  );
  const fixture = runningService(t, {
    prefix: 'luigi-resend-sent-',
    dormant: true,
    service: { transport },
  });
  const started = await fixture.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  const extension = started.fake;
  assert.ok(extension !== undefined);
  extension.setItems([
    item({
      id: 'sent-1',
      classified: 'like-of',
      links: [link(`${OWN}/post/sent`)],
    }),
  ]);
  await started.service.pipeline.recordPoll(account.id);

  const repository = started.service.repository;
  const interaction = await repository.findInteractionBySiloItem(account.id, 'sent-1');
  assert.ok(interaction !== undefined);
  const page = await repository.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const [sent] = await repository.listTargets(page.id);
  assert.ok(sent !== undefined);
  assert.equal(sent.state, 'sent');
  assert.equal(sent.attempts, 1);
  assert.equal(sent.statusCode, 201);
  assert.equal(transport.requests.length, 1);

  const detail = await getDetail(started.base, started.cookie, interaction.id);
  assert.equal(detail.targets.length, 1);
  const resource = detail.targets[0];
  assert.ok(resource !== undefined);
  assert.equal(resource.id, sent.id);
  assert.equal(resource.state, 'sent');
  assert.equal(resource.attempts, 1, 'the detail resource shows the existing attempt count');
  assert.equal(resource.resendable, true);
  assert.equal(resource.resendLabel, 'Re-send anyway');

  const action = `/admin/api/targets/${encodeURIComponent(sent.id)}/resends`;
  // Browser-cookie authentication stays in place for the new action.
  const unauthorized = await fetch(`${started.base}${action}`, { method: 'POST' });
  assert.equal(unauthorized.status, 401);
  assert.equal(transport.requests.length, 1, 'an unauthenticated POST attempts nothing');
  assert.equal((await repository.getTarget(sent.id))?.attempts, 1);

  started.clock.advance(30_000);
  const resendAt = started.clock.now();
  const response = await fetch(`${started.base}${action}`, {
    method: 'POST',
    headers: { cookie: started.cookie },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  const body = (await response.json()) as TargetResource;
  assert.equal(body.id, sent.id);
  assert.equal(body.targetUrl, `${OWN}/post/sent`);
  assert.equal(body.state, 'error');
  assert.equal(body.attempts, 2, 'the new attempt increments the preserved attempt count');
  assert.equal(body.lastAttemptAt, resendAt.toISOString());
  assert.equal(body.statusCode, 500);
  assert.equal(body.lastReason, 'server-error');
  assert.equal(body.lastError, 'destination server-error');
  assert.ok(
    body.nextAttemptAt !== null && Date.parse(body.nextAttemptAt) > resendAt.getTime(),
    'the new errored outcome schedules its normal retry time',
  );
  assert.equal(body.resendable, true);
  assert.equal(body.resendLabel, 'Resend', 'an errored target keeps the existing Resend label');
  assert.match(body.reasonText, /temporarily unreachable/i);

  assert.equal(
    transport.requests.length,
    2,
    'the resend attempts delivery immediately without waiting for a retry time or an edit',
  );
  assert.equal(transport.requests[1]?.target, `${OWN}/post/sent`);
  assert.equal(transport.requests[1]?.source, transport.requests[0]?.source);

  const updated = await repository.getTarget(sent.id);
  assert.ok(updated !== undefined);
  assert.equal(updated.state, 'error');
  assert.equal(updated.attempts, 2, 'the new attempt increments the preserved attempt count');
  assert.equal(updated.lastAttemptAt?.toISOString(), resendAt.toISOString());
  assert.equal(updated.statusCode, 500);
  assert.equal(updated.lastReason, 'server-error');
  assert.equal(updated.lastError, 'destination server-error');
  assert.ok(
    updated.nextAttemptAt !== undefined &&
      updated.nextAttemptAt.getTime() > resendAt.getTime(),
    'the new errored outcome schedules its normal retry time',
  );

  const queued = started.logger.entries.find(
    (entry) => entry.message === 'target queued for redelivery',
  );
  assert.ok(queued !== undefined, 'staging the sent target is logged');
  assert.deepEqual(queued.data as Record<string, unknown>, {
    targetId: sent.id,
    sourcePageId: page.id,
    targetUrl: `${OWN}/post/sent`,
    previousState: 'sent',
    state: 'unsent',
    cause: 'manual resend',
  });
  const attempts = started.logger.entries.filter((entry) => entry.message === 'delivery attempt');
  assert.equal(attempts.length, 2, 'both the original and the manual attempt are logged');
  const manual = attempts[1]?.data as Record<string, unknown>;
  assert.equal(manual['targetId'], sent.id);
  assert.equal(manual['state'], 'error');
  assert.equal(manual['attempts'], 2);
  assert.equal(manual['statusCode'], 500);
  assert.equal(manual['error'], 'destination server-error');

  const after = await getDetail(started.base, started.cookie, interaction.id);
  const afterTarget = after.targets[0];
  assert.ok(afterTarget !== undefined);
  assert.equal(afterTarget.state, 'error');
  assert.equal(afterTarget.attempts, 2);
  assert.equal(afterTarget.lastError, 'destination server-error', 'the new error is shown');
  assert.equal(afterTarget.statusCode, 500, 'the new status code is shown');
  assert.equal(afterTarget.resendLabel, 'Resend');
  assert.equal(afterTarget.resendable, true);
});

test('failed and error targets keep Resend, a skipped target stays non-resendable resource and route', async (t) => {
  const transport = new ScriptedTransport((request) => {
    if (request.target.endsWith('/failed')) return failedOutcome(404);
    if (request.target.endsWith('/error')) return erroredOutcome('server-error');
    if (request.target.endsWith('/skipped')) return skippedOutcome('no-endpoint');
    return sentOutcome(200);
  });
  const fixture = runningService(t, {
    prefix: 'luigi-resend-sent-',
    dormant: true,
    service: { transport },
  });
  const started = await fixture.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  const extension = started.fake;
  assert.ok(extension !== undefined);
  extension.setItems([
    item({
      id: 'mixed-1',
      classified: 'like-of',
      links: [
        link(`${OWN}/post/sent`),
        link(`${OWN}/post/failed`),
        link(`${OWN}/post/error`),
        link(`${OWN}/post/skipped`),
      ],
    }),
  ]);
  await started.service.pipeline.recordPoll(account.id);

  const repository = started.service.repository;
  const interaction = await repository.findInteractionBySiloItem(account.id, 'mixed-1');
  assert.ok(interaction !== undefined);
  const page = await repository.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const targets = await repository.listTargets(page.id);
  const bySuffix = (suffix: string): TargetRecord => {
    const found = targets.find((target) => target.targetUrl.endsWith(`/${suffix}`));
    assert.ok(found !== undefined, `target ${suffix} exists`);
    return found;
  };
  const sent = bySuffix('sent');
  const failed = bySuffix('failed');
  const error = bySuffix('error');
  const skipped = bySuffix('skipped');
  assert.equal(sent.state, 'sent');
  assert.equal(failed.state, 'failed');
  assert.equal(error.state, 'error');
  assert.equal(skipped.state, 'skipped');
  assert.equal(transport.requests.length, 4);

  const detail = await getDetail(started.base, started.cookie, interaction.id);
  assert.equal(detail.targets.length, 4);
  const resourceOf = (target: TargetRecord): TargetResource => {
    const found = detail.targets.find((candidate) => candidate.id === target.id);
    assert.ok(found !== undefined, `target ${target.id} is embedded`);
    return found;
  };
  assert.equal(resourceOf(sent).resendable, true);
  assert.equal(resourceOf(sent).resendLabel, 'Re-send anyway');
  for (const target of [failed, error]) {
    assert.equal(resourceOf(target).resendable, true);
    assert.equal(resourceOf(target).resendLabel, 'Resend');
  }
  assert.equal(resourceOf(skipped).resendable, false);
  assert.equal(resourceOf(skipped).resendLabel, null);

  const skippedBefore = structuredClone(skipped);
  const response = await fetch(
    `${started.base}/admin/api/targets/${encodeURIComponent(skipped.id)}/resends`,
    { method: 'POST', headers: { cookie: started.cookie } },
  );
  assert.equal(response.status, 409, 'posting the resend subresource for a skipped target is refused');
  assert.deepEqual(await response.json(), {
    statusCode: 409,
    error: 'Conflict',
    message: `target ${skipped.id} is skipped; only failed, errored, or sent targets can be resent`,
  });
  assert.deepEqual(await repository.getTarget(skipped.id), skippedBefore);
  assert.equal(transport.requests.length, 4, 'the refused resend attempts nothing');

  await assert.rejects(
    () => started.service.pipeline.resendTarget(skipped.id),
    (caught: unknown) =>
      caught instanceof TargetNotResendableError &&
      caught.targetId === skipped.id &&
      caught.state === 'skipped',
    'the resend operation still raises the not-resendable error for a skipped target',
  );
  assert.deepEqual(await repository.getTarget(skipped.id), skippedBefore);
  assert.equal(transport.requests.length, 4);
});
