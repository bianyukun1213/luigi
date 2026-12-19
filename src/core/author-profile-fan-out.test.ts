import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { siloItemId } from '../extension/interface.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import type { FakeItem } from '../fixtures/fake-extension.ts';
import { hasElementWithClass } from '../fixtures/html-dom.ts';
import {
  countingIds,
  item,
  link,
  walkthrough,
} from '../fixtures/harness.ts';
import type { Walkthrough } from '../fixtures/harness.ts';
import {
  FakeClock,
  ScriptedTransport,
} from '../fixtures/test-doubles.ts';
import type { RenderedSourcePage } from './pipeline.ts';
import type { AuthorProfile } from '../extension/interface.ts';
import type { Repository } from '../repository/interface.ts';
import { InMemoryRepository } from '../repository/memory.ts';
import { SqliteRepository } from '../repository/sqlite.ts';

/**
 * Ticket 03 at the pipeline seam: every successful observation (poll item or
 * source-page refetch) feeds the shared author profile and fans changed text
 * fields out to every live interaction snapshot of that author. Rendering keeps
 * reading only the interaction snapshot; profile-only changes never redeliver.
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

interface Backend {
  readonly name: string;
  readonly repo: Repository;
  readonly clock: FakeClock;
}

function backends(t: TestContext): Backend[] {
  const directories: string[] = [];
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  });
  const sqliteDirectory = mkdtempSync(join(tmpdir(), 'luigi-fanout-sqlite-'));
  directories.push(sqliteDirectory);
  const sqliteClock = new FakeClock('2026-01-01T00:00:00.000Z');
  const memoryClock = new FakeClock('2026-01-01T00:00:00.000Z');
  const sqlite = new SqliteRepository({
    dataDirectory: sqliteDirectory,
    clock: sqliteClock,
    newId: countingIds('rec'),
  });
  opened.push(sqlite);
  return [
    { name: 'sqlite', repo: sqlite, clock: sqliteClock },
    {
      name: 'memory',
      repo: new InMemoryRepository({ clock: memoryClock, newId: countingIds('rec') }),
      clock: memoryClock,
    },
  ];
}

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

async function renderBoth(w: Walkthrough, opaqueIds: readonly string[]) {
  return Promise.all(opaqueIds.map((opaqueId) => w.pipeline.renderSourcePage(opaqueId)));
}

test('a poll observation fans its changed profile out to every live page of that author only', async (t) => {
  for (const backend of backends(t)) {
    const tag = `${backend.name}: `;
    const transport = new ScriptedTransport();
    const w = await walkthrough({
      repo: backend.repo,
      clock: backend.clock,
      transport,
      items: fixture(),
    });
    const first = await w.pipeline.recordPoll(w.account.id);
    assert.equal(first.created, 4, tag);
    assert.equal(transport.requests.length, 4, tag);
    const pageOf = async (siloItemId: string) => {
      const interaction = await w.repo.findInteractionBySiloItem(w.account.id, siloItemId);
      assert.ok(interaction !== undefined, tag);
      const page = await w.repo.findSourcePageByInteraction(interaction.id);
      assert.ok(page !== undefined, tag);
      return page;
    };
    const replyPage = await pageOf('reply-1');
    const likePage = await pageOf('like-2');
    const otherPage = await pageOf('other-1');
    const gonePage = await pageOf('gone-3');

    // Tombstone one page of the same author. It keeps this snapshot forever.
    w.extension.setItems(fixture().filter((entry) => entry.id !== 'gone-3'));
    const tombstoned = await w.pipeline.renderSourcePage(gonePage.opaqueId);
    assert.equal(tombstoned?.statusCode, 410, tag);
    assert.equal(tombstoned?.state, 'tombstone', tag);

    // Rendering a stored snapshot without refetching: the account is disabled
    // for renders, while recordPoll below still drives the extension.
    await w.repo.updateSiloAccount({ ...w.account, disabledAt: w.clock.now() });

    const before = {
      interactions: {
        reply: await w.repo.getInteraction((await pageOf('reply-1')).interactionId),
        like: await w.repo.getInteraction((await pageOf('like-2')).interactionId),
        other: await w.repo.getInteraction((await pageOf('other-1')).interactionId),
        gone: await w.repo.getInteraction((await pageOf('gone-3')).interactionId),
      },
      author: await w.repo.getAuthor((await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1'))!.authorId!),
      targets: {
        reply: await w.repo.listTargets(replyPage.id),
        like: await w.repo.listTargets(likePage.id),
        other: await w.repo.listTargets(otherPage.id),
        gone: await w.repo.listTargets(gonePage.id),
      },
      renders: await renderBoth(w, [
        replyPage.opaqueId,
        likePage.opaqueId,
        otherPage.opaqueId,
        gonePage.opaqueId,
      ]),
      requests: transport.requests.length,
      fetches: w.log.calls.filter((call) => call.method === 'fetchItem').length,
    };
    assert.ok(before.author !== undefined, tag);

    backend.clock.advance(60_000);
    w.extension.setItems([authorItem('reply-1', RENAMED)]);
    const second = await w.pipeline.recordPoll(w.account.id);
    assert.equal(second.fetched, 1, `${tag}only the one observed item is polled`);
    assert.equal(second.created, 0, tag);
    assert.equal(second.updated, 1, tag);
    assert.equal(second.unchanged, 0, tag);
    assert.deepEqual(second.targetsCreated, [], tag);
    assert.equal(second.delivery.attempted, 0, tag);
    assert.equal(transport.requests.length, before.requests, `${tag}profile-only change delivers nothing`);

    const author = await w.repo.findAuthorByNativeId('fake', NATIVE);
    assert.ok(author !== undefined, tag);
    assert.equal(author.displayName, 'Bobby', tag);
    assert.equal(author.handle, '@bobby@instance.example', tag);
    assert.equal(author.profileUrl, 'https://instance.example/@bobby', tag);
    assert.ok(author.updatedAt.getTime() > before.author.updatedAt.getTime(), tag);

    const afterReply = await w.repo.getInteraction(before.interactions.reply!.id);
    const afterLike = await w.repo.getInteraction(before.interactions.like!.id);
    assert.ok(afterReply !== undefined && afterLike !== undefined, tag);
    for (const snapshot of [afterReply, afterLike]) {
      assert.equal(snapshot.authorDisplayName, 'Bobby', tag);
      assert.equal(snapshot.authorHandle, '@bobby@instance.example', tag);
      assert.equal(snapshot.authorProfileUrl, 'https://instance.example/@bobby', tag);
    }
    assert.ok(afterReply.updatedAt.getTime() > before.interactions.reply!.updatedAt.getTime(), tag);
    assert.ok(afterLike.updatedAt.getTime() > before.interactions.like!.updatedAt.getTime(), tag);
    assert.equal(afterReply.contentHash, before.interactions.reply!.contentHash, tag);
    assert.equal(afterLike.contentHash, before.interactions.like!.contentHash, tag);

    assert.deepEqual(
      await w.repo.getInteraction(before.interactions.other!.id),
      before.interactions.other,
      `${tag}another author's snapshot is untouched`,
    );
    assert.deepEqual(
      await w.repo.getInteraction(before.interactions.gone!.id),
      before.interactions.gone,
      `${tag}a tombstoned interaction keeps its snapshot`,
    );
    for (const [pageId, targets] of [
      [replyPage.id, before.targets.reply],
      [likePage.id, before.targets.like],
      [otherPage.id, before.targets.other],
      [gonePage.id, before.targets.gone],
    ] as const) {
      assert.deepEqual(await w.repo.listTargets(pageId), targets, `${tag}no target is staged`);
    }

    const rendersAfter = await renderBoth(w, [
      replyPage.opaqueId,
      likePage.opaqueId,
      otherPage.opaqueId,
      gonePage.opaqueId,
    ]);
    const [replyBefore, likeBefore, otherBefore, goneBefore] = before.renders;
    const [replyAfter, likeAfter, otherAfter, goneAfter] = rendersAfter;
    assert.ok(
      replyBefore !== undefined && likeBefore !== undefined &&
        otherBefore !== undefined && goneBefore !== undefined &&
        replyAfter !== undefined && likeAfter !== undefined &&
        otherAfter !== undefined && goneAfter !== undefined,
      tag,
    );
    for (const [oldRender, newRender, label] of [
      [replyBefore, replyAfter, 'reply-1'],
      [likeBefore, likeAfter, 'like-2'],
    ] as const) {
      assert.notEqual(newRender.html, oldRender.html, `${tag}${label} bytes change`);
      assert.notEqual(newRender.etag, oldRender.etag, `${tag}${label} ETag changes`);
      assert.ok(newRender.html.includes('Bobby'), tag);
      assert.ok(newRender.html.includes('@bobby@instance.example'), tag);
    }
    assert.equal(otherAfter.html, otherBefore.html, tag);
    assert.equal(otherAfter.etag, otherBefore.etag, tag);
    assert.equal(goneAfter.html, goneBefore.html, tag);
    assert.equal(goneAfter.etag, goneBefore.etag, tag);
    assert.equal(
      w.log.calls.filter((call) => call.method === 'fetchItem').length,
      before.fetches,
      `${tag}fan-out refetches no other interaction's item`,
    );
  }
});

test('a poll of a tombstoned interaction without an author native id keeps its stored profile snapshot and text bytes', async (t) => {
  const authorlessItem = (id: string, profile: AuthorProfile): FakeItem =>
    item({
      id,
      classified: 'in-reply-to',
      author: IDENTITY,
      links: [link(`${OWN}/post/${id}`)],
      profile,
    });

  for (const backend of backends(t)) {
    const tag = `${backend.name}: `;
    const transport = new ScriptedTransport();
    const w = await walkthrough({
      repo: backend.repo,
      clock: backend.clock,
      transport,
      items: [authorlessItem('reply-1', PROFILE)],
    });
    const first = await w.pipeline.recordPoll(w.account.id);
    assert.equal(first.created, 1, tag);
    const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
    assert.ok(interaction !== undefined, tag);
    assert.equal(interaction.authorId, undefined, `${tag}the interaction is authorless`);
    assert.deepEqual(await w.repo.listAuthors(), [], tag);
    const page = await w.repo.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined, tag);
    await w.repo.updateInteraction({
      ...interaction,
      authorAvatarUrl: 'https://avatars.example/bob-original.jpg',
      avatarVersion: 5,
    });

    // Tombstone the page through the source-page refetch path. It keeps this
    // card and its avatar snapshot forever, even though no author record exists.
    w.extension.setItems([]);
    const tombstoned = await w.pipeline.renderSourcePage(page.opaqueId);
    assert.equal(tombstoned?.statusCode, 410, tag);
    assert.equal(tombstoned?.state, 'tombstone', tag);

    const before = {
      interaction: await w.repo.getInteraction(interaction.id),
      page: await w.repo.getSourcePage(page.id),
      targets: await w.repo.listTargets(page.id),
      render: await w.pipeline.renderSourcePage(page.opaqueId),
      requests: transport.requests.length,
    };
    assert.ok(before.interaction !== undefined && before.render !== undefined, tag);
    assert.equal(before.interaction.authorDisplayName, PROFILE.displayName, tag);
    assert.equal(before.interaction.authorHandle, PROFILE.handle, tag);
    assert.equal(before.interaction.authorProfileUrl, PROFILE.profileUrl, tag);
    assert.equal(before.interaction.authorAvatarUrl, 'https://avatars.example/bob-original.jpg', tag);
    assert.equal(before.interaction.avatarVersion, 5, tag);

    backend.clock.advance(60_000);
    w.extension.setItems([authorlessItem('reply-1', RENAMED)]);
    const later = await w.pipeline.recordPoll(w.account.id);
    assert.equal(later.fetched, 1, tag);
    assert.equal(later.created, 0, tag);
    assert.equal(later.updated, 0, `${tag}a tombstoned snapshot is not an updated interaction`);
    assert.equal(later.unchanged, 1, tag);
    assert.equal(later.delivery.attempted, 0, `${tag}the poll stages no delivery`);

    assert.deepEqual(
      await w.repo.getInteraction(interaction.id),
      before.interaction,
      `${tag}authorless tombstone keeps its stored text and write timestamp`,
    );
    assert.deepEqual(await w.repo.getSourcePage(page.id), before.page, tag);
    assert.deepEqual(await w.repo.listTargets(page.id), before.targets, tag);
    assert.equal(transport.requests.length, before.requests, `${tag}no delivery request is sent`);
    assert.deepEqual(await w.repo.listAuthors(), [], `${tag}still no author record`);

    const after = await w.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(after !== undefined, tag);
    assert.equal(after.statusCode, 410, tag);
    assert.equal(after.html, before.render.html, `${tag}stored page bytes stay frozen`);
    assert.equal(after.etag, before.render.etag, `${tag}stored page ETag stays frozen`);
    assert.equal(after.html.includes('Bobby'), false, tag);
  }
});

test('a source-page refetch fans its changed profile out to every live page of that author only', async (t) => {
  for (const backend of backends(t)) {
    const tag = `${backend.name}: `;
    const transport = new ScriptedTransport();
    const w = await walkthrough({
      repo: backend.repo,
      clock: backend.clock,
      transport,
      items: fixture(),
    });
    const first = await w.pipeline.recordPoll(w.account.id);
    assert.equal(first.created, 4, tag);
    assert.equal(transport.requests.length, 4, tag);
    const pageOf = async (siloItemId: string) => {
      const interaction = await w.repo.findInteractionBySiloItem(w.account.id, siloItemId);
      assert.ok(interaction !== undefined, tag);
      const page = await w.repo.findSourcePageByInteraction(interaction.id);
      assert.ok(page !== undefined, tag);
      return page;
    };
    const replyPage = await pageOf('reply-1');
    const likePage = await pageOf('like-2');
    const otherPage = await pageOf('other-1');
    const gonePage = await pageOf('gone-3');

    w.extension.setItems(fixture().filter((entry) => entry.id !== 'gone-3'));
    const tombstoned = await w.pipeline.renderSourcePage(gonePage.opaqueId);
    assert.equal(tombstoned?.statusCode, 410, tag);

    const before = {
      reply: await w.repo.getInteraction(replyPage.interactionId),
      like: await w.repo.getInteraction(likePage.interactionId),
      other: await w.repo.getInteraction(otherPage.interactionId),
      gone: await w.repo.getInteraction(gonePage.interactionId),
      author: await w.repo.findAuthorByNativeId('fake', NATIVE),
      targets: [
        await w.repo.listTargets(replyPage.id),
        await w.repo.listTargets(likePage.id),
        await w.repo.listTargets(otherPage.id),
        await w.repo.listTargets(gonePage.id),
      ],
      renders: await renderBoth(w, [
        replyPage.opaqueId,
        likePage.opaqueId,
        otherPage.opaqueId,
        gonePage.opaqueId,
      ]),
      requests: transport.requests.length,
      fetches: w.log.calls.filter((call) => call.method === 'fetchItem').length,
    };
    assert.ok(before.author !== undefined, tag);

    backend.clock.advance(60_000);
    // The silo now reports the renamed profile. Only reply-1's page is asked
    // for; like-2's stored snapshot must follow through fan-out alone.
    w.extension.setItems([
      authorItem('reply-1', RENAMED),
      authorItem('like-2', RENAMED, { classified: 'like-of' }),
      authorItem('other-1', CAROL, { nativeId: OTHER_NATIVE, author: OTHER_IDENTITY }),
    ]);
    const refetched = await w.pipeline.renderSourcePage(replyPage.opaqueId);
    assert.ok(refetched !== undefined, tag);
    const fetchesAfter = w.log.calls.filter((call) => call.method === 'fetchItem');
    assert.equal(fetchesAfter.length, before.fetches + 1, `${tag}only the rendered page is refetched`);
    assert.equal(fetchesAfter[fetchesAfter.length - 1]?.values[0], 'reply-1', tag);
    assert.equal(transport.requests.length, before.requests, `${tag}profile-only refetch delivers nothing`);

    const author = await w.repo.findAuthorByNativeId('fake', NATIVE);
    assert.ok(author !== undefined, tag);
    assert.equal(author.displayName, 'Bobby', tag);
    assert.equal(author.handle, '@bobby@instance.example', tag);
    assert.equal(author.profileUrl, 'https://instance.example/@bobby', tag);
    assert.ok(author.updatedAt.getTime() > before.author.updatedAt.getTime(), tag);

    const afterReply = await w.repo.getInteraction(before.reply!.id);
    const afterLike = await w.repo.getInteraction(before.like!.id);
    assert.ok(afterReply !== undefined && afterLike !== undefined, tag);
    for (const snapshot of [afterReply, afterLike]) {
      assert.equal(snapshot.authorDisplayName, 'Bobby', tag);
      assert.equal(snapshot.authorHandle, '@bobby@instance.example', tag);
      assert.equal(snapshot.authorProfileUrl, 'https://instance.example/@bobby', tag);
    }
    assert.equal(afterReply.contentHash, before.reply!.contentHash, tag);
    assert.equal(afterLike.contentHash, before.like!.contentHash, tag);
    assert.deepEqual(
      await w.repo.getInteraction(before.other!.id),
      before.other,
      `${tag}another author's page is untouched`,
    );
    assert.deepEqual(
      await w.repo.getInteraction(before.gone!.id),
      before.gone,
      `${tag}a tombstoned page is untouched`,
    );
    assert.deepEqual(await w.repo.listTargets(replyPage.id), before.targets[0], tag);
    assert.deepEqual(await w.repo.listTargets(likePage.id), before.targets[1], tag);
    assert.deepEqual(await w.repo.listTargets(otherPage.id), before.targets[2], tag);
    assert.deepEqual(await w.repo.listTargets(gonePage.id), before.targets[3], tag);

    const afterReplyRender = refetched;
    const afterLikeRender = await w.pipeline.renderSourcePage(likePage.opaqueId);
    const afterOtherRender = await w.pipeline.renderSourcePage(otherPage.opaqueId);
    const afterGoneRender = await w.pipeline.renderSourcePage(gonePage.opaqueId);
    const [replyBefore, likeBefore, otherBefore, goneBefore] = before.renders;
    assert.ok(
      afterLikeRender !== undefined && afterOtherRender !== undefined && afterGoneRender !== undefined &&
        replyBefore !== undefined && likeBefore !== undefined &&
        otherBefore !== undefined && goneBefore !== undefined,
      tag,
    );
    for (const [oldRender, newRender] of [
      [replyBefore, afterReplyRender],
      [likeBefore, afterLikeRender],
    ] as const) {
      assert.notEqual(newRender.html, oldRender.html, `${tag}page bytes change`);
      assert.notEqual(newRender.etag, oldRender.etag, `${tag}page ETag changes`);
      assert.ok(newRender.html.includes('Bobby'), tag);
    }
    assert.equal(afterOtherRender.html, otherBefore.html, tag);
    assert.equal(afterOtherRender.etag, otherBefore.etag, tag);
    assert.equal(afterGoneRender.html, goneBefore.html, tag);
    assert.equal(afterGoneRender.etag, goneBefore.etag, tag);
    assert.equal(transport.requests.length, before.requests, `${tag}still no delivery`);
  }
});

test('absent or empty text fields clear on the author and every live snapshot and fall back in rendering', async (t) => {
  for (const backend of backends(t)) {
    for (const mode of ['poll', 'refetch'] as const) {
      const tag = `${backend.name} ${mode}: `;
      const w = await walkthrough({
        repo: backend.repo,
        clock: backend.clock,
        extension: fakeExtension({
          id: 'fake',
          items: [
            authorItem('reply-1', PROFILE),
            authorItem('like-2', PROFILE, { classified: 'like-of' }),
            authorItem('other-1', CAROL, { nativeId: OTHER_NATIVE, author: OTHER_IDENTITY }),
          ],
        }),
      });
      await w.pipeline.recordPoll(w.account.id);
      const reply = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
      const like = await w.repo.findInteractionBySiloItem(w.account.id, 'like-2');
      assert.ok(reply !== undefined && like !== undefined, tag);
      // An existing uploaded avatar URL and version must survive text-only
      // profile fan-out (avatar jobs belong to a later ticket).
      await w.repo.updateInteraction({
        ...reply,
        authorAvatarUrl: 'https://avatars.example/bob.jpg',
        avatarVersion: 4,
      });
      const replyPage = await w.repo.findSourcePageByInteraction(reply.id);
      const likePage = await w.repo.findSourcePageByInteraction(like.id);
      assert.ok(replyPage !== undefined && likePage !== undefined, tag);

      const observe = async (profile: AuthorProfile | undefined) => {
        const items = [
          authorItem('reply-1', profile),
          authorItem('like-2', profile, { classified: 'like-of' }),
          authorItem('other-1', CAROL, { nativeId: OTHER_NATIVE, author: OTHER_IDENTITY }),
        ];
        w.extension.setItems(items);
        if (mode === 'poll') {
          await w.pipeline.recordPoll(w.account.id);
        } else {
          await w.pipeline.renderSourcePage(replyPage.opaqueId);
        }
      };
      // Rendering in poll mode must serve the stored snapshot without refetch.
      if (mode === 'poll') {
        await w.repo.updateSiloAccount({ ...w.account, disabledAt: w.clock.now() });
      }

      backend.clock.advance(60_000);
      await observe({ displayName: '   ', handle: ' @bobby@instance.example ', profileUrl: '  ' });
      let author = await w.repo.findAuthorByNativeId('fake', NATIVE);
      assert.ok(author !== undefined, tag);
      assert.equal(author.displayName, undefined, `${tag}absent display name clears`);
      assert.equal(author.handle, '@bobby@instance.example', `${tag}trimmed handle is stored`);
      assert.equal(author.profileUrl, undefined, `${tag}empty profile URL clears`);
      for (const id of [reply.id, like.id]) {
        const snapshot = await w.repo.getInteraction(id);
        assert.ok(snapshot !== undefined, tag);
        assert.equal(snapshot.authorDisplayName, undefined, tag);
        assert.equal(snapshot.authorHandle, '@bobby@instance.example', tag);
        assert.equal(snapshot.authorProfileUrl, undefined, tag);
      }
      assert.equal(
        (await w.repo.getInteraction(reply.id))?.authorAvatarUrl,
        'https://avatars.example/bob.jpg',
        `${tag}a missing avatar candidate keeps the uploaded avatar URL`,
      );
      assert.equal((await w.repo.getInteraction(reply.id))?.avatarVersion, 4, tag);
      assert.equal((await w.repo.getInteraction(like.id))?.authorAvatarUrl, undefined);

      let replyRender = await w.pipeline.renderSourcePage(replyPage.opaqueId);
      let likeRender = await w.pipeline.renderSourcePage(likePage.opaqueId);
      assert.ok(replyRender !== undefined && likeRender !== undefined, tag);
      for (const rendered of [replyRender, likeRender]) {
        assert.equal(rendered.html.includes('Bob B.'), false, tag);
        assert.equal(hasElementWithClass(rendered.html, 'p-nickname'), false, `${tag}the handle becomes the visible name`);
        assert.ok(
          rendered.html.includes('<span class="p-name">@bobby@instance.example</span>'),
          `${tag}the handle is the fallback`,
        );
      }

      backend.clock.advance(60_000);
      await observe({ displayName: '', handle: '   ', profileUrl: '' });
      author = await w.repo.findAuthorByNativeId('fake', NATIVE);
      assert.ok(author !== undefined, tag);
      assert.equal(author.displayName, undefined, tag);
      assert.equal(author.handle, undefined, tag);
      assert.equal(author.profileUrl, undefined, tag);
      assert.equal(author.authorIdentity, IDENTITY, `${tag}the stable identity is never cleared`);
      for (const id of [reply.id, like.id]) {
        const snapshot = await w.repo.getInteraction(id);
        assert.ok(snapshot !== undefined, tag);
        assert.equal(snapshot.authorDisplayName, undefined, tag);
        assert.equal(snapshot.authorHandle, undefined, tag);
        assert.equal(snapshot.authorProfileUrl, undefined, tag);
      }
      assert.equal(
        (await w.repo.getInteraction(reply.id))?.authorAvatarUrl,
        'https://avatars.example/bob.jpg',
        `${tag}the avatar URL still survives`,
      );

      // The refetch path above had like-2's item updated to the same profile,
      // so rendering it here observes the same cleared snapshot.
      replyRender = await w.pipeline.renderSourcePage(replyPage.opaqueId);
      likeRender = await w.pipeline.renderSourcePage(likePage.opaqueId);
      assert.ok(replyRender !== undefined && likeRender !== undefined, tag);
      for (const rendered of [replyRender, likeRender]) {
        assert.ok(
          rendered.html.includes(`<span class="p-name">${IDENTITY}</span>`),
          `${tag}the author identity is the last fallback`,
        );
        assert.equal(rendered.html.includes('@bobby@instance.example'), false, tag);
        assert.equal(rendered.html.includes('Bob B.'), false, tag);
      }
    }
  }
});

test('an unchanged observation through poll or source-page refetch writes nothing and advances no timestamp', async (t) => {
  for (const backend of backends(t)) {
    for (const mode of ['poll', 'refetch'] as const) {
      const tag = `${backend.name} ${mode}: `;
      const w = await walkthrough({
        repo: backend.repo,
        clock: backend.clock,
        items: fixture().filter((entry) => entry.id !== 'other-1' && entry.id !== 'gone-3'),
      });
      await w.pipeline.recordPoll(w.account.id);
      const reply = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
      const like = await w.repo.findInteractionBySiloItem(w.account.id, 'like-2');
      assert.ok(reply !== undefined && like !== undefined, tag);
      const replyPage = await w.repo.findSourcePageByInteraction(reply.id);
      const likePage = await w.repo.findSourcePageByInteraction(like.id);
      assert.ok(replyPage !== undefined && likePage !== undefined, tag);
      if (mode === 'poll') {
        await w.repo.updateSiloAccount({ ...w.account, disabledAt: w.clock.now() });
      }
      const before = {
        author: await w.repo.findAuthorByNativeId('fake', NATIVE),
        reply: await w.repo.getInteraction(reply.id),
        like: await w.repo.getInteraction(like.id),
        replyPage: await w.repo.getSourcePage(replyPage.id),
        targets: await w.repo.listTargets(replyPage.id),
        renders: await Promise.all([
          w.pipeline.renderSourcePage(replyPage.opaqueId),
          w.pipeline.renderSourcePage(likePage.opaqueId),
        ]),
      };
      assert.ok(before.author !== undefined, tag);
      backend.clock.advance(60_000);
      if (mode === 'poll') {
        const poll = await w.pipeline.recordPoll(w.account.id);
        assert.equal(poll.unchanged, 2, tag);
        assert.equal(poll.updated, 0, tag);
      } else {
        await w.pipeline.renderSourcePage(replyPage.opaqueId);
      }
      assert.deepEqual(await w.repo.findAuthorByNativeId('fake', NATIVE), before.author, tag);
      assert.deepEqual(await w.repo.getInteraction(reply.id), before.reply, tag);
      assert.deepEqual(await w.repo.getInteraction(like.id), before.like, tag);
      assert.deepEqual(await w.repo.getSourcePage(replyPage.id), before.replyPage, tag);
      assert.deepEqual(await w.repo.listTargets(replyPage.id), before.targets, tag);
      const afterRenders = await Promise.all([
        w.pipeline.renderSourcePage(replyPage.opaqueId),
        w.pipeline.renderSourcePage(likePage.opaqueId),
      ]);
      for (const [index, rendered] of afterRenders.entries()) {
        assert.equal(rendered?.html, before.renders[index]?.html, tag);
        assert.equal(rendered?.etag, before.renders[index]?.etag, tag);
      }
    }
  }
});

test('simultaneous observations for one author leave the author and every live snapshot on one version', async (t) => {
  for (const backend of backends(t)) {
    const tag = `${backend.name}: `;
    const versions = Array.from({ length: 4 }, (_, index) => ({
      displayName: `Bob v${index}`,
      handle: `@bob${index}@instance.example`,
      profileUrl: `https://instance.example/@bob-${index}`,
    }));
    const replies = versions.map((profile) => authorItem('reply-1', profile));
    const likes = versions.map((profile) =>
      authorItem('like-2', profile, { classified: 'like-of' }),
    );
    let round = 0;
    const extension = fakeExtension({
      id: 'fake',
      capabilities: {
        canEnumerateReactions: true,
        canBackfillHistory: true,
        supportsSingleItemFetch: false,
      },
    });
    // Each account sees a different version of the same author in the same round.
    extension.fetchItems = async (_ctx, who) => {
      const version = who.accountId === '@alice@fake.example' ? round : round + 1;
      const entry = who.accountId === '@alice@fake.example' ? replies[version] : likes[version];
      return { items: [{ itemId: siloItemId(entry!.id), item: entry! }] };
    };
    const w = await walkthrough({ repo: backend.repo, clock: backend.clock, extension });
    const secondAccount = await w.repo.createSiloAccount({
      extensionId: 'fake',
      identity: { accountId: '@second@fake.example', displayName: 'Second' },
      credential: w.credentialCipher.encrypt('second-credential'),
    });
    // First observation creates the author and the reply interaction; the
    // second account then contributes the like interaction.
    round = 0;
    await w.pipeline.recordPoll(w.account.id);
    await w.pipeline.recordPoll(secondAccount.id);
    const reply = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
    const like = await w.repo.findInteractionBySiloItem(secondAccount.id, 'like-2');
    assert.ok(reply !== undefined && like !== undefined, tag);
    const replyPage = await w.repo.findSourcePageByInteraction(reply.id);
    const likePage = await w.repo.findSourcePageByInteraction(like.id);
    assert.ok(replyPage !== undefined && likePage !== undefined, tag);

    for (let index = 0; index < versions.length - 1; index += 1) {
      round = index;
      const [firstPoll, secondPoll] = await Promise.all([
        w.pipeline.recordPoll(w.account.id),
        w.pipeline.recordPoll(secondAccount.id),
      ]);
      assert.equal(firstPoll.fetched, 1, tag);
      assert.equal(secondPoll.fetched, 1, tag);
      const author = await w.repo.findAuthorByNativeId('fake', NATIVE);
      const replyAfter = await w.repo.getInteraction(reply.id);
      const likeAfter = await w.repo.getInteraction(like.id);
      assert.ok(author !== undefined && replyAfter !== undefined && likeAfter !== undefined, tag);
      const wanted = versions.find((version) => version.displayName === author.displayName);
      assert.ok(wanted !== undefined, tag);
      for (const snapshot of [replyAfter, likeAfter]) {
        assert.equal(snapshot.authorDisplayName, wanted.displayName, `${tag}all pages agree`);
        assert.equal(snapshot.authorHandle, wanted.handle, tag);
        assert.equal(snapshot.authorProfileUrl, wanted.profileUrl, tag);
      }
      const renders: [RenderedSourcePage | undefined, RenderedSourcePage | undefined] = await Promise.all([
        w.pipeline.renderSourcePage(replyPage.opaqueId),
        w.pipeline.renderSourcePage(likePage.opaqueId),
      ]);
      const replyRender = renders[0];
      const likeRender = renders[1];
      assert.ok(replyRender !== undefined && likeRender !== undefined, tag);
      assert.ok(replyRender.html.includes(wanted.displayName), tag);
      assert.ok(likeRender.html.includes(wanted.displayName), tag);
      for (const other of versions) {
        if (other.displayName === wanted.displayName) continue;
        assert.equal(replyRender.html.includes(other.displayName), false, tag);
        assert.equal(likeRender.html.includes(other.displayName), false, tag);
      }
    }
  }
});

test('a fanned-out author profile and its live snapshots survive closing and reopening SQLite', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-fanout-reopen-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const open = (): SqliteRepository => {
    const repo = new SqliteRepository({
      dataDirectory: directory,
      clock,
      newId: countingIds('rec'),
    });
    opened.push(repo);
    return repo;
  };
  const extension = fakeExtension({
    id: 'fake',
    items: [authorItem('reply-1', PROFILE), authorItem('like-2', PROFILE)],
    capabilities: { canEnumerateReactions: true, canBackfillHistory: true, supportsSingleItemFetch: false },
  });

  const firstRepo = open();
  const first = await walkthrough({ repo: firstRepo, clock, extension });
  const created = await first.pipeline.recordPoll(first.account.id);
  assert.equal(created.created, 2);
  const reply = await firstRepo.findInteractionBySiloItem(first.account.id, 'reply-1');
  const like = await firstRepo.findInteractionBySiloItem(first.account.id, 'like-2');
  assert.ok(reply !== undefined && like !== undefined);
  const replyPage = await firstRepo.findSourcePageByInteraction(reply.id);
  const likePage = await firstRepo.findSourcePageByInteraction(like.id);
  assert.ok(replyPage !== undefined && likePage !== undefined);
  const beforeReply = await first.pipeline.renderSourcePage(replyPage.opaqueId);
  const beforeLike = await first.pipeline.renderSourcePage(likePage.opaqueId);
  assert.ok(beforeReply !== undefined && beforeLike !== undefined);

  clock.advance(60_000);
  extension.setItems([authorItem('reply-1', RENAMED)]);
  const second = await first.pipeline.recordPoll(first.account.id);
  assert.equal(second.updated, 1);
  const afterReply = await first.pipeline.renderSourcePage(replyPage.opaqueId);
  const afterLike = await first.pipeline.renderSourcePage(likePage.opaqueId);
  assert.ok(afterReply !== undefined && afterLike !== undefined);
  assert.notEqual(afterReply.html, beforeReply.html);
  assert.notEqual(afterLike.html, beforeLike.html);
  const authorBeforeRestart = await firstRepo.findAuthorByNativeId('fake', NATIVE);
  await firstRepo.close();

  const secondRepo = open();
  const restarted = await walkthrough({ repo: secondRepo, clock, extension });
  assert.deepEqual(await secondRepo.findAuthorByNativeId('fake', NATIVE), authorBeforeRestart);
  for (const id of [reply.id, like.id]) {
    const snapshot = await secondRepo.getInteraction(id);
    assert.ok(snapshot !== undefined);
    assert.equal(snapshot.authorDisplayName, 'Bobby');
    assert.equal(snapshot.authorHandle, '@bobby@instance.example');
    assert.equal(snapshot.authorProfileUrl, 'https://instance.example/@bobby');
  }
  const restartedReply = await restarted.pipeline.renderSourcePage(replyPage.opaqueId);
  const restartedLike = await restarted.pipeline.renderSourcePage(likePage.opaqueId);
  assert.ok(restartedReply !== undefined && restartedLike !== undefined);
  assert.equal(restartedReply.html, afterReply.html);
  assert.equal(restartedReply.etag, afterReply.etag);
  assert.equal(restartedLike.html, afterLike.html);
  assert.equal(restartedLike.etag, afterLike.etag);
  await secondRepo.close();
});
