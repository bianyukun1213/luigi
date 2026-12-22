import { test } from 'node:test';
import assert from 'node:assert/strict';

import { countingIds, item, link } from '../fixtures/harness.ts';
import { runningService } from '../fixtures/running-service.ts';
import { ScriptedTransport, failedOutcome, sentOutcome } from '../fixtures/test-doubles.ts';

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Ticket 22 and ticket 49 at the running-service seam: the Interactions
 * resources and page shells over a real loopback HTTP listener, a fresh
 * SQLite data directory, a fixture extension and a scripted transport.
 */

const OWN = 'https://own.example';
const FRIEND = 'https://friend.example';

function isStandardValidationError(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const record = body as Record<string, unknown>;
  return (
    record['statusCode'] === 400 &&
    record['error'] === 'Bad Request' &&
    record['code'] === 'FST_ERR_VALIDATION' &&
    typeof record['message'] === 'string' &&
    Array.isArray(record['validation']) &&
    record['validation'].length > 0
  );
}

interface JsonResource {
  readonly [key: string]: unknown;
}

async function getJson(
  base: string,
  path: string,
  cookie: string,
  expectedStatus = 200,
): Promise<JsonResource> {
  const response = await fetch(`${base}${path}`, { headers: { cookie } });
  assert.equal(response.status, expectedStatus, `GET ${path}`);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  return (await response.json()) as JsonResource;
}

interface SummaryResource {
  readonly id: string;
  readonly targets: readonly { readonly id: string; readonly state: string; readonly lastReason: string | null }[];
}

interface DetailResource {
  readonly id: string;
  readonly type: string;
  readonly authorIdentity: string;
  readonly siloItemId: string;
  readonly body: string;
  readonly siloPermalink: string | null;
  readonly gone: boolean;
  readonly links: readonly { readonly url: string; readonly role: string }[];
  readonly sourcePage: {
    readonly id: string;
    readonly interactionId: string;
    readonly opaqueId: string;
    readonly state: string;
    readonly tombstoneCause: string | null;
    readonly localPath: string;
    readonly publicUrl: string | null;
  } | null;
  readonly targets: readonly {
    readonly id: string;
    readonly targetUrl: string;
    readonly state: string;
    readonly attempts: number;
    readonly lastReason: string | null;
    readonly resendable: boolean;
    readonly resendLabel: string | null;
  }[];
}

function summaries(resource: JsonResource): readonly SummaryResource[] {
  return resource['items'] as readonly SummaryResource[];
}

test('the default interactions collection lists target-bearing interactions and omits targetless ones while the examined collection keeps refused observations', async (t) => {
  const fixture = runningService(t, {
    prefix: 'luigi-admin-scope-',
    dormant: true,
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
      id: 'with-target',
      classified: 'like-of',
      author: '@with@fake.example',
      nativeId: 'with-native',
      siloPermalink: 'https://fake.example/@with/1',
      links: [link(`${OWN}/post/1`)],
      body: 'This interaction has an own-site target.',
    }),
    item({
      id: 'waiting',
      classified: 'like-of',
      author: '@waiting@fake.example',
      nativeId: 'waiting-native',
      siloPermalink: 'https://fake.example/@waiting/1',
      links: [link(`${FRIEND}/post/2`)],
      body: 'This interaction is waiting for an own-site target.',
    }),
    item({
      id: 'refused',
      classified: 'like-of',
      author: '@refused@fake.example',
      nativeId: 'refused-native',
      siloPermalink: 'https://fake.example/@refused/1',
      links: [link(`${OWN}/post/3`)],
      isPublic: false,
      body: 'This observation was refused.',
    }),
  ]);
  await started.service.pipeline.recordPoll(account.id);

  const recorded = await started.service.repository.listInteractions(account.id);
  const withTarget = recorded.find((interaction) => interaction.siloItemId === 'with-target');
  const waiting = recorded.find((interaction) => interaction.siloItemId === 'waiting');
  assert.ok(withTarget !== undefined);
  assert.ok(waiting !== undefined);

  const list = await getJson(started.base, '/admin/api/interactions', started.cookie);
  assert.equal(list['scope'], 'default');
  const items = summaries(list);
  assert.ok(items.some((row) => row.id === withTarget.id));
  assert.equal(items.some((row) => row.id === waiting.id), false);
  const row = items.find((entry) => entry.id === withTarget.id);
  assert.equal(row?.targets.length, 1);
  assert.equal(row?.targets[0]?.state, 'sent');

  const examined = await getJson(started.base, '/admin/api/examined-interactions', started.cookie);
  const examinedItems = examined['items'] as readonly {
    readonly siloItemId: string;
    readonly reason: string;
  }[];
  assert.ok(examinedItems.some((entry) => entry.siloItemId === 'refused'));
  assert.equal(
    examinedItems.find((entry) => entry.siloItemId === 'refused')?.reason,
    'not public on the silo',
  );
  assert.equal(examinedItems.some((entry) => entry.siloItemId === 'with-target'), false);
  assert.equal(examinedItems.some((entry) => entry.siloItemId === 'waiting'), false);
});

test('scope=all includes a targetless interaction with an empty target list and a page-less detail resource', async (t) => {
  const fixture = runningService(t, {
    prefix: 'luigi-admin-scope-',
    dormant: true,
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
      id: 'with-target',
      classified: 'like-of',
      author: '@with@fake.example',
      nativeId: 'with-native',
      siloPermalink: 'https://fake.example/@with/1',
      links: [link(`${OWN}/post/1`)],
      body: 'This interaction has an own-site target.',
    }),
    item({
      id: 'waiting',
      classified: 'mention-of',
      author: '@waiting@fake.example',
      nativeId: 'waiting-native',
      siloPermalink: 'https://fake.example/@waiting/1',
      links: [link(`${FRIEND}/post/2`, 'in-body')],
      body: 'This interaction is waiting for an own-site target.',
    }),
    item({
      id: 'refused',
      classified: 'like-of',
      author: '@refused@fake.example',
      nativeId: 'refused-native',
      siloPermalink: 'https://fake.example/@refused/1',
      links: [link(`${OWN}/post/3`)],
      isPublic: false,
      body: 'This observation was refused.',
    }),
  ]);
  await started.service.pipeline.recordPoll(account.id);

  const recorded = await started.service.repository.listInteractions(account.id);
  const withTarget = recorded.find((interaction) => interaction.siloItemId === 'with-target');
  const waiting = recorded.find((interaction) => interaction.siloItemId === 'waiting');
  assert.ok(withTarget !== undefined);
  assert.ok(waiting !== undefined);
  assert.equal(
    await started.service.repository.findSourcePageByInteraction(waiting.id),
    undefined,
  );

  const defaultList = await getJson(started.base, '/admin/api/interactions', started.cookie);
  assert.equal(summaries(defaultList).some((row) => row.id === waiting.id), false);

  const all = await getJson(started.base, '/admin/api/interactions?scope=all', started.cookie);
  assert.equal(all['scope'], 'all');
  const allItems = summaries(all);
  assert.ok(allItems.some((row) => row.id === withTarget.id));
  const waitingRow = allItems.find((row) => row.id === waiting.id);
  assert.ok(waitingRow !== undefined, 'the all-interactions collection includes the targetless interaction');
  assert.deepEqual(waitingRow.targets, []);

  const examined = await getJson(started.base, '/admin/api/examined-interactions', started.cookie);
  const examinedItems = examined['items'] as readonly {
    readonly siloItemId: string;
    readonly reason: string;
  }[];
  assert.ok(examinedItems.some((entry) => entry.siloItemId === 'refused'));
  assert.ok(
    examinedItems.some((entry) => entry.siloItemId === 'refused' && entry.reason === 'not public on the silo'),
  );

  const detailResponse = await fetch(
    `${started.base}/admin/api/interactions/${encodeURIComponent(waiting.id)}`,
    { headers: { cookie: started.cookie } },
  );
  assert.equal(detailResponse.status, 200);
  const detail = (await detailResponse.json()) as DetailResource;
  assert.equal(detail.id, waiting.id);
  assert.equal(detail.type, 'mention-of');
  assert.equal(detail.siloItemId, 'waiting');
  assert.equal(detail.authorIdentity, '@waiting@fake.example');
  assert.equal(detail.siloPermalink, 'https://fake.example/@waiting/1');
  assert.equal(detail.body, 'This interaction is waiting for an own-site target.');
  assert.equal(detail.sourcePage, null);
  assert.deepEqual(detail.targets, []);
  assert.equal(detail.gone, false);
  assert.ok(detail.links.some((entry) => entry.url === `${FRIEND}/post/2`));

  const detailShell = await fetch(
    `${started.base}/admin/interactions/${encodeURIComponent(waiting.id)}`,
    { headers: { cookie: started.cookie } },
  );
  assert.equal(detailShell.status, 200);
  assert.match(detailShell.headers.get('content-type') ?? '', /^text\/html/);
  const detailHtml = await detailShell.text();
  assert.match(detailHtml, /data-interaction-detail-root/);
  assert.match(detailHtml, /src="\/admin\/client\/interactions\.js"/);
  assert.equal(detailHtml.includes('waiting'), false, 'the shell bakes no interaction data');
});

test('the API scope validates exactly default and all while the pages stay stateless shells that keep the active tab and require auth', async (t) => {
  const fixture = runningService(t, {
    prefix: 'luigi-admin-scope-',
    dormant: true,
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
      id: 'with-target',
      links: [link(`${OWN}/post/1`)],
      body: 'This interaction has an own-site target.',
    }),
    item({
      id: 'waiting',
      links: [link(`${FRIEND}/post/2`)],
      body: 'This interaction is waiting for an own-site target.',
    }),
  ]);
  await started.service.pipeline.recordPoll(account.id);

  const recorded = await started.service.repository.listInteractions(account.id);
  const withTarget = recorded.find((interaction) => interaction.siloItemId === 'with-target');
  const waiting = recorded.find((interaction) => interaction.siloItemId === 'waiting');
  assert.ok(withTarget !== undefined);
  assert.ok(waiting !== undefined);

  const fresh = await getJson(started.base, '/admin/api/interactions', started.cookie);
  assert.equal(fresh['scope'], 'default');
  assert.ok(summaries(fresh).some((row) => row.id === withTarget.id));
  assert.equal(summaries(fresh).some((row) => row.id === waiting.id), false);

  const all = await getJson(started.base, '/admin/api/interactions?scope=all', started.cookie);
  assert.equal(all['scope'], 'all');
  assert.ok(summaries(all).some((row) => row.id === withTarget.id));
  assert.ok(summaries(all).some((row) => row.id === waiting.id));

  const explicitDefault = await getJson(
    started.base,
    '/admin/api/interactions?scope=default',
    started.cookie,
  );
  assert.equal(explicitDefault['scope'], 'default');

  for (const query of [
    'scope=',
    'scope=ALL',
    'scope=waiting',
    'scope=all&scope=default',
    'scope=all&scope=all',
    'scope=all&scope=all&scope=default',
    'scope%5B%5D=all',
    'scope%5B0%5D=all',
    'scope%5Bscope%5D=all',
    'unexpected=1',
    'scope=all&unexpected=1',
  ]) {
    const response = await fetch(`${started.base}/admin/api/interactions?${query}`, {
      headers: { cookie: started.cookie },
    });
    assert.equal(response.status, 400, query);
    const body = await response.json();
    assert.ok(
      isStandardValidationError(body),
      `${query} answers the standard validation envelope: ${JSON.stringify(body)}`,
    );
  }

  async function view(path: string): Promise<{ html: string; response: Response }> {
    const response = await fetch(`${started.base}${path}`, {
      headers: { cookie: started.cookie },
    });
    assert.equal(response.status, 200, `${path} is served with the authentication cookie`);
    assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
    assert.equal(response.headers.get('set-cookie'), null, `${path} writes no preference cookie`);
    return { html: await response.text(), response };
  }

  for (const path of ['/admin/interactions', '/admin/interactions?scope=all', '/admin/interactions?scope=waiting']) {
    const { html } = await view(path);
    assert.match(html, /data-interactions-root/);
    assert.match(html, /<script type="module" src="\/admin\/client\/interactions\.js"><\/script>/);
    assert.match(
      html,
      /class="tab active"[^>]*aria-current="page"[^>]*href="\/admin\/interactions"|href="\/admin\/interactions"[^>]*aria-current="page"/,
    );
    assert.equal(html.includes(`data-interaction-id="${waiting.id}"`), false);
    assert.equal(/<form\b|<button\b|<input\b|<textarea\b|<select\b/i.test(html), false);
    assert.equal(html.includes('waiting'), false, 'the shell carries no interaction data');
  }

  for (const path of [
    '/admin/interactions',
    '/admin/interactions?scope=all',
    '/admin/api/interactions',
    '/admin/api/interactions?scope=all',
  ]) {
    const anonymous = await fetch(`${started.base}${path}`);
    assert.equal(anonymous.status, 401, `${path} requires auth`);
    const wrong = await fetch(`${started.base}${path}`, {
      headers: { cookie: 'luigi_admin=wrong' },
    });
    assert.equal(wrong.status, 401, `${path} refuses a wrong cookie`);
  }
});

test('target-bearing interactions keep their detail, resend action and historical targets after links disappear and the page is tombstoned', async (t) => {
  const transport = new ScriptedTransport((_request, attempt) =>
    attempt === 1 ? failedOutcome(404) : sentOutcome(),
  );
  const fixture = runningService(t, {
    prefix: 'luigi-admin-scope-',
    dormant: true,
    service: { transport, mintOpaqueId: countingIds('opaque') },
  });
  const started = await fixture.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  const extension = started.fake;
  assert.ok(extension !== undefined);
  const repository = started.service.repository;

  function targetBearingItem(links: readonly ReturnType<typeof link>[]) {
    return item({
      id: 'with-target',
      classified: 'like-of',
      author: '@with@fake.example',
      nativeId: 'with-native',
      siloPermalink: 'https://fake.example/@with/1',
      links,
      body: 'This interaction has a delivery history.',
    });
  }
  const waitingItem = item({
    id: 'waiting',
    classified: 'like-of',
    author: '@waiting@fake.example',
    nativeId: 'waiting-native',
    siloPermalink: 'https://fake.example/@waiting/1',
    links: [link(`${FRIEND}/post/2`)],
    body: 'This interaction is waiting for an own-site target.',
  });

  extension.setItems([targetBearingItem([link(`${OWN}/post/1`)]), waitingItem]);
  await started.service.pipeline.recordPoll(account.id);

  const withTarget = await repository.findInteractionBySiloItem(account.id, 'with-target');
  const waiting = await repository.findInteractionBySiloItem(account.id, 'waiting');
  assert.ok(withTarget !== undefined);
  assert.ok(waiting !== undefined);
  const page = await repository.findSourcePageByInteraction(withTarget.id);
  assert.ok(page !== undefined);
  assert.equal(page.state, 'live');
  assert.equal(page.opaqueId, 'opaque-1');
  const [failed] = await repository.listTargets(page.id);
  assert.ok(failed !== undefined);
  assert.equal(failed.state, 'failed');

  const initialList = await getJson(started.base, '/admin/api/interactions', started.cookie);
  const initialItems = summaries(initialList);
  assert.ok(initialItems.some((row) => row.id === withTarget.id));
  assert.equal(initialItems.some((row) => row.id === waiting.id), false);
  const initialRow = initialItems.find((row) => row.id === withTarget.id);
  assert.equal(initialRow?.targets[0]?.state, 'failed');
  assert.equal(initialRow?.targets[0]?.lastReason, 'client-error');

  const detail = (await getJson(
    started.base,
    `/admin/api/interactions/${encodeURIComponent(withTarget.id)}`,
    started.cookie,
  )) as unknown as DetailResource;
  assert.ok(detail.sourcePage !== null);
  assert.equal(detail.sourcePage.localPath, '/i/opaque-1');
  assert.equal(detail.sourcePage.state, 'live');
  assert.equal(detail.sourcePage.tombstoneCause, null);
  assert.equal(detail.sourcePage.publicUrl, 'https://public.example/i/opaque-1');
  assert.equal(detail.targets.length, 1);
  assert.equal(detail.targets[0]?.targetUrl, `${OWN}/post/1`);
  assert.equal(detail.targets[0]?.state, 'failed');
  assert.equal(detail.targets[0]?.attempts, 1);
  assert.equal(detail.targets[0]?.lastReason, 'client-error');
  assert.equal(detail.targets[0]?.resendable, true);
  assert.equal(detail.targets[0]?.resendLabel, 'Resend');

  const resend = await fetch(
    `${started.base}/admin/api/targets/${encodeURIComponent(failed.id)}/resends`,
    { method: 'POST', headers: { cookie: started.cookie } },
  );
  assert.equal(resend.status, 200);
  const resent = (await resend.json()) as {
    readonly id: string;
    readonly state: string;
    readonly attempts: number;
    readonly resendLabel: string;
    readonly resendable: boolean;
  };
  assert.equal(resent.id, failed.id);
  assert.equal(resent.state, 'sent');
  assert.equal(resent.attempts, 2);
  assert.equal(resent.resendable, true);
  assert.equal(resent.resendLabel, 'Re-send anyway');
  assert.equal((await repository.getTarget(failed.id))?.state, 'sent');
  assert.equal(transport.requests.length, 2);

  const afterResend = (await getJson(
    started.base,
    `/admin/api/interactions/${encodeURIComponent(withTarget.id)}`,
    started.cookie,
  )) as unknown as DetailResource;
  assert.equal(afterResend.sourcePage?.state, 'live');
  assert.equal(afterResend.targets[0]?.state, 'sent');
  assert.equal(afterResend.targets[0]?.attempts, 2);
  assert.equal(afterResend.targets[0]?.resendLabel, 'Re-send anyway');

  extension.setItems([targetBearingItem([link(`${FRIEND}/post/3`, 'in-body')]), waitingItem]);
  const edited = await started.service.pipeline.recordPoll(account.id);
  assert.equal(edited.updated, 1);
  assert.deepEqual(edited.sourcePagesMinted, []);
  assert.equal(await repository.findSourcePageByInteraction(withTarget.id).then((found) => found?.opaqueId), 'opaque-1');
  assert.deepEqual(
    (await repository.listTargets(page.id)).map((target) => target.targetUrl),
    [`${OWN}/post/1`],
  );

  const afterLinkRemoval = await getJson(started.base, '/admin/api/interactions', started.cookie);
  const afterLinkRemovalItems = summaries(afterLinkRemoval);
  assert.ok(
    afterLinkRemovalItems.some((row) => row.id === withTarget.id),
    'historical target rows keep the interaction in the default collection after its links stop reaching them',
  );
  const afterLinkRemovalRow = afterLinkRemovalItems.find((row) => row.id === withTarget.id);
  assert.equal(afterLinkRemovalRow?.targets.length, 1);
  assert.equal(afterLinkRemovalItems.some((row) => row.id === waiting.id), false);

  extension.setItems([waitingItem]);
  const triggeringPage = await fetch(`${started.base}/i/opaque-1`);
  assert.equal(triggeringPage.status, 200, 'the triggering request serves the stored snapshot');
  await triggeringPage.text();
  await waitFor(
    async () => (await repository.getSourcePage(page.id))?.state === 'tombstone',
    'the background deletion refresh',
  );
  const publicPage = await fetch(`${started.base}/i/opaque-1`);
  assert.equal(publicPage.status, 410);
  const tombstoned = await repository.getSourcePage(page.id);
  assert.equal(tombstoned?.state, 'tombstone');
  assert.equal(tombstoned?.tombstoneCause, 'silo-deleted');
  assert.deepEqual(
    (await repository.listTargets(page.id)).map((target) => target.targetUrl),
    [`${OWN}/post/1`],
    'tombstoning retains the target rows',
  );

  const afterTombstone = await getJson(started.base, '/admin/api/interactions', started.cookie);
  const afterTombstoneItems = summaries(afterTombstone);
  assert.ok(
    afterTombstoneItems.some((row) => row.id === withTarget.id),
    'a tombstoned page with target rows stays in the default collection',
  );
  assert.equal(afterTombstoneItems.some((row) => row.id === waiting.id), false);

  const tombstoneDetail = (await getJson(
    started.base,
    `/admin/api/interactions/${encodeURIComponent(withTarget.id)}`,
    started.cookie,
  )) as unknown as DetailResource;
  assert.equal(tombstoneDetail.sourcePage?.state, 'tombstone');
  assert.equal(tombstoneDetail.sourcePage?.tombstoneCause, 'silo-deleted');
  assert.equal(tombstoneDetail.targets[0]?.targetUrl, `${OWN}/post/1`);
  assert.equal(tombstoneDetail.targets[0]?.state, 'sent');
});
