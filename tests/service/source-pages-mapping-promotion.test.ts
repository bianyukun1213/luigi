import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { AuthorProfile } from '../../src/extension/interface.ts';
import { countingIds, item } from '../support/harness/harness.ts';
import { authHeaders, runningService } from '../support/harness/running-service.ts';

/**
 * Ticket 20 at the running-service seam: the real admin mapping import route
 * over loopback HTTP promotes a targetless interaction recorded in fresh
 * SQLite, delivers its first target once, and exposes it as target-bearing.
 */

const COPY = 'https://fake.example/@alice/copy-1';
const OWN_POST = 'https://own.example/posts/1';
const BOB_NATIVE = 'bob-native';
const BOB_IDENTITY = '@bob@fake.example';
const BOB_PROFILE: AuthorProfile = {
  displayName: 'Bob B.',
  handle: '@bob@fake.example',
  profileUrl: 'https://fake.example/@bob',
};

test('the real admin mapping import route promotes a targetless interaction, delivers once and shows it target-bearing', async (t) => {
  const fixture = runningService(t, {
    prefix: 'luigi-mapping-promotion-service-',
    dormant: true,
    service: { mintOpaqueId: countingIds('opaque') },
  });
  const started = await fixture.start();
  const repository = started.service.repository;
  const transport = started.transport;
  const extension = started.fake;
  assert.ok(extension !== undefined);
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });

  extension.setItems([
    item({
      id: 'like-1',
      classified: 'like-of',
      author: BOB_IDENTITY,
      nativeId: BOB_NATIVE,
      body: 'A like with no own-site link.',
      siloPermalink: COPY,
      links: [],
      profile: BOB_PROFILE,
    }),
  ]);
  const poll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(poll.created, 1);
  assert.deepEqual(poll.sourcePagesMinted, []);
  assert.deepEqual(poll.targetsCreated, []);
  assert.equal(transport.requests.length, 0);
  const interaction = await repository.findInteractionBySiloItem(account.id, 'like-1');
  assert.ok(interaction !== undefined);
  assert.equal(await repository.findSourcePageByInteraction(interaction.id), undefined);

  const route = `${started.base}/admin/api/syndication-mappings/imports`;
  const payload = JSON.stringify({
    mappings: [{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }],
  });
  const imported = await fetch(route, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: payload,
  });
  assert.equal(imported.status, 200);
  const importedBody = (await imported.json()) as { imported: number };
  assert.equal(importedBody.imported, 1);

  const page = await repository.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined, 'the admin import promoted the interaction in the same operation');
  assert.equal(page.state, 'live');
  assert.equal(page.opaqueId, 'opaque-1');
  const targets = await repository.listTargets(page.id);
  assert.deepEqual(
    targets.map((target) => [target.targetUrl, target.state, target.attempts]),
    [[OWN_POST, 'sent', 1]],
  );
  assert.deepEqual(
    transport.requests.map((request) => [request.source, request.target]),
    [[`https://public.example/i/opaque-1`, OWN_POST]],
  );

  const served = await fetch(`${started.base}/i/opaque-1`);
  assert.equal(served.status, 200);
  const servedHtml = await served.text();
  assert.ok(servedHtml.includes(OWN_POST));

  const listResponse = await fetch(`${started.base}/admin/api/interactions`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(listResponse.status, 200);
  assert.match(listResponse.headers.get('content-type') ?? '', /^application\/json/);
  const list = (await listResponse.json()) as {
    readonly items: readonly {
      readonly id: string;
      readonly targets: readonly { readonly state: string }[];
    }[];
  };
  const row = list.items.find((entry) => entry.id === interaction.id);
  assert.ok(row !== undefined, 'the promoted interaction appears in the Interactions admin view');
  assert.equal(row.targets.length, 1);
  assert.equal(row.targets[0]?.state, 'sent');

  const detailResponse = await fetch(
    `${started.base}/admin/api/interactions/${encodeURIComponent(interaction.id)}`,
    { headers: { cookie: started.cookie } },
  );
  assert.equal(detailResponse.status, 200);
  assert.match(detailResponse.headers.get('content-type') ?? '', /^application\/json/);
  const detail = (await detailResponse.json()) as {
    readonly sourcePage: { readonly localPath: string } | null;
    readonly targets: readonly { readonly targetUrl: string; readonly state: string }[];
  };
  assert.equal(detail.sourcePage?.localPath, `/i/${page.opaqueId}`);
  assert.equal(detail.targets[0]?.targetUrl, OWN_POST);
  assert.equal(detail.targets[0]?.state, 'sent');

  // Importing the same mapping again changes nothing and sends nothing new.
  const repeated = await fetch(route, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: payload,
  });
  assert.equal(repeated.status, 200);
  assert.equal((await repository.findSourcePageByInteraction(interaction.id))?.opaqueId, page.opaqueId);
  assert.deepEqual(await repository.listTargets(page.id), targets);
  assert.equal(transport.requests.length, 1);
});
