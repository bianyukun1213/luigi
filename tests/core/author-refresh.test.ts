import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

import type {
  AuthorProfileResult,
  ExtensionContext,
  SiloIdentity,
} from '../../src/extension/interface.ts';
import { SiloError } from '../../src/extension/interface.ts';
import type { AvatarUploader, AvatarUploadInput } from '../../src/core/avatar-storage.ts';
import { jpegBytes } from '../support/fixtures/avatar-images.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import type { FakeExtension, FakeItem } from '../support/doubles/fake-extension.ts';
import { hasElementWithClass } from '../support/assertions/html-dom.ts';
import {
  countingIds,
  item,
  link,
  testCredentialCipher,
  walkthrough,
} from '../support/harness/harness.ts';
import type { Walkthrough } from '../support/harness/harness.ts';
import { FakeClock, ScriptedTransport, deferred, settle } from '../support/doubles/test-doubles.ts';
import type { Repository } from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import {
  AUTHOR_REFRESH_INTERVAL_MS,
  AUTHOR_REFRESH_RETRY_MAX_MS,
  authorRefreshRetryDelayMs,
  authorRefreshStatus,
  nextAuthorRefreshAt,
} from '../../src/core/author-refresh.ts';

/**
 * Ticket 05 at the core service seam: one author refresh asks the extension
 * for the author's current profile by stable native id, applies the text
 * through the repository's serialized fan-out, hands the avatar candidate to
 * the author-level avatar lifecycle, and records refresh bookkeeping. Manual
 * refresh bypasses due time and the unavailable mark; it requires a live source
 * page, a usable extension account and per-author single-flight.
 */

const BOB_NATIVE = 'bob-native';
const BOB_IDENTITY = 'fake:bob';
const CAROL_NATIVE = 'carol-native';
const CAROL_IDENTITY = 'fake:carol';

const BOB_PROFILE = {
  displayName: 'Bob B.',
  handle: '@bob@fake.example',
  profileUrl: 'https://fake.example/@bob',
};
const RENAMED_PROFILE = {
  displayName: 'Bobby',
  handle: '@bobby@fake.example',
  profileUrl: 'https://fake.example/@bobby',
};
const CAROL_PROFILE = {
  displayName: 'Carol C.',
  handle: '@carol@fake.example',
  profileUrl: 'https://fake.example/@carol',
};
const ROBERT_PROFILE = {
  displayName: 'Robert',
  handle: '@robert@fake.example',
  profileUrl: 'https://fake.example/@robert',
};

function bobItem(
  id: string,
  profile: typeof BOB_PROFILE | Record<string, unknown> = BOB_PROFILE,
): FakeItem {
  return item({
    id,
    classified: 'in-reply-to',
    nativeId: BOB_NATIVE,
    author: BOB_IDENTITY,
    links: [link(`https://own.example/post/${id}`)],
    body: `Reply ${id}`,
    profile,
  });
}

function carolItem(id = 'carol-1'): FakeItem {
  return item({
    id,
    classified: 'like-of',
    nativeId: CAROL_NATIVE,
    author: CAROL_IDENTITY,
    links: [link('https://own.example/post/carol')],
    profile: CAROL_PROFILE,
  });
}

interface LookupCall {
  readonly ctx: ExtensionContext;
  readonly identity: SiloIdentity;
  readonly nativeId: string;
  readonly credential: string;
}

type Lookup = (call: LookupCall) => AuthorProfileResult | Promise<AuthorProfileResult>;

interface Fixture {
  readonly w: Walkthrough;
  readonly extension: FakeExtension;
  readonly lookups: LookupCall[];
  setLookup(next: Lookup): void;
  setItems(items: readonly FakeItem[]): void;
}

async function setup(options: {
  items?: readonly FakeItem[];
  lookup?: Lookup;
  avatarStorage?: AvatarUploader;
  onAvatarWork?: () => void;
  random?: () => number;
  repo?: Repository;
  clock?: FakeClock;
  /** False leaves the fake extension without the single-item refetch capability. */
  singleItemFetch?: boolean;
} = {}): Promise<Fixture> {
  const lookups: LookupCall[] = [];
  let lookup: Lookup = options.lookup ?? (() => ({ kind: 'ok', profile: BOB_PROFILE }));
  const extension = fakeExtension({
    id: 'fake',
    items: options.items ?? [],
    ...(options.singleItemFetch === undefined
      ? {}
      : {
          capabilities: {
            canEnumerateReactions: true,
            canBackfillHistory: true,
            supportsSingleItemFetch: options.singleItemFetch,
          },
        }),
    fetchAuthorProfile: async (ctx, identity, authorNativeId, credential) => {
      const call = { ctx, identity, nativeId: authorNativeId, credential };
      lookups.push(call);
      return lookup(call);
    },
  });
  const w = await walkthrough({
    extension,
    ...(options.avatarStorage === undefined ? {} : { avatarStorage: options.avatarStorage }),
    ...(options.onAvatarWork === undefined ? {} : { onAvatarWork: options.onAvatarWork }),
    ...(options.random === undefined ? {} : { random: options.random }),
    ...(options.repo === undefined ? {} : { repo: options.repo }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  return {
    w,
    extension,
    lookups,
    setLookup(next) {
      lookup = next;
    },
    setItems(items) {
      extension.setItems(items);
    },
  };
}

class FakeUploader implements AvatarUploader {
  readonly uploads: AvatarUploadInput[] = [];

  publicUrl(key: string): string {
    return `https://avatars.example.com/avatars/${key}`;
  }

  async upload(input: AvatarUploadInput): Promise<{ url: string }> {
    this.uploads.push({ ...input, bytes: Uint8Array.from(input.bytes) });
    return { url: this.publicUrl(input.key) };
  }
}

function deliveries(w: Walkthrough): number {
  return (w.transport as ScriptedTransport).requests.length;
}

async function authorOf(w: Walkthrough, nativeId = BOB_NATIVE) {
  const author = await w.repo.findAuthorByNativeId('fake', nativeId);
  assert.ok(author !== undefined);
  return author;
}

async function pageOf(w: Walkthrough, interactionId: string) {
  const page = await w.repo.findSourcePageByInteraction(interactionId);
  assert.ok(page !== undefined);
  return page;
}

function ok(profile: Record<string, unknown>): AuthorProfileResult {
  return { kind: 'ok', profile };
}

test('a successful refresh updates the author and its live snapshots, clears absent text with rendered fallback, records bookkeeping and never redelivers', async () => {
  const f = await setup({
    items: [bobItem('reply-1'), bobItem('like-2'), carolItem()],
    random: () => 0.5,
  });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const bob = await authorOf(w);
  assert.equal(bob.displayName, 'Bob B.');
  assert.equal(bob.refresh.consecutiveFailures, 0);

  const liveIds = ['reply-1', 'like-2'];
  const before = new Map<string, { html: string; etag: string | undefined }>();
  for (const id of liveIds) {
    const interaction = await w.repo.findInteractionBySiloItem(w.account.id, id);
    assert.ok(interaction !== undefined);
    const page = await pageOf(w, interaction.id);
    const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.ok(rendered.html.includes('Bob B.'));
    assert.ok(rendered.html.includes('@bob@fake.example'));
    before.set(id, { html: rendered.html, etag: rendered.etag });
  }
  const deliveryCount = deliveries(w);
  const authorBefore = await authorOf(w);
  const carolBefore = await authorOf(w, CAROL_NATIVE);
  // A missing handle clears that field on the author and its live snapshots.
  const renamed = { displayName: 'Bobby', profileUrl: 'https://fake.example/@bobby' };
  f.setLookup(() => ok(renamed));
  // Keep what the fake silo reports consistent, so rendering a live page's
  // single-item refetch observes the same current profile.
  f.setItems([bobItem('reply-1', renamed), bobItem('like-2', renamed), carolItem()]);
  w.clock.advance(60_000);
  const at = w.clock.now();
  const summary = await w.pipeline.authorRefresh.refreshAuthor(bob.id, 'manual');

  assert.equal(summary.ok, true);
  assert.equal(summary.outcome, 'updated');
  assert.equal(summary.trigger, 'manual');
  assert.equal(summary.extensionId, 'fake');
  assert.equal(summary.authorId, bob.id);
  assert.equal(summary.authorNativeId, BOB_NATIVE);
  assert.equal(summary.authorIdentity, BOB_IDENTITY);
  assert.equal(summary.updatedPages, 2, 'only the two live snapshots are rewritten');
  assert.equal(summary.profileChanged, true);
  assert.equal(summary.avatar.outcome, 'skipped', 'no avatar storage is configured');
  assert.equal(summary.reason, undefined);

  assert.equal(f.lookups.length, 1);
  const call = f.lookups[0]!;
  assert.equal(call.nativeId, BOB_NATIVE, 'the lookup uses the stable author native id');
  assert.equal(call.identity.accountId, w.account.identity.accountId);
  assert.equal(call.credential, 'a-credential', 'the decrypted account credential is handed over');
  assert.equal(call.ctx.avatarsEnabled, false, 'no avatar storage means avatarsEnabled false');
  assert.ok(call.ctx.signal instanceof AbortSignal);

  const updatedAuthor = await authorOf(w);
  assert.equal(updatedAuthor.displayName, 'Bobby');
  assert.equal(updatedAuthor.handle, undefined, 'absent handle clears on the author');
  assert.equal(updatedAuthor.profileUrl, 'https://fake.example/@bobby');
  assert.equal(updatedAuthor.avatarUrl, undefined);
  assert.equal(updatedAuthor.updatedAt.getTime(), at.getTime(), 'a text change advances updatedAt');
  assert.ok(updatedAuthor.updatedAt.getTime() > authorBefore.updatedAt.getTime());
  assert.deepEqual(updatedAuthor.refresh, {
    lastAttemptAt: at,
    lastSuccessAt: at,
    nextDueAt: new Date(at.getTime() + AUTHOR_REFRESH_INTERVAL_MS),
    consecutiveFailures: 0,
  });
  assert.deepEqual(summary.author, updatedAuthor);

  for (const id of liveIds) {
    const interaction = await w.repo.findInteractionBySiloItem(w.account.id, id);
    assert.ok(interaction !== undefined);
    assert.equal(interaction.authorDisplayName, 'Bobby');
    assert.equal(interaction.authorHandle, undefined, 'absent handle clears the snapshot');
    assert.equal(interaction.authorProfileUrl, 'https://fake.example/@bobby');
    assert.equal(interaction.authorIdentity, BOB_IDENTITY);
    const page = await pageOf(w, interaction.id);
    const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.ok(rendered.html.includes('Bobby'));
    assert.equal(rendered.html.includes('@bob@fake.example'), false, 'the old handle is gone');
    assert.equal(hasElementWithClass(rendered.html, 'p-nickname'), false, 'the cleared handle renders no nickname');
    assert.notEqual(rendered.etag, before.get(id)?.etag, 'page bytes and ETag change');
    assert.notEqual(rendered.html, before.get(id)?.html);
  }

  // Refreshing Bob leaves another author's refresh bookkeeping alone.
  assert.deepEqual((await authorOf(w, CAROL_NATIVE)).refresh, carolBefore.refresh);
  assert.equal(deliveries(w), deliveryCount, 'a profile refresh stages no redelivery');
  assert.equal((w.transport as ScriptedTransport).requests.length, deliveryCount);
  assert.equal(w.clock.now().getTime(), at.getTime(), 'the refresh itself does not advance the clock');
  assert.equal(bob.refresh.lastSuccessAt, undefined, 'the pre-refresh snapshot is not mutated');
  assert.equal(bob.refresh.consecutiveFailures, 0);
});

test('an unchanged refresh writes nothing and still records the successful attempt with a fresh due time', async () => {
  const f = await setup({ items: [bobItem('reply-1'), bobItem('like-2')], random: () => 0.5 });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const bob = await authorOf(w);

  const first = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(first.ok, true);
  assert.equal(first.outcome, 'unchanged');
  assert.equal(first.updatedPages, 0);
  assert.equal(first.profileChanged, false);

  const authorAfterFirst = await authorOf(w);
  const interactionsBefore = await w.repo.listInteractionsByAuthor(bob.id);
  const page = await pageOf(w, interactionsBefore[0]!.id);
  const etagBefore = (await w.pipeline.renderSourcePage(page.opaqueId))?.etag;

  w.clock.advance(3_600_000);
  const secondAt = w.clock.now();
  const second = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(second.ok, true);
  assert.equal(second.outcome, 'unchanged');
  assert.equal(second.updatedPages, 0);
  assert.equal(second.profileChanged, false);
  const authorAfterSecond = await authorOf(w);
  assert.equal(
    authorAfterSecond.updatedAt.getTime(),
    authorAfterFirst.updatedAt.getTime(),
    'an unchanged profile advances no timestamp',
  );
  // Stored snapshots and rendered bytes stay on the existing version.
  assert.deepEqual(await w.repo.listInteractionsByAuthor(bob.id), interactionsBefore);
  assert.equal((await w.pipeline.renderSourcePage(page.opaqueId))?.etag, etagBefore);
  assert.deepEqual(authorAfterSecond.refresh, {
    lastAttemptAt: secondAt,
    lastSuccessAt: secondAt,
    nextDueAt: new Date(secondAt.getTime() + AUTHOR_REFRESH_INTERVAL_MS),
    consecutiveFailures: 0,
  });
});

test('a refresh enqueues author-level avatar work before returning, and background completion updates every live page without redelivery', async () => {
  const uploader = new FakeUploader();
  let wakes = 0;
  const f = await setup({
    items: [bobItem('reply-1'), bobItem('like-2'), carolItem()],
    avatarStorage: uploader,
    onAvatarWork: () => {
      wakes += 1;
    },
    random: () => 0.5,
  });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const bob = await authorOf(w);
  assert.equal(bob.avatarVersion, 0);
  assert.equal(wakes, 0);
  const deliveryCount = deliveries(w);
  const carolAuthorBefore = await authorOf(w, CAROL_NATIVE);

  const bytes = jpegBytes(4);
  const renamedWithAvatar = {
    displayName: 'Bobby',
    handle: '@bobby@fake.example',
    profileUrl: 'https://fake.example/@bobby',
    avatar: { kind: 'bytes', bytes, mediaType: 'image/jpeg' },
  };
  f.setLookup(() => ok(renamedWithAvatar));
  w.clock.advance(60_000);
  const summary = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  // The fake silo now reports the refreshed profile too, so a later live-page
  // refetch observes the same current text and avatar.
  f.setItems([bobItem('reply-1', renamedWithAvatar), bobItem('like-2', renamedWithAvatar), carolItem()]);

  // The synchronous part wrote the text and persisted the avatar job, and
  // returned without uploading or downloading anything.
  assert.equal(summary.ok, true);
  assert.equal(summary.outcome, 'updated');
  assert.equal(summary.updatedPages, 2);
  assert.equal(summary.avatar.outcome, 'enqueued');
  assert.equal(summary.avatar.mode, 'upload');
  assert.equal(summary.avatar.version, 1);
  assert.ok(summary.avatar.jobId !== undefined);
  assert.equal(uploader.uploads.length, 0, 'the refresh does not wait for the upload');
  assert.equal(wakes, 1, 'the avatar loop is woken by the new job');
  assert.equal(f.lookups[0]?.ctx.avatarsEnabled, true, 'configured avatar storage enables avatar work');

  const authorAfterRefresh = await authorOf(w);
  assert.equal(authorAfterRefresh.avatarVersion, 1);
  assert.equal(authorAfterRefresh.avatarUrl, undefined);
  const job = await w.repo.getAvatarJob(bob.id);
  assert.ok(job !== undefined);
  assert.equal(job.id, summary.avatar.jobId);
  assert.equal(job.mode, 'upload');
  assert.equal(job.snapshotVersion, 1);
  assert.equal(job.attempts, 0);
  assert.equal(job.mediaType, 'image/jpeg');
  assert.ok(job.bytes !== undefined);
  assert.deepEqual(Buffer.from(job.bytes), Buffer.from(bytes));

  // Every live snapshot of Bob carries the new text and version, still with
  // no avatar URL until the upload completes.
  const beforeRendered = new Map<string, { html: string; etag: string | undefined }>();
  for (const id of ['reply-1', 'like-2']) {
    const interaction = await w.repo.findInteractionBySiloItem(w.account.id, id);
    assert.ok(interaction !== undefined);
    assert.equal(interaction.authorDisplayName, 'Bobby');
    assert.equal(interaction.avatarVersion, 1);
    assert.equal(interaction.authorAvatarUrl, undefined);
    const page = await pageOf(w, interaction.id);
    const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.equal(rendered.html.includes('<img'), false);
    beforeRendered.set(interaction.id, { html: rendered.html, etag: rendered.etag });
  }
  assert.equal(deliveries(w), deliveryCount, 'enqueuing avatar work never redelivers');
  assert.equal((await authorOf(w, CAROL_NATIVE)).avatarVersion, carolAuthorBefore.avatarVersion);
  assert.deepEqual((await authorOf(w, CAROL_NATIVE)).refresh, carolAuthorBefore.refresh);
  assert.equal(await w.repo.getAvatarJob((await authorOf(w, CAROL_NATIVE)).id), undefined);

  // Background completion: one upload, one public URL, copied to every live
  // snapshot; tombstoned/other authors untouched, no Webmention redelivery.
  const run = await w.pipeline.runAvatarJobs();
  assert.equal(run.attempted, 1);
  assert.equal(run.succeeded, 1);
  assert.equal(uploader.uploads.length, 1);
  const finalAuthor = await authorOf(w);
  assert.ok(finalAuthor.avatarUrl !== undefined);
  assert.match(finalAuthor.avatarUrl, /^https:\/\/avatars\.example\.com\/avatars\/[0-9a-f]{64}\.jpg$/);
  assert.equal(finalAuthor.avatarVersion, 1);
  assert.equal(await w.repo.getAvatarJob(bob.id), undefined);
  for (const id of ['reply-1', 'like-2']) {
    const interaction = await w.repo.findInteractionBySiloItem(w.account.id, id);
    assert.ok(interaction !== undefined);
    assert.equal(interaction.authorAvatarUrl, finalAuthor.avatarUrl);
    assert.equal(interaction.avatarVersion, 1);
    assert.equal(interaction.authorDisplayName, 'Bobby');
    const page = await pageOf(w, interaction.id);
    const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.notEqual(rendered.html, beforeRendered.get(interaction.id)?.html);
    assert.notEqual(rendered.etag, beforeRendered.get(interaction.id)?.etag);
    assert.ok(rendered.html.includes(finalAuthor.avatarUrl));
    assert.match(rendered.html, /<img[^>]*class="u-photo"[^>]*src="https:\/\/avatars\.example\.com\/avatars\/[0-9a-f]{64}\.jpg"/);
  }
  assert.equal(deliveries(w), deliveryCount, 'avatar completion never redelivers');

  // A later successful refresh without an avatar candidate keeps the last
  // uploaded avatar and URL on the author and every live snapshot.
  f.setLookup(() => ok({ displayName: 'Bobby', handle: '@bobby@fake.example', profileUrl: 'https://fake.example/@bobby' }));
  const noAvatar = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(noAvatar.ok, true);
  assert.equal(noAvatar.avatar.outcome, 'none');
  assert.equal((await authorOf(w)).avatarUrl, finalAuthor.avatarUrl);
  for (const id of ['reply-1', 'like-2']) {
    const interaction = await w.repo.findInteractionBySiloItem(w.account.id, id);
    assert.equal(interaction?.authorAvatarUrl, finalAuthor.avatarUrl);
  }
  assert.equal(deliveries(w), deliveryCount);

  // Re-observing the same bytes that are already uploaded keeps the URL and
  // version and queues no new upload.
  f.setLookup(() => ok({ displayName: 'Bobby', handle: '@bobby@fake.example', profileUrl: 'https://fake.example/@bobby', avatar: { kind: 'bytes', bytes, mediaType: 'image/jpeg' } }));
  const repeated = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(repeated.ok, true);
  assert.equal(repeated.outcome, 'unchanged');
  assert.equal(repeated.avatar.outcome, 'kept');
  assert.equal(uploader.uploads.length, 1);
  assert.equal(await w.repo.getAvatarJob(bob.id), undefined);
  assert.equal((await authorOf(w)).avatarVersion, 1);
});

test('a permanent unavailable answer keeps every snapshot and marks the author; a manual retry that succeeds clears the mark and resumes the schedule', async () => {
  const f = await setup({ items: [bobItem('reply-1'), bobItem('like-2'), carolItem()], random: () => 0.5, singleItemFetch: false });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const bob = await authorOf(w);
  const deliveryCount = deliveries(w);
  const beforeRendered = new Map<string, { html: string; etag: string | undefined }>();
  for (const id of ['reply-1', 'like-2']) {
    const beforeInteraction = await w.repo.findInteractionBySiloItem(w.account.id, id);
    assert.ok(beforeInteraction !== undefined);
    const beforePage = await pageOf(w, beforeInteraction.id);
    const rendered = await w.pipeline.renderSourcePage(beforePage.opaqueId);
    assert.ok(rendered !== undefined);
    beforeRendered.set(beforeInteraction.id, { html: rendered.html, etag: rendered.etag });
  }

  f.setLookup(() => ({ kind: 'unavailable' }));
  w.clock.advance(60_000);
  const unavailableAt = w.clock.now();
  const unavailable = await w.pipeline.authorRefresh.refreshAuthor(bob.id);

  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.outcome, 'unavailable');
  assert.equal(unavailable.updatedPages, 0);
  assert.equal(unavailable.profileChanged, false);
  assert.ok(unavailable.reason !== undefined && unavailable.reason.includes('unavailable'));
  assert.equal(unavailable.avatar.outcome, 'skipped');

  const marked = await authorOf(w);
  assert.equal(marked.displayName, 'Bob B.', 'stored profile text is kept');
  assert.equal(marked.handle, '@bob@fake.example');
  assert.deepEqual(marked.refresh, {
    lastAttemptAt: unavailableAt,
    consecutiveFailures: 0,
    unavailableAt,
  });
  assert.equal(authorRefreshStatus(marked), 'unavailable');
  assert.equal(marked.updatedAt.getTime(), bob.updatedAt.getTime());
  for (const id of ['reply-1', 'like-2']) {
    const interaction = await w.repo.findInteractionBySiloItem(w.account.id, id);
    assert.ok(interaction !== undefined);
    assert.equal(interaction.authorDisplayName, 'Bob B.');
    assert.equal(interaction.authorHandle, '@bob@fake.example');
    assert.equal(interaction.authorProfileUrl, 'https://fake.example/@bob');
    const page = await pageOf(w, interaction.id);
    const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
    assert.equal(rendered?.html, beforeRendered.get(interaction.id)?.html);
    assert.equal(rendered?.etag, beforeRendered.get(interaction.id)?.etag);
  }
  assert.equal(deliveries(w), deliveryCount, 'marking unavailable never touches targets');

  // Manual retry bypasses the unavailable mark. A temporary failure keeps the
  // mark and records its backoff; a success clears the mark, the failure
  // state, and sets a fresh jittered due time.
  w.clock.advance(60_000);
  f.setLookup(() => {
    throw new SiloError('temporary outage', 503);
  });
  const failedRetry = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(failedRetry.ok, false);
  assert.equal(failedRetry.outcome, 'failed');
  const stillMarked = await authorOf(w);
  assert.equal(stillMarked.refresh.unavailableAt?.getTime(), unavailableAt.getTime());
  assert.equal(stillMarked.refresh.consecutiveFailures, 1);
  assert.equal(stillMarked.refresh.lastError, 'temporary outage');
  assert.equal(
    stillMarked.refresh.nextDueAt?.getTime(),
    w.clock.now().getTime() + authorRefreshRetryDelayMs(1),
  );

  w.clock.advance(60_000);
  const successAt = w.clock.now();
  f.setLookup(() => ok(RENAMED_PROFILE));
  const recovered = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.outcome, 'updated');
  assert.equal(recovered.updatedPages, 2);
  const cleared = await authorOf(w);
  assert.deepEqual(cleared.refresh, {
    lastAttemptAt: successAt,
    lastSuccessAt: successAt,
    nextDueAt: new Date(successAt.getTime() + AUTHOR_REFRESH_INTERVAL_MS),
    consecutiveFailures: 0,
  });
  assert.equal(authorRefreshStatus(cleared), 'scheduled');
  assert.equal(cleared.displayName, 'Bobby');
  const afterInteraction = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
  assert.equal(afterInteraction?.authorDisplayName, 'Bobby');

  // An ordinary poll observation also clears a later unavailable mark and
  // resumes the schedule, with a fresh jittered due time.
  f.setLookup(() => ({ kind: 'unavailable' }));
  w.clock.advance(60_000);
  const unavailableAgain = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(unavailableAgain.outcome, 'unavailable');
  assert.equal(authorRefreshStatus(await authorOf(w)), 'unavailable');

  f.setItems([
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      nativeId: BOB_NATIVE,
      author: BOB_IDENTITY,
      links: [link('https://own.example/post/reply-1')],
      body: 'Reply reply-1',
      profile: ROBERT_PROFILE,
    }),
    bobItem('like-2', ROBERT_PROFILE),
    carolItem(),
  ]);
  w.clock.advance(60_000);
  const observedAt = w.clock.now();
  await w.pipeline.recordPoll(w.account.id);
  const observed = await authorOf(w);
  assert.equal(observed.refresh.unavailableAt, undefined, 'ordinary observation clears the mark');
  assert.equal(observed.refresh.consecutiveFailures, 0);
  assert.equal(observed.refresh.lastSuccessAt?.getTime(), successAt.getTime(), 'a poll is not a refresh success');
  assert.equal(
    observed.refresh.lastAttemptAt?.getTime(),
    unavailableAgain.author.refresh.lastAttemptAt?.getTime(),
    'a poll does not move the last refresh attempt',
  );
  assert.equal(
    observed.refresh.nextDueAt?.getTime(),
    new Date(observedAt.getTime() + AUTHOR_REFRESH_INTERVAL_MS).getTime(),
    'resumed schedule is now plus 24h at the fixed jitter sample',
  );
  assert.equal(observed.displayName, 'Robert', 'the poll observation still fans text out');
  const likeAfterPoll = await w.repo.findInteractionBySiloItem(w.account.id, 'like-2');
  assert.equal(likeAfterPoll?.authorDisplayName, 'Robert');

  // A second ordinary observation while already scheduled does not postpone
  // the due time.
  const scheduledDue = (await authorOf(w)).refresh.nextDueAt;
  w.clock.advance(60_000);
  await w.pipeline.recordPoll(w.account.id);
  assert.equal((await authorOf(w)).refresh.nextDueAt?.getTime(), scheduledDue?.getTime());
});

test('a definitive unavailable answer cancels a pending avatar job, preserves uploaded and text snapshots, and stops automatic and forced avatar retries', async () => {
  const uploader = new FakeUploader();
  const f = await setup({
    items: [bobItem('reply-1')],
    avatarStorage: uploader,
    random: () => 0.5,
  });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const bob = await authorOf(w);
  const firstBytes = jpegBytes(1);
  f.setLookup(() =>
    ok({ ...BOB_PROFILE, avatar: { kind: 'bytes', bytes: firstBytes, mediaType: 'image/jpeg' } }),
  );
  w.clock.advance(60_000);
  const firstRefresh = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(firstRefresh.ok, true);
  assert.equal(firstRefresh.avatar.outcome, 'enqueued');
  assert.equal((await w.pipeline.runAvatarJobs()).succeeded, 1);
  const uploaded = await authorOf(w);
  const uploadedUrl = uploaded.avatarUrl;
  assert.ok(uploadedUrl !== undefined);
  assert.equal(await w.repo.getAvatarJob(bob.id), undefined);

  const pendingBytes = jpegBytes(2);
  f.setLookup(() =>
    ok({ ...BOB_PROFILE, avatar: { kind: 'bytes', bytes: pendingBytes, mediaType: 'image/jpeg' } }),
  );
  w.clock.advance(60_000);
  const pendingRefresh = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(pendingRefresh.ok, true);
  assert.equal(pendingRefresh.avatar.outcome, 'enqueued');
  const pendingJob = await w.repo.getAvatarJob(bob.id);
  assert.ok(pendingJob !== undefined);
  assert.equal(pendingJob.mode, 'upload');
  assert.equal(pendingJob.attempts, 0);
  const beforeUnavailable = await authorOf(w);
  assert.equal(beforeUnavailable.avatarUrl, uploadedUrl);
  assert.equal(beforeUnavailable.avatarVersion, pendingJob.snapshotVersion);

  f.setLookup(() => ({ kind: 'unavailable' }));
  w.clock.advance(60_000);
  const unavailableAt = w.clock.now();
  const unavailable = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.outcome, 'unavailable');
  assert.equal(unavailable.updatedPages, 0);
  assert.equal(unavailable.profileChanged, false);
  assert.equal(unavailable.avatar.outcome, 'cancelled');
  assert.match(unavailable.avatar.reason ?? '', /no avatar/);

  const marked = await authorOf(w);
  assert.equal(marked.refresh.unavailableAt?.getTime(), unavailableAt.getTime());
  assert.equal(marked.refresh.consecutiveFailures, 0);
  assert.equal(await w.repo.getAvatarJob(bob.id), undefined, 'the pending avatar job is stopped');
  assert.equal(marked.avatarUrl, uploadedUrl, 'the uploaded avatar URL is preserved');
  assert.equal(
    marked.avatarVersion,
    beforeUnavailable.avatarVersion + 1,
    'cancelling pending avatar work advances the author avatar version',
  );
  assert.equal(marked.displayName, BOB_PROFILE.displayName, 'stored text is preserved');
  assert.equal(marked.handle, BOB_PROFILE.handle);
  assert.equal(marked.profileUrl, BOB_PROFILE.profileUrl);
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.authorAvatarUrl, uploadedUrl, 'the live avatar snapshot is preserved');
  assert.equal(interaction.authorDisplayName, BOB_PROFILE.displayName);
  assert.equal(interaction.authorHandle, BOB_PROFILE.handle);
  assert.equal(interaction.authorProfileUrl, BOB_PROFILE.profileUrl);
  assert.equal(interaction.avatarVersion, marked.avatarVersion);

  const uploadsBefore = uploader.uploads.length;
  const requestsBefore = deliveries(w);
  const ordinary = await w.pipeline.runAvatarJobs();
  assert.equal(ordinary.attempted, 0, 'an ordinary avatar pass attempts nothing');
  assert.equal(ordinary.succeeded, 0);
  const forced = await w.pipeline.runAvatarJobs({ force: true });
  assert.equal(forced.attempted, 0, 'a forced avatar pass still attempts nothing');
  assert.equal(forced.succeeded, 0);
  assert.equal(uploader.uploads.length, uploadsBefore, 'no new upload is made');
  assert.equal(deliveries(w), requestsBefore);
  assert.equal(await w.repo.getAvatarJob(bob.id), undefined, 'no replacement job appears');

  const lookupsBefore = f.lookups.length;
  w.clock.advance(AUTHOR_REFRESH_INTERVAL_MS);
  const tick = await w.pipeline.authorRefresh.tick(w.clock.now());
  assert.equal(tick.attempted.length, 0, 'automatic author refresh skips the unavailable author');
  assert.equal(f.lookups.length, lookupsBefore);

  // A later manual refresh remains available. A success clears the mark and
  // enqueues fresh avatar work for the new candidate.
  const recoveredBytes = jpegBytes(3);
  f.setLookup(() =>
    ok({
      ...BOB_PROFILE,
      avatar: { kind: 'bytes', bytes: recoveredBytes, mediaType: 'image/jpeg' },
    }),
  );
  w.clock.advance(60_000);
  const recovered = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.avatar.outcome, 'enqueued');
  const recoveredAuthor = await authorOf(w);
  assert.equal(recoveredAuthor.refresh.unavailableAt, undefined, 'a successful manual refresh clears the mark');
  assert.ok(recoveredAuthor.refresh.nextDueAt !== undefined);
  const freshJob = await w.repo.getAvatarJob(bob.id);
  assert.ok(freshJob !== undefined, 'fresh avatar work is enqueued after recovery');
  assert.equal(freshJob.mode, 'upload');
  assert.equal((await w.pipeline.runAvatarJobs()).succeeded, 1);
  const finalAuthor = await authorOf(w);
  assert.ok(finalAuthor.avatarUrl !== undefined);
  assert.notEqual(finalAuthor.avatarUrl, uploadedUrl, 'the recovered refresh publishes a new avatar');
});

test('an ordinary observation after unavailable clears the mark and enqueues fresh avatar work', async () => {
  const uploader = new FakeUploader();
  const f = await setup({
    items: [bobItem('reply-1')],
    avatarStorage: uploader,
    random: () => 0.5,
  });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const bob = await authorOf(w);
  f.setLookup(() => ({ kind: 'unavailable' }));
  w.clock.advance(60_000);
  const unavailable = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(unavailable.outcome, 'unavailable');
  assert.equal((await authorOf(w)).refresh.unavailableAt?.getTime(), w.clock.now().getTime());
  assert.equal(await w.repo.getAvatarJob(bob.id), undefined);

  const bytes = jpegBytes(5);
  f.setItems([
    bobItem('reply-1', {
      ...BOB_PROFILE,
      avatar: { kind: 'bytes', bytes, mediaType: 'image/jpeg' },
    }),
  ]);
  w.clock.advance(60_000);
  await w.pipeline.recordPoll(w.account.id);
  const observed = await authorOf(w);
  assert.equal(observed.refresh.unavailableAt, undefined, 'the successful observation clears the mark');
  assert.equal(observed.refresh.consecutiveFailures, 0);
  assert.ok(observed.refresh.nextDueAt !== undefined);
  const job = await w.repo.getAvatarJob(bob.id);
  assert.ok(job !== undefined, 'the recovered observation enqueues fresh avatar work');
  assert.equal(job.mode, 'upload');
  assert.equal((await w.pipeline.runAvatarJobs()).succeeded, 1);
  assert.ok((await authorOf(w)).avatarUrl !== undefined);
});

test('a temporary refresh failure keeps the pending avatar job and its retry while recording backoff', async () => {
  const uploader = new FakeUploader();
  const f = await setup({
    items: [bobItem('reply-1')],
    avatarStorage: uploader,
    random: () => 0.5,
  });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const bob = await authorOf(w);
  f.setLookup(() =>
    ok({
      ...BOB_PROFILE,
      avatar: { kind: 'bytes', bytes: jpegBytes(6), mediaType: 'image/jpeg' },
    }),
  );
  w.clock.advance(60_000);
  const enqueued = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(enqueued.avatar.outcome, 'enqueued');
  const pendingJob = await w.repo.getAvatarJob(bob.id);
  assert.ok(pendingJob !== undefined);

  f.setLookup(() => {
    throw new SiloError('temporary outage', 503);
  });
  w.clock.advance(60_000);
  const failedAt = w.clock.now();
  const failed = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(failed.ok, false);
  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.avatar.outcome, 'skipped');
  const authorAfterFailure = await authorOf(w);
  assert.equal(authorAfterFailure.refresh.unavailableAt, undefined);
  assert.equal(authorAfterFailure.refresh.consecutiveFailures, 1);
  assert.equal(
    authorAfterFailure.refresh.nextDueAt?.getTime(),
    failedAt.getTime() + authorRefreshRetryDelayMs(1),
  );
  assert.equal(
    authorAfterFailure.avatarVersion,
    pendingJob.snapshotVersion,
    'a temporary failure does not advance or cancel avatar work',
  );
  const kept = await w.repo.getAvatarJob(bob.id);
  assert.ok(kept !== undefined);
  assert.equal(kept.id, pendingJob.id);
  assert.equal(kept.mode, pendingJob.mode);
  assert.equal(kept.attempts, pendingJob.attempts);
  assert.equal(kept.snapshotVersion, pendingJob.snapshotVersion);
  assert.equal((await w.pipeline.runAvatarJobs()).succeeded, 1, 'the kept avatar job still retries');
  assert.ok((await authorOf(w)).avatarUrl !== undefined);
});

test('temporary failures double from one minute to a 24-hour cap without an attempt limit, and a success resets them', async () => {
  const f = await setup({ items: [bobItem('reply-1')], random: () => 0.5 });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const bob = await authorOf(w);
  const secret = 'a-credential';
  assert.equal(secret, 'a-credential');
  let failureCount = 0;
  f.setLookup(() => {
    failureCount += 1;
    // The transport echo includes the credential and a Bearer token: the
    // persisted reason and the summary must be scrubbed.
    throw new Error(`silo outage Bearer ${secret} after ${failureCount}`);
  });

  let previousDue = w.clock.now().getTime();
  const observedDelays: number[] = [];
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    w.clock.set(new Date(previousDue));
    const now = w.clock.now().getTime();
    const summary = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
    const expectedDelay = Math.min(AUTHOR_REFRESH_RETRY_MAX_MS, 60_000 * 2 ** Math.min(attempt - 1, 30));
    observedDelays.push(expectedDelay);
    assert.equal(summary.ok, false);
    assert.equal(summary.outcome, 'failed');
    assert.equal(summary.updatedPages, 0);
    assert.equal(summary.profileChanged, false);
    assert.equal(summary.reason?.includes(secret), false, 'the summary never carries the credential');
    assert.equal(summary.reason?.includes('Bearer [redacted]'), true);
    const author = await authorOf(w);
    assert.equal(author.refresh.consecutiveFailures, attempt, `attempt ${attempt}: no attempt cap`);
    assert.equal(author.refresh.lastAttemptAt?.getTime(), now);
    assert.equal(author.refresh.lastSuccessAt, undefined);
    assert.equal(author.refresh.unavailableAt, undefined);
    assert.equal(author.refresh.lastError?.includes(secret), false, 'the persisted error is scrubbed');
    assert.ok(author.refresh.lastError !== undefined && author.refresh.lastError.length <= 500);
    assert.equal(
      author.refresh.nextDueAt?.getTime(),
      now + expectedDelay,
      `attempt ${attempt}: the backoff is ${expectedDelay}ms`,
    );
    assert.equal(authorRefreshStatus(author), 'retrying');
    previousDue = author.refresh.nextDueAt?.getTime() ?? now;
    assert.equal(author.displayName, 'Bob B.', 'a failure keeps the stored profile text');
    assert.equal((await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1'))?.authorDisplayName, 'Bob B.');
  }
  assert.equal(authorRefreshRetryDelayMs(1), 60_000);
  assert.equal(authorRefreshRetryDelayMs(2), 120_000);
  assert.equal(authorRefreshRetryDelayMs(3), 240_000);
  assert.equal(authorRefreshRetryDelayMs(12), AUTHOR_REFRESH_RETRY_MAX_MS);
  assert.equal(authorRefreshRetryDelayMs(100), AUTHOR_REFRESH_RETRY_MAX_MS);
  assert.deepEqual(observedDelays.slice(0, 4), [60_000, 120_000, 240_000, 480_000]);
  assert.equal(observedDelays[11], AUTHOR_REFRESH_RETRY_MAX_MS);
  assert.equal(observedDelays[19], AUTHOR_REFRESH_RETRY_MAX_MS);

  // A success resets the failure count; the next failure starts at one minute again.
  w.clock.set(new Date(previousDue));
  const successAt = w.clock.now();
  f.setLookup(() => ok(RENAMED_PROFILE));
  const succeeded = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(succeeded.ok, true);
  assert.equal(succeeded.outcome, 'updated');
  assert.equal(succeeded.updatedPages, 1);
  const reset = await authorOf(w);
  assert.equal(reset.refresh.consecutiveFailures, 0);
  assert.equal(reset.refresh.lastError, undefined);
  assert.equal(reset.refresh.lastSuccessAt?.getTime(), successAt.getTime());
  assert.equal(reset.refresh.nextDueAt?.getTime(), successAt.getTime() + AUTHOR_REFRESH_INTERVAL_MS);
  assert.equal(reset.displayName, 'Bobby');

  w.clock.advance(60_000);
  const afterResetAt = w.clock.now();
  f.setLookup(() => {
    throw new SiloError('temporary outage', 503);
  });
  const failedAgain = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(failedAgain.outcome, 'failed');
  const afterReset = await authorOf(w);
  assert.equal(afterReset.refresh.consecutiveFailures, 1, 'backoff restarts from one minute after success');
  assert.equal(afterReset.refresh.nextDueAt?.getTime(), afterResetAt.getTime() + 60_000);
  assert.equal(afterReset.refresh.lastSuccessAt?.getTime(), successAt.getTime(), 'the last success is kept');
});

test('manual refresh rejects an author with no live source page and an extension without the lookup capability, with no network work and no state change', async () => {
  const f = await setup({ items: [bobItem('reply-1'), carolItem()], random: () => 0.5 });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const bob = await authorOf(w);

  // Tombstone Bob's only page.
  f.setItems([carolItem()]);
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
  assert.ok(interaction !== undefined);
  const page = await pageOf(w, interaction.id);
  const requested = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(requested?.statusCode, 200, 'the triggering request serves the stored snapshot');
  await settle();
  assert.equal((await w.repo.getSourcePage(page.id))?.state, 'tombstone');
  const deliveriesAfterTombstone = deliveries(w);
  const before = await authorOf(w);
  const beforeLookups = f.lookups.length;

  w.clock.advance(60_000);
  const rejected = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.outcome, 'rejected');
  assert.equal(rejected.updatedPages, 0);
  assert.equal(rejected.profileChanged, false);
  assert.match(rejected.reason ?? '', /live source page/);
  assert.equal(f.lookups.length, beforeLookups, 'no silo request is made for a dead author');
  assert.deepEqual(await authorOf(w), before, 'rejection writes no refresh bookkeeping');
  assert.equal(deliveries(w), deliveriesAfterTombstone);
  assert.equal((await w.repo.getInteraction(interaction.id))?.authorDisplayName, 'Bob B.');

  // An author with no interactions or pages at all is rejected the same way.
  const orphan = await w.repo.createAuthor({
    extensionId: 'fake',
    authorNativeId: 'orphan-native',
    authorIdentity: 'fake:orphan',
    displayName: 'Orphan',
  });
  const orphanRejected = await w.pipeline.authorRefresh.refreshAuthor(orphan.id);
  assert.equal(orphanRejected.outcome, 'rejected');
  assert.match(orphanRejected.reason ?? '', /live source page/);
  assert.equal(f.lookups.length, beforeLookups);
  assert.deepEqual(await authorOf(w, 'orphan-native'), orphan);

  // An extension that omits fetchAuthorProfile remains valid; its authors
  // are rejected as not refreshable without any state change.
  const noLookupItems = [bobItem('reply-1'), carolItem()];
  const noLookup = await walkthrough({
    items: noLookupItems,
    random: () => 0.5,
  });
  await noLookup.pipeline.recordPoll(noLookup.account.id);
  const noLookupBob = await authorOf(noLookup);
  assert.equal('fetchAuthorProfile' in noLookup.extension, false);
  const beforeNoLookup = await authorOf(noLookup);
  const unsupported = await noLookup.pipeline.authorRefresh.refreshAuthor(noLookupBob.id);
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.outcome, 'rejected');
  assert.match(unsupported.reason ?? '', /fetchAuthorProfile/);
  assert.deepEqual(await authorOf(noLookup), beforeNoLookup);
});

test('manual refresh chooses the earliest usable account of the extension, skips disabled and undecryptable ones, and pauses only when none is usable', async () => {
  const f = await setup({ items: [bobItem('reply-1')] });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const bob = await authorOf(w);

  const second = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: 'fake:second', displayName: 'Second' },
    credential: w.credentialCipher.encrypt('second-credential'),
  });
  // A third account whose ciphertext cannot be decrypted under this key.
  const brokenCipher = testCredentialCipher('ff'.repeat(32));
  const broken = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: 'fake:broken', displayName: 'Broken' },
    credential: brokenCipher.encrypt('broken-credential'),
  });

  // Earliest usable account is the first connected one.
  w.clock.advance(1_000);
  const first = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(first.ok, true);
  assert.equal(f.lookups.length, 1);
  assert.equal(f.lookups[0]?.identity.accountId, w.account.identity.accountId);
  assert.equal(f.lookups[0]?.credential, 'a-credential');

  // Disable the first account: the earliest remaining usable one is chosen.
  const firstAccount = (await w.repo.getSiloAccount(w.account.id))!;
  await w.repo.updateSiloAccount({ ...firstAccount, disabledAt: w.clock.now() });
  w.clock.advance(1_000);
  const viaSecond = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(viaSecond.ok, true);
  assert.equal(f.lookups.length, 2);
  assert.equal(f.lookups[1]?.identity.accountId, 'fake:second');
  assert.equal(f.lookups[1]?.credential, 'second-credential');

  // Disable the second too: the only remaining candidate has an undecryptable
  // credential, which is skipped and marked on that account; with no usable
  // account the refresh is rejected before any silo call or state write.
  const secondAccount = (await w.repo.getSiloAccount(second.id))!;
  await w.repo.updateSiloAccount({ ...secondAccount, disabledAt: w.clock.now() });
  const beforeRejected = await authorOf(w);
  w.clock.advance(1_000);
  const rejected = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.outcome, 'rejected');
  assert.match(rejected.reason ?? '', /usable silo account/);
  assert.equal(f.lookups.length, 2, 'an unusable account makes no silo request');
  assert.deepEqual(await authorOf(w), beforeRejected, 'rejection writes no refresh bookkeeping');
  const brokenAfter = await w.repo.getSiloAccount(broken.id);
  assert.ok(brokenAfter?.credentialError !== undefined, 'the undecryptable account is marked for reconnect');

  // Re-enable the first account: refresh works again and keeps the original order.
  const firstReloaded = (await w.repo.getSiloAccount(w.account.id))!;
  await w.repo.updateSiloAccount({ ...firstReloaded, disabledAt: undefined });
  w.clock.advance(1_000);
  const recovered = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(recovered.ok, true);
  assert.equal(f.lookups.length, 3);
  assert.equal(f.lookups[2]?.identity.accountId, w.account.identity.accountId);

  // A credential that is skipped as undecryptable is not chosen even when it
  // is the earliest account; the next usable one answers instead.
  const firstDisabled = (await w.repo.getSiloAccount(w.account.id))!;
  await w.repo.updateSiloAccount({ ...firstDisabled, disabledAt: w.clock.now() });
  const secondReloaded = (await w.repo.getSiloAccount(second.id))!;
  await w.repo.updateSiloAccount({ ...secondReloaded, disabledAt: undefined });
  // Make the second account's credential undecryptable in place; the third is
  // already broken and disabled accounts are ignored.
  const brokenSecond = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: 'fake:third', displayName: 'Third' },
    credential: w.credentialCipher.encrypt('third-credential'),
  });
  const secondCurrent = (await w.repo.getSiloAccount(second.id))!;
  await w.repo.updateSiloAccount({ ...secondCurrent, credential: brokenCipher.encrypt('x') });
  w.clock.advance(1_000);
  const viaThird = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(viaThird.ok, true);
  assert.equal(f.lookups.length, 4);
  assert.equal(f.lookups[3]?.identity.accountId, 'fake:third');
  assert.equal(f.lookups[3]?.credential, 'third-credential');
  assert.ok((await w.repo.getSiloAccount(second.id))?.credentialError !== undefined);
  assert.ok((await w.repo.getSiloAccount(brokenSecond.id)) !== undefined);
});

test('concurrent refreshes of one author share one in-flight lookup and result; a later request after completion starts a new refresh', async () => {
  const started = deferred<void>();
  const gate = deferred<void>();
  const f = await setup({ items: [bobItem('reply-1'), bobItem('like-2')], random: () => 0.5 });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const bob = await authorOf(w);

  let mode: 'gate' | 'direct' = 'gate';
  f.setLookup(async () => {
    if (mode === 'gate') {
      started.resolve();
      await gate.promise;
    }
    return ok(RENAMED_PROFILE);
  });

  const service = w.pipeline.authorRefresh;
  const scheduled = service.refreshAuthor(bob.id, 'scheduled');
  await started.promise;
  const manual = service.refreshAuthor(bob.id, 'manual');
  const manualAgain = service.refreshAuthor(bob.id, 'manual');
  assert.equal(manual, scheduled, 'a manual request meeting a refresh in flight joins it');
  assert.equal(manualAgain, scheduled);
  assert.equal(f.lookups.length, 1, 'only one silo lookup is in flight');

  gate.resolve();
  const [r1, r2, r3] = await Promise.all([scheduled, manual, manualAgain]);
  assert.deepEqual(r1, r2);
  assert.deepEqual(r1, r3);
  assert.equal(r1?.ok, true);
  assert.equal(r1?.outcome, 'updated');
  assert.equal(r1?.updatedPages, 2);
  assert.equal(r1?.trigger, 'scheduled', 'the joined result is the one in-flight refresh result');
  assert.equal(f.lookups.length, 1);

  // After completion a later request runs a fresh lookup and applies its result.
  mode = 'direct';
  w.clock.advance(60_000);
  f.setLookup(() => ok({ displayName: 'Robert', handle: '@robert@fake.example', profileUrl: 'https://fake.example/@robert' }));
  const later = await service.refreshAuthor(bob.id, 'manual');
  assert.notEqual(later, r1);
  assert.equal(later.ok, true);
  assert.equal(later.trigger, 'manual');
  assert.equal(later.outcome, 'updated');
  assert.equal(later.updatedPages, 2);
  assert.equal(f.lookups.length, 2, 'a request after completion triggers a new lookup');
  assert.equal((await authorOf(w)).displayName, 'Robert');

  // A second author has its own in-flight slot: with a second usable account of
  // the extension, one author's lookup does not serialize the other's refresh
  // while each extension account still carries at most one request.
  f.setItems([bobItem('reply-1'), carolItem()]);
  await w.pipeline.recordPoll(w.account.id);
  const carol = await authorOf(w, CAROL_NATIVE);
  const secondAccount = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: 'fake:second', displayName: 'Second' },
    credential: w.credentialCipher.encrypt('second-credential'),
  });
  assert.ok(secondAccount.id !== w.account.id);
  const bobGate = deferred<void>();
  const bobStarted = deferred<void>();
  let gateBob = true;
  f.setLookup(async (call) => {
    if (call.nativeId === BOB_NATIVE && gateBob) {
      bobStarted.resolve();
      await bobGate.promise;
    }
    return ok(call.nativeId === BOB_NATIVE ? RENAMED_PROFILE : CAROL_PROFILE);
  });
  const bobPending = service.refreshAuthor(bob.id);
  await bobStarted.promise;
  let bobSettled = false;
  void bobPending.then(() => {
    bobSettled = true;
  });
  const carolDone = await service.refreshAuthor(carol.id);
  assert.equal(carolDone.ok, true);
  assert.equal(bobSettled, false, 'another author refreshes while this one is in flight');
  assert.equal(
    f.lookups[3]?.identity.accountId,
    'fake:second',
    'the other author used the other usable account while the first stayed busy',
  );
  gateBob = false;
  bobGate.resolve();
  assert.equal((await bobPending).ok, true);
});

test('first observation schedules the first refresh 24 hours later with ±10% jitter; success sets the jittered next due and the state survives a SQLite reopen', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-author-refresh-core-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(directory);
  });
  const clock = new FakeClock('2026-03-01T00:00:00.000Z');
  const repo = new SqliteRepository({
    dataDirectory: join(directory, 'data'),
    clock,
    newId: countingIds('rec'),
  });
  opened.push(repo);
  const f = await setup({ items: [bobItem('reply-1')], repo, clock, random: () => 0 });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const firstObservedAt = clock.now();
  const bob = await authorOf(w);
  assert.deepEqual(bob.refresh, {
    nextDueAt: new Date(firstObservedAt.getTime() + 0.9 * AUTHOR_REFRESH_INTERVAL_MS),
    consecutiveFailures: 0,
  }, 'a new author is first due about 24 hours after first observation (lower jitter bound)');
  assert.equal(authorRefreshStatus(bob), 'scheduled');
  assert.equal(w.log.calls.filter((call) => call.method === 'fetchAuthorProfile').length, 0);

  clock.advance(60_000);
  const successAt = clock.now();
  const summary = await w.pipeline.authorRefresh.refreshAuthor(bob.id);
  assert.equal(summary.ok, true);
  const refreshed = await authorOf(w);
  assert.deepEqual(refreshed.refresh, {
    lastAttemptAt: successAt,
    lastSuccessAt: successAt,
    nextDueAt: new Date(successAt.getTime() + 0.9 * AUTHOR_REFRESH_INTERVAL_MS),
    consecutiveFailures: 0,
  }, 'a successful refresh sets next due to now plus 24h with the lower jitter bound');

  // Close and reopen the real database: due time and bookkeeping persist.
  await repo.close();
  const reopened = new SqliteRepository({
    dataDirectory: join(directory, 'data'),
    clock,
    newId: countingIds('rec2'),
  });
  opened.push(reopened);
  assert.deepEqual(await reopened.getAuthor(bob.id), refreshed);

  // The jitter bounds themselves.
  const now = new Date('2026-06-01T00:00:00.000Z');
  assert.equal(nextAuthorRefreshAt(now, () => 0).getTime(), now.getTime() + 0.9 * AUTHOR_REFRESH_INTERVAL_MS);
  assert.equal(nextAuthorRefreshAt(now, () => 1).getTime(), now.getTime() + 1.1 * AUTHOR_REFRESH_INTERVAL_MS);
  assert.equal(nextAuthorRefreshAt(now, () => 0.5).getTime(), now.getTime() + AUTHOR_REFRESH_INTERVAL_MS);

  // A different jitter sample (upper bound) drives the first observation due.
  const upperClock = new FakeClock('2026-03-01T00:00:00.000Z');
  const upper = await walkthrough({
    items: [bobItem('reply-1')],
    clock: upperClock,
    repo: new InMemoryRepository({ clock: upperClock, newId: countingIds('upper') }),
    random: () => 1,
  });
  await upper.pipeline.recordPoll(upper.account.id);
  const upperAuthor = await authorOf(upper);
  assert.deepEqual(upperAuthor.refresh, {
    nextDueAt: new Date(upperClock.now().getTime() + 1.1 * AUTHOR_REFRESH_INTERVAL_MS),
    consecutiveFailures: 0,
  });
});

test('refreshAuthor requires a recorded author resource id; native ids, identities and handles are not references', async () => {
  const f = await setup({ items: [bobItem('reply-1')] });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const bob = await authorOf(w);
  const service = w.pipeline.authorRefresh;

  await assert.rejects(
    () => service.refreshAuthor('no-such-author'),
    /no such author/,
  );
  for (const reference of [BOB_NATIVE, BOB_IDENTITY, '@bob@fake.example', '  ']) {
    await assert.rejects(() => service.refreshAuthor(reference), /no such author/, reference);
  }

  f.setLookup(() => ok(RENAMED_PROFILE));
  const summary = await service.refreshAuthor(bob.id);
  assert.equal(summary.ok, true);
  assert.equal(summary.trigger, 'manual');
  assert.equal(summary.outcome, 'updated');
  assert.equal((await authorOf(w)).displayName, 'Bobby');
});

test('a forced tick refreshes a not-due author through the normal path: profile text, snapshots, avatar work and bookkeeping are written, and a forced failure records normal backoff', async () => {
  const uploader = new FakeUploader();
  let wakes = 0;
  const f = await setup({
    items: [bobItem('reply-1'), bobItem('like-2')],
    avatarStorage: uploader,
    onAvatarWork: () => {
      wakes += 1;
    },
    random: () => 0.5,
  });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const bob = await authorOf(w);
  assert.ok(bob.refresh.nextDueAt !== undefined);
  assert.ok(bob.refresh.nextDueAt.getTime() > w.clock.now().getTime(), 'the author is not yet due');

  const bytes = jpegBytes(4);
  const renamedWithAvatar = {
    displayName: 'Bobby',
    handle: '@bobby@fake.example',
    profileUrl: 'https://fake.example/@bobby',
    avatar: { kind: 'bytes', bytes, mediaType: 'image/jpeg' },
  };
  f.setLookup(() => ok(renamedWithAvatar));
  w.clock.advance(60_000);
  const at = w.clock.now();
  const report = await w.pipeline.authorRefresh.tick(at, { force: true });
  assert.equal(report.deferred, 0);
  assert.equal(report.attempted.length, 1);
  assert.equal(report.attempted[0]?.trigger, 'scheduled', 'a forced loop pass keeps the scheduled trigger label');
  assert.equal(report.attempted[0]?.ok, true);
  assert.equal(report.attempted[0]?.outcome, 'updated');
  assert.equal(report.attempted[0]?.updatedPages, 2);
  assert.equal(report.attempted[0]?.avatar.outcome, 'enqueued');
  assert.equal(report.attempted[0]?.avatar.version, 1);
  assert.equal(wakes, 1, 'the avatar work is enqueued through the normal path');
  assert.equal(uploader.uploads.length, 0, 'the forced refresh still leaves uploading to background work');

  const refreshed = await authorOf(w);
  assert.equal(refreshed.displayName, 'Bobby');
  assert.equal(refreshed.refresh.lastSuccessAt?.getTime(), at.getTime());
  assert.equal(refreshed.refresh.nextDueAt?.getTime(), at.getTime() + AUTHOR_REFRESH_INTERVAL_MS);
  assert.equal(refreshed.refresh.consecutiveFailures, 0);
  assert.equal(refreshed.avatarVersion, 1);
  const job = await w.repo.getAvatarJob(bob.id);
  assert.ok(job !== undefined);
  assert.equal(job.snapshotVersion, 1);
  assert.equal(job.mediaType, 'image/jpeg');
  for (const id of ['reply-1', 'like-2']) {
    const interaction = await w.repo.findInteractionBySiloItem(w.account.id, id);
    assert.equal(interaction?.authorDisplayName, 'Bobby');
    assert.equal(interaction?.avatarVersion, 1);
  }

  // A failed forced refresh still writes the normal failure bookkeeping.
  f.setLookup(() => {
    throw new SiloError('temporary outage', 503);
  });
  w.clock.advance(60_000);
  const failAt = w.clock.now();
  const failed = await w.pipeline.authorRefresh.tick(failAt, { force: true });
  assert.equal(failed.attempted.length, 1);
  assert.equal(failed.attempted[0]?.ok, false);
  assert.equal(failed.attempted[0]?.outcome, 'failed');
  assert.equal(failed.attempted[0]?.trigger, 'scheduled');
  const afterFailure = await authorOf(w);
  assert.equal(afterFailure.refresh.consecutiveFailures, 1);
  assert.equal(
    afterFailure.refresh.nextDueAt?.getTime(),
    failAt.getTime() + authorRefreshRetryDelayMs(1),
  );
  assert.equal(afterFailure.refresh.lastError !== undefined, true);
  assert.equal(afterFailure.refresh.lastSuccessAt?.getTime(), at.getTime());
  assert.equal(afterFailure.displayName, 'Bobby', 'a failed refresh leaves the applied profile text intact');
});
