import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  item,
  link,
  walkthrough,
} from '../support/harness/harness.ts';
import { settle } from '../support/doubles/test-doubles.ts';

/**
 * Ticket 02 at the pipeline seam: recording an interaction with an
 * extension-supplied author native id creates or attaches to one shared author
 * record on the same observation, while silo posts and refused observations
 * create none. The author-profile fan-out storage invariants live in
 * `tests/repository/author-profile.test.ts`; core consumer wiring tests live in
 * `tests/core/author-profile-fan-out.test.ts` and `tests/core/author-refresh.test.ts`.
 */

const OWN = 'https://own.example';
const NATIVE = 'instance.example:2';
const IDENTITY = `social:${NATIVE}`;
const PROFILE = {
  displayName: 'Bob B.',
  handle: '@bob@instance.example',
  profileUrl: 'https://instance.example/@bob',
};

test('recorded interactions share one author across interactions and silo accounts of the extension', async () => {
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

test('silo posts and refused observations create no author record; an admitted connected-author interaction does', async () => {
  const w = await walkthrough({
    items: [
      item({
        id: 'silo-post-1',
        classified: 'silo-post',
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
  assert.equal(poll.siloPosts, 1);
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

  const siloPost = await w.repo.findSiloPostBySiloItem(w.account.id, 'silo-post-1');
  assert.ok(siloPost !== undefined);
  assert.equal(siloPost.authorDisplayName, 'Alice', 'the silo post keeps its snapshot fields');
  assert.equal(
    await w.repo.findInteractionBySiloItem(w.account.id, 'silo-post-1'),
    undefined,
    'the silo post is not an interaction',
  );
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
  assert.equal(rendered?.statusCode, 200, 'the triggering request serves the stored snapshot');
  await settle();
  assert.equal((await w.pipeline.renderSourcePage(page.opaqueId))?.statusCode, 410);
  assert.equal((await w.repo.getSourcePage(page.id))?.state, 'tombstone');

  assert.deepEqual(await w.repo.listAuthors(), [author]);
  assert.deepEqual(await w.repo.findAuthorByNativeId('fake', NATIVE), author);
});
