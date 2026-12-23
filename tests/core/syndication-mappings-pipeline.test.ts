import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { renderSourcePageHtml } from '../../src/http/source-page-renderer.ts';
import { Pipeline } from '../../src/core/pipeline.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  BASE_URL,
  countingIds,
  item,
  link,
  testCredentialCipher,
  walkthrough,
} from '../support/harness/harness.ts';
import { FakeClock, ScriptedTransport } from '../support/doubles/test-doubles.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';

/**
 * Ticket 10 through the core pipeline: a like or boost on a mapped copy
 * targets the own-site post it syndicates even when the interaction links
 * nowhere on the own sites; a mapping outside own sites never targets; the
 * manual and discovered routes share one row.
 */

const COPY = 'https://fake.example/@alice/copy-1';
const OTHER_COPY = 'https://fake.example/@alice/copy-2';
const OWN_POST = 'https://own.example/posts/1';

test('a like and a boost on a mapped copy target the mapped own-site post with no own-site link, and deliver it', async () => {
  const w = await walkthrough({ ownSites: ['own.example'] });
  await w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);
  w.extension.setItems([
    item({ id: 'like-1', classified: 'like-of', siloPermalink: COPY, links: [] }),
    item({ id: 'boost-1', classified: 'repost-of', siloPermalink: COPY, links: [] }),
  ]);

  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 2);
  assert.equal(poll.targetsCreated.length, 2);
  assert.ok(poll.targetsCreated.every((target) => target.targetUrl === OWN_POST));
  assert.deepEqual(
    (w.transport as ScriptedTransport).requests.map((request) => request.target),
    [OWN_POST, OWN_POST],
  );
  const pages = await Promise.all(
    poll.targetsCreated.map(async (target) =>
      w.pipeline.renderSourcePage((await w.repo.getSourcePage(target.sourcePageId))!.opaqueId),
    ),
  );
  const html = pages.map((page) => page?.html ?? '').join('\n');
  assert.match(html, /u-like-of" href="https:\/\/own\.example\/posts\/1"/);
  assert.match(html, /u-repost-of" href="https:\/\/own\.example\/posts\/1"/);
});

test('a mapping to a URL outside the configured own sites never becomes a target', async () => {
  const w = await walkthrough({ ownSites: ['own.example'] });
  await w.pipeline.importSyndicationMappings([
    { siloCopyUrl: COPY, ownSiteUrl: 'https://stranger.example/posts/1' },
    { siloCopyUrl: COPY, ownSiteUrl: 'https://blog.own.example/posts/1' },
  ]);
  w.extension.setItems([item({ id: 'like-1', classified: 'like-of', siloPermalink: COPY, links: [] })]);

  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 1);
  assert.deepEqual(poll.targetsCreated, []);
  assert.deepEqual((w.transport as ScriptedTransport).requests, []);
  const [interaction] = await w.repo.listInteractions(w.account.id);
  assert.ok(interaction !== undefined);
  assert.equal(
    await w.repo.findSourcePageByInteraction(interaction.id),
    undefined,
    'with no target there is no source page either',
  );
  assert.deepEqual(await w.repo.listPendingDeliveryTargets(), []);
});

test('an interaction with no mapping and no own-site link still produces no target', async () => {
  const w = await walkthrough({ ownSites: ['own.example'] });
  w.extension.setItems([item({ id: 'like-1', classified: 'like-of', siloPermalink: COPY, links: [] })]);
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 1);
  assert.deepEqual(poll.targetsCreated, []);
  assert.deepEqual((w.transport as ScriptedTransport).requests, []);
});

test('manual and discovered claims for one pair are one mapping; a retracted discovered mapping stops being used while records survive', async () => {
  const w = await walkthrough({ ownSites: ['own.example'] });
  await w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);
  await w.pipeline.syncDiscoveredSyndicationMappings(OWN_POST, [COPY]);
  let mappings = await w.repo.listSyndicationMappings();
  assert.equal(mappings.length, 1, 'the two routes resolved to one mapping');
  assert.equal(mappings[0]?.manual, true);
  assert.equal(mappings[0]?.discovered, true);

  // Discovery retracts its claim, but the manual claim stays active.
  await w.pipeline.syncDiscoveredSyndicationMappings(OWN_POST, []);
  mappings = await w.repo.listSyndicationMappings();
  assert.equal(mappings.length, 1);
  assert.equal(mappings[0]?.discovered, false);
  assert.equal(mappings[0]?.manual, true);

  // A discovered-only mapping is active, then retracted when it disappears.
  await w.pipeline.syncDiscoveredSyndicationMappings(OWN_POST, [COPY, OTHER_COPY]);
  w.extension.setItems([
    item({ id: 'like-other', classified: 'like-of', siloPermalink: OTHER_COPY, links: [] }),
  ]);
  const first = await w.pipeline.recordPoll(w.account.id);
  assert.deepEqual(first.targetsCreated.map((target) => target.targetUrl), [OWN_POST]);
  const existingTargets = await w.repo.listTargets(first.targetsCreated[0]!.sourcePageId);
  assert.equal(existingTargets.length, 1);

  await w.pipeline.syncDiscoveredSyndicationMappings(OWN_POST, []);
  mappings = await w.repo.listSyndicationMappings();
  assert.equal(mappings.length, 2, 'existing mapping records are not destroyed');
  const retracted = mappings.find((mapping) => mapping.siloCopyUrl === OTHER_COPY);
  assert.ok(retracted !== undefined);
  assert.equal(retracted.discovered, false);
  assert.equal(retracted.manual, false);

  // Existing interaction and target records survive the retraction.
  const surviving = await w.repo.findInteractionBySiloItem(w.account.id, 'like-other');
  assert.ok(surviving !== undefined);
  assert.deepEqual(
    (await w.repo.listTargets(first.targetsCreated[0]!.sourcePageId)).map((target) => target.id),
    existingTargets.map((target) => target.id),
  );

  // A new interaction on the retracted copy no longer targets the own-site post.
  w.extension.setItems([
    item({ id: 'like-other-2', classified: 'like-of', siloPermalink: OTHER_COPY, links: [] }),
  ]);
  const second = await w.pipeline.recordPoll(w.account.id);
  assert.deepEqual(second.targetsCreated, []);
  assert.equal((w.transport as ScriptedTransport).requests.length, 1, 'nothing new was delivered');

  // The manual mapping for COPY still maps new interactions.
  w.extension.setItems([item({ id: 'like-manual', classified: 'like-of', siloPermalink: COPY, links: [] })]);
  const third = await w.pipeline.recordPoll(w.account.id);
  assert.deepEqual(third.targetsCreated.map((target) => target.targetUrl), [OWN_POST]);
});

test('a mapping imported after a target-bearing interaction was recorded adds its own-site target to the existing live page', async () => {
  const w = await walkthrough({ ownSites: ['own.example'] });
  w.extension.setItems([
    item({
      id: 'like-1',
      classified: 'like-of',
      siloPermalink: COPY,
      links: [link('https://own.example/posts/other')],
    }),
  ]);
  const before = await w.pipeline.recordPoll(w.account.id);
  assert.deepEqual(before.targetsCreated.map((target) => target.targetUrl), [
    'https://own.example/posts/other',
  ]);
  assert.equal((w.transport as ScriptedTransport).requests.length, 1);
  const [interaction] = await w.repo.listInteractions(w.account.id);
            const page = await w.repo.findSourcePageByInteraction(interaction!.id);
  assert.ok(page !== undefined);

  await w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);

  const targets = await w.repo.listTargets(page.id);
  assert.equal(targets.length, 2);
  const mapped = targets.find((target) => target.targetUrl === OWN_POST);
  assert.equal(mapped?.state, 'sent');
  assert.equal(
    (await w.repo.findSourcePageByInteraction(interaction!.id))?.opaqueId,
    page.opaqueId,
    'adding the mapped target leaves the permanent URL unchanged',
  );
  assert.deepEqual((w.transport as ScriptedTransport).requests.map((request) => request.target), [
    'https://own.example/posts/other',
    OWN_POST,
  ]);
  assert.match((await w.pipeline.renderSourcePage(page.opaqueId))?.html ?? '', /href="https:\/\/own\.example\/posts\/1"/);
});

test('mappings persist in SQLite across a restart and map new interactions after it', async (t: TestContext) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-mappings-restart-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(directory);
  });
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const registry = new ExtensionRegistry();
  registry.register(fakeExtension({ id: 'fake', items: [] }));
  const newRepo = (): SqliteRepository => {
    const repo = new SqliteRepository({ dataDirectory: directory, clock, newId: countingIds('rec') });
    opened.push(repo);
    return repo;
  };
  const makePipeline = (repo: SqliteRepository, transport: ScriptedTransport): Pipeline =>
    new Pipeline({
      repo,
      registry,
      transport,
      baseUrl: BASE_URL,
      ownSites: ['own.example'],
      clock,
      mintOpaqueId: countingIds('opaque'),
      credentialCipher: testCredentialCipher(),
      sourcePageRenderer: renderSourcePageHtml,
    });

  const firstRepo = newRepo();
  const firstPipeline = makePipeline(firstRepo, new ScriptedTransport());
  const account = await firstPipeline.connectAccount({ extensionId: 'fake', credential: 'a-credential' });
  await firstPipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);
  await firstRepo.close();

  const restartedRepo = newRepo();
  const restartedRegistry = new ExtensionRegistry();
  restartedRegistry.register(
    fakeExtension({
      id: 'fake',
      items: [item({ id: 'like-1', classified: 'like-of', siloPermalink: COPY, links: [] })],
    }),
  );
  const transport = new ScriptedTransport();
  const restarted = new Pipeline({
    repo: restartedRepo,
    registry: restartedRegistry,
    transport,
    baseUrl: BASE_URL,
    ownSites: ['own.example'],
    clock,
    mintOpaqueId: countingIds('opaque'),
    credentialCipher: testCredentialCipher(),
    sourcePageRenderer: renderSourcePageHtml,
  });
  const poll = await restarted.recordPoll(account.id);
  assert.deepEqual(poll.targetsCreated.map((target) => target.targetUrl), [OWN_POST]);
  assert.deepEqual(transport.requests.map((request) => request.target), [OWN_POST]);
});
