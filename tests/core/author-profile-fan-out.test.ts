import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { AuthorProfile } from '../../src/extension/interface.ts';
import type { FakeItem } from '../support/doubles/fake-extension.ts';
import { hasElementWithClass } from '../support/assertions/html-dom.ts';
import {
  item,
  link,
  walkthrough,
} from '../support/harness/harness.ts';
import { ScriptedTransport, settle } from '../support/doubles/test-doubles.ts';

/**
 * Ticket 03 at the pipeline seam. The repository contract in
 * `tests/repository/author-profile.test.ts` owns the fan-out storage matrix:
 * live-snapshot scope, clearing absent fields, unchanged writes, concurrent
 * observations and SQLite reopen. These tests own the consumer wiring: one
 * successful poll observation and one source-page refetch each feed the shared
 * author profile write, pages render the fanned-out snapshot, and profile-only
 * changes never redeliver.
 */

const OWN = 'https://own.example';
const NATIVE = 'instance.example:2';
const IDENTITY = `social:${NATIVE}`;
const OTHER_NATIVE = 'instance.example:9';
const OTHER_IDENTITY = `social:${OTHER_NATIVE}`;
const PROFILE: AuthorProfile = {
  displayName: 'Bob B.',
  handle: '@bob@instance.example',
  profileUrl: 'https://instance.example/@bob',
};
const RENAMED: AuthorProfile = {
  displayName: 'Bobby',
  handle: '@bobby@instance.example',
  profileUrl: 'https://instance.example/@bobby',
};
const CAROL: AuthorProfile = {
  displayName: 'Carol C.',
  handle: '@carol@instance.example',
  profileUrl: 'https://instance.example/@carol',
};

function authorItem(
  id: string,
  profile: AuthorProfile | undefined,
  options: {
    readonly classified?: 'in-reply-to' | 'like-of';
    readonly nativeId?: string;
    readonly author?: string;
  } = {},
): FakeItem {
  return item({
    id,
    classified: options.classified ?? 'in-reply-to',
    nativeId: options.nativeId ?? NATIVE,
    author: options.author ?? IDENTITY,
    links: [link(`${OWN}/post/${id}`)],
    ...(profile === undefined ? {} : { profile }),
  });
}

function fixture(profile: AuthorProfile = PROFILE): FakeItem[] {
  return [
    authorItem('reply-1', profile),
    authorItem('like-2', profile, { classified: 'like-of' }),
    authorItem('other-1', CAROL, {
      nativeId: OTHER_NATIVE,
      author: OTHER_IDENTITY,
    }),
    authorItem('gone-3', profile, { classified: 'like-of' }),
  ];
}

async function setAccountDisabled(
  w: Awaited<ReturnType<typeof walkthrough>>,
  disabled: boolean,
): Promise<void> {
  const current = await w.repo.getSiloAccount(w.account.id);
  assert.ok(current !== undefined);
  await w.repo.updateSiloAccount({
    ...current,
    disabledAt: disabled ? w.clock.now() : undefined,
    disabledReason: disabled ? 'stored snapshots only' : undefined,
  });
}

test('a poll observation fans the changed profile out to every live page of that author without redelivering', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({ transport, items: fixture() });
  const first = await w.pipeline.recordPoll(w.account.id);
  assert.equal(first.created, 4);
  assert.equal(transport.requests.length, 4);
  const pageOf = async (siloItemId: string) => {
    const interaction = await w.repo.findInteractionBySiloItem(w.account.id, siloItemId);
    assert.ok(interaction !== undefined);
    const page = await w.repo.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    return page;
  };
  const replyPage = await pageOf('reply-1');
  const likePage = await pageOf('like-2');

  // Render the stored snapshots without the background refresh that an active
  // account would trigger.
  await setAccountDisabled(w, true);
  const beforeReplyRender = await w.pipeline.renderSourcePage(replyPage.opaqueId);
  const beforeLikeRender = await w.pipeline.renderSourcePage(likePage.opaqueId);
  assert.ok(beforeReplyRender !== undefined && beforeLikeRender !== undefined);
  const requestsBefore = transport.requests.length;
  const replyBefore = await w.repo.getInteraction(replyPage.interactionId);
  const likeBefore = await w.repo.getInteraction(likePage.interactionId);
  assert.ok(replyBefore !== undefined && likeBefore !== undefined);

  w.clock.advance(60_000);
  w.extension.setItems([authorItem('reply-1', RENAMED)]);
  await setAccountDisabled(w, false);
  const second = await w.pipeline.recordPoll(w.account.id);
  assert.equal(second.fetched, 1, 'only the one observed item is polled');
  assert.equal(second.updated, 1);
  assert.equal(second.targetsCreated.length, 0);
  assert.equal(second.delivery.attempted, 0);
  assert.equal(transport.requests.length, requestsBefore, 'profile-only change delivers nothing');

  const author = await w.repo.findAuthorByNativeId('fake', NATIVE);
  assert.ok(author !== undefined);
  assert.equal(author.displayName, 'Bobby');
  assert.equal(author.handle, '@bobby@instance.example');
  assert.equal(author.profileUrl, 'https://instance.example/@bobby');

  const afterReply = await w.repo.getInteraction(replyPage.interactionId);
  const afterLike = await w.repo.getInteraction(likePage.interactionId);
  assert.ok(afterReply !== undefined && afterLike !== undefined);
  for (const snapshot of [afterReply, afterLike]) {
    assert.equal(snapshot.authorDisplayName, 'Bobby');
    assert.equal(snapshot.authorHandle, '@bobby@instance.example');
    assert.equal(snapshot.authorProfileUrl, 'https://instance.example/@bobby');
  }
  assert.equal(afterReply.contentHash, replyBefore.contentHash);
  assert.equal(afterLike.contentHash, likeBefore.contentHash);

  await setAccountDisabled(w, true);
  const afterReplyRender = await w.pipeline.renderSourcePage(replyPage.opaqueId);
  const afterLikeRender = await w.pipeline.renderSourcePage(likePage.opaqueId);
  assert.ok(afterReplyRender !== undefined && afterLikeRender !== undefined);
  for (const [oldRender, newRender] of [
    [beforeReplyRender, afterReplyRender],
    [beforeLikeRender, afterLikeRender],
  ] as const) {
    assert.notEqual(newRender.html, oldRender.html, 'page bytes change');
    assert.notEqual(newRender.etag, oldRender.etag, 'page ETag changes');
    assert.ok(newRender.html.includes('Bobby'));
    assert.ok(newRender.html.includes('@bobby@instance.example'));
  }
});

test('a poll of a tombstoned interaction without an author native id keeps its stored profile snapshot and text bytes', async () => {
  const authorlessItem = (id: string, profile: AuthorProfile): FakeItem =>
    item({
      id,
      classified: 'in-reply-to',
      author: IDENTITY,
      links: [link(`${OWN}/post/${id}`)],
      profile,
    });
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    transport,
    items: [authorlessItem('reply-1', PROFILE)],
  });
  const first = await w.pipeline.recordPoll(w.account.id);
  assert.equal(first.created, 1);
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.authorId, undefined, 'the interaction is authorless');
  assert.deepEqual(await w.repo.listAuthors(), []);
  const page = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  await w.repo.updateInteraction({
    ...interaction,
    authorAvatarUrl: 'https://avatars.example/bob-original.jpg',
    avatarVersion: 5,
  });

  // Tombstone the page through the source-page refetch path. It keeps this
  // card and its avatar snapshot forever, even though no author record exists.
  w.extension.setItems([]);
  const requested = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(requested?.statusCode, 200, 'the triggering request serves the stored snapshot');
  await settle();
  const tombstoned = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(tombstoned?.statusCode, 410);
  assert.equal(tombstoned?.state, 'tombstone');

  const before = {
    interaction: await w.repo.getInteraction(interaction.id),
    page: await w.repo.getSourcePage(page.id),
    render: await w.pipeline.renderSourcePage(page.opaqueId),
    requests: transport.requests.length,
  };
  assert.ok(before.interaction !== undefined && before.render !== undefined);
  assert.equal(before.interaction.authorDisplayName, PROFILE.displayName);
  assert.equal(before.interaction.authorHandle, PROFILE.handle);
  assert.equal(before.interaction.authorProfileUrl, PROFILE.profileUrl);
  assert.equal(before.interaction.authorAvatarUrl, 'https://avatars.example/bob-original.jpg');
  assert.equal(before.interaction.avatarVersion, 5);

  w.clock.advance(60_000);
  w.extension.setItems([authorlessItem('reply-1', RENAMED)]);
  const later = await w.pipeline.recordPoll(w.account.id);
  assert.equal(later.fetched, 1);
  assert.equal(later.created, 0);
  assert.equal(later.updated, 0, 'a tombstoned snapshot is not an updated interaction');
  assert.equal(later.unchanged, 1);
  assert.equal(later.delivery.attempted, 0, 'the poll stages no delivery');

  assert.deepEqual(
    await w.repo.getInteraction(interaction.id),
    before.interaction,
    'authorless tombstone keeps its stored text and write timestamp',
  );
  assert.deepEqual(await w.repo.getSourcePage(page.id), before.page);
  assert.equal(transport.requests.length, before.requests, 'no delivery request is sent');
  assert.deepEqual(await w.repo.listAuthors(), [], 'still no author record');

  const after = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(after !== undefined);
  assert.equal(after.statusCode, 410);
  assert.equal(after.html, before.render.html, 'stored page bytes stay frozen');
  assert.equal(after.etag, before.render.etag, 'stored page ETag stays frozen');
  assert.equal(after.html.includes('Bobby'), false);
});

test('a source-page refetch fans its changed profile out to every live page of that author without redelivery', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({ transport, items: fixture() });
  const first = await w.pipeline.recordPoll(w.account.id);
  assert.equal(first.created, 4);
  assert.equal(transport.requests.length, 4);
  const pageOf = async (siloItemId: string) => {
    const interaction = await w.repo.findInteractionBySiloItem(w.account.id, siloItemId);
    assert.ok(interaction !== undefined);
    const page = await w.repo.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    return page;
  };
  const replyPage = await pageOf('reply-1');
  const likePage = await pageOf('like-2');

  const before = {
    reply: await w.repo.getInteraction(replyPage.interactionId),
    like: await w.repo.getInteraction(likePage.interactionId),
    replyRender: await w.pipeline.renderSourcePage(replyPage.opaqueId),
    likeRender: await w.pipeline.renderSourcePage(likePage.opaqueId),
  };
  assert.ok(
    before.reply !== undefined && before.like !== undefined &&
      before.replyRender !== undefined && before.likeRender !== undefined,
  );
  await settle();
  const fetchesBefore = w.log.calls.filter((call) => call.method === 'fetchItem').length;
  const requestsBefore = transport.requests.length;

  // The ticket #26 refresh TTL has passed since the renders above finished.
  w.clock.advance(10 * 60 * 1_000);
  // The silo now reports the renamed profile. Only reply-1's page is asked
  // for; like-2's stored snapshot must follow through fan-out alone.
  w.extension.setItems([
    authorItem('reply-1', RENAMED),
    authorItem('like-2', RENAMED, { classified: 'like-of' }),
    authorItem('other-1', CAROL, { nativeId: OTHER_NATIVE, author: OTHER_IDENTITY }),
  ]);
  const refetched = await w.pipeline.renderSourcePage(replyPage.opaqueId);
  assert.ok(refetched !== undefined);
  assert.ok(refetched.html.includes('Bob B.'), 'the triggering response is the stored snapshot');
  await settle();
  const fetchesAfter = w.log.calls.filter((call) => call.method === 'fetchItem');
  assert.equal(fetchesAfter.length, fetchesBefore + 1, 'only the requested page is refetched');
  assert.equal(fetchesAfter[fetchesAfter.length - 1]?.values[0], 'reply-1');
  assert.equal(transport.requests.length, requestsBefore, 'profile-only refetch delivers nothing');

  const author = await w.repo.findAuthorByNativeId('fake', NATIVE);
  assert.ok(author !== undefined);
  assert.equal(author.displayName, 'Bobby');
  assert.equal(author.handle, '@bobby@instance.example');
  assert.equal(author.profileUrl, 'https://instance.example/@bobby');

  const afterReply = await w.repo.getInteraction(before.reply.id);
  const afterLike = await w.repo.getInteraction(before.like.id);
  assert.ok(afterReply !== undefined && afterLike !== undefined);
  for (const snapshot of [afterReply, afterLike]) {
    assert.equal(snapshot.authorDisplayName, 'Bobby');
    assert.equal(snapshot.authorHandle, '@bobby@instance.example');
    assert.equal(snapshot.authorProfileUrl, 'https://instance.example/@bobby');
  }
  assert.equal(afterReply.contentHash, before.reply.contentHash);
  assert.equal(afterLike.contentHash, before.like.contentHash);

  const afterReplyRender = await w.pipeline.renderSourcePage(replyPage.opaqueId);
  const afterLikeRender = await w.pipeline.renderSourcePage(likePage.opaqueId);
  assert.ok(afterReplyRender !== undefined && afterLikeRender !== undefined);
  for (const [oldRender, newRender] of [
    [before.replyRender, afterReplyRender],
    [before.likeRender, afterLikeRender],
  ] as const) {
    assert.notEqual(newRender.html, oldRender.html, 'page bytes change');
    assert.notEqual(newRender.etag, oldRender.etag, 'page ETag changes');
    assert.ok(newRender.html.includes('Bobby'));
  }
  await settle();
});

test('cleared profile fields render through the handle then identity fallback on stored pages', async () => {
  const w = await walkthrough({
    items: [
      authorItem('reply-1', PROFILE),
      authorItem('like-2', PROFILE, { classified: 'like-of' }),
    ],
  });
  await w.pipeline.recordPoll(w.account.id);
  const reply = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
  const like = await w.repo.findInteractionBySiloItem(w.account.id, 'like-2');
  assert.ok(reply !== undefined && like !== undefined);
  const replyPage = await w.repo.findSourcePageByInteraction(reply.id);
  const likePage = await w.repo.findSourcePageByInteraction(like.id);
  assert.ok(replyPage !== undefined && likePage !== undefined);
  // Render stored snapshots without the background refresh an active account
  // would trigger. A poll itself still needs an enabled, connected account.
  await setAccountDisabled(w, true);

  const observe = async (profile: AuthorProfile | undefined) => {
    w.extension.setItems([
      authorItem('reply-1', profile),
      authorItem('like-2', profile, { classified: 'like-of' }),
    ]);
    await setAccountDisabled(w, false);
    await w.pipeline.recordPoll(w.account.id);
    await setAccountDisabled(w, true);
  };

  w.clock.advance(60_000);
  await observe({ displayName: '   ', handle: ' @bobby@instance.example ', profileUrl: '  ' });
  let author = await w.repo.findAuthorByNativeId('fake', NATIVE);
  assert.ok(author !== undefined);
  assert.equal(author.displayName, undefined, 'blank display name clears');
  assert.equal(author.handle, '@bobby@instance.example', 'trimmed handle is stored');
  assert.equal(author.profileUrl, undefined, 'blank profile URL clears');
  for (const id of [reply.id, like.id]) {
    const snapshot = await w.repo.getInteraction(id);
    assert.ok(snapshot !== undefined);
    assert.equal(snapshot.authorDisplayName, undefined);
    assert.equal(snapshot.authorHandle, '@bobby@instance.example');
    assert.equal(snapshot.authorProfileUrl, undefined);
  }

  let replyRender = await w.pipeline.renderSourcePage(replyPage.opaqueId);
  let likeRender = await w.pipeline.renderSourcePage(likePage.opaqueId);
  assert.ok(replyRender !== undefined && likeRender !== undefined);
  for (const rendered of [replyRender, likeRender]) {
    assert.equal(rendered.html.includes('Bob B.'), false);
    assert.equal(hasElementWithClass(rendered.html, 'p-nickname'), false, 'the handle becomes the visible name');
    assert.ok(
      rendered.html.includes('<span class="p-name" dir="auto">@bobby@instance.example</span>'),
      'the handle is the fallback',
    );
  }

  w.clock.advance(60_000);
  await observe({ displayName: '', handle: '   ', profileUrl: '' });
  author = await w.repo.findAuthorByNativeId('fake', NATIVE);
  assert.ok(author !== undefined);
  assert.equal(author.displayName, undefined);
  assert.equal(author.handle, undefined);
  assert.equal(author.profileUrl, undefined);
  assert.equal(author.authorIdentity, IDENTITY, 'the stable identity is never cleared');
  assert.deepEqual(await w.repo.listAuthors(), [author]);
  for (const id of [reply.id, like.id]) {
    const snapshot = await w.repo.getInteraction(id);
    assert.ok(snapshot !== undefined);
    assert.equal(snapshot.authorDisplayName, undefined);
    assert.equal(snapshot.authorHandle, undefined);
    assert.equal(snapshot.authorProfileUrl, undefined);
  }

  replyRender = await w.pipeline.renderSourcePage(replyPage.opaqueId);
  likeRender = await w.pipeline.renderSourcePage(likePage.opaqueId);
  assert.ok(replyRender !== undefined && likeRender !== undefined);
  for (const rendered of [replyRender, likeRender]) {
    assert.ok(
      rendered.html.includes(`<span class="p-name" dir="auto">${IDENTITY}</span>`),
      'the author identity is the last fallback',
    );
    assert.equal(rendered.html.includes('@bobby@instance.example'), false);
    assert.equal(rendered.html.includes('Bob B.'), false);
  }
});
