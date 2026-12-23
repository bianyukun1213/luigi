import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mf2 } from 'microformats-parser';

import { renderSourcePageHtml } from '../../src/http/source-page-renderer.ts';
import type { AvatarUploader, AvatarUploadInput } from '../../src/core/avatar-storage.ts';
import { AvatarUploadError } from '../../src/core/avatar-storage.ts';
import { AVATAR_MAX_BYTES, inspectAvatarImage } from '../../src/core/avatar.ts';
import type { AuthorAvatar, AuthorProfile } from '../../src/extension/interface.ts';
import {
  DEFAULT_OWN_DOMAINS,
  countingIds,
  item,
  link,
  walkthrough,
  type Walkthrough,
} from '../support/harness/harness.ts';
import { jpegBytes, pngBytes, pngOfLength } from '../support/fixtures/avatar-images.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import type { FakeExtension, FakeItem } from '../support/doubles/fake-extension.ts';
import {
  attributeOf,
  elementsWithClass,
  hasElementWithClass,
} from '../support/assertions/html-dom.ts';
import { ScriptedTransport, settle, stubFetch } from '../support/doubles/test-doubles.ts';
import { Pipeline } from '../../src/core/pipeline.ts';

class FakeUploader implements AvatarUploader {
  readonly uploads: AvatarUploadInput[] = [];
  #handler: (input: AvatarUploadInput, attempt: number) => Promise<{ url: string }>;

  constructor(handler?: (input: AvatarUploadInput, attempt: number) => Promise<{ url: string }>) {
    this.#handler = handler ?? (async (input) => ({ url: this.publicUrl(input.key) }));
  }

  setHandler(handler: (input: AvatarUploadInput, attempt: number) => Promise<{ url: string }>): void {
    this.#handler = handler;
  }

  publicUrl(key: string): string {
    return `https://avatars.example.com/avatars/${key}`;
  }

  async upload(input: AvatarUploadInput): Promise<{ url: string }> {
    this.uploads.push({ ...input, bytes: Uint8Array.from(input.bytes) });
    return this.#handler(input, this.uploads.length);
  }
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function until(predicate: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function profile(avatar?: AuthorAvatar): AuthorProfile {
  return {
    displayName: 'Bob B.',
    handle: '@bob@fake.example',
    profileUrl: 'https://fake.example/@bob',
    ...(avatar === undefined ? {} : { avatar }),
  };
}

function bytesAvatar(bytes: Uint8Array, declaredMediaType?: string): AuthorAvatar {
  return {
    kind: 'bytes',
    bytes,
    ...(declaredMediaType === undefined ? {} : { mediaType: declaredMediaType }),
  };
}

const NATIVE = 'fake-native-1';

function postItem(
  options: {
    id?: string;
    linkUrl?: string;
    avatar?: AuthorAvatar;
    nativeId?: string | null;
    author?: string;
  } = {},
): FakeItem {
  const nativeId = options.nativeId === undefined ? NATIVE : options.nativeId;
  return item({
    id: options.id ?? 'reply-1',
    classified: 'in-reply-to',
    body: 'A reply.',
    links: [link(options.linkUrl ?? 'https://own.example/post/1')],
    ...(nativeId === null ? {} : { nativeId }),
    ...(options.author === undefined ? {} : { author: options.author }),
    profile: profile(options.avatar),
  });
}

async function pageOf(w: Walkthrough, interactionId: string): Promise<{ opaqueId: string }> {
  const page = await w.repo.findSourcePageByInteraction(interactionId);
  assert.ok(page !== undefined);
  return page;
}

async function interactionOf(w: Walkthrough, itemId = 'reply-1') {
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, itemId);
  assert.ok(interaction !== undefined);
  return interaction;
}

async function authorOf(w: Walkthrough, nativeId = NATIVE) {
  const author = await w.repo.findAuthorByNativeId('fake', nativeId);
  assert.ok(author !== undefined);
  return author;
}

function deliveries(w: Walkthrough): number {
  return (w.transport as ScriptedTransport).requests.length;
}

test('without avatarStorage an observation carrying avatar bytes is ignored entirely', async () => {
  const bytes = jpegBytes(1);
  const w = await walkthrough({ items: [postItem({ avatar: bytesAvatar(bytes) })] });
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 1);
  assert.equal(deliveries(w), 1, 'the Webmention is delivered as usual');

  const interaction = await interactionOf(w);
  assert.equal(interaction.authorAvatarUrl, undefined);
  assert.equal(interaction.avatarVersion, 0);
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 0);

  const page = await pageOf(w, interaction.id);
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes('Bob B.'), 'the profile text is still rendered');
  assert.equal(rendered.html.includes('<img'), false, 'no avatar image element appears');
  assert.equal(hasElementWithClass(rendered.html, 'u-photo'), false);
});

test('valid avatar bytes enqueue one persisted job without delaying delivery, then upload and refresh the page without redelivery', async () => {
  const bytes = jpegBytes(4);
  const uploader = new FakeUploader();
  let wakes = 0;
  const w = await walkthrough({
    items: [postItem({ avatar: bytesAvatar(bytes, 'image/jpeg') })],
    avatarStorage: uploader,
    onAvatarWork: () => {
      wakes += 1;
    },
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 1);
  assert.equal(deliveries(w), 1, 'delivery happened immediately without waiting for the upload');
  assert.equal(uploader.uploads.length, 0, 'polling only enqueues work');
  assert.equal(wakes, 1, 'the avatar loop was woken for the new job');

  const inspection = inspectAvatarImage(bytes);
  assert.equal(inspection.ok, true);
  if (!inspection.ok) return;
  let interaction = await interactionOf(w);
  const contentHashBefore = interaction.contentHash;
  assert.equal(interaction.avatarVersion, 1);
  assert.equal(interaction.authorAvatarUrl, undefined);
  const job = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(job !== undefined);
  assert.equal(job.mode, 'upload');
  assert.equal(job.snapshotVersion, 1);
  assert.equal(job.attempts, 0);
  assert.equal(job.mediaType, 'image/jpeg');
  assert.equal(job.contentHash, inspection.avatar.contentHash);
  assert.deepEqual(Buffer.from(job.bytes ?? []), Buffer.from(bytes));
  assert.equal(job.nextAttemptAt.getTime(), w.clock.now().getTime());
  assert.ok(w.logger.messages().includes('avatar job enqueued'));
  const enqueuedLog = w.logger.entries.find((entry) => entry.message === 'avatar job enqueued');
  assert.ok(enqueuedLog !== undefined);
  assert.equal((enqueuedLog.data as Record<string, unknown>)['mode'], 'upload');
  assert.equal((enqueuedLog.data as Record<string, unknown>)['jobId'], job.id);

  const page = await pageOf(w, interaction.id);
  const before = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(before !== undefined);
  assert.equal(before.html.includes('<img'), false);
  assert.equal(hasElementWithClass(before.html, 'u-photo'), false);
  await settle();

  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 1);
  assert.equal(summary.succeeded, 1);
  assert.equal(summary.failed, 0);
  assert.equal(uploader.uploads.length, 1);
  const uploaded = uploader.uploads[0]!;
  assert.equal(uploaded.key, inspection.avatar.key);
  assert.equal(uploaded.contentHash, inspection.avatar.contentHash);
  assert.equal(uploaded.mediaType, 'image/jpeg');
  assert.deepEqual(Buffer.from(uploaded.bytes), Buffer.from(bytes));

  interaction = await interactionOf(w);
  const publicUrl = uploader.publicUrl(inspection.avatar.key);
  assert.equal(interaction.authorAvatarUrl, publicUrl);
  assert.equal(interaction.avatarVersion, 1);
  assert.equal(interaction.contentHash, contentHashBefore);
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined, 'the completed job is deleted');
  assert.equal(deliveries(w), 1, 'an avatar upload never resends the Webmention');
  assert.ok(w.logger.messages().includes('avatar upload attempted'));
  assert.ok(w.logger.messages().includes('avatar upload recovered'));

  const after = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(after !== undefined);
  assert.notEqual(after.etag, before.etag, 'the rendered page and its ETag changed');
  assert.ok(after.html.includes(publicUrl));
  const photos = elementsWithClass(after.html, 'u-photo');
  assert.deepEqual(
    photos.map((photo) => attributeOf(photo, 'src')),
    [publicUrl],
    'the uploaded avatar renders as the author u-photo',
  );
  const parsed = mf2(after.html, { baseUrl: after.sourceUrl });
  const author = parsed.items[0]?.properties['author']?.[0];
  const authorObject =
    typeof author === 'object' && author !== null
      ? (author as unknown as { properties?: Record<string, unknown[]> })
      : undefined;
  assert.deepEqual(authorObject?.properties?.['photo'], [publicUrl]);
  assert.deepEqual(authorObject?.properties?.['name'], ['Bob B.']);
  assert.deepEqual(authorObject?.properties?.['nickname'], ['@bob@fake.example']);
  assert.deepEqual(authorObject?.properties?.['url'], ['https://fake.example/@bob']);
  assert.equal(deliveries(w), 1, 'still no redelivery after the page refresh');

  // Polling the same unchanged observation after the upload must not upload again.
  await w.pipeline.recordPoll(w.account.id);
  assert.equal(uploader.uploads.length, 1, 'unchanged bytes are not re-uploaded');
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
  assert.equal((await interactionOf(w)).avatarVersion, 1, 'the snapshot version did not churn');
  assert.equal(deliveries(w), 1);
});

test('upload failures retry with 5s doubling backoff capped at 30 minutes and without an attempt cap', async () => {
  const bytes = jpegBytes(7);
  const uploader = new FakeUploader(async () => {
    throw new AvatarUploadError('avatar upload failed (status 500, InternalError): temporary blip', {
      status: 500,
      code: 'InternalError',
    });
  });
  const w = await walkthrough({
    items: [postItem({ avatar: bytesAvatar(bytes) })],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);

  const expectedDelays = [
    5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 640_000, 1_280_000,
    1_800_000, 1_800_000, 1_800_000, 1_800_000,
  ];
  for (let attempt = 1; attempt <= expectedDelays.length; attempt += 1) {
    const summary = await w.pipeline.runAvatarJobs();
    assert.equal(summary.attempted, 1, `attempt ${attempt} was made`);
    assert.equal(summary.failed, 1);
    assert.equal(uploader.uploads.length, attempt);
    const job = await w.repo.getAvatarJob((await authorOf(w)).id);
    assert.ok(job !== undefined, `attempt ${attempt} kept the job`);
    assert.equal(job.attempts, attempt);
    assert.match(job.lastError ?? '', /temporary blip/);
    assert.match(job.lastError ?? '', /500/);
    const expectedDelay = expectedDelays[attempt - 1]!;
    assert.equal(
      job.nextAttemptAt.getTime() - w.clock.now().getTime(),
      expectedDelay,
      `attempt ${attempt} scheduled ${expectedDelay}ms out`,
    );
    // Not due yet: another pass does nothing and cannot exceed one HTTP attempt per job attempt.
    const early = await w.pipeline.runAvatarJobs();
    assert.equal(early.attempted, 0);
    assert.equal(uploader.uploads.length, attempt);
    w.clock.advance(expectedDelay);
  }

  const failedLogs = w.logger.entries.filter((entry) => entry.message === 'avatar upload failed');
  assert.equal(failedLogs.length, expectedDelays.length);
  const firstFailure = failedLogs[0]?.data as Record<string, unknown>;
  assert.equal(firstFailure['status'], 500);
  assert.equal(firstFailure['code'], 'InternalError');
  assert.equal(firstFailure['attempt'], 1);
  assert.match(String(firstFailure['nextAttemptAt']), /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(String(firstFailure['error']).includes('temporary blip'));

  uploader.setHandler(async (input) => ({ url: uploader.publicUrl(input.key) }));
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.succeeded, 1);
  assert.equal(uploader.uploads.length, expectedDelays.length + 1);
  const recovered = await interactionOf(w);
  const inspection = inspectAvatarImage(bytes);
  assert.ok(inspection.ok);
  if (inspection.ok) assert.equal(recovered.authorAvatarUrl, uploader.publicUrl(inspection.avatar.key));
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
});

test('a forced upload pass attempts a job whose backoff is still pending and applies the normal upload outcome', async () => {
  const bytes = jpegBytes(8);
  let fail = true;
  const uploader: FakeUploader = new FakeUploader(async (input) => {
    if (fail) {
      throw new AvatarUploadError('avatar upload failed (status 503): try later', { status: 503 });
    }
    return { url: uploader.publicUrl(input.key) };
  });
  const w = await walkthrough({
    items: [postItem({ avatar: bytesAvatar(bytes) })],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);
  const author = await authorOf(w);

  const first = await w.pipeline.runAvatarJobs();
  assert.equal(first.attempted, 1);
  assert.equal(first.failed, 1);
  let job = await w.repo.getAvatarJob(author.id);
  assert.ok(job !== undefined);
  assert.equal(job.mode, 'upload');
  assert.equal(job.attempts, 1);
  assert.equal(job.nextAttemptAt.getTime(), w.clock.now().getTime() + 5_000);

  fail = false;
  assert.equal((await w.pipeline.runAvatarJobs()).attempted, 0, 'an ordinary pass leaves a future job alone');
  const forced = await w.pipeline.runAvatarJobs({ force: true });
  assert.equal(forced.attempted, 1);
  assert.equal(forced.succeeded, 1);
  assert.equal(forced.failed, 0);
  assert.equal(forced.discarded, 0);
  assert.equal(forced.skipped, 0);
  assert.equal(uploader.uploads.length, 2);
  const inspection = inspectAvatarImage(bytes);
  assert.ok(inspection.ok);
  if (!inspection.ok) return;
  assert.equal(uploader.uploads[1]?.key, inspection.avatar.key, 'the content-addressed key is unchanged');
  assert.equal(uploader.uploads[1]?.contentHash, inspection.avatar.contentHash);
  const publicUrl = uploader.publicUrl(inspection.avatar.key);
  const interaction = await interactionOf(w);
  assert.equal(interaction.authorAvatarUrl, publicUrl);
  assert.equal(interaction.avatarVersion, 1);
  const refreshed = await authorOf(w);
  assert.equal(refreshed.avatarUrl, publicUrl);
  assert.equal(refreshed.avatarVersion, 1);
  assert.equal(await w.repo.getAvatarJob(author.id), undefined);
});

test('a newer observation replaces the pending job and a stale in-flight completion cannot overwrite it', async () => {
  const bytesA = jpegBytes(1);
  const bytesB = jpegBytes(2);
  const held = deferred<{ url: string }>();
  const uploader: FakeUploader = new FakeUploader(async (input, attempt) => {
    if (attempt === 1) return held.promise;
    return { url: uploader.publicUrl(input.key) };
  });
  const w = await walkthrough({
    items: [postItem({ avatar: bytesAvatar(bytesA) })],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);
  const firstJob = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(firstJob !== undefined);
  assert.equal(firstJob.snapshotVersion, 1);
  assert.ok(w.logger.messages().includes('avatar job enqueued'));

  const inFlight = w.pipeline.runAvatarJobs();
  await until(() => uploader.uploads.length === 1, 'the first upload to start');

  w.extension.setItems([postItem({ avatar: bytesAvatar(bytesB) })]);
  await w.pipeline.recordPoll(w.account.id);
  const secondJob = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(secondJob !== undefined);
  assert.notEqual(secondJob.id, firstJob.id, 'the pending job was replaced');
  assert.equal(secondJob.snapshotVersion, 2);
  assert.deepEqual(Buffer.from(secondJob.bytes ?? []), Buffer.from(bytesB));
  assert.equal((await interactionOf(w)).avatarVersion, 2);

  const inspectionA = inspectAvatarImage(bytesA);
  assert.ok(inspectionA.ok);
  if (inspectionA.ok) held.resolve({ url: uploader.publicUrl(inspectionA.avatar.key) });
  const staleSummary = await inFlight;
  assert.equal(staleSummary.succeeded, 0, 'the older completion wrote nothing');
  assert.equal((await interactionOf(w)).authorAvatarUrl, undefined);
  assert.equal((await w.repo.getAvatarJob((await authorOf(w)).id))?.id, secondJob.id, 'the newer job is still pending');
  assert.ok(w.logger.messages().includes('avatar upload completion discarded as stale'));

  const nextSummary = await w.pipeline.runAvatarJobs();
  assert.equal(nextSummary.succeeded, 1);
  assert.equal(uploader.uploads.length, 2);
  const inspectionB = inspectAvatarImage(bytesB);
  assert.ok(inspectionB.ok);
  if (inspectionB.ok) {
    assert.equal((await interactionOf(w)).authorAvatarUrl, uploader.publicUrl(inspectionB.avatar.key));
  }
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
});

test('re-observing the same pending bytes keeps the job id, attempts, and backoff', async () => {
  const bytes = jpegBytes(3);
  const uploader = new FakeUploader(async () => {
    throw new AvatarUploadError('avatar upload failed (status 503): try later', { status: 503 });
  });
  const w = await walkthrough({
    items: [postItem({ avatar: bytesAvatar(bytes) })],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);
  const firstJob = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(firstJob !== undefined);
  await w.pipeline.runAvatarJobs();
  const failedJob = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(failedJob !== undefined);
  assert.equal(failedJob.attempts, 1);
  assert.equal(failedJob.id, firstJob.id);

  await w.pipeline.recordPoll(w.account.id);
  const afterPoll = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.equal(afterPoll?.id, firstJob.id);
  assert.equal(afterPoll?.attempts, 1, 'attempts were not reset');
  assert.equal(afterPoll?.nextAttemptAt.getTime(), failedJob.nextAttemptAt.getTime(), 'backoff was not reset');
  assert.equal(afterPoll?.lastError, failedJob.lastError);
  assert.equal(uploader.uploads.length, 1, 'no second upload started before the retry was due');

  w.clock.advance(5_000);
  uploader.setHandler(async (input) => ({ url: uploader.publicUrl(input.key) }));
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.succeeded, 1);
  assert.equal(uploader.uploads.length, 2);
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
});

test('invalid or oversized avatar bytes are permanently discarded with a warning and no retry', async () => {
  for (const [label, bytes, declared, reason] of [
    ['html', Buffer.from('<html><body>not an image</body></html>', 'utf8'), 'image/jpeg', 'unsupported-format'],
    ['oversized', pngOfLength(AVATAR_MAX_BYTES + 1), 'image/png', 'too-large'],
    ['empty', new Uint8Array(0), 'image/png', 'empty'],
  ] as const) {
    const uploader = new FakeUploader();
    const w = await walkthrough({
      items: [postItem({ avatar: bytesAvatar(bytes, declared) })],
      avatarStorage: uploader,
    });
    await w.pipeline.recordPoll(w.account.id);
    const interaction = await interactionOf(w);
    assert.equal(interaction.authorAvatarUrl, undefined, label);
    assert.equal(interaction.avatarVersion, 0, `${label}: no prior avatar intent so no version bump`);
    assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined, `${label}: no job exists`);
    assert.equal(uploader.uploads.length, 0, label);

    const warning = w.logger.entries.find(
      (entry) => entry.message === 'avatar permanently discarded' && entry.level === 'warn',
    );
    assert.ok(warning !== undefined, `${label}: a warning was logged`);
    assert.equal((warning.data as Record<string, unknown>)['reason'], reason, label);
    assert.equal(w.logger.messages().includes('avatar job enqueued'), false, label);

    const summary = await w.pipeline.runAvatarJobs();
    assert.equal(summary.attempted, 0, `${label}: nothing to retry`);

    const page = await pageOf(w, interaction.id);
    const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.ok(rendered.html.includes('Bob B.'), `${label}: the profile text is still rendered`);
    assert.equal(rendered.html.includes('<img'), false, label);
    await settle();

    // A repeated observation of the same invalid bytes still does not enqueue work.
    await w.pipeline.recordPoll(w.account.id);
    assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined, label);
    assert.equal(uploader.uploads.length, 0, label);
  }
});

test('exactly 1 MiB of valid image bytes is accepted and uploaded', async () => {
  const bytes = pngOfLength(AVATAR_MAX_BYTES);
  const uploader = new FakeUploader();
  const w = await walkthrough({
    items: [postItem({ avatar: bytesAvatar(bytes, 'image/png') })],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);
  const job = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(job !== undefined);
  assert.equal(job.bytes?.byteLength, AVATAR_MAX_BYTES);
  assert.equal(job.mediaType, 'image/png');
  await w.pipeline.runAvatarJobs();
  assert.equal(uploader.uploads.length, 1);
  assert.equal(uploader.uploads[0]?.bytes.byteLength, AVATAR_MAX_BYTES);
  const hash = createHash('sha256').update(bytes).digest('hex');
  assert.equal((await interactionOf(w)).authorAvatarUrl, `https://avatars.example.com/avatars/${hash}.png`);
});

test('a later invalid observation deletes pending work and its in-flight completion is ignored', async () => {
  const held = deferred<{ url: string }>();
  const uploader = new FakeUploader(async () => held.promise);
  const w = await walkthrough({
    items: [postItem({ avatar: bytesAvatar(jpegBytes(1)) })],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);
  const firstJob = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(firstJob !== undefined);
  const inFlight = w.pipeline.runAvatarJobs();
  await until(() => uploader.uploads.length === 1, 'the upload to start');

  w.extension.setItems([postItem({ avatar: bytesAvatar(Buffer.from('<svg></svg>', 'utf8'), 'image/svg+xml') })]);
  await w.pipeline.recordPoll(w.account.id);
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined, 'pending work was superseded by the invalid observation');
  assert.equal((await interactionOf(w)).avatarVersion, 2);
  assert.ok(
    w.logger.entries.some(
      (entry) =>
        entry.message === 'avatar permanently discarded' &&
        (entry.data as Record<string, unknown>)['reason'] === 'unsupported-format',
    ),
  );

  const inspection = inspectAvatarImage(jpegBytes(1));
  assert.ok(inspection.ok);
  if (inspection.ok) held.resolve({ url: uploader.publicUrl(inspection.avatar.key) });
  await inFlight;
  assert.equal((await interactionOf(w)).authorAvatarUrl, undefined, 'the stale upload wrote no URL');
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 0);
  assert.equal(uploader.uploads.length, 1);
});

test('an observation without an avatar stops pending work while keeping the last uploaded avatar', async () => {
  const uploader = new FakeUploader();
  const w = await walkthrough({
    items: [postItem({ avatar: bytesAvatar(jpegBytes(1)) })],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);
  await w.pipeline.runAvatarJobs();
  const interaction = await interactionOf(w);
  const inspection = inspectAvatarImage(jpegBytes(1));
  assert.ok(inspection.ok);
  if (!inspection.ok) return;
  const firstUrl = uploader.publicUrl(inspection.avatar.key);
  assert.equal(interaction.authorAvatarUrl, firstUrl);
  assert.equal(interaction.avatarVersion, 1);
  assert.equal(uploader.uploads.length, 1);

  w.extension.setItems([postItem({ avatar: bytesAvatar(jpegBytes(2)) })]);
  await w.pipeline.recordPoll(w.account.id);
  const pending = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(pending !== undefined);
  assert.equal((await interactionOf(w)).avatarVersion, 2);

  w.extension.setItems([postItem()]);
  await w.pipeline.recordPoll(w.account.id);
  const afterAbsent = await interactionOf(w);
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined, 'the pending job was removed');
  assert.equal(afterAbsent.avatarVersion, 3, 'the snapshot version moved so in-flight work is stale');
  assert.equal(afterAbsent.authorAvatarUrl, firstUrl, 'the last uploaded avatar URL is kept');
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 0);
  assert.equal(uploader.uploads.length, 1, 'the stopped work was never uploaded');

  const page = await pageOf(w, interaction.id);
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes(firstUrl));
  assert.ok(rendered.html.includes('Bob B.'));

  // A further observation without any candidate, and with no pending work to
  // cancel, keeps the last uploaded URL and advances no version.
  w.extension.setItems([postItem()]);
  await w.pipeline.recordPoll(w.account.id);
  assert.equal((await authorOf(w)).avatarUrl, firstUrl, 'the author keeps the last uploaded URL');
  assert.equal((await authorOf(w)).avatarVersion, 3, 'no pending work means no version churn');
  const afterSecondAbsent = await interactionOf(w);
  assert.equal(afterSecondAbsent.authorAvatarUrl, firstUrl);
  assert.equal(afterSecondAbsent.avatarVersion, 3);
});

test('a tombstone deletes pending work, keeps the last card and avatar, and rejects an in-flight completion', async () => {
  const held = deferred<{ url: string }>();
  const uploader: FakeUploader = new FakeUploader(async (input, attempt) => {
    if (attempt === 1) return { url: uploader.publicUrl(input.key) };
    return held.promise;
  });
  const w = await walkthrough({
    items: [postItem({ avatar: bytesAvatar(jpegBytes(1)) })],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);
  await w.pipeline.runAvatarJobs();
  const interaction = await interactionOf(w);
  const inspectionA = inspectAvatarImage(jpegBytes(1));
  assert.ok(inspectionA.ok);
  if (!inspectionA.ok) return;
  const firstUrl = uploader.publicUrl(inspectionA.avatar.key);
  assert.equal((await interactionOf(w)).authorAvatarUrl, firstUrl);

  w.extension.setItems([postItem({ avatar: bytesAvatar(jpegBytes(2)) })]);
  await w.pipeline.recordPoll(w.account.id);
  assert.equal((await interactionOf(w)).avatarVersion, 2);
  assert.ok((await w.repo.getAvatarJob((await authorOf(w)).id)) !== undefined);

  const inFlight = w.pipeline.runAvatarJobs();
  await until(() => uploader.uploads.length === 2, 'the second upload to start');

  w.extension.setItems([]);
  const page = await pageOf(w, interaction.id);
  const triggering = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(triggering !== undefined);
  assert.equal(triggering.state, 'live', 'the triggering request serves the stored snapshot');
  await settle();
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.equal(rendered.state, 'tombstone');
  assert.equal(rendered.statusCode, 410);
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined, 'the tombstone deleted the pending job');
  const afterTombstone = await interactionOf(w);
  assert.equal(afterTombstone.avatarVersion, 2, 'the tombstoned snapshot is left untouched');
  assert.equal(afterTombstone.authorAvatarUrl, firstUrl, 'the last avatar URL stays on the tombstone');
  assert.equal((await authorOf(w)).avatarVersion, 3, 'the author version advanced so in-flight work is stale');

  const inspectionB = inspectAvatarImage(jpegBytes(2));
  assert.ok(inspectionB.ok);
  if (inspectionB.ok) held.resolve({ url: uploader.publicUrl(inspectionB.avatar.key) });
  const summary = await inFlight;
  assert.equal(summary.succeeded, 0);
  assert.equal((await interactionOf(w)).authorAvatarUrl, firstUrl, 'the in-flight upload did not replace the card avatar');
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);

  const finalRender = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(finalRender !== undefined);
  assert.equal(finalRender.state, 'tombstone');
  assert.ok(finalRender.html.includes(firstUrl));
  assert.deepEqual(
    elementsWithClass(finalRender.html, 'u-photo').map((photo) => attributeOf(photo, 'src')),
    [firstUrl],
    'the tombstone keeps the last avatar as the author u-photo',
  );
  assert.ok(finalRender.html.includes('Bob B.'));
  assert.ok(finalRender.html.includes('(deleted)'));
  assert.equal(deliveries(w), 2, 'the tombstone redelivered once; never because of avatar work');
});

test('silo posts ignore avatar bytes even when avatar storage is configured', async () => {
  const uploader = new FakeUploader();
  const w = await walkthrough({
    items: [
      item({
        id: 'silo-post-1',
        classified: 'silo-post',
        author: '@alice@fake.example',
        profile: profile(bytesAvatar(jpegBytes(1))),
      }),
    ],
    avatarStorage: uploader,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.siloPosts, 1);
  const siloPost = await w.repo.findSiloPostBySiloItem(w.account.id, 'silo-post-1');
  assert.ok(siloPost !== undefined);
  assert.equal(siloPost.authorDisplayName, 'Bob B.', 'the silo post keeps its profile snapshot');
  assert.equal(await w.repo.findInteractionBySiloItem(w.account.id, 'silo-post-1'), undefined);
  assert.deepEqual(await w.repo.listAuthors(), [], 'a silo post creates no author record');
  assert.deepEqual(await w.repo.listDueAvatarJobs(w.clock.now()), []);
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 0);
  assert.equal(uploader.uploads.length, 0);
});

test('a download job is permanently discarded when its extension has no deferred avatar operation', async () => {
  const uploader = new FakeUploader();
  const w = await walkthrough({
    items: [postItem()],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);
  const interaction = await interactionOf(w);
  const due = w.clock.now();
  const job = await w.repo.replaceAvatarJob({
    authorId: (await authorOf(w)).id,
    mode: 'download',
    descriptor: 'https://fake.example/avatar/1',
    snapshotVersion: interaction.avatarVersion,
    nextAttemptAt: due,
  });
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 0);
  assert.equal(summary.discarded, 1);
  assert.equal(uploader.uploads.length, 0);
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
  const discarded = w.logger.entries.find(
    (entry) => entry.message === 'avatar permanently discarded' && entry.level === 'warn',
  );
  assert.ok(discarded !== undefined);
  const data = discarded.data as Record<string, unknown>;
  assert.equal(data['jobId'], job.id);
  assert.equal(data['mode'], 'download');
  assert.match(String(data['reason']), /no deferred avatar operation/);
});

test('jobs are skipped while the account is disabled and resume after a reconnect', async () => {
  const uploader = new FakeUploader();
  const w = await walkthrough({
    items: [postItem({ avatar: bytesAvatar(jpegBytes(5)) })],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);
  const before = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(before !== undefined);

  await w.repo.updateSiloAccount({
    ...w.account,
    disabledAt: w.clock.now(),
    disabledReason: 'test disable',
  });
  const skipped = await w.pipeline.runAvatarJobs();
  assert.equal(skipped.attempted, 0);
  assert.equal(skipped.skipped, 1);
  assert.equal(uploader.uploads.length, 0);
  assert.deepEqual(await w.repo.getAvatarJob((await authorOf(w)).id), before, 'no state changed while disabled');

  const disabled = await w.repo.getSiloAccount(w.account.id);
  assert.ok(disabled !== undefined);
  await w.repo.updateSiloAccount({ ...disabled, disabledAt: undefined, disabledReason: undefined });
  const resumed = await w.pipeline.runAvatarJobs();
  assert.equal(resumed.succeeded, 1);
  assert.equal(uploader.uploads.length, 1);
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
  const inspection = inspectAvatarImage(jpegBytes(5));
  assert.ok(inspection.ok);
  if (inspection.ok) {
    assert.equal((await interactionOf(w)).authorAvatarUrl, uploader.publicUrl(inspection.avatar.key));
  }
});

test('two interactions keep independent pending jobs and uploaded avatars', async () => {
  const uploader = new FakeUploader();
  const w = await walkthrough({
    items: [
      postItem({
        id: 'reply-a',
        linkUrl: 'https://own.example/post/a',
        avatar: bytesAvatar(jpegBytes(1)),
        nativeId: 'fake-native-a',
        author: 'fake:author-a',
      }),
      postItem({
        id: 'reply-b',
        linkUrl: 'https://own.example/post/b',
        avatar: bytesAvatar(pngBytes(2)),
        nativeId: 'fake-native-b',
        author: 'fake:author-b',
      }),
    ],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);
  assert.equal((await w.repo.getAvatarJob((await authorOf(w, 'fake-native-a')).id))?.mediaType, 'image/jpeg');
  assert.equal((await w.repo.getAvatarJob((await authorOf(w, 'fake-native-b')).id))?.mediaType, 'image/png');
  assert.notEqual((await authorOf(w, 'fake-native-a')).id, (await authorOf(w, 'fake-native-b')).id);
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.succeeded, 2);
  assert.equal(uploader.uploads.length, 2);
  const inspectionA = inspectAvatarImage(jpegBytes(1));
  const inspectionB = inspectAvatarImage(pngBytes(2));
  assert.ok(inspectionA.ok && inspectionB.ok);
  if (!inspectionA.ok || !inspectionB.ok) return;
  assert.equal((await interactionOf(w, 'reply-a')).authorAvatarUrl, uploader.publicUrl(inspectionA.avatar.key));
  assert.equal((await interactionOf(w, 'reply-b')).authorAvatarUrl, uploader.publicUrl(inspectionB.avatar.key));
  assert.notEqual(
    (await interactionOf(w, 'reply-a')).authorAvatarUrl,
    (await interactionOf(w, 'reply-b')).authorAvatarUrl,
  );
});

test('two authors with identical avatar bytes upload once and both receive the content-addressed URL', async () => {
  const uploader = new FakeUploader();
  const shared = jpegBytes(11);
  const w = await walkthrough({
    items: [
      postItem({
        id: 'reply-a',
        linkUrl: 'https://own.example/post/a',
        avatar: bytesAvatar(shared, 'image/jpeg'),
        nativeId: 'fake-native-a',
        author: 'fake:author-a',
      }),
      postItem({
        id: 'reply-b',
        linkUrl: 'https://own.example/post/b',
        avatar: bytesAvatar(shared, 'image/jpeg'),
        nativeId: 'fake-native-b',
        author: 'fake:author-b',
      }),
    ],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);
  const authorA = await authorOf(w, 'fake-native-a');
  const authorB = await authorOf(w, 'fake-native-b');
  assert.equal((await w.repo.listAllAvatarJobs()).length, 2);
  const requestsBefore = deliveries(w);

  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.succeeded, 2, 'both authors complete their avatar version');
  assert.equal(summary.failed, 0);
  assert.equal(uploader.uploads.length, 1, 'identical bytes cause one upload attempt');
  const inspection = inspectAvatarImage(shared);
  assert.equal(inspection.ok, true);
  if (!inspection.ok) return;
  const url = uploader.publicUrl(inspection.avatar.key);
  assert.deepEqual(uploader.uploads[0]?.bytes, shared);
  assert.equal((await w.repo.getAuthor(authorA.id))?.avatarUrl, url);
  assert.equal((await w.repo.getAuthor(authorB.id))?.avatarUrl, url);
  assert.equal((await w.repo.getAuthor(authorA.id))?.avatarVersion, 1);
  assert.equal((await w.repo.getAuthor(authorB.id))?.avatarVersion, 1);
  assert.equal((await interactionOf(w, 'reply-a')).authorAvatarUrl, url);
  assert.equal((await interactionOf(w, 'reply-b')).authorAvatarUrl, url);
  assert.equal(deliveries(w), requestsBefore, 'sharing an avatar never redelivers a Webmention');
  assert.deepEqual(await w.repo.listAllAvatarJobs(), []);
});

test('an upload writes the URL its upload resolves with, and publicUrl predicts already-published bytes', async () => {
  const uploads: AvatarUploadInput[] = [];
  const uploader: AvatarUploader = {
    async upload(input) {
      uploads.push(input);
      return { url: `https://uploaded.example/${input.key}` };
    },
    publicUrl(key) {
      return `https://uploaded.example/${key}`;
    },
  };
  const bytes = jpegBytes(9);
  const inspection = inspectAvatarImage(bytes);
  assert.equal(inspection.ok, true);
  if (!inspection.ok) return;
  const w = await walkthrough({
    items: [postItem({ avatar: bytesAvatar(bytes) })],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);
  assert.ok((await w.repo.getAvatarJob((await authorOf(w)).id)) !== undefined);
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.succeeded, 1);
  assert.equal(uploads.length, 1);
  assert.equal(
    (await interactionOf(w)).authorAvatarUrl,
    `https://uploaded.example/${inspection.avatar.key}`,
    'the URL returned by upload is what gets stored for the page',
  );

  await w.pipeline.recordPoll(w.account.id);
  assert.equal(
    uploads.length,
    1,
    'publicUrl recognises the already-published bytes without another upload',
  );
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
  const summaryAgain = await w.pipeline.runAvatarJobs();
  assert.equal(summaryAgain.attempted, 0);
});

test('every extension context carries avatarsEnabled true only when avatarStorage is configured', async () => {
  const seen: Array<{ readonly method: string; readonly enabled: boolean | undefined }> = [];
  const build = (): FakeExtension => {
    const base = fakeExtension({
      items: [
        item({
          id: 'ctx-1',
          classified: 'in-reply-to',
          nativeId: 'ctx-native',
          body: 'A reply.',
          links: [link('https://own.example/post/1')],
          profile: {
            displayName: 'Bob',
            avatar: { kind: 'descriptor', descriptor: 'ctx-descriptor' },
          },
        }),
      ],
      fetchAvatar: async () => ({ kind: 'bytes', bytes: jpegBytes(2), mediaType: 'image/jpeg' }),
    });
    return {
      ...base,
      async deriveIdentity(ctx, credential) {
        seen.push({ method: 'deriveIdentity', enabled: ctx.avatarsEnabled });
        return base.deriveIdentity(ctx, credential);
      },
      async fetchItems(ctx, identity, credential) {
        seen.push({ method: 'fetchItems', enabled: ctx.avatarsEnabled });
        return base.fetchItems(ctx, identity, credential);
      },
      async fetchItem(ctx, identity, id, credential) {
        seen.push({ method: 'fetchItem', enabled: ctx.avatarsEnabled });
        return base.fetchItem(ctx, identity, id, credential);
      },
      async fetchAvatar(ctx, identity, authorIdentity, descriptor, credential) {
        seen.push({ method: 'fetchAvatar', enabled: ctx.avatarsEnabled });
        return base.fetchAvatar!(ctx, identity, authorIdentity, descriptor, credential);
      },
    };
  };

  const withStorage = await walkthrough({ extension: build(), avatarStorage: new FakeUploader() });
  await withStorage.pipeline.recordPoll(withStorage.account.id);
  const interaction = await interactionOf(withStorage, 'ctx-1');
  const page = await pageOf(withStorage, interaction.id);
  assert.ok((await withStorage.pipeline.renderSourcePage(page.opaqueId)) !== undefined);
  await settle();
  assert.equal((await withStorage.pipeline.runAvatarJobs()).attempted, 2);
  for (const method of ['deriveIdentity', 'fetchItems', 'fetchItem', 'fetchAvatar']) {
    assert.ok(
      seen.some((entry) => entry.method === method && entry.enabled === true),
      `${method} receives avatarsEnabled true with storage`,
    );
  }

  seen.length = 0;
  const withoutStorage = await walkthrough({ extension: build() });
  await withoutStorage.pipeline.recordPoll(withoutStorage.account.id);
  const plain = await interactionOf(withoutStorage, 'ctx-1');
  const plainPage = await pageOf(withoutStorage, plain.id);
  assert.ok((await withoutStorage.pipeline.renderSourcePage(plainPage.opaqueId)) !== undefined);
  await settle();
  for (const method of ['deriveIdentity', 'fetchItems', 'fetchItem']) {
    assert.ok(
      seen.some((entry) => entry.method === method && entry.enabled === false),
      `${method} receives avatarsEnabled false without storage`,
    );
  }
  assert.equal(
    seen.some((entry) => entry.method === 'fetchAvatar'),
    false,
    'no deferred avatar fetch runs without storage',
  );
});

test('one author with several live pages has one job, one download, one upload, and every live snapshot receives the URL and version', async () => {
  const bytes = pngBytes(201);
  const otherBytes = pngBytes(202);
  const calls: Record<string, number> = { multi: 0, other: 0 };
  const extension = fakeExtension({
    id: 'fake',
    items: [
      postItem({
        id: 'reply-a',
        linkUrl: 'https://own.example/post/a',
        nativeId: 'multi-native',
        avatar: { kind: 'descriptor', descriptor: 'multi-descriptor' },
      }),
      postItem({
        id: 'reply-b',
        linkUrl: 'https://own.example/post/b',
        nativeId: 'multi-native',
        avatar: { kind: 'descriptor', descriptor: 'multi-descriptor' },
      }),
      postItem({
        id: 'reply-other',
        linkUrl: 'https://own.example/post/c',
        nativeId: 'other-native',
        author: 'fake:other',
        avatar: { kind: 'descriptor', descriptor: 'other-descriptor' },
      }),
    ],
    fetchAvatar: async (_ctx, _identity, _authorIdentity, descriptor) => {
      calls[descriptor === 'multi-descriptor' ? 'multi' : 'other'] =
        (calls[descriptor === 'multi-descriptor' ? 'multi' : 'other'] ?? 0) + 1;
      return {
        kind: 'bytes',
        bytes: descriptor === 'multi-descriptor' ? bytes : otherBytes,
        mediaType: 'image/png',
      };
    },
  });
  const uploader = new FakeUploader();
  const w = await walkthrough({ extension, avatarStorage: uploader });
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 3);
  assert.equal(deliveries(w), 3, 'delivery does not wait for any avatar');

  const author = await authorOf(w, 'multi-native');
  const otherAuthor = await authorOf(w, 'other-native');
  let a = await interactionOf(w, 'reply-a');
  let b = await interactionOf(w, 'reply-b');
  const other = await interactionOf(w, 'reply-other');
  assert.equal(a.authorId, author.id);
  assert.equal(b.authorId, author.id);
  assert.equal(other.authorId, otherAuthor.id);
  assert.equal((await w.repo.listDueAvatarJobs(w.clock.now())).length, 2, 'one job per author, never one per interaction');
  assert.ok((await w.repo.getAvatarJob(author.id)) !== undefined);
  assert.equal(a.avatarVersion, 1, 'the live snapshots carry the pending author version');
  assert.equal(b.avatarVersion, 1);
  const contentHashBefore = a.contentHash;
  assert.equal(a.authorAvatarUrl, undefined);
  assert.equal(b.authorAvatarUrl, undefined);

  const pageA = await pageOf(w, a.id);
  const pageB = await pageOf(w, b.id);
  const beforeA = await w.pipeline.renderSourcePage(pageA.opaqueId);
  const beforeB = await w.pipeline.renderSourcePage(pageB.opaqueId);
  assert.ok(beforeA !== undefined && beforeB !== undefined);
  assert.equal(beforeA.html.includes('<img'), false);
  assert.equal(beforeB.html.includes('<img'), false);
  await settle();

  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 4, 'two authors, each one download and one upload');
  assert.equal(summary.succeeded, 2);
  assert.equal(calls['multi'], 1, 'the shared author downloaded once');
  assert.equal(calls['other'], 1);
  assert.equal(uploader.uploads.length, 2, 'the shared author uploaded once');

  const inspection = inspectAvatarImage(bytes);
  assert.ok(inspection.ok);
  if (!inspection.ok) return;
  const publicUrl = uploader.publicUrl(inspection.avatar.key);
  a = await interactionOf(w, 'reply-a');
  b = await interactionOf(w, 'reply-b');
  assert.equal(a.authorAvatarUrl, publicUrl);
  assert.equal(b.authorAvatarUrl, publicUrl, 'the URL is copied into every live snapshot');
  assert.equal(a.avatarVersion, 1);
  assert.equal(b.avatarVersion, 1);
  assert.equal(a.contentHash, contentHashBefore, 'avatar work leaves the re-send hash untouched');
  assert.equal(await w.repo.getAvatarJob(author.id), undefined);
  const storedAuthor = await authorOf(w, 'multi-native');
  assert.equal(storedAuthor.avatarUrl, publicUrl);
  assert.equal(storedAuthor.avatarVersion, 1);
  const otherInspection = inspectAvatarImage(otherBytes);
  assert.ok(otherInspection.ok);
  if (otherInspection.ok) {
    assert.equal(
      (await interactionOf(w, 'reply-other')).authorAvatarUrl,
      uploader.publicUrl(otherInspection.avatar.key),
      'another author keeps its own uploaded avatar',
    );
    assert.notEqual(uploader.publicUrl(otherInspection.avatar.key), publicUrl);
  }
  assert.equal(deliveries(w), 3, 'avatar work never redelivers a Webmention');

  const afterA = await w.pipeline.renderSourcePage(pageA.opaqueId);
  const afterB = await w.pipeline.renderSourcePage(pageB.opaqueId);
  assert.ok(afterA !== undefined && afterB !== undefined);
  assert.notEqual(afterA.etag, beforeA.etag, 'the first page bytes and ETag changed');
  assert.notEqual(afterB.etag, beforeB.etag, 'the other live page bytes and ETag changed too');
  for (const html of [afterA.html, afterB.html]) {
    const pages = elementsWithClass(html, 'u-photo');
    assert.equal(pages.length, 1);
    assert.equal(attributeOf(pages[0]!, 'src'), publicUrl);
  }
});

test('a tombstoned page of an author keeps its snapshot while live pages receive the avatar, and an author with no live page runs no avatar work', async () => {
  const uploader = new FakeUploader();
  const bytes1 = jpegBytes(101);
  const bytes2 = jpegBytes(102);
  const bytes3 = jpegBytes(103);
  const bytes4 = jpegBytes(104);
  const w = await walkthrough({
    items: [
      postItem({ id: 'reply-a', linkUrl: 'https://own.example/post/a', avatar: bytesAvatar(bytes1) }),
      postItem({ id: 'reply-b', linkUrl: 'https://own.example/post/b', avatar: bytesAvatar(bytes1) }),
    ],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);
  const author = await authorOf(w);
  assert.equal((await w.repo.listDueAvatarJobs(w.clock.now())).length, 1, 'two pages of one author share one job');
  assert.equal((await w.pipeline.runAvatarJobs()).succeeded, 1);
  assert.equal(uploader.uploads.length, 1);
  const inspection1 = inspectAvatarImage(bytes1);
  assert.ok(inspection1.ok);
  if (!inspection1.ok) return;
  const url1 = uploader.publicUrl(inspection1.avatar.key);
  let a = await interactionOf(w, 'reply-a');
  let b = await interactionOf(w, 'reply-b');
  assert.equal(a.authorAvatarUrl, url1);
  assert.equal(b.authorAvatarUrl, url1);
  assert.equal(a.avatarVersion, 1);
  assert.equal(b.avatarVersion, 1);

  // A new observation replaces the one pending job and advances the version on
  // every live snapshot while keeping the last uploaded URL until completion.
  w.extension.setItems([
    postItem({ id: 'reply-a', linkUrl: 'https://own.example/post/a', avatar: bytesAvatar(bytes2) }),
    postItem({ id: 'reply-b', linkUrl: 'https://own.example/post/b', avatar: bytesAvatar(bytes2) }),
  ]);
  await w.pipeline.recordPoll(w.account.id);
  assert.equal((await w.repo.listDueAvatarJobs(w.clock.now())).length, 1);
  a = await interactionOf(w, 'reply-a');
  b = await interactionOf(w, 'reply-b');
  assert.equal(a.avatarVersion, 2);
  assert.equal(b.avatarVersion, 2);
  assert.equal(a.authorAvatarUrl, url1);
  assert.equal(b.authorAvatarUrl, url1);

  // Tombstone only page A: the author still has live page B, so pending work stays.
  w.extension.setItems([
    postItem({ id: 'reply-b', linkUrl: 'https://own.example/post/b', avatar: bytesAvatar(bytes2) }),
  ]);
  const pageA = await w.repo.findSourcePageByInteraction(a.id);
  assert.ok(pageA !== undefined);
  const triggeringA = await w.pipeline.renderSourcePage(pageA.opaqueId);
  assert.equal(triggeringA?.statusCode, 200, 'the triggering request serves the stored snapshot');
  await settle();
  const renderedA = await w.pipeline.renderSourcePage(pageA.opaqueId);
  assert.equal(renderedA?.statusCode, 410);
  assert.ok(
    (await w.repo.getAvatarJob(author.id)) !== undefined,
    'tombstoning one page does not cancel the author work while another live page exists',
  );
  const second = await w.pipeline.runAvatarJobs();
  assert.equal(second.succeeded, 1);
  assert.equal(uploader.uploads.length, 2, 'the replacement avatar uploaded once');
  const inspection2 = inspectAvatarImage(bytes2);
  assert.ok(inspection2.ok);
  if (!inspection2.ok) return;
  const url2 = uploader.publicUrl(inspection2.avatar.key);
  a = await interactionOf(w, 'reply-a');
  b = await interactionOf(w, 'reply-b');
  assert.equal(b.authorAvatarUrl, url2);
  assert.equal(b.avatarVersion, 2);
  assert.equal(a.authorAvatarUrl, url1, 'the tombstoned snapshot keeps its own avatar URL');
  assert.equal(a.avatarVersion, 2, 'the tombstoned snapshot is not rewritten by fan-out');
  assert.equal((await authorOf(w)).avatarUrl, url2);

  // Tombstone the last live page: pending work is discarded and the author
  // version advances so nothing in flight may publish later.
  w.extension.setItems([
    postItem({ id: 'reply-b', linkUrl: 'https://own.example/post/b', avatar: bytesAvatar(bytes3) }),
  ]);
  await w.pipeline.recordPoll(w.account.id);
  assert.ok((await w.repo.getAvatarJob(author.id)) !== undefined);
  w.extension.setItems([]);
  const pageB = await w.repo.findSourcePageByInteraction(b.id);
  assert.ok(pageB !== undefined);
  const triggeringB = await w.pipeline.renderSourcePage(pageB.opaqueId);
  assert.equal(triggeringB?.statusCode, 200, 'the triggering request serves the stored snapshot');
  await settle();
  const renderedB = await w.pipeline.renderSourcePage(pageB.opaqueId);
  assert.equal(renderedB?.statusCode, 410);
  assert.equal(await w.repo.getAvatarJob(author.id), undefined, 'the last tombstone removes pending work');
  const afterTombstones = await authorOf(w);
  assert.equal(afterTombstones.avatarUrl, url2, 'the last uploaded URL is kept');
  assert.equal(afterTombstones.avatarVersion, 4);
  const uploadsAfterTombstone = uploader.uploads.length;

  // An author with only tombstoned pages creates no job, advances no version
  // and runs no upload or download for a fresh avatar candidate.
  w.extension.setItems([
    postItem({ id: 'reply-b', linkUrl: 'https://own.example/post/b', avatar: bytesAvatar(bytes4) }),
  ]);
  await w.pipeline.recordPoll(w.account.id);
  assert.equal(await w.repo.getAvatarJob(author.id), undefined);
  assert.equal((await authorOf(w)).avatarVersion, 4);
  assert.equal((await authorOf(w)).avatarUrl, url2);
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 0);
  assert.equal(uploader.uploads.length, uploadsAfterTombstone);
  const aFinal = await interactionOf(w, 'reply-a');
  const bFinal = await interactionOf(w, 'reply-b');
  assert.equal(aFinal.authorAvatarUrl, url1);
  assert.equal(bFinal.authorAvatarUrl, url2);
  assert.equal(aFinal.avatarVersion, 2);
  assert.equal(bFinal.avatarVersion, 3, 'the last live snapshot keeps the version it had when tombstoned');
  const finalB = await w.pipeline.renderSourcePage(pageB.opaqueId);
  assert.equal(finalB?.state, 'tombstone');
  assert.ok(finalB?.html.includes(url2));
});

test('with avatar storage unconfigured an observation makes no avatar request and keeps the last uploaded URL', async () => {
  const bytes = pngBytes(203);
  let downloads = 0;
  const extension = fakeExtension({
    id: 'fake',
    items: [postItem({ avatar: { kind: 'descriptor', descriptor: 'descriptor-one' } })],
    fetchAvatar: async () => {
      downloads += 1;
      return { kind: 'bytes', bytes, mediaType: 'image/png' };
    },
  });
  const uploader = new FakeUploader();
  const w = await walkthrough({ extension, avatarStorage: uploader });
  await w.pipeline.recordPoll(w.account.id);
  await w.pipeline.runAvatarJobs();
  assert.equal(downloads, 1);
  assert.equal(uploader.uploads.length, 1);
  const author = await authorOf(w);
  const inspection = inspectAvatarImage(bytes);
  assert.ok(inspection.ok);
  if (!inspection.ok) return;
  const url = uploader.publicUrl(inspection.avatar.key);
  assert.equal(author.avatarUrl, url);
  assert.equal(author.avatarVersion, 1);

  // The same repository served by a pipeline with avatar storage unconfigured.
  const plain = new Pipeline({
    repo: w.repo,
    registry: w.registry,
    transport: w.transport,
    credentialCipher: w.credentialCipher,
    sourcePageRenderer: renderSourcePageHtml,
    baseUrl: w.baseUrl,
    ownSites: DEFAULT_OWN_DOMAINS,
    clock: w.clock,
    logger: w.logger,
    fetch: stubFetch(),
    mintOpaqueId: countingIds('plain-opaque'),
  });
  w.extension.setItems([
    postItem({ avatar: { kind: 'descriptor', descriptor: 'descriptor-two' } }),
  ]);
  await plain.recordPoll(w.account.id);
  assert.equal(downloads, 1, 'no deferred avatar download when storage is unconfigured');
  assert.equal(uploader.uploads.length, 1, 'no upload when storage is unconfigured');
  assert.equal(await w.repo.getAvatarJob(author.id), undefined, 'no job is created');
  const after = await authorOf(w);
  assert.equal(after.avatarUrl, url, 'the existing avatar URL stays');
  assert.equal(after.avatarVersion, 1, 'the author avatar version does not advance');
  const interaction = await interactionOf(w);
  assert.equal(interaction.authorAvatarUrl, url);
  assert.equal(interaction.avatarVersion, 1);
  const page = await pageOf(w, interaction.id);
  const rendered = await plain.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined && rendered.html.includes(`src="${url}"`));
  assert.equal((await plain.runAvatarJobs()).attempted, 0, 'no avatar job to run');
});

test('an interaction without an author native id keeps its own snapshot and gets no author avatar work', async () => {
  const uploader = new FakeUploader();
  const w = await walkthrough({
    items: [postItem({ nativeId: null, avatar: bytesAvatar(jpegBytes(105)) })],
    avatarStorage: uploader,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 1);
  assert.deepEqual(await w.repo.listAuthors(), []);
  const interaction = await interactionOf(w);
  assert.equal(interaction.authorId, undefined);
  assert.equal(interaction.authorAvatarUrl, undefined);
  assert.equal(interaction.avatarVersion, 0);
  assert.deepEqual(await w.repo.listDueAvatarJobs(w.clock.now()), []);
  assert.equal((await w.pipeline.runAvatarJobs()).attempted, 0);
  assert.equal(uploader.uploads.length, 0);
  assert.equal(deliveries(w), 1);
});
