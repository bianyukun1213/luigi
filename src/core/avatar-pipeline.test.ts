import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mf2 } from 'microformats-parser';

import type { AvatarUploader, AvatarUploadInput } from './avatar-storage.ts';
import { AvatarUploadError } from './avatar-storage.ts';
import { AVATAR_MAX_BYTES, inspectAvatarImage } from './avatar.ts';
import type { AuthorAvatar, AuthorProfile } from '../extension/interface.ts';
import { item, link, walkthrough, type Walkthrough } from '../fixtures/harness.ts';
import { jpegBytes, pngBytes, pngOfLength } from '../fixtures/avatar-images.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import type { FakeExtension, FakeItem } from '../fixtures/fake-extension.ts';
import { ScriptedTransport } from '../fixtures/test-doubles.ts';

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

function postItem(options: { id?: string; linkUrl?: string; avatar?: AuthorAvatar } = {}): FakeItem {
  return item({
    id: options.id ?? 'reply-1',
    classified: 'in-reply-to',
    body: 'A reply.',
    links: [link(options.linkUrl ?? 'https://own.example/post/1')],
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
  assert.equal(await w.repo.getAvatarJob(interaction.id), undefined);
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 0);

  const page = await pageOf(w, interaction.id);
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes('Bob B.'), 'the profile text is still rendered');
  assert.equal(rendered.html.includes('<img'), false, 'no avatar image element appears');
  assert.equal(rendered.html.includes('u-photo'), false);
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
  const job = await w.repo.getAvatarJob(interaction.id);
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
  assert.equal(before.html.includes('u-photo'), false);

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
  assert.equal(await w.repo.getAvatarJob(interaction.id), undefined, 'the completed job is deleted');
  assert.equal(deliveries(w), 1, 'an avatar upload never resends the Webmention');
  assert.ok(w.logger.messages().includes('avatar upload attempted'));
  assert.ok(w.logger.messages().includes('avatar upload recovered'));

  const after = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(after !== undefined);
  assert.notEqual(after.etag, before.etag, 'the rendered page and its ETag changed');
  assert.ok(after.html.includes(publicUrl));
  assert.match(after.html, /<img[^>]*class="u-photo"[^>]*src="https:\/\/avatars\.example\.com\/avatars\/[0-9a-f]{64}\.jpg"/);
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
  assert.equal(await w.repo.getAvatarJob(interaction.id), undefined);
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
  const interaction = await interactionOf(w);

  const expectedDelays = [
    5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 640_000, 1_280_000,
    1_800_000, 1_800_000, 1_800_000, 1_800_000,
  ];
  for (let attempt = 1; attempt <= expectedDelays.length; attempt += 1) {
    const summary = await w.pipeline.runAvatarJobs();
    assert.equal(summary.attempted, 1, `attempt ${attempt} was made`);
    assert.equal(summary.failed, 1);
    assert.equal(uploader.uploads.length, attempt);
    const job = await w.repo.getAvatarJob(interaction.id);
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
  assert.equal(await w.repo.getAvatarJob(interaction.id), undefined);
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
  const interaction = await interactionOf(w);
  const firstJob = await w.repo.getAvatarJob(interaction.id);
  assert.ok(firstJob !== undefined);
  assert.equal(firstJob.snapshotVersion, 1);
  assert.ok(w.logger.messages().includes('avatar job enqueued'));

  const inFlight = w.pipeline.runAvatarJobs();
  await until(() => uploader.uploads.length === 1, 'the first upload to start');

  w.extension.setItems([postItem({ avatar: bytesAvatar(bytesB) })]);
  await w.pipeline.recordPoll(w.account.id);
  const secondJob = await w.repo.getAvatarJob(interaction.id);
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
  assert.equal((await w.repo.getAvatarJob(interaction.id))?.id, secondJob.id, 'the newer job is still pending');
  assert.ok(w.logger.messages().includes('avatar upload completion discarded as stale'));

  const nextSummary = await w.pipeline.runAvatarJobs();
  assert.equal(nextSummary.succeeded, 1);
  assert.equal(uploader.uploads.length, 2);
  const inspectionB = inspectAvatarImage(bytesB);
  assert.ok(inspectionB.ok);
  if (inspectionB.ok) {
    assert.equal((await interactionOf(w)).authorAvatarUrl, uploader.publicUrl(inspectionB.avatar.key));
  }
  assert.equal(await w.repo.getAvatarJob(interaction.id), undefined);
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
  const interaction = await interactionOf(w);
  const firstJob = await w.repo.getAvatarJob(interaction.id);
  assert.ok(firstJob !== undefined);
  await w.pipeline.runAvatarJobs();
  const failedJob = await w.repo.getAvatarJob(interaction.id);
  assert.ok(failedJob !== undefined);
  assert.equal(failedJob.attempts, 1);
  assert.equal(failedJob.id, firstJob.id);

  await w.pipeline.recordPoll(w.account.id);
  const afterPoll = await w.repo.getAvatarJob(interaction.id);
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
  assert.equal(await w.repo.getAvatarJob(interaction.id), undefined);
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
    assert.equal(await w.repo.getAvatarJob(interaction.id), undefined, `${label}: no job exists`);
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

    // A repeated observation of the same invalid bytes still does not enqueue work.
    await w.pipeline.recordPoll(w.account.id);
    assert.equal(await w.repo.getAvatarJob(interaction.id), undefined, label);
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
  const interaction = await interactionOf(w);
  const job = await w.repo.getAvatarJob(interaction.id);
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
  const interaction = await interactionOf(w);
  const firstJob = await w.repo.getAvatarJob(interaction.id);
  assert.ok(firstJob !== undefined);
  const inFlight = w.pipeline.runAvatarJobs();
  await until(() => uploader.uploads.length === 1, 'the upload to start');

  w.extension.setItems([postItem({ avatar: bytesAvatar(Buffer.from('<svg></svg>', 'utf8'), 'image/svg+xml') })]);
  await w.pipeline.recordPoll(w.account.id);
  assert.equal(await w.repo.getAvatarJob(interaction.id), undefined, 'pending work was superseded by the invalid observation');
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
  assert.equal(await w.repo.getAvatarJob(interaction.id), undefined);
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
  const pending = await w.repo.getAvatarJob(interaction.id);
  assert.ok(pending !== undefined);
  assert.equal((await interactionOf(w)).avatarVersion, 2);

  w.extension.setItems([postItem()]);
  await w.pipeline.recordPoll(w.account.id);
  const afterAbsent = await interactionOf(w);
  assert.equal(await w.repo.getAvatarJob(interaction.id), undefined, 'the pending job was removed');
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
  assert.ok((await w.repo.getAvatarJob(interaction.id)) !== undefined);

  const inFlight = w.pipeline.runAvatarJobs();
  await until(() => uploader.uploads.length === 2, 'the second upload to start');

  w.extension.setItems([]);
  const page = await pageOf(w, interaction.id);
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.equal(rendered.state, 'tombstone');
  assert.equal(rendered.statusCode, 410);
  assert.equal(await w.repo.getAvatarJob(interaction.id), undefined, 'the tombstone deleted the pending job');
  const afterTombstone = await interactionOf(w);
  assert.equal(afterTombstone.avatarVersion, 3, 'the tombstone bumped the snapshot version');
  assert.equal(afterTombstone.authorAvatarUrl, firstUrl, 'the last avatar URL stays on the tombstone');

  const inspectionB = inspectAvatarImage(jpegBytes(2));
  assert.ok(inspectionB.ok);
  if (inspectionB.ok) held.resolve({ url: uploader.publicUrl(inspectionB.avatar.key) });
  const summary = await inFlight;
  assert.equal(summary.succeeded, 0);
  assert.equal((await interactionOf(w)).authorAvatarUrl, firstUrl, 'the in-flight upload did not replace the card avatar');
  assert.equal(await w.repo.getAvatarJob(interaction.id), undefined);

  const finalRender = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(finalRender !== undefined);
  assert.equal(finalRender.state, 'tombstone');
  assert.ok(finalRender.html.includes(firstUrl));
  assert.ok(finalRender.html.includes('u-photo'));
  assert.ok(finalRender.html.includes('Bob B.'));
  assert.ok(finalRender.html.includes('(deleted)'));
  assert.equal(deliveries(w), 2, 'the tombstone redelivered once; never because of avatar work');
});

test('own posts ignore avatar bytes even when avatar storage is configured', async () => {
  const uploader = new FakeUploader();
  const w = await walkthrough({
    items: [
      item({
        id: 'own-post-1',
        classified: 'own-post',
        author: '@alice@fake.example',
        profile: profile(bytesAvatar(jpegBytes(1))),
      }),
    ],
    avatarStorage: uploader,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.ownPosts, 1);
  const interaction = await interactionOf(w, 'own-post-1');
  assert.equal(interaction.avatarVersion, 0);
  assert.equal(await w.repo.getAvatarJob(interaction.id), undefined);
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
    interactionId: interaction.id,
    mode: 'download',
    descriptor: 'https://fake.example/avatar/1',
    snapshotVersion: interaction.avatarVersion,
    nextAttemptAt: due,
  });
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 0);
  assert.equal(summary.discarded, 1);
  assert.equal(uploader.uploads.length, 0);
  assert.equal(await w.repo.getAvatarJob(interaction.id), undefined);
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
  const interaction = await interactionOf(w);
  const before = await w.repo.getAvatarJob(interaction.id);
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
  assert.deepEqual(await w.repo.getAvatarJob(interaction.id), before, 'no state changed while disabled');

  const disabled = await w.repo.getSiloAccount(w.account.id);
  assert.ok(disabled !== undefined);
  await w.repo.updateSiloAccount({ ...disabled, disabledAt: undefined, disabledReason: undefined });
  const resumed = await w.pipeline.runAvatarJobs();
  assert.equal(resumed.succeeded, 1);
  assert.equal(uploader.uploads.length, 1);
  assert.equal(await w.repo.getAvatarJob(interaction.id), undefined);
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
      postItem({ id: 'reply-a', linkUrl: 'https://own.example/post/a', avatar: bytesAvatar(jpegBytes(1)) }),
      postItem({ id: 'reply-b', linkUrl: 'https://own.example/post/b', avatar: bytesAvatar(pngBytes(2)) }),
    ],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);
  const a = await interactionOf(w, 'reply-a');
  const b = await interactionOf(w, 'reply-b');
  assert.equal((await w.repo.getAvatarJob(a.id))?.mediaType, 'image/jpeg');
  assert.equal((await w.repo.getAvatarJob(b.id))?.mediaType, 'image/png');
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
  const interaction = await interactionOf(w);
  assert.ok((await w.repo.getAvatarJob(interaction.id)) !== undefined);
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
  assert.equal(await w.repo.getAvatarJob(interaction.id), undefined);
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
