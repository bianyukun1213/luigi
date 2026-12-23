import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { renderSourcePageHtml } from '../../src/http/source-page-renderer.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import type { FakeItem } from '../support/doubles/fake-extension.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  BASE_URL,
  DEFAULT_OWN_DOMAINS,
  countingIds,
  item,
  link,
  testCredentialCipher,
  walkthrough,
} from '../support/harness/harness.ts';
import {
  CollectingLogger,
  FakeClock,
  fields,
  one,
  ScriptedTransport,
  settle,
  stubFetch,
} from '../support/doubles/test-doubles.ts';
import type { LogEntry } from '../support/doubles/test-doubles.ts';
import type { Repository } from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import { Pipeline } from '../../src/core/pipeline.ts';

/**
 * Ticket 01: the blocklist is one narrow policy gate on newly observed
 * interactions. Everything asserted here is visible to the operator or to the
 * receiver: records, source pages, targets, delivered requests, examined
 * explanations, and the structured log.
 */

const OWN = 'https://own.example';
const BOB = '@bob@fake.example';
const ALICE = '@alice@fake.example';

test('the default empty blocklist leaves an eligible interaction propagating as before', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [item({ id: 'like-1', author: BOB, links: [link(`${OWN}/post/1`)] })],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 1);
  assert.equal(poll.suppressed, 0);
  assert.equal(transport.requests.length, 1);
  assert.equal((await w.repo.listInteractions(w.account.id)).length, 1);
  assert.deepEqual(await w.pipeline.blocklist.list(), []);
});

test('a blocked author in a blocked channel produces no interaction, source page, target, or Webmention', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'like-blocked',
        author: BOB,
        channelKey: 'channel:ops',
        links: [link(`${OWN}/post/1`)],
        body: 'This should never be stored.',
      }),
    ],
    transport,
  });
  await w.pipeline.blocklist.add({ scope: 'fake:channel:ops', authorIdentity: BOB });

  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.suppressed, 1);
  assert.equal(poll.created, 0);
  assert.deepEqual(poll.sourcePagesMinted, []);
  assert.deepEqual(poll.targetsCreated, []);
  assert.equal(poll.fetched, 1);

  // No interaction, source page, or target row exists anywhere.
  assert.deepEqual(await w.repo.listInteractions(w.account.id), []);
  assert.deepEqual(await w.repo.listTargetsAwaitingDelivery(new Date()), []);
  assert.equal(transport.requests.length, 0);
  assert.equal(w.logger.entries.some((entry) => entry.message === 'source page minted'), false);
  assert.equal(w.logger.entries.some((entry) => entry.message === 'target created'), false);

  const examined = w.pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 1);
  assert.equal(examined[0]?.siloItemId, 'like-blocked');
  assert.equal(examined[0]?.authorIdentity, BOB);
  assert.equal(examined[0]?.channelScope, 'fake:channel:ops');
  assert.match(examined[0]?.reason ?? '', /blocklist/i);
  assert.equal(examined[0]?.reason, 'author is blocklisted for this channel');

  const refused = one(w.logger.entries, 'interaction produces no Webmention');
  assert.equal(refused.level, 'info');
  assert.equal(fields(refused)['siloItemId'], 'like-blocked');
  assert.equal(fields(refused)['authorIdentity'], BOB);
  assert.equal(fields(refused)['channelScope'], 'fake:channel:ops');
  assert.equal(fields(refused)['reason'], 'author is blocklisted for this channel');
  assert.equal(fields(refused)['type'], 'like-of');
});

test('the same author still propagates in another channel scope or another extension scope', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'like-blocked-channel',
        author: BOB,
        channelKey: 'channel:one',
        links: [link(`${OWN}/post/1`)],
      }),
      item({
        id: 'like-other-channel',
        author: BOB,
        channelKey: 'channel:two',
        links: [link(`${OWN}/post/2`)],
      }),
    ],
    transport,
  });
  await w.pipeline.blocklist.add({ scope: 'fake:channel:one', authorIdentity: BOB });

  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.suppressed, 1);
  assert.equal(poll.created, 1);
  const recorded = await w.repo.listInteractions(w.account.id);
  assert.deepEqual(recorded.map((interaction) => interaction.siloItemId), ['like-other-channel']);
  assert.equal(transport.requests.length, 1);
  assert.equal(transport.requests[0]?.target, `${OWN}/post/2`);

  // An entry under the same native key but another extension id is a different scope.
  const aliasTransport = new ScriptedTransport();
  const alias = await walkthrough({
    extensionId: 'alias',
    items: [
      item({
        id: 'like-alias',
        author: BOB,
        channelKey: 'channel:one',
        links: [link(`${OWN}/post/1`)],
      }),
    ],
    transport: aliasTransport,
  });
  await alias.pipeline.blocklist.add({ scope: 'fake:channel:one', authorIdentity: BOB });
  const aliasPoll = await alias.pipeline.recordPoll(alias.account.id);
  assert.equal(aliasPoll.created, 1);
  assert.equal(aliasPoll.suppressed, 0);
  assert.equal(aliasTransport.requests.length, 1);
});

test('identity matching is exact and case-sensitive, independent of display names and handles', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'different-case',
        author: '@Bob@fake.example',
        links: [link(`${OWN}/post/1`)],
        profile: { displayName: 'Mallory', handle: '@mallory' },
      }),
      item({
        id: 'same-author-with-profile',
        author: BOB,
        links: [link(`${OWN}/post/1`)],
        profile: { displayName: 'Mallory', handle: '@mallory' },
      }),
    ],
    transport,
  });
  await w.pipeline.blocklist.add({ scope: `fake:${ALICE}`, authorIdentity: BOB });

  // A differently-cased identity is a different account and stays allowed.
  w.extension.setItems([
    item({
      id: 'different-case',
      author: '@Bob@fake.example',
      links: [link(`${OWN}/post/1`)],
      profile: { displayName: 'Mallory', handle: '@mallory' },
    }),
  ]);
  const allowed = await w.pipeline.recordPoll(w.account.id);
  assert.equal(allowed.created, 1);
  assert.equal(allowed.suppressed, 0);

  // The canonical identity is matched even though the visible profile differs.
  w.extension.setItems([
    item({
      id: 'same-author-with-profile',
      author: BOB,
      links: [link(`${OWN}/post/1`)],
      profile: { displayName: 'Completely Different Name', handle: '@somebody-else' },
    }),
  ]);
  const blocked = await w.pipeline.recordPoll(w.account.id);
  assert.equal(blocked.suppressed, 1);
  assert.equal(blocked.created, 0);
  assert.equal((await w.repo.listInteractions(w.account.id)).length, 1);
});

test('adding a block leaves an existing interaction updateable, refetchable and deliverable, and triggers no resends', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'like-1',
        author: BOB,
        links: [link(`${OWN}/post/1`)],
        body: 'first body',
      }),
    ],
    transport,
  });
  const first = await w.pipeline.recordPoll(w.account.id);
  assert.equal(first.created, 1);
  assert.equal(transport.requests.length, 1);
  const page = first.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const beforeInteraction = (await w.repo.listInteractions(w.account.id))[0];
  const beforeTargets = await w.repo.listTargets(page.id);
  assert.equal(beforeTargets.length, 1);

  await w.pipeline.blocklist.add({ scope: `fake:${ALICE}`, authorIdentity: BOB });

  // Adding the entry changes no existing row, mints no page, and resends nothing.
  assert.deepEqual(await w.repo.listInteractions(w.account.id), [beforeInteraction]);
  assert.deepEqual(await w.repo.listTargets(page.id), beforeTargets);
  assert.equal(transport.requests.length, 1);
  assert.equal((await w.repo.listInteractions(w.account.id)).length, 1);

  // The author's existing interaction still updates and re-notifies on an edit.
  w.extension.setItems([
    item({
      id: 'like-1',
      author: BOB,
      links: [link(`${OWN}/post/1`)],
      body: 'edited body',
    }),
  ]);
  const edited = await w.pipeline.recordPoll(w.account.id);
  assert.equal(edited.created, 0);
  assert.equal(edited.updated, 1);
  assert.equal(edited.suppressed, 0);
  assert.equal(transport.requests.length, 2);
  assert.equal(
    (await w.repo.getInteraction(page.interactionId))?.body,
    'edited body',
  );

  // Refetching the live source page still runs the normal update path.
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(rendered?.statusCode, 200);
  assert.match(rendered?.html ?? '', /edited body/);
  await settle();

  // A later deletion of the silo item still tombstones the page, once the
  // ticket #26 refresh TTL since the previous refresh has passed.
  w.clock.advance(10 * 60 * 1_000);
  w.extension.setItems([]);
  const deleting = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(deleting?.statusCode, 200, 'the triggering request serves the stored snapshot');
  await settle();
  const deleted = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(deleted?.statusCode, 410);
  assert.equal((await w.repo.getSourcePage(page.id))?.state, 'tombstone');
});

test('removing an entry lets a later observation of the same previously refused item propagate', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'like-1',
        author: BOB,
        channelKey: 'channel:ops',
        links: [link(`${OWN}/post/1`)],
      }),
    ],
    transport,
  });
  await w.pipeline.blocklist.add({ scope: 'fake:channel:ops', authorIdentity: BOB });
  const blocked = await w.pipeline.recordPoll(w.account.id);
  assert.equal(blocked.suppressed, 1);
  assert.equal(blocked.created, 0);
  assert.deepEqual(await w.repo.listInteractions(w.account.id), []);
  assert.equal(transport.requests.length, 0);

  assert.equal(
    await w.pipeline.blocklist.remove({ scope: 'fake:channel:ops', authorIdentity: BOB }),
    true,
  );
  // The same item observed again after removal (as a social poll can do) is
  // now recorded and delivered: the earlier refusal left no record behind.
  const allowed = await w.pipeline.recordPoll(w.account.id);
  assert.equal(allowed.suppressed, 0);
  assert.equal(allowed.created, 1);
  assert.equal((await w.repo.listInteractions(w.account.id)).length, 1);
  assert.equal(transport.requests.length, 1);
});

test('non-public refusal keeps its reason and precedence over the blocklist for every author, including the connected identity', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'private-like',
        author: BOB,
        channelKey: 'channel:ops',
        isPublic: false,
        links: [link(`${OWN}/post/1`)],
      }),
      item({
        id: 'private-own-like',
        author: ALICE,
        channelKey: 'channel:ops',
        isPublic: false,
        links: [link(`${OWN}/post/1`)],
      }),
      item({
        id: 'own-like',
        author: ALICE,
        channelKey: 'channel:ops',
        links: [link(`${OWN}/post/1`)],
      }),
    ],
    transport,
  });
  await w.pipeline.blocklist.add({ scope: 'fake:channel:ops', authorIdentity: BOB });
  await w.pipeline.blocklist.add({ scope: 'fake:channel:ops', authorIdentity: ALICE });

  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.suppressed, 3);
  assert.equal(poll.created, 0);
  assert.equal(transport.requests.length, 0);

  const examined = w.pipeline.examinedWithoutWebmention();
  const examinedFor = (id: string) => examined.find((entry) => entry.siloItemId === id);
  const reasonFor = (id: string): string | undefined => examinedFor(id)?.reason;
  assert.equal(reasonFor('private-like'), 'not public on the silo');
  assert.equal(reasonFor('private-own-like'), 'not public on the silo');
  assert.equal(reasonFor('own-like'), 'author is blocklisted for this channel');
  for (const id of ['private-like', 'private-own-like']) {
    const entry = examinedFor(id);
    assert.ok(entry !== undefined, `an examined explanation for ${id}`);
    assert.equal(
      'channelScope' in entry,
      false,
      `the non-public refusal explanation for ${id} carries no channelScope`,
    );
  }
  const ownExamined = examinedFor('own-like');
  assert.ok(ownExamined !== undefined);
  assert.equal(ownExamined.channelScope, 'fake:channel:ops');
  assert.equal(ownExamined.authorIdentity, ALICE);

  const refusalLogs = w.logger.entries.filter(
    (entry) => entry.message === 'interaction produces no Webmention',
  );
  const logFor = (id: string): LogEntry => {
    const found = refusalLogs.find((entry) => fields(entry)['siloItemId'] === id);
    assert.ok(found !== undefined, `a refusal log for ${id}`);
    return found;
  };
  assert.equal(fields(logFor('private-like'))['reason'], 'not public on the silo');
  assert.equal(fields(logFor('private-own-like'))['reason'], 'not public on the silo');
  assert.equal(fields(logFor('own-like'))['reason'], 'author is blocklisted for this channel');
  assert.equal(fields(logFor('own-like'))['channelScope'], 'fake:channel:ops');
  for (const id of ['private-like', 'private-own-like']) {
    assert.equal(
      'channelScope' in fields(logFor(id)),
      false,
      `the non-public refusal log for ${id} carries no channelScope`,
    );
  }
  assert.equal(JSON.stringify(examined).includes('own action'), false);
  assert.equal(JSON.stringify(refusalLogs).includes('own action'), false);
});

test('the connected identity is admitted without an entry, refused through the blocklist with its scope when listed, and stays live once recorded', async () => {
  const transport = new ScriptedTransport();
  const selfItem = (id: string, post: string, body: string) =>
    item({
      id,
      author: ALICE,
      nativeId: 'alice-native',
      channelKey: 'channel:ops',
      links: [link(`${OWN}/${post}`)],
      body,
    });
  const w = await walkthrough({
    items: [selfItem('self-like-1', 'post/1', 'first body')],
    transport,
  });

  const first = await w.pipeline.recordPoll(w.account.id);
  assert.equal(first.created, 1);
  assert.equal(first.suppressed, 0);
  assert.equal(transport.requests.length, 1);
  const recorded = await w.repo.findInteractionBySiloItem(w.account.id, 'self-like-1');
  assert.ok(recorded !== undefined);
  const page = first.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const beforeTargets = await w.repo.listTargets(page.id);
  const author = await w.repo.findAuthorByNativeId('fake', 'alice-native');
  assert.ok(author !== undefined);
  assert.equal(author.authorIdentity, ALICE);

  await w.pipeline.blocklist.add({ scope: 'fake:channel:ops', authorIdentity: ALICE });

  // Adding the entry leaves the recorded interaction, its page and delivery alone.
  assert.deepEqual(await w.repo.findInteractionBySiloItem(w.account.id, 'self-like-1'), recorded);
  assert.deepEqual(await w.repo.listTargets(page.id), beforeTargets);
  assert.equal(transport.requests.length, 1);

  // A new observation of the listed author is refused through the blocklist gate,
  // carrying the ordinary reason and channel scope.
  w.extension.setItems([
    selfItem('self-like-1', 'post/1', 'first body'),
    selfItem('self-like-2', 'post/2', 'second body'),
  ]);
  const blocked = await w.pipeline.recordPoll(w.account.id);
  assert.equal(blocked.created, 0);
  assert.equal(blocked.unchanged, 1);
  assert.equal(blocked.suppressed, 1);
  assert.equal(await w.repo.findInteractionBySiloItem(w.account.id, 'self-like-2'), undefined);
  assert.equal(transport.requests.length, 1);

  const examined = w.pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 1);
  assert.equal(examined[0]?.siloItemId, 'self-like-2');
  assert.equal(examined[0]?.authorIdentity, ALICE);
  assert.equal(examined[0]?.reason, 'author is blocklisted for this channel');
  assert.equal(examined[0]?.channelScope, 'fake:channel:ops');
  const refused = one(w.logger.entries, 'interaction produces no Webmention');
  assert.equal(fields(refused)['siloItemId'], 'self-like-2');
  assert.equal(fields(refused)['authorIdentity'], ALICE);
  assert.equal(fields(refused)['reason'], 'author is blocklisted for this channel');
  assert.equal(fields(refused)['channelScope'], 'fake:channel:ops');
  assert.equal(JSON.stringify(examined).includes('own action'), false);
  assert.equal(JSON.stringify(w.logger.entries).includes('own action'), false);

  // The already-recorded interaction keeps updating and delivering normally.
  w.extension.setItems([selfItem('self-like-1', 'post/1', 'edited body')]);
  const edited = await w.pipeline.recordPoll(w.account.id);
  assert.equal(edited.created, 0);
  assert.equal(edited.updated, 1);
  assert.equal(edited.suppressed, 0);
  assert.equal((await w.repo.getInteraction(recorded.id))?.body, 'edited body');
  assert.equal(transport.requests.length, 2);

  // Removing the entry lets a later new observation of that author propagate.
  assert.equal(
    await w.pipeline.blocklist.remove({ scope: 'fake:channel:ops', authorIdentity: ALICE }),
    true,
  );
  w.extension.setItems([selfItem('self-like-2', 'post/2', 'second body')]);
  const allowed = await w.pipeline.recordPoll(w.account.id);
  assert.equal(allowed.created, 1);
  assert.equal(allowed.suppressed, 0);
  assert.ok((await w.repo.findInteractionBySiloItem(w.account.id, 'self-like-2')) !== undefined);
  assert.equal(transport.requests.length, 3);
  assert.deepEqual(w.pipeline.examinedWithoutWebmention(), []);
});

test('an interaction without a native channel key is blocked by its account-scoped entry', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({ id: 'like-1', author: BOB, links: [link(`${OWN}/post/1`)] }),
    ],
    transport,
  });
  await w.pipeline.blocklist.add({ scope: `fake:${ALICE}`, authorIdentity: BOB });

  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.suppressed, 1);
  assert.equal(poll.created, 0);
  assert.equal(transport.requests.length, 0);
  const examined = w.pipeline.examinedWithoutWebmention();
  assert.equal(examined[0]?.channelScope, `fake:${ALICE}`);
  assert.equal(examined[0]?.reason, 'author is blocklisted for this channel');
});

interface SqlitePipeline {
  readonly pipeline: Pipeline;
  readonly repo: SqliteRepository;
  readonly extension: ReturnType<typeof fakeExtension>;
  readonly transport: ScriptedTransport;
  readonly logger: CollectingLogger;
}

function sqliteStorage(t: TestContext): {
  directory: string;
  open(clock: FakeClock, items: readonly FakeItem[]): SqlitePipeline;
} {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-blocklist-policy-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(directory);
  });
  return {
    directory,
    open(clock: FakeClock, items: readonly FakeItem[]): SqlitePipeline {
      const repo = new SqliteRepository({
        dataDirectory: directory,
        clock,
        newId: countingIds('rec'),
      });
      opened.push(repo);
      const registry = new ExtensionRegistry();
      const extension = fakeExtension({ id: 'fake', items });
      registry.register(extension);
      const transport = new ScriptedTransport();
      const logger = new CollectingLogger();
      const pipeline = new Pipeline({
        repo,
        registry,
        transport,
        baseUrl: BASE_URL,
        ownSites: DEFAULT_OWN_DOMAINS,
        clock,
        logger,
        mintOpaqueId: countingIds('opaque'),
        fetch: stubFetch(),
        credentialCipher: testCredentialCipher(),
        sourcePageRenderer: renderSourcePageHtml,
      });
      return { pipeline, repo, extension, transport, logger };
    },
  };
}

test('blocklist entries survive a SQLite close/reopen and account disconnect/reconnect and still gate the next poll', async (t) => {
  const storage = sqliteStorage(t);
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const first = storage.open(clock, []);
  const account = await first.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  const saved = await first.pipeline.blocklist.add({
    scope: `fake:${ALICE}`,
    authorIdentity: BOB,
  });
  await first.repo.close();

  const reopened = storage.open(clock, [
    item({ id: 'like-1', author: BOB, links: [link(`${OWN}/post/1`)] }),
  ]);
  assert.deepEqual(await reopened.pipeline.blocklist.list(), [saved]);

  // Disconnecting and reconnecting the bot account does not touch the entry.
  await reopened.pipeline.disconnectAccount(account.id);
  await reopened.pipeline.connectAccount({ extensionId: 'fake', credential: 'a-new-credential' });
  assert.deepEqual(await reopened.pipeline.blocklist.list(), [saved]);

  const blocked = await reopened.pipeline.recordPoll(account.id);
  assert.equal(blocked.suppressed, 1);
  assert.equal(blocked.created, 0);
  assert.equal(reopened.transport.requests.length, 0);
  assert.deepEqual(await reopened.repo.listInteractions(account.id), []);

  // A removal through the reopened service is visible to the very next poll.
  assert.equal(
    await reopened.pipeline.blocklist.remove({ scope: `fake:${ALICE}`, authorIdentity: BOB }),
    true,
  );
  const allowed = await reopened.pipeline.recordPoll(account.id);
  assert.equal(allowed.suppressed, 0);
  assert.equal(allowed.created, 1);
  assert.equal(reopened.transport.requests.length, 1);
});

test('the in-memory and SQLite repositories reach the same blocked state for the same entries', async (t) => {
  const storage = sqliteStorage(t);
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const repos: Repository[] = [
    new InMemoryRepository({ clock }),
    storage.open(clock, []).repo,
  ];
  for (const repo of repos) {
    const key = {
      scope: { extensionId: 'fake', channelKey: 'channel:ops' },
      authorIdentity: BOB,
    };
    await repo.addBlocklistEntry(key);
    assert.equal(await repo.isBlocklisted(key), true);
    assert.deepEqual(
      (await repo.listBlocklistEntries({ extensionId: 'fake', channelKey: 'channel:ops' })).map(
        (entry) => entry.authorIdentity,
      ),
      [BOB],
    );
  }
});

test('an extension-wide entry refuses the matching author in every channel of its extension while other authors and extensions stay admitted', async () => {
  const transport = new ScriptedTransport();
  const CAROL = '@carol@fake.example';
  const w = await walkthrough({
    extension: fakeExtension({
      id: 'fake',
      supportsExtensionWideBlocklist: true,
      items: [
        item({
          id: 'bob-in-one',
          author: BOB,
          channelKey: 'channel:one',
          links: [link(`${OWN}/post/1`)],
        }),
        item({
          id: 'bob-in-two',
          author: BOB,
          channelKey: 'channel:two',
          links: [link(`${OWN}/post/2`)],
        }),
        item({
          id: 'carol-in-one',
          author: CAROL,
          channelKey: 'channel:one',
          links: [link(`${OWN}/post/3`)],
        }),
      ],
    }),
    transport,
  });
  // Another extension id with the same author identity is a different extension.
  w.registry.register(
    fakeExtension({
      id: 'alias',
      items: [
        item({
          id: 'alias-bob',
          author: BOB,
          channelKey: 'channel:one',
          links: [link(`${OWN}/post/alias`)],
        }),
      ],
    }),
  );
  const aliasAccount = await w.pipeline.connectAccount({
    extensionId: 'alias',
    credential: 'alias-credential',
  });

  const added = await w.pipeline.blocklist.add({ scope: 'fake:*', authorIdentity: BOB });
  assert.deepEqual(added.scope, { extensionId: 'fake', channelKey: '*' });
  assert.equal(added.authorIdentity, BOB);

  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.fetched, 3);
  assert.equal(poll.suppressed, 2);
  assert.equal(poll.created, 1);
  assert.deepEqual(poll.sourcePagesMinted.length, 1);
  assert.equal(transport.requests.length, 1);
  assert.equal(transport.requests[0]?.target, `${OWN}/post/3`);

  const recorded = await w.repo.listInteractions(w.account.id);
  assert.deepEqual(recorded.map((interaction) => interaction.siloItemId), ['carol-in-one']);
  assert.equal(await w.repo.findInteractionBySiloItem(w.account.id, 'bob-in-one'), undefined);
  assert.equal(await w.repo.findInteractionBySiloItem(w.account.id, 'bob-in-two'), undefined);
  assert.equal(await w.repo.findInteractionBySiloItem(w.account.id, 'carol-in-one') !== undefined, true);
  assert.equal(
    (await w.repo.listTargetsAwaitingDelivery(new Date())).length,
    0,
    'the admitted interaction was delivered and the refused ones created no targets',
  );

  const examined = w.pipeline.examinedWithoutWebmention();
  const examinedByItem = new Map(examined.map((entry) => [entry.siloItemId, entry]));
  assert.equal(examined.length, 2);
  for (const [itemId, scope] of [
    ['bob-in-one', 'fake:channel:one'],
    ['bob-in-two', 'fake:channel:two'],
  ] as const) {
    const entry = examinedByItem.get(itemId);
    assert.ok(entry !== undefined, `examined explanation for ${itemId}`);
    assert.equal(entry.authorIdentity, BOB);
    assert.equal(entry.channelScope, scope, 'the interaction channel scope, not the wildcard, is reported');
    assert.equal(entry.reason, 'author is blocklisted for this channel');
  }
  const refusalLogs = w.logger.entries.filter(
    (entry) => entry.message === 'interaction produces no Webmention',
  );
  assert.equal(refusalLogs.length, 2);
  for (const [itemId, scope] of [
    ['bob-in-one', 'fake:channel:one'],
    ['bob-in-two', 'fake:channel:two'],
  ] as const) {
    const log = refusalLogs.find((entry) => fields(entry)['siloItemId'] === itemId);
    assert.ok(log !== undefined, `refusal log for ${itemId}`);
    assert.equal(fields(log)['authorIdentity'], BOB);
    assert.equal(fields(log)['channelScope'], scope);
    assert.equal(fields(log)['reason'], 'author is blocklisted for this channel');
  }

  // The other extension's identically named author is admitted.
  const aliasPoll = await w.pipeline.recordPoll(aliasAccount.id);
  assert.equal(aliasPoll.created, 1);
  assert.equal(aliasPoll.suppressed, 0);
  assert.equal(transport.requests.length, 2);
  assert.equal(transport.requests[1]?.target, `${OWN}/post/alias`);

  // A per-channel entry for another author still applies only to its channel
  // while the extension-wide entry for the first author stays in force.
  await w.pipeline.blocklist.add({
    scope: 'fake:channel:one',
    authorIdentity: CAROL,
  });
  w.extension.setItems([
    item({
      id: 'carol-in-one-again',
      author: CAROL,
      channelKey: 'channel:one',
      links: [link(`${OWN}/post/4`)],
    }),
    item({
      id: 'carol-in-two',
      author: CAROL,
      channelKey: 'channel:two',
      links: [link(`${OWN}/post/5`)],
    }),
    item({
      id: 'bob-in-one-again',
      author: BOB,
      channelKey: 'channel:one',
      links: [link(`${OWN}/post/6`)],
    }),
    item({
      id: 'bob-in-two-again',
      author: BOB,
      channelKey: 'channel:two',
      links: [link(`${OWN}/post/7`)],
    }),
  ]);
  const mixed = await w.pipeline.recordPoll(w.account.id);
  assert.equal(mixed.created, 1, 'only the other channel CAROL comment is admitted');
  assert.equal(mixed.suppressed, 3);
  assert.equal(await w.repo.findInteractionBySiloItem(w.account.id, 'carol-in-two') !== undefined, true);
  assert.equal(await w.repo.findInteractionBySiloItem(w.account.id, 'carol-in-one-again'), undefined);
  assert.equal(await w.repo.findInteractionBySiloItem(w.account.id, 'bob-in-one-again'), undefined);
  assert.equal(await w.repo.findInteractionBySiloItem(w.account.id, 'bob-in-two-again'), undefined);
  assert.equal(transport.requests.length, 3);
  assert.equal(transport.requests[2]?.target, `${OWN}/post/5`);
});

test('an extension-wide entry is prospective, preserves existing records and ETags, and its removal admits later observations', async () => {
  const transport = new ScriptedTransport();
  const comment = (body: string) =>
    item({
      id: 'bob-1',
      author: BOB,
      channelKey: 'channel:one',
      links: [link(`${OWN}/post/1`)],
      body,
    });
  const w = await walkthrough({
    extension: fakeExtension({
      id: 'fake',
      supportsExtensionWideBlocklist: true,
      items: [comment('first body')],
    }),
    transport,
  });
  const first = await w.pipeline.recordPoll(w.account.id);
  assert.equal(first.created, 1);
  assert.equal(first.suppressed, 0);
  const page = first.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const recorded = await w.repo.findInteractionBySiloItem(w.account.id, 'bob-1');
  assert.ok(recorded !== undefined);
  const targetsBefore = await w.repo.listTargets(page.id);
  assert.equal(targetsBefore.length, 1);
  const renderedBefore = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(renderedBefore !== undefined);
  assert.equal(renderedBefore.statusCode, 200);
  assert.ok(typeof renderedBefore.etag === 'string' && renderedBefore.etag.length > 0);
  assert.equal(transport.requests.length, 1);
  await settle();

  await w.pipeline.blocklist.add({ scope: 'fake:*', authorIdentity: BOB });

  // Adding the extension-wide entry changes no existing record or delivery.
  assert.deepEqual(await w.repo.findInteractionBySiloItem(w.account.id, 'bob-1'), recorded);
  assert.deepEqual(await w.repo.listTargets(page.id), targetsBefore);
  const renderedAfter = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(renderedAfter?.etag, renderedBefore.etag);
  assert.equal(renderedAfter?.html, renderedBefore.html);
  assert.equal(transport.requests.length, 1, 'adding the entry sends no new Webmention');
  await settle();

  // The already-recorded interaction keeps updating, re-rendering and
  // delivering through its ordinary lifecycle.
  w.extension.setItems([comment('edited body')]);
  const edited = await w.pipeline.recordPoll(w.account.id);
  assert.equal(edited.created, 0);
  assert.equal(edited.updated, 1);
  assert.equal(edited.suppressed, 0);
  assert.equal((await w.repo.getInteraction(recorded.id))?.body, 'edited body');
  assert.equal(transport.requests.length, 2);
  const rerendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(rerendered?.statusCode, 200);
  assert.match(rerendered?.html ?? '', /edited body/);
  assert.notEqual(rerendered?.etag, renderedBefore.etag, 'the edited page gets its own ETag');
  await settle();

  // A new observation of the same author in that channel is refused with no
  // record, page, target or Webmention.
  w.extension.setItems([
    comment('edited body'),
    item({
      id: 'bob-2',
      author: BOB,
      channelKey: 'channel:one',
      links: [link(`${OWN}/post/2`)],
      body: 'new body',
    }),
  ]);
  const refused = await w.pipeline.recordPoll(w.account.id);
  assert.equal(refused.created, 0);
  assert.equal(refused.updated, 0);
  assert.equal(refused.unchanged, 1);
  assert.equal(refused.suppressed, 1);
  assert.equal(await w.repo.findInteractionBySiloItem(w.account.id, 'bob-2'), undefined);
  assert.equal(transport.requests.length, 2, 'the refused observation sends no Webmention');

  // Non-public refusal keeps its place ahead of the wildcard blocklist and its
  // existing reason without a channelScope.
  w.extension.setItems([
    comment('edited body'),
    item({
      id: 'bob-private',
      author: BOB,
      channelKey: 'channel:one',
      isPublic: false,
      links: [link(`${OWN}/post/3`)],
      body: 'private body',
    }),
  ]);
  const privatePoll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(privatePoll.created, 0);
  assert.equal(privatePoll.suppressed, 1);
  const privateExamined = w.pipeline
    .examinedWithoutWebmention()
    .find((entry) => entry.siloItemId === 'bob-private');
  assert.ok(privateExamined !== undefined);
  assert.equal(privateExamined.reason, 'not public on the silo');
  assert.equal('channelScope' in privateExamined, false);
  assert.equal(await w.repo.findInteractionBySiloItem(w.account.id, 'bob-private'), undefined);

  // Removing the entry admits later observations and does not backfill the
  // previously refused item.
  assert.equal(
    await w.pipeline.blocklist.remove({ scope: 'fake:*', authorIdentity: BOB }),
    true,
  );
  assert.equal(await w.repo.findInteractionBySiloItem(w.account.id, 'bob-2'), undefined);
  w.extension.setItems([
    comment('edited body'),
    item({
      id: 'bob-3',
      author: BOB,
      channelKey: 'channel:one',
      links: [link(`${OWN}/post/4`)],
      body: 'later body',
    }),
  ]);
  const allowed = await w.pipeline.recordPoll(w.account.id);
  assert.equal(allowed.created, 1);
  assert.equal(allowed.suppressed, 0);
  assert.ok((await w.repo.findInteractionBySiloItem(w.account.id, 'bob-3')) !== undefined);
  assert.equal(await w.repo.findInteractionBySiloItem(w.account.id, 'bob-2'), undefined);
  assert.equal(transport.requests.length, 3);
  assert.equal(transport.requests[2]?.target, `${OWN}/post/4`);
});
