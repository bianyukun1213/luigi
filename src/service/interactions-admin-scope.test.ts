import { test } from 'node:test';
import assert from 'node:assert/strict';

import { countingIds, item, link } from '../fixtures/harness.ts';
import {
  attributeOf,
  descendantElements,
  elementsOf,
  elementsOfTag,
  hasClass,
  interactionRow,
  textOf,
} from '../fixtures/html-dom.ts';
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
 * Ticket 22 at the running-service seam: the Interactions admin page over a
 * real loopback HTTP listener, a fresh SQLite data directory, a fixture
 * extension and a scripted transport.
 */

const OWN = 'https://own.example';
const FRIEND = 'https://friend.example';

test('the default Interactions view lists target-bearing interactions and keeps the examined table while omitting targetless interactions', async (t) => {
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

  const response = await fetch(`${started.base}/admin/interactions`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
  const html = await response.text();

  assert.ok(interactionRow(html, withTarget.id).includes('data-interaction-id'));
  assert.equal(html.includes(`data-interaction-id="${waiting.id}"`), false);
  assert.match(html, /<h2>Examined without a Webmention<\/h2>/);
  assert.ok(html.includes('data-silo-item-id="refused"'));
  assert.ok(html.includes('not public on the silo'));
});

test('scope=all includes a targetless interaction with the waiting wording in its list row and reachable, page-less detail', async (t) => {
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

  const all = await fetch(`${started.base}/admin/interactions?scope=all`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(all.status, 200);
  const allHtml = await all.text();
  assert.ok(interactionRow(allHtml, withTarget.id).includes('data-interaction-id'));
  const waitingRow = interactionRow(allHtml, waiting.id);
  assert.ok(
    waitingRow.includes('No own-site target yet; no source page has been created.'),
    'the targetless list Outcome uses the waiting wording',
  );
  assert.equal(waitingRow.includes('produced no Webmention'), false);
  assert.match(allHtml, /<h2>Examined without a Webmention<\/h2>/);
  assert.ok(allHtml.includes('data-silo-item-id="refused"'));
  assert.ok(allHtml.includes('not public on the silo'));

  const detailLink = new RegExp(
    `data-interaction-id="${waiting.id}">[\\s\\S]*?<a href="([^"]+)"`,
  ).exec(allHtml);
  assert.ok(detailLink !== null, 'the waiting interaction links to its detail page');
  const detailPath = detailLink[1] ?? '';
  assert.equal(detailPath, `/admin/interactions/${waiting.id}`);

  const detail = await fetch(`${started.base}${detailPath}`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(detail.status, 200);
  assert.match(detail.headers.get('content-type') ?? '', /^text\/html/);
  const detailHtml = await detail.text();
  assert.ok(
    detailHtml.includes('No source page has been minted for this item.'),
    'the page-less detail says no source page has been minted',
  );
  assert.equal(detailHtml.includes('Source page:'), false);
  assert.ok(detailHtml.includes('<code>waiting</code>'), 'the silo item id is shown');
  assert.ok(detailHtml.includes('@waiting@fake.example'), 'the author is shown');
  assert.ok(detailHtml.includes('https://fake.example/@waiting/1'), 'the silo permalink is shown');
  assert.ok(detailHtml.includes('This interaction is waiting for an own-site target.'));
  assert.ok(detailHtml.includes(`${FRIEND}/post/2`), 'the reported links are shown');
  assert.ok(
    detailHtml.includes('No own-site target yet; no source page has been created.'),
    'the page-less detail outcome uses the waiting wording',
  );
  assert.equal(detailHtml.includes('produced no Webmention'), false);
  assert.equal(detailHtml.includes('no target matched the configured own sites'), false);
});

interface ScopeLink {
  readonly label: string;
  readonly href: string;
  readonly current: boolean;
}

function scopeLinks(html: string): ScopeLink[] {
  const nav = elementsOf(html).find(
    (element) =>
      element.tagName === 'nav' && attributeOf(element, 'aria-label') === 'Interaction scope',
  );
  assert.ok(nav !== undefined, 'the Interactions view offers its scope navigation');
  return descendantElements(nav)
    .filter((element) => element.tagName === 'a')
    .map((element) => ({
      label: textOf(element).trim(),
      href: attributeOf(element, 'href') ?? '',
      current: attributeOf(element, 'aria-current') === 'page',
    }));
}

function currentTabHref(html: string): string | undefined {
  const nav = elementsOf(html).find(
    (element) =>
      element.tagName === 'nav' && attributeOf(element, 'aria-label') === 'Admin views',
  );
  assert.ok(nav !== undefined, 'the shared admin tab header is present');
  return descendantElements(nav)
    .filter(
      (element) =>
        element.tagName === 'a' && attributeOf(element, 'aria-current') === 'page',
    )
    .map((element) => attributeOf(element, 'href'))[0];
}

test('the default and scope=all views render stateless navigation links, keep the active tab and share the default for other scope values', async (t) => {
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

  async function view(path: string): Promise<{ html: string; response: Response }> {
    const response = await fetch(`${started.base}${path}`, {
      headers: { cookie: started.cookie },
    });
    assert.equal(response.status, 200, `${path} is served with the authentication cookie`);
    assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
    assert.equal(response.headers.get('set-cookie'), null, `${path} writes no preference cookie`);
    return { html: await response.text(), response };
  }

  const fresh = await view('/admin/interactions');
  assert.deepEqual(scopeLinks(fresh.html), [
    { label: 'Own-site interactions', href: '/admin/interactions', current: true },
    { label: 'All interactions', href: '/admin/interactions?scope=all', current: false },
  ]);
  assert.equal(fresh.html.includes(`data-interaction-id="${waiting.id}"`), false);
  assert.ok(interactionRow(fresh.html, withTarget.id).includes('data-interaction-id'));
  assert.equal(currentTabHref(fresh.html), '/admin/interactions');
  assert.equal(/<form\b|<button\b|<input\b|<textarea\b|<select\b/i.test(fresh.html), false);

  const all = await view('/admin/interactions?scope=all');
  assert.deepEqual(scopeLinks(all.html), [
    { label: 'Own-site interactions', href: '/admin/interactions', current: false },
    { label: 'All interactions', href: '/admin/interactions?scope=all', current: true },
  ]);
  assert.equal(interactionRow(all.html, withTarget.id), interactionRow(fresh.html, withTarget.id));
  assert.ok(interactionRow(all.html, waiting.id).includes('data-interaction-id'));
  assert.equal(currentTabHref(all.html), '/admin/interactions');
  assert.equal(/<form\b|<button\b|<input\b|<textarea\b|<select\b/i.test(all.html), false);

  const refreshed = await view('/admin/interactions?scope=all');
  assert.ok(interactionRow(refreshed.html, waiting.id).includes('data-interaction-id'));

  for (const path of [
    '/admin/interactions',
    '/admin/interactions?scope=',
    '/admin/interactions?scope=ALL',
    '/admin/interactions?scope=waiting',
    '/admin/interactions?scope=all&scope=default',
    '/admin/interactions?scope=all&scope=all',
    '/admin/interactions?scope=all&scope=all&scope=default',
    '/admin/interactions?scope%5B%5D=all',
    '/admin/interactions?scope%5B0%5D=all',
    '/admin/interactions?scope%5Bscope%5D=all',
    '/admin/interactions?scope=default',
  ]) {
    const current = await view(path);
    assert.equal(
      scopeLinks(current.html)[0]?.current,
      true,
      `${path} marks the default scope active`,
    );
    assert.ok(interactionRow(current.html, withTarget.id).includes('data-interaction-id'));
    assert.equal(
      current.html.includes(`data-interaction-id="${waiting.id}"`),
      false,
      `${path} renders the default Interactions view`,
    );
  }

  for (const path of ['/admin/interactions', '/admin/interactions?scope=all']) {
    assert.equal((await fetch(`${started.base}${path}`)).status, 401, `${path} requires auth`);
    assert.equal(
      (
        await fetch(`${started.base}${path}`, {
          headers: { cookie: 'luigi_admin=wrong' },
        })
      ).status,
      401,
      `${path} refuses a wrong cookie`,
    );
  }
});

test('target-bearing interactions keep their details and resend control and stay in the default view with historical target rows after links disappear and the page is tombstoned', async (t) => {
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

  const initialList = await fetch(`${started.base}/admin/interactions`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(initialList.status, 200);
  const initialHtml = await initialList.text();
  const initialRow = interactionRow(initialHtml, withTarget.id);
  assert.ok(initialRow.includes('<span class="delivery-state">failed</span>'));
  assert.ok(initialRow.includes('<span class="target-count">1 target</span>'));
  assert.equal(initialHtml.includes(`data-interaction-id="${waiting.id}"`), false);

  const detailPath = `/admin/interactions/${withTarget.id}`;
  const detail = await fetch(`${started.base}${detailPath}`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(detail.status, 200);
  const detailHtml = await detail.text();
  assert.ok(
    detailHtml.includes(
      `<p class="source-page">Source page: <a href="/i/opaque-1">/i/opaque-1</a> ` +
        '<span class="source-state">(live)</span> — public URL ' +
        '<code>https://public.example/i/opaque-1</code></p>',
    ),
    'the existing source link and public URL stay visible',
  );
  const sourceLine = elementsOf(detailHtml).find((element) => hasClass(element, 'source-page'));
  assert.ok(sourceLine !== undefined, 'the detail carries its source-page line');
  assert.ok(
    descendantElements(sourceLine).some(
      (element) => element.tagName === 'a' && attributeOf(element, 'href') === '/i/opaque-1',
    ),
    'the internal source-page link stays unprefixed',
  );
  assert.ok(
    descendantElements(sourceLine).some(
      (element) => hasClass(element, 'source-state') && textOf(element).trim() === '(live)',
    ),
  );
  assert.ok(
    textOf(sourceLine).includes('https://public.example/i/opaque-1'),
    'the source-page line exposes the public URL',
  );
  assert.ok(
    elementsOfTag(detailHtml, 'table').some((table) => hasClass(table, 'targets')),
    'the detail carries the targets table',
  );
  const failedRow = elementsOf(detailHtml).find(
    (element) =>
      element.tagName === 'tr' &&
      hasClass(element, 'target') &&
      attributeOf(element, 'data-target-id') === failed.id,
  );
  assert.ok(failedRow !== undefined, 'the failed target has a row');
  assert.ok(detailHtml.includes(`${OWN}/post/1`));
  assert.ok(
    descendantElements(failedRow).some(
      (element) =>
        element.tagName === 'form' &&
        hasClass(element, 'resend') &&
        attributeOf(element, 'method') === 'post' &&
        attributeOf(element, 'action') === `/admin/targets/${failed.id}/resend`,
    ),
    'a failed target keeps its resend control',
  );
  assert.equal(detailHtml.includes('No source page has been minted for this item.'), false);

  const resend = await fetch(`${started.base}/admin/targets/${failed.id}/resend`, {
    method: 'POST',
    headers: { cookie: started.cookie },
    redirect: 'manual',
  });
  assert.equal(resend.status, 303);
  assert.equal(resend.headers.get('location'), detailPath);
  assert.equal((await repository.getTarget(failed.id))?.state, 'sent');
  assert.equal(transport.requests.length, 2);

  const afterResend = await fetch(`${started.base}${detailPath}`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(afterResend.status, 200);
  const afterResendHtml = await afterResend.text();
  assert.ok(
    elementsOf(afterResendHtml).some(
      (element) => hasClass(element, 'source-state') && textOf(element).trim() === '(live)',
    ),
  );
  const afterRow = elementsOf(afterResendHtml).find(
    (element) =>
      element.tagName === 'tr' &&
      hasClass(element, 'target') &&
      attributeOf(element, 'data-target-id') === failed.id,
  );
  assert.ok(afterRow !== undefined);
  assert.ok(
    descendantElements(afterRow).some(
      (element) => hasClass(element, 'delivery-state') && textOf(element).trim() === 'sent',
    ),
  );
  assert.ok(
    descendantElements(afterRow).some(
      (element) =>
        element.tagName === 'button' && textOf(element).trim() === 'Re-send anyway',
    ),
    'a sent target offers the separately labelled Re-send anyway form',
  );

  extension.setItems([targetBearingItem([link(`${FRIEND}/post/3`, 'in-body')]), waitingItem]);
  const edited = await started.service.pipeline.recordPoll(account.id);
  assert.equal(edited.updated, 1);
  assert.deepEqual(edited.sourcePagesMinted, []);
  assert.equal(await repository.findSourcePageByInteraction(withTarget.id).then((found) => found?.opaqueId), 'opaque-1');
  assert.deepEqual(
    (await repository.listTargets(page.id)).map((target) => target.targetUrl),
    [`${OWN}/post/1`],
  );

  const afterLinkRemoval = await fetch(`${started.base}/admin/interactions`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(afterLinkRemoval.status, 200);
  const afterLinkRemovalHtml = await afterLinkRemoval.text();
  assert.ok(
    interactionRow(afterLinkRemovalHtml, withTarget.id).includes(
      '<span class="target-count">1 target</span>',
    ),
    'historical target rows keep the interaction in the default view after its links stop reaching them',
  );
  assert.equal(afterLinkRemovalHtml.includes(`data-interaction-id="${waiting.id}"`), false);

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
  assert.deepEqual(
    (await repository.listTargets(page.id)).map((target) => target.targetUrl),
    [`${OWN}/post/1`],
    'tombstoning retains the target rows',
  );

  const afterTombstone = await fetch(`${started.base}/admin/interactions`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(afterTombstone.status, 200);
  const afterTombstoneHtml = await afterTombstone.text();
  assert.ok(
    interactionRow(afterTombstoneHtml, withTarget.id).includes(
      '<span class="target-count">1 target</span>',
    ),
    'a tombstoned page with target rows stays in the default view',
  );
  const tombstoneDetail = await fetch(`${started.base}${detailPath}`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(tombstoneDetail.status, 200);
  const tombstoneDetailHtml = await tombstoneDetail.text();
  assert.ok(
    elementsOf(tombstoneDetailHtml).some(
      (element) => hasClass(element, 'source-state') && textOf(element).trim() === '(tombstone)',
    ),
  );
  assert.ok(tombstoneDetailHtml.includes(`${OWN}/post/1`));
});
