import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ExtensionRegistry } from '../extension/registry.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import {
  BASE_URL,
  DEFAULT_OWN_DOMAINS,
  countingIds,
  item,
  link,
  testCredentialCipher,
  walkthrough,
} from '../fixtures/harness.ts';
import {
  CollectingLogger,
  FakeClock,
  ScriptedTransport,
  stubFetch,
} from '../fixtures/test-doubles.ts';
import { SqliteRepository } from '../repository/sqlite.ts';
import { Pipeline } from './pipeline.ts';

/**
 * Ticket 02 at the pipeline seam: recording a non-own-post interaction with an
 * extension-supplied author native id creates or attaches to one shared author
 * record on the same observation. Profile fan-out, avatar work and refresh do
 * not exist yet.
 */

const OWN = 'https://own.example';
const NATIVE = 'instance.example:2';
const IDENTITY = `social:${NATIVE}`;
const PROFILE = {
  displayName: 'Bob B.',
  handle: '@bob@instance.example',
  profileUrl: 'https://instance.example/@bob',
};

test('recorded non-own interactions share one author across interactions and silo accounts of the extension', async () => {
  const w = await walkthrough({
    items: [
      item({
        id: 'reply-1',
        classified: 'in-reply-to',
        nativeId: NATIVE,
        author: IDENTITY,
        links: [link(`${OWN}/post/1`)],
        profile: PROFILE,
      }),
      item({
        id: 'like-2',
        classified: 'like-of',
        nativeId: NATIVE,
        author: IDENTITY,
        links: [link(`${OWN}/post/2`)],
        profile: PROFILE,
      }),
    ],
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 2);

  const authors = await w.repo.listAuthors();
  assert.equal(authors.length, 1, 'two interactions by one person make one author');
  const author = authors[0];
  assert.ok(author !== undefined);
  assert.equal(author.extensionId, 'fake');
  assert.equal(author.authorNativeId, NATIVE);
  assert.equal(author.authorIdentity, IDENTITY);
  assert.equal(author.displayName, 'Bob B.');
  assert.equal(author.handle, '@bob@instance.example');
  assert.equal(author.profileUrl, 'https://instance.example/@bob');

  const reply = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
  const like = await w.repo.findInteractionBySiloItem(w.account.id, 'like-2');
  assert.ok(reply !== undefined && like !== undefined);
  assert.equal(reply.authorId, author.id);
  assert.equal(like.authorId, author.id);
  assert.equal(reply.authorDisplayName, 'Bob B.', 'the interaction keeps its snapshot');

  // Another silo account of the same extension observing the same native id
  // joins the same author record; the interaction itself belongs to the new account.
  const secondAccount = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@second@fake.example', displayName: 'Second' },
    credential: w.credentialCipher.encrypt('second-credential'),
  });
  w.extension.setItems([
    item({
      id: 'reply-from-second',
      classified: 'in-reply-to',
      nativeId: NATIVE,
      author: IDENTITY,
      links: [link(`${OWN}/post/3`)],
      profile: { ...PROFILE, displayName: 'Bobby' },
    }),
  ]);
  await w.pipeline.recordPoll(secondAccount.id);
  assert.equal((await w.repo.listAuthors()).length, 1, 'one author per extension and native id');
  const fromSecond = await w.repo.findInteractionBySiloItem(secondAccount.id, 'reply-from-second');
  assert.equal(fromSecond?.authorId, author.id);
  assert.equal(
    (await w.repo.findAuthorByNativeId('fake', NATIVE))?.displayName,
    'Bobby',
    "the second account's observation updates the one author's latest profile",
  );

  // A different native id on the same extension is a different author.
  w.extension.setItems([
    item({
      id: 'reply-from-carol',
      classified: 'in-reply-to',
      nativeId: 'instance.example:3',
      author: 'social:instance.example:3',
      links: [link(`${OWN}/post/4`)],
      profile: { displayName: 'Carol' },
    }),
  ]);
  await w.pipeline.recordPoll(w.account.id);
  const listed = await w.repo.listAuthors();
  assert.deepEqual(
    listed.map((entry) => [entry.extensionId, entry.authorNativeId]),
    [
      ['fake', NATIVE],
      ['fake', 'instance.example:3'],
    ],
  );
});

test('own posts and refused observations create no author record; an admitted connected-author interaction does', async () => {
  const w = await walkthrough({
    items: [
      item({
        id: 'own-post-1',
        classified: 'own-post',
        nativeId: 'own-native',
        author: '@alice@fake.example',
        profile: { displayName: 'Alice', handle: '@alice@fake.example' },
      }),
      item({
        id: 'self-like',
        classified: 'like-of',
        nativeId: 'self-native',
        author: '@alice@fake.example',
        links: [link(`${OWN}/post/1`)],
      }),
      item({
        id: 'private-reply',
        classified: 'in-reply-to',
        nativeId: 'private-native',
        author: 'social:private',
        isPublic: false,
        links: [link(`${OWN}/post/2`)],
      }),
      item({
        id: 'blocked-reply',
        classified: 'in-reply-to',
        nativeId: 'blocked-native',
        author: 'social:blocked',
        links: [link(`${OWN}/post/3`)],
      }),
      item({
        id: 'no-native',
        classified: 'in-reply-to',
        author: 'social:legacy',
        links: [link(`${OWN}/post/4`)],
        profile: { displayName: 'Legacy' },
      }),
    ],
  });
  await w.pipeline.blocklist.add({
    scope: `fake:${w.account.identity.accountId}`,
    authorIdentity: 'social:blocked',
  });

  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.ownPosts, 1);
  assert.equal(poll.suppressed, 2, 'private observation and blocklist refusal');
  assert.equal(poll.created, 2, 'the connected author and the interaction without a native id are recorded');
  const authors = await w.repo.listAuthors();
  assert.equal(authors.length, 1, 'only the admitted connected-author interaction has a native id');
  const selfAuthor = authors[0];
  assert.ok(selfAuthor !== undefined);
  assert.equal(selfAuthor.extensionId, 'fake');
  assert.equal(selfAuthor.authorNativeId, 'self-native');
  assert.equal(selfAuthor.authorIdentity, '@alice@fake.example');
  const selfLike = await w.repo.findInteractionBySiloItem(w.account.id, 'self-like');
  assert.ok(selfLike !== undefined);
  assert.equal(selfLike.authorId, selfAuthor.id);
  assert.equal(selfLike.authorIdentity, '@alice@fake.example');

  const own = await w.repo.findInteractionBySiloItem(w.account.id, 'own-post-1');
  assert.ok(own !== undefined);
  assert.equal(own.authorId, undefined);
  assert.equal(own.authorDisplayName, 'Alice', 'the own post keeps its snapshot fields');
  for (const id of ['private-reply', 'blocked-reply']) {
    assert.equal(await w.repo.findInteractionBySiloItem(w.account.id, id), undefined);
  }
  const noNative = await w.repo.findInteractionBySiloItem(w.account.id, 'no-native');
  assert.ok(noNative !== undefined);
  assert.equal(noNative.authorId, undefined);
  assert.equal(noNative.authorDisplayName, 'Legacy');
});

test('an author survives all of its source pages becoming tombstones and is still listed', async () => {
  const w = await walkthrough({
    items: [
      item({
        id: 'reply-1',
        classified: 'in-reply-to',
        nativeId: NATIVE,
        author: IDENTITY,
        links: [link(`${OWN}/post/1`)],
        profile: PROFILE,
      }),
    ],
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const author = (await w.repo.listAuthors())[0];
  assert.ok(author !== undefined);

  // The source item is gone on the silo; rendering the live page tombstones it.
  w.extension.setItems([]);
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(rendered?.statusCode, 410);
  assert.equal((await w.repo.getSourcePage(page.id))?.state, 'tombstone');

  assert.deepEqual(await w.repo.listAuthors(), [author]);
  assert.deepEqual(await w.repo.findAuthorByNativeId('fake', NATIVE), author);
});

test('a later observation updates the author latest text profile and fans it out to every live snapshot', async () => {
  const w = await walkthrough({
    items: [
      item({
        id: 'reply-1',
        classified: 'in-reply-to',
        nativeId: NATIVE,
        author: IDENTITY,
        links: [link(`${OWN}/post/1`)],
        profile: PROFILE,
      }),
      item({
        id: 'like-2',
        classified: 'like-of',
        nativeId: NATIVE,
        author: IDENTITY,
        links: [link(`${OWN}/post/2`)],
        profile: PROFILE,
      }),
    ],
  });
  const first = await w.pipeline.recordPoll(w.account.id);
  assert.equal(first.updated, 0);
  const author = await w.repo.findAuthorByNativeId('fake', NATIVE);
  const reply = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
  const like = await w.repo.findInteractionBySiloItem(w.account.id, 'like-2');
  assert.ok(author !== undefined && reply !== undefined && like !== undefined);

  // An unchanged re-observation writes nothing, even after the clock moved.
  w.clock.advance(60_000);
  const repeat = await w.pipeline.recordPoll(w.account.id);
  assert.equal(repeat.unchanged, 2);
  assert.deepEqual(await w.repo.findAuthorByNativeId('fake', NATIVE), author);

  // Observe only the reply with a new display name: the author's latest profile
  // and every live interaction snapshot of that author change, without the
  // other interaction being fetched.
  w.extension.setItems([
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      nativeId: NATIVE,
      author: IDENTITY,
      links: [link(`${OWN}/post/1`)],
      profile: { ...PROFILE, displayName: 'Bobby' },
    }),
  ]);
  const second = await w.pipeline.recordPoll(w.account.id);
  assert.equal(second.updated, 1);
  assert.equal(second.created, 0);
  const updatedAuthor = await w.repo.findAuthorByNativeId('fake', NATIVE);
  assert.equal(updatedAuthor?.displayName, 'Bobby');
  assert.equal(updatedAuthor?.handle, '@bob@instance.example');
  assert.equal(updatedAuthor?.profileUrl, 'https://instance.example/@bob');
  assert.ok(updatedAuthor !== undefined && updatedAuthor.updatedAt.getTime() > author.updatedAt.getTime());
  assert.equal((await w.repo.getInteraction(reply.id))?.authorDisplayName, 'Bobby');
  assert.equal(
    (await w.repo.getInteraction(like.id))?.authorDisplayName,
    'Bobby',
    'the shared profile is fanned out to the other live page of the author',
  );
  assert.equal((await w.repo.getInteraction(like.id))?.authorHandle, '@bob@instance.example');
  assert.equal(
    (await w.repo.getInteraction(like.id))?.authorProfileUrl,
    'https://instance.example/@bob',
  );

  // An observation without text fields clears the author's latest text profile.
  w.clock.advance(60_000);
  w.extension.setItems([
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      nativeId: NATIVE,
      author: IDENTITY,
      links: [link(`${OWN}/post/1`)],
    }),
  ]);
  const third = await w.pipeline.recordPoll(w.account.id);
  assert.equal(third.updated, 1);
  const cleared = await w.repo.findAuthorByNativeId('fake', NATIVE);
  assert.ok(cleared !== undefined);
  assert.equal(cleared.displayName, undefined);
  assert.equal(cleared.handle, undefined);
  assert.equal(cleared.profileUrl, undefined);
  assert.equal(cleared.authorIdentity, IDENTITY, 'stable identity survives a handle change');
  assert.deepEqual(await w.repo.listAuthors(), [cleared]);
  for (const id of [reply.id, like.id]) {
    const snapshot = await w.repo.getInteraction(id);
    assert.equal(snapshot?.authorDisplayName, undefined);
    assert.equal(snapshot?.authorHandle, undefined);
    assert.equal(snapshot?.authorProfileUrl, undefined);
  }
});

test('a pipeline-recorded author and its interaction links survive closing and reopening SQLite', async (t: TestContext) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-authors-pipeline-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const registry = new ExtensionRegistry();
  const extension = fakeExtension({
    id: 'fake',
    items: [
      item({
        id: 'reply-1',
        classified: 'in-reply-to',
        nativeId: NATIVE,
        author: IDENTITY,
        links: [link(`${OWN}/post/1`)],
        profile: PROFILE,
      }),
    ],
  });
  registry.register(extension);
  const open = (): SqliteRepository => {
    const repo = new SqliteRepository({
      dataDirectory: directory,
      clock,
      newId: countingIds('rec'),
    });
    opened.push(repo);
    return repo;
  };
  const pipelineOver = (repo: SqliteRepository): Pipeline =>
    new Pipeline({
      repo,
      registry,
      transport: new ScriptedTransport(),
      baseUrl: BASE_URL,
      ownSites: DEFAULT_OWN_DOMAINS,
      clock,
      logger: new CollectingLogger(),
      mintOpaqueId: countingIds('opaque'),
      fetch: stubFetch(),
      credentialCipher: testCredentialCipher(),
    });

  const firstRepo = open();
  const firstPipeline = pipelineOver(firstRepo);
  const account = await firstPipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  await firstPipeline.recordPoll(account.id);
  const author = (await firstRepo.listAuthors())[0];
  const reply = await firstRepo.findInteractionBySiloItem(account.id, 'reply-1');
  assert.ok(author !== undefined && reply !== undefined);
  assert.equal(reply.authorId, author.id);
  await firstRepo.close();

  const secondRepo = open();
  assert.deepEqual(await secondRepo.listAuthors(), [author]);
  assert.deepEqual(await secondRepo.findAuthorByNativeId('fake', NATIVE), author);
  assert.equal((await secondRepo.getInteraction(reply.id))?.authorId, author.id);
  await secondRepo.close();
});
