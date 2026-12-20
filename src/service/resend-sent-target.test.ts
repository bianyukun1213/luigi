import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TargetNotResendableError } from '../core/pipeline.ts';
import type { TargetRecord } from '../repository/interface.ts';
import { item, link } from '../fixtures/harness.ts';
import { ADMIN_TOKEN, runningService } from '../fixtures/running-service.ts';
import {
  ScriptedTransport,
  erroredOutcome,
  failedOutcome,
  sentOutcome,
  skippedOutcome,
} from '../fixtures/test-doubles.ts';

/**
 * Ticket 27 at the running-service seam: the operator's `Re-send anyway`
 * action for a `sent` target over a real loopback HTTP listener, a fresh
 * SQLite data directory, the fixture extension and a scripted transport.
 */

const OWN = 'https://own.example';

test('a sent target renders a Re-send anyway form whose POST attempts delivery immediately and records the new outcome', async (t) => {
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

  const detailPath = `/admin/interactions/${interaction.id}`;
  const detail = await fetch(`${started.base}${detailPath}`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(detail.status, 200);
  const detailHtml = await detail.text();
  const action = `/admin/targets/${encodeURIComponent(sent.id)}/resend`;
  assert.ok(
    detailHtml.includes(
      `<form class="resend" method="post" action="${action}">` +
        '<button type="submit">Re-send anyway</button></form>',
    ),
    'the sent target has a separately labelled Re-send anyway form',
  );
  assert.equal(action.includes(ADMIN_TOKEN), false, 'the form action carries no token');
  assert.equal(detailHtml.includes(ADMIN_TOKEN), false, 'the page embeds no admin token');
  assert.match(
    detailHtml,
    new RegExp(`<tr class="target" data-target-id="${sent.id}">[\\s\\S]*?<td class="attempts">1</td>`),
    'the interaction page shows the target and its existing attempt count',
  );

  // Browser-cookie authentication stays in place for the new action.
  const unauthorized = await fetch(`${started.base}${action}`, {
    method: 'POST',
    redirect: 'manual',
  });
  assert.equal(unauthorized.status, 401);
  assert.equal(transport.requests.length, 1, 'an unauthenticated POST attempts nothing');
  assert.equal((await repository.getTarget(sent.id))?.attempts, 1);

  started.clock.advance(30_000);
  const resendAt = started.clock.now();
  const response = await fetch(`${started.base}${action}`, {
    method: 'POST',
    headers: { cookie: started.cookie },
    redirect: 'manual',
  });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), detailPath);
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

  const after = await fetch(`${started.base}${detailPath}`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(after.status, 200);
  const afterHtml = await after.text();
  assert.match(
    afterHtml,
    new RegExp(
      `<tr class="target" data-target-id="${sent.id}">[\\s\\S]*?` +
        '<span class="delivery-state">error</span>[\\s\\S]*?<td class="attempts">2</td>',
    ),
  );
  assert.ok(afterHtml.includes('destination server-error'), 'the new error is shown');
  assert.ok(afterHtml.includes('<td class="status-code">500</td>'), 'the new status code is shown');
  assert.ok(
    afterHtml.includes(
      `<form class="resend" method="post" action="${action}">` +
        '<button type="submit">Resend</button></form>',
    ),
    'an errored target keeps the existing Resend label',
  );
});

test('failed and error targets keep Resend, a skipped target offers no resend control and stays not-resendable', async (t) => {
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

  const detailPath = `/admin/interactions/${interaction.id}`;
  const detail = await fetch(`${started.base}${detailPath}`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(detail.status, 200);
  const html = await detail.text();
  const resendAction = (target: TargetRecord): string =>
    `/admin/targets/${encodeURIComponent(target.id)}/resend`;

  assert.equal(
    html.match(/<form\b/g)?.length,
    3,
    'only the sent, failed, and error targets render a resend form',
  );
  assert.ok(
    targetRow(html, sent.id).includes(
      `<form class="resend" method="post" action="${resendAction(sent)}">` +
        '<button type="submit">Re-send anyway</button></form>',
    ),
    'the sent target carries the separate Re-send anyway label',
  );
  for (const target of [failed, error]) {
    assert.ok(
      targetRow(html, target.id).includes(
        `<form class="resend" method="post" action="${resendAction(target)}">` +
          '<button type="submit">Resend</button></form>',
      ),
      `the ${target.state} target keeps the existing Resend form`,
    );
  }
  const skippedRow = targetRow(html, skipped.id);
  assert.equal(/<form\b|<button\b/i.test(skippedRow), false, 'a skipped target offers no control');
  assert.equal(skippedRow.includes('/resend'), false, 'a skipped target shows no resend action');
  assert.equal(html.includes(ADMIN_TOKEN), false, 'no resend form action carries the token');

  const skippedBefore = structuredClone(skipped);
  const response = await fetch(`${started.base}${resendAction(skipped)}`, {
    method: 'POST',
    headers: { cookie: started.cookie },
    redirect: 'manual',
  });
  assert.equal(response.status, 409, 'posting the resend route for a skipped target is refused');
  assert.deepEqual(await repository.getTarget(skipped.id), skippedBefore);
  assert.equal(transport.requests.length, 4, 'the refused resend attempts nothing');

  await assert.rejects(
    () => started.service.pipeline.resendTarget(skipped.id),
    (error: unknown) =>
      error instanceof TargetNotResendableError &&
      error.targetId === skipped.id &&
      error.state === 'skipped',
    'the resend operation still raises the not-resendable error for a skipped target',
  );
  assert.deepEqual(await repository.getTarget(skipped.id), skippedBefore);
  assert.equal(transport.requests.length, 4);
});

function targetRow(html: string, targetId: string): string {
  const match = new RegExp(
    `<tr class="target" data-target-id="${targetId}">[\\s\\S]*?</tr>`,
  ).exec(html);
  assert.ok(match !== null, `target ${targetId} has a row`);
  return match[0];
}
