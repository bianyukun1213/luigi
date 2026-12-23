import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mf2 } from 'microformats-parser';

import type { AvatarUploader, AvatarUploadInput } from '../../src/core/avatar-storage.ts';
import { AVATAR_MAX_BYTES, inspectAvatarImage } from '../../src/core/avatar.ts';
import { runAvatarJobs } from '../../src/core/avatar-worker.ts';
import { SiloAccountAccess } from '../../src/core/silo-account-access.ts';
import type {
  AuthorAvatar,
  AuthorProfile,
  DeferredAvatarResult,
  ExtensionContext,
} from '../../src/extension/interface.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { item, link, walkthrough, type Walkthrough } from '../support/harness/harness.ts';
import { pngBytes, pngOfLength } from '../support/fixtures/avatar-images.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import type { FakeItem } from '../support/doubles/fake-extension.ts';
import { hasElementWithClass } from '../support/assertions/html-dom.ts';
import { ScriptedTransport, settle } from '../support/doubles/test-doubles.ts';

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

function profile(avatar?: AuthorAvatar): AuthorProfile {
  return {
    displayName: 'Bob B.',
    handle: '@bob@fake.example',
    profileUrl: 'https://fake.example/@bob',
    ...(avatar === undefined ? {} : { avatar }),
  };
}

const NATIVE = 'fake-native-1';

function postItem(options: { id?: string; avatar?: AuthorAvatar; body?: string } = {}): FakeItem {
  return item({
    id: options.id ?? 'reply-1',
    classified: 'in-reply-to',
    nativeId: NATIVE,
    body: options.body ?? 'A reply.',
    links: [link('https://own.example/post/1')],
    profile: profile(options.avatar),
  });
}

function descriptorAvatar(descriptor: string): AuthorAvatar {
  return { kind: 'descriptor', descriptor };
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

async function pageOf(w: Walkthrough, interactionId: string): Promise<{ opaqueId: string }> {
  const page = await w.repo.findSourcePageByInteraction(interactionId);
  assert.ok(page !== undefined);
  return page;
}

function deliveries(w: Walkthrough): number {
  return (w.transport as ScriptedTransport).requests.length;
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

test('a descriptor observation records a download job, retries through the extension, and uploads in the same pass without redelivery', async () => {
  const descriptor = 'https://silo.example/avatars/bob';
  const bytes = pngBytes(31);
  const uploader = new FakeUploader();
  const calls: {
    readonly ctx: ExtensionContext;
    readonly identity: string;
    readonly authorIdentity: string;
    readonly descriptor: string;
    readonly credential: string;
  }[] = [];
  const injectedFetch = async (): Promise<Response> => new Response('unused', { status: 200 });
  let wakes = 0;
  const extension = fakeExtension({
    id: 'fake',
    items: [postItem({ avatar: descriptorAvatar(descriptor) })],
    fetchAvatar: async (ctx, identity, authorIdentity, storedDescriptor, credential) => {
      calls.push({
        ctx,
        identity: identity.accountId,
        authorIdentity,
        descriptor: storedDescriptor,
        credential,
      });
      return { kind: 'bytes', bytes, mediaType: 'image/png' };
    },
  });
  const w = await walkthrough({
    extension,
    avatarStorage: uploader,
    fetch: injectedFetch,
    onAvatarWork: () => {
      wakes += 1;
    },
  });

  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 1);
  assert.equal(deliveries(w), 1, 'the Webmention was delivered without waiting for the avatar');
  assert.equal(uploader.uploads.length, 0, 'polling only enqueues the download');
  assert.equal(wakes, 1, 'the avatar loop was woken');
  assert.equal(calls.length, 0, 'no avatar network work happened during the poll');

  let interaction = await interactionOf(w);
  assert.equal(interaction.avatarVersion, 1);
  assert.equal(interaction.authorAvatarUrl, undefined);
  const download = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(download !== undefined);
  assert.equal(download.mode, 'download');
  assert.equal(download.descriptor, descriptor);
  assert.equal(download.snapshotVersion, 1);
  assert.equal(download.attempts, 0);
  assert.equal(download.bytes, undefined);
  assert.equal(download.nextAttemptAt.getTime(), w.clock.now().getTime());
  const enqueued = w.logger.entries.find((entry) => entry.message === 'avatar job enqueued');
  assert.ok(enqueued !== undefined);
  assert.equal((enqueued.data as Record<string, unknown>)['mode'], 'download');
  assert.equal((enqueued.data as Record<string, unknown>)['jobId'], download.id);

  const page = await pageOf(w, interaction.id);
  const before = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(before !== undefined);
  assert.equal(before.html.includes('<img'), false);
  assert.equal(hasElementWithClass(before.html, 'u-photo'), false);
  assert.ok(before.html.includes('Bob B.'));
  await settle();

  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 2, 'one download attempt and one upload attempt');
  assert.equal(summary.succeeded, 1);
  assert.equal(summary.failed, 0);
  assert.equal(summary.discarded, 0);
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.ctx.fetch, injectedFetch, 'the extension got the injected HTTP client');
  assert.ok(call.ctx.signal instanceof AbortSignal);
  assert.ok(call.ctx.logger !== undefined);
  assert.equal(call.ctx.avatarsEnabled, true, 'the deferred avatar context is flagged enabled');
  assert.equal(call.identity, w.account.identity.accountId);
  assert.equal(call.authorIdentity, '@bob@fake.example');
  assert.equal(call.descriptor, descriptor);
  assert.equal(call.credential, 'a-credential', 'the stored credential was decrypted for the extension');

  assert.equal(uploader.uploads.length, 1);
  const uploaded = uploader.uploads[0]!;
  const inspection = inspectAvatarImage(bytes);
  assert.ok(inspection.ok);
  if (!inspection.ok) return;
  assert.equal(uploaded.contentHash, inspection.avatar.contentHash);
  assert.equal(uploaded.mediaType, 'image/png');
  assert.deepEqual(Buffer.from(uploaded.bytes), Buffer.from(bytes));

  interaction = await interactionOf(w);
  const publicUrl = uploader.publicUrl(inspection.avatar.key);
  assert.equal(interaction.authorAvatarUrl, publicUrl);
  assert.equal(interaction.avatarVersion, 1, 'the transition kept the snapshot version');
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined, 'the completed job is deleted');
  assert.equal(deliveries(w), 1, 'download and upload never resend the Webmention');

  const messages = w.logger.messages();
  for (const message of ['avatar download attempted', 'avatar download recovered', 'avatar upload attempted', 'avatar upload recovered']) {
    assert.ok(messages.includes(message), `logged ${message}`);
  }

  const after = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(after !== undefined);
  assert.notEqual(after.etag, before.etag, 'the rendered page ETag changed');
  assert.ok(after.html.includes(`src="${publicUrl}"`));
  const parsed = mf2(after.html, { baseUrl: after.sourceUrl });
  const author = parsed.items[0]?.properties['author']?.[0] as
    | { properties?: Record<string, unknown[]> }
    | undefined;
  assert.deepEqual(author?.properties?.['photo'], [publicUrl]);
  assert.deepEqual(author?.properties?.['name'], ['Bob B.']);
  assert.equal(deliveries(w), 1, 'still no redelivery after rendering');
  assert.equal((w.transport as ScriptedTransport).requests[0]?.target, 'https://own.example/post/1');
});

test('download failures retry with 5s doubling backoff capped at 30 minutes, never cap attempts, and scrub credentials from logs', async () => {
  const descriptor = 'https://silo.example/avatars/retry';
  const secret = 'secret-silo-token-value';
  const bytes = pngBytes(41);
  const uploader = new FakeUploader();
  let failing = true;
  const attemptsSeen: { readonly credential: string; readonly descriptor: string }[] = [];
  const extension = fakeExtension({
    id: 'fake',
    items: [postItem({ avatar: descriptorAvatar(descriptor) })],
    fetchAvatar: async (_ctx, _identity, _authorIdentity, storedDescriptor, credential) => {
      attemptsSeen.push({ credential, descriptor: storedDescriptor });
      if (failing) {
        throw new Error(
          `GET https://silo.example/bot${secret}/avatar failed with Authorization: Bearer other-secret-token`,
        );
      }
      return { kind: 'bytes', bytes };
    },
  });
  const w = await walkthrough({
    extension,
    avatarStorage: uploader,
    credential: secret,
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
    assert.equal(uploader.uploads.length, 0, 'no upload happens before a download succeeds');
    const job = await w.repo.getAvatarJob((await authorOf(w)).id);
    assert.ok(job !== undefined, `attempt ${attempt} kept the job`);
    assert.equal(job.mode, 'download');
    assert.equal(job.attempts, attempt);
    assert.equal(job.descriptor, descriptor);
    assert.match(job.lastError ?? '', /\[redacted\]/);
    assert.equal(job.lastError?.includes(secret) ?? false, false, 'the credential is scrubbed');
    assert.equal(job.lastError?.includes('other-secret-token') ?? false, false, 'bearer tokens are scrubbed');
    const expectedDelay = expectedDelays[attempt - 1]!;
    assert.equal(
      job.nextAttemptAt.getTime() - w.clock.now().getTime(),
      expectedDelay,
      `attempt ${attempt} scheduled ${expectedDelay}ms out`,
    );
    const early = await w.pipeline.runAvatarJobs();
    assert.equal(early.attempted, 0, 'a job is not attempted before its next attempt time');
    w.clock.advance(expectedDelay);
  }
  assert.equal(attemptsSeen.length, expectedDelays.length);
  assert.ok(attemptsSeen.every((entry) => entry.credential === secret));
  assert.ok(attemptsSeen.every((entry) => entry.descriptor === descriptor));

  const failedLogs = w.logger.entries.filter((entry) => entry.message === 'avatar download failed');
  assert.equal(failedLogs.length, expectedDelays.length);
  const firstFailure = failedLogs[0]?.data as Record<string, unknown>;
  assert.equal(firstFailure['mode'], 'download');
  assert.equal(firstFailure['attempt'], 1);
  assert.match(String(firstFailure['nextAttemptAt']), /^\d{4}-\d{2}-\d{2}T/);
  assert.match(String(firstFailure['error']), /\[redacted\]/);
  const allLogs = JSON.stringify(w.logger.entries);
  assert.equal(allLogs.includes(secret), false, 'the decrypted credential never appears in logs');
  assert.equal(allLogs.includes('other-secret-token'), false, 'token-shaped error text never appears in logs');
  assert.equal(allLogs.includes('avatar download attempted'), true);

  failing = false;
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 2, 'a successful retry downloads and then uploads');
  assert.equal(summary.succeeded, 1);
  assert.equal(summary.failed, 0);
  assert.equal(uploader.uploads.length, 1);
  const inspection = inspectAvatarImage(bytes);
  assert.ok(inspection.ok);
  if (!inspection.ok) return;
  assert.equal((await interactionOf(w)).authorAvatarUrl, uploader.publicUrl(inspection.avatar.key));
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
  assert.equal(deliveries(w), 1, 'recovery never redelivers the Webmention');
  const recovered = w.logger.entries.find((entry) => entry.message === 'avatar download recovered');
  assert.ok(recovered !== undefined);
  assert.equal((recovered.data as Record<string, unknown>)['attempt'], expectedDelays.length + 1);
  assert.equal((recovered.data as Record<string, unknown>)['mode'], 'download');
});

test('a forced pass processes a deferred download whose retry is still in the future and completes the normal upload and version checks', async () => {
  const descriptor = 'https://silo.example/avatars/forced';
  const bytes = pngBytes(47);
  const uploader = new FakeUploader();
  let failing = true;
  const extension = fakeExtension({
    id: 'fake',
    items: [postItem({ avatar: descriptorAvatar(descriptor) })],
    fetchAvatar: async (_ctx, _identity, _authorIdentity, storedDescriptor) => {
      assert.equal(storedDescriptor, descriptor);
      if (failing) throw new Error('the silo is briefly unavailable');
      return { kind: 'bytes', bytes, mediaType: 'image/png' };
    },
  });
  const w = await walkthrough({ extension, avatarStorage: uploader });
  await w.pipeline.recordPoll(w.account.id);
  const author = await authorOf(w);

  const failed = await w.pipeline.runAvatarJobs();
  assert.equal(failed.attempted, 1);
  assert.equal(failed.failed, 1);
  const delayed = await w.repo.getAvatarJob(author.id);
  assert.ok(delayed !== undefined);
  assert.equal(delayed.attempts, 1);
  assert.equal(delayed.nextAttemptAt.getTime(), w.clock.now().getTime() + 5_000);
  assert.ok(w.clock.now().getTime() < delayed.nextAttemptAt.getTime(), 'the retry is still in the future');

  failing = false;
  const ordinary = await w.pipeline.runAvatarJobs();
  assert.deepEqual(ordinary, { attempted: 0, succeeded: 0, failed: 0, discarded: 0, skipped: 0 });
  assert.equal(uploader.uploads.length, 0, 'an ordinary pass leaves the delayed job alone');
  assert.equal((await interactionOf(w)).authorAvatarUrl, undefined);

  const forced = await w.pipeline.runAvatarJobs({ force: true });
  assert.equal(forced.attempted, 2, 'one download attempt and one upload attempt');
  assert.equal(forced.succeeded, 1);
  assert.equal(forced.failed, 0);
  assert.equal(forced.discarded, 0);
  assert.equal(forced.skipped, 0);
  assert.equal(uploader.uploads.length, 1);
  const inspection = inspectAvatarImage(bytes);
  assert.ok(inspection.ok);
  if (!inspection.ok) return;
  const uploaded = uploader.uploads[0]!;
  assert.equal(uploaded.key, inspection.avatar.key, 'the upload is content-addressed as usual');
  assert.equal(uploaded.contentHash, inspection.avatar.contentHash);
  assert.equal(uploaded.mediaType, 'image/png');
  assert.deepEqual(Buffer.from(uploaded.bytes), Buffer.from(bytes));

  const publicUrl = uploader.publicUrl(inspection.avatar.key);
  const interaction = await interactionOf(w);
  assert.equal(interaction.authorAvatarUrl, publicUrl);
  assert.equal(interaction.avatarVersion, 1, 'version advancement is unchanged');
  const refreshed = await authorOf(w);
  assert.equal(refreshed.avatarUrl, publicUrl);
  assert.equal(refreshed.avatarVersion, 1);
  assert.equal(await w.repo.getAvatarJob(author.id), undefined, 'the completed job is removed');
  assert.equal(deliveries(w), 1, 'the forced avatar pass never redelivers');
});

test('a forced download failure still increments attempts and schedules the normal doubling backoff', async () => {
  let calls = 0;
  const uploader = new FakeUploader();
  const extension = fakeExtension({
    id: 'fake',
    items: [postItem({ avatar: descriptorAvatar('https://silo.example/avatars/forced-fail') })],
    fetchAvatar: async () => {
      calls += 1;
      throw new Error('the silo rejected the download');
    },
  });
  const w = await walkthrough({ extension, avatarStorage: uploader });
  await w.pipeline.recordPoll(w.account.id);
  const author = await authorOf(w);

  const first = await w.pipeline.runAvatarJobs();
  assert.equal(first.attempted, 1);
  assert.equal(first.failed, 1);
  let job = await w.repo.getAvatarJob(author.id);
  assert.ok(job !== undefined);
  assert.equal(job.attempts, 1);
  assert.equal(job.nextAttemptAt.getTime(), w.clock.now().getTime() + 5_000);

  const second = await w.pipeline.runAvatarJobs({ force: true });
  assert.equal(second.attempted, 1, 'the forced pass retried before the scheduled delay');
  assert.equal(second.failed, 1);
  assert.equal(second.succeeded, 0);
  job = await w.repo.getAvatarJob(author.id);
  assert.ok(job !== undefined);
  assert.equal(job.attempts, 2);
  assert.equal(
    job.nextAttemptAt.getTime(),
    w.clock.now().getTime() + 10_000,
    'the forced failure schedules the normal next backoff',
  );
  assert.equal(calls, 2);
  assert.equal(uploader.uploads.length, 0);

  const ordinary = await w.pipeline.runAvatarJobs();
  assert.equal(ordinary.attempted, 0, 'an ordinary pass respects the backoff the forced attempt wrote');
  assert.equal(calls, 2);

  const third = await w.pipeline.runAvatarJobs({ force: true });
  assert.equal(third.attempted, 1);
  assert.equal(third.failed, 1);
  job = await w.repo.getAvatarJob(author.id);
  assert.equal(job?.attempts, 3);
  assert.equal(job?.nextAttemptAt.getTime(), w.clock.now().getTime() + 20_000);
  assert.equal(calls, 3);
  assert.equal((await interactionOf(w)).authorAvatarUrl, undefined);
  assert.equal(deliveries(w), 1);
});

test('an unavailable deferred avatar is permanently discarded while the text profile stays', async () => {
  const uploader = new FakeUploader();
  let calls = 0;
  const extension = fakeExtension({
    id: 'fake',
    items: [postItem({ avatar: descriptorAvatar('https://silo.example/avatars/gone') })],
    fetchAvatar: async () => {
      calls += 1;
      return { kind: 'unavailable' };
    },
  });
  const w = await walkthrough({ extension, avatarStorage: uploader });
  await w.pipeline.recordPoll(w.account.id);
  const interaction = await interactionOf(w);
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 1);
  assert.equal(summary.discarded, 1);
  assert.equal(summary.failed, 0);
  assert.equal(calls, 1);
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined, 'the job was deleted');
  assert.equal(uploader.uploads.length, 0);
  assert.equal((await interactionOf(w)).authorAvatarUrl, undefined);
  assert.equal((await interactionOf(w)).authorAvatarUrl, undefined);
  const discarded = w.logger.entries.find(
    (entry) => entry.message === 'avatar permanently discarded' && entry.level === 'warn',
  );
  assert.ok(discarded !== undefined);
  const data = discarded.data as Record<string, unknown>;
  assert.equal(data['mode'], 'download');
  assert.match(String(data['reason']), /unavailable/);
  const again = await w.pipeline.runAvatarJobs();
  assert.equal(again.attempted, 0, 'nothing retries after a permanent discard');
  const page = await pageOf(w, interaction.id);
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.equal(rendered.html.includes('<img'), false);
  assert.ok(rendered.html.includes('Bob B.'));
  assert.equal(deliveries(w), 1);
});

test('invalid or oversized deferred bytes are permanently discarded with a warning and no retry', async () => {
  const invalid = new TextEncoder().encode('<html><script>alert(1)</script></html>');
  const oversized = pngOfLength(AVATAR_MAX_BYTES + 1);
  for (const [label, bytes, reason] of [
    ['invalid', invalid, 'unsupported-format'],
    ['oversized', oversized, 'too-large'],
  ] as const) {
    const uploader = new FakeUploader();
    let calls = 0;
    const extension = fakeExtension({
      id: 'fake',
      items: [postItem({ avatar: descriptorAvatar('https://silo.example/avatars/bad') })],
      fetchAvatar: async () => {
        calls += 1;
        return { kind: 'bytes', bytes, mediaType: 'image/png' };
      },
    });
    const w = await walkthrough({ extension, avatarStorage: uploader });
    await w.pipeline.recordPoll(w.account.id);
    const summary = await w.pipeline.runAvatarJobs();
    assert.equal(summary.attempted, 1, label);
    assert.equal(summary.discarded, 1, label);
    assert.equal(summary.failed, 0, label);
    assert.equal(uploader.uploads.length, 0, label);
    assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined, `${label}: job deleted`);
    const discarded = w.logger.entries.find(
      (entry) => entry.message === 'avatar permanently discarded' && entry.level === 'warn',
    );
    assert.ok(discarded !== undefined, label);
    const data = discarded.data as Record<string, unknown>;
    assert.equal(data['mode'], 'download', label);
    assert.equal(data['reason'], reason, label);
    assert.equal(data['byteLength'], bytes.byteLength, label);
    const again = await w.pipeline.runAvatarJobs();
    assert.equal(again.attempted, 0, `${label}: no retry`);
    assert.equal(calls, 1, `${label}: called exactly once`);
    assert.equal(deliveries(w), 1, label);
  }
});

test('an extension without the deferred avatar operation permanently discards its descriptor job', async () => {
  const uploader = new FakeUploader();
  const w = await walkthrough({
    items: [postItem({ avatar: descriptorAvatar('https://silo.example/avatars/deferred') })],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);
  const job = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(job !== undefined);
  assert.equal(job.mode, 'download');
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 0);
  assert.equal(summary.discarded, 1);
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
  assert.equal(uploader.uploads.length, 0);
  const discarded = w.logger.entries.find(
    (entry) => entry.message === 'avatar permanently discarded' && entry.level === 'warn',
  );
  assert.ok(discarded !== undefined);
  const data = discarded.data as Record<string, unknown>;
  assert.equal(data['mode'], 'download');
  assert.match(String(data['reason']), /no deferred avatar operation/);
  assert.equal(deliveries(w), 1);
});

test('a pending download job for an unregistered extension is skipped and kept for a later pass', async () => {
  const uploader = new FakeUploader();
  const extension = fakeExtension({
    id: 'fake',
    items: [postItem({ avatar: descriptorAvatar('https://silo.example/avatars/deferred') })],
    fetchAvatar: async () => ({ kind: 'bytes', bytes: pngBytes(97) }),
  });
  const w = await walkthrough({ extension, avatarStorage: uploader });
  await w.pipeline.recordPoll(w.account.id);
  const author = await authorOf(w);
  const pending = await w.repo.getAvatarJob(author.id);
  assert.ok(pending !== undefined);
  assert.equal(pending.mode, 'download');
  const absentRegistry = new ExtensionRegistry();
  const options = {
    repo: w.repo,
    uploader,
    fetch: async () => new Response('', { status: 200 }),
    clock: w.clock,
    logger: w.logger,
  };
  const accessFor = (registry: ExtensionRegistry) =>
    new SiloAccountAccess({
      repo: w.repo,
      registry,
      credentialCipher: w.credentialCipher,
      logger: w.logger,
    });

  const skipped = await runAvatarJobs({ ...options, accountAccess: accessFor(absentRegistry) });
  assert.deepEqual(skipped, { attempted: 0, succeeded: 0, failed: 0, discarded: 0, skipped: 1 });
  assert.deepEqual(
    await w.repo.getAvatarJob(author.id),
    pending,
    'the pending job and its due time stay stored',
  );
  assert.equal(uploader.uploads.length, 0);
  assert.equal(
    w.logger.entries.some((entry) => entry.message === 'avatar permanently discarded'),
    false,
    'the unregistered extension does not discard the job',
  );

  const again = await runAvatarJobs({ ...options, accountAccess: accessFor(absentRegistry) });
  assert.equal(again.skipped, 1, 'a later pass sees the job again');
  assert.equal(again.discarded, 0);
  assert.deepEqual(await w.repo.getAvatarJob(author.id), pending);

  const forced = await runAvatarJobs({
    ...options,
    accountAccess: accessFor(absentRegistry),
    force: true,
  });
  assert.equal(forced.skipped, 1, 'a forced pass also leaves the job for later');
  assert.deepEqual(await w.repo.getAvatarJob(author.id), pending);

  const resumed = await runAvatarJobs({ ...options, accountAccess: accessFor(w.registry) });
  assert.equal(resumed.succeeded, 1, 'registering the extension resumes the retained job');
  assert.equal(resumed.discarded, 0);
  assert.equal(await w.repo.getAvatarJob(author.id), undefined);
  assert.equal(uploader.uploads.length, 1);
});

test('an empty descriptor is rejected at observation time with a warning and no job', async () => {
  const uploader = new FakeUploader();
  const w = await walkthrough({
    items: [postItem({ avatar: descriptorAvatar('   ') })],
    avatarStorage: uploader,
  });
  await w.pipeline.recordPoll(w.account.id);
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
  const discarded = w.logger.entries.find(
    (entry) => entry.message === 'avatar permanently discarded' && entry.level === 'warn',
  );
  assert.ok(discarded !== undefined);
  const data = discarded.data as Record<string, unknown>;
  assert.equal(data['mode'], 'download');
  assert.equal(data['reason'], 'invalid-descriptor');
  assert.equal(deliveries(w), 1);
});

test('download jobs pause while the account is disabled or undecryptable and resume with the fresh credential after reconnect', async () => {
  const uploader = new FakeUploader();
  const credentialsSeen: string[] = [];
  const extension = fakeExtension({
    id: 'fake',
    items: [postItem({ avatar: descriptorAvatar('https://silo.example/avatars/retry') })],
    fetchAvatar: async (_ctx, _identity, _authorIdentity, _descriptor, credential) => {
      credentialsSeen.push(credential);
      return { kind: 'bytes', bytes: pngBytes(51) };
    },
  });
  const w = await walkthrough({ extension, avatarStorage: uploader });
  await w.pipeline.recordPoll(w.account.id);
  const original = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(original !== undefined);
  const account = await w.repo.getSiloAccount(w.account.id);
  assert.ok(account !== undefined);

  await w.repo.updateSiloAccount({
    ...account,
    disabledAt: w.clock.now(),
    disabledReason: 'test disable',
  });
  const skipped = await w.pipeline.runAvatarJobs();
  assert.equal(skipped.skipped, 1);
  assert.equal(skipped.attempted, 0);
  assert.equal(credentialsSeen.length, 0, 'no extension call while the account is disabled');
  assert.deepEqual(await w.repo.getAvatarJob((await authorOf(w)).id), original, 'the job is untouched');

  w.clock.advance(1_000);
  await w.pipeline.connectAccount({ extensionId: 'fake', credential: 'fresh-credential' });
  const reconnected = await w.repo.getSiloAccount(w.account.id);
  assert.equal(reconnected?.disabledAt, undefined);
  const resumed = await w.pipeline.runAvatarJobs();
  assert.equal(resumed.succeeded, 1);
  assert.deepEqual(credentialsSeen, ['fresh-credential']);
  assert.equal(uploader.uploads.length, 1);
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
  assert.equal(deliveries(w), 1);

  // A credential that cannot be decrypted pauses the job too and marks the
  // account for credential re-entry, just like polling does.
  const secondCredentials: string[] = [];
  const secondUploader = new FakeUploader();
  const secondExtension = fakeExtension({
    id: 'fake',
    items: [postItem({ avatar: descriptorAvatar('https://silo.example/avatars/retry-2') })],
    fetchAvatar: async (_ctx, _identity, _authorIdentity, _descriptor, credential) => {
      secondCredentials.push(credential);
      return { kind: 'bytes', bytes: pngBytes(52) };
    },
  });
  const second = await walkthrough({ extension: secondExtension, avatarStorage: secondUploader });
  await second.pipeline.recordPoll(second.account.id);
  const secondAuthor = await authorOf(second);
  const pending = await second.repo.getAvatarJob(secondAuthor.id);
  assert.ok(pending !== undefined);
  const stored = await second.repo.getSiloAccount(second.account.id);
  assert.ok(stored !== undefined);
  await second.repo.updateSiloAccount({ ...stored, credential: 'not-a-valid-ciphertext' });

  const unreadable = await second.pipeline.runAvatarJobs();
  assert.equal(unreadable.skipped, 1);
  assert.equal(unreadable.attempted, 0);
  assert.equal(secondCredentials.length, 0);
  assert.deepEqual(await second.repo.getAvatarJob(secondAuthor.id), pending);
  const faulted = await second.repo.getSiloAccount(second.account.id);
  assert.ok(faulted?.credentialError !== undefined, 'the account records the credential fault');
  const secondPass = await second.pipeline.runAvatarJobs();
  assert.equal(secondPass.skipped, 1, 'a faulted account keeps its job paused without busy retries');
  assert.deepEqual(await second.repo.getAvatarJob(secondAuthor.id), pending);

  await second.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'reconnected-credential',
  });
  const cleared = await second.repo.getSiloAccount(second.account.id);
  assert.equal(cleared?.credentialError, undefined);
  assert.equal(cleared?.disabledAt, undefined);
  const healed = await second.pipeline.runAvatarJobs();
  assert.equal(healed.succeeded, 1);
  assert.deepEqual(secondCredentials, ['reconnected-credential']);
  assert.equal(secondUploader.uploads.length, 1);
  assert.equal(await second.repo.getAvatarJob(secondAuthor.id), undefined);
  assert.equal(deliveries(second), 1);
});

test('re-observing the same download descriptor keeps its attempts and backoff while a changed descriptor replaces it', async () => {
  const uploader = new FakeUploader();
  let failing = true;
  const bytesB = pngBytes(62);
  const descriptorsSeen: string[] = [];
  const extension = fakeExtension({
    id: 'fake',
    items: [postItem({ avatar: descriptorAvatar('https://silo.example/avatars/a') })],
    fetchAvatar: async (_ctx, _identity, _authorIdentity, descriptor) => {
      descriptorsSeen.push(descriptor);
      if (failing) throw new Error('temporary outage');
      return { kind: 'bytes', bytes: bytesB };
    },
  });
  const w = await walkthrough({ extension, avatarStorage: uploader });
  await w.pipeline.recordPoll(w.account.id);
  const first = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(first !== undefined);
  assert.equal((await w.pipeline.runAvatarJobs()).failed, 1);
  const failed = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(failed !== undefined);
  assert.equal(failed.attempts, 1);
  assert.equal(failed.id, first.id);
  const versionAfterFirst = (await interactionOf(w)).avatarVersion;

  await w.pipeline.recordPoll(w.account.id);
  const kept = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(kept !== undefined);
  assert.equal(kept.id, failed.id, 'the same pending descriptor keeps its job id');
  assert.equal(kept.attempts, 1, 'its attempt count is not reset');
  assert.equal(kept.nextAttemptAt.getTime(), failed.nextAttemptAt.getTime());
  assert.equal(kept.lastError, failed.lastError);
  assert.equal(
    (await interactionOf(w)).avatarVersion,
    versionAfterFirst,
    'an identical descriptor does not churn the snapshot version',
  );

  w.extension.setItems([
    postItem({ avatar: descriptorAvatar('https://silo.example/avatars/b') }),
  ]);
  await w.pipeline.recordPoll(w.account.id);
  const afterChange = await interactionOf(w);
  assert.equal(afterChange.avatarVersion, versionAfterFirst + 1);
  const replacement = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(replacement !== undefined);
  assert.notEqual(replacement.id, kept.id);
  assert.equal(replacement.mode, 'download');
  assert.equal(replacement.descriptor, 'https://silo.example/avatars/b');
  assert.equal(replacement.attempts, 0);
  assert.equal(replacement.nextAttemptAt.getTime(), w.clock.now().getTime());
  assert.equal(replacement.snapshotVersion, afterChange.avatarVersion);

  failing = false;
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.succeeded, 1);
  assert.deepEqual(descriptorsSeen, [
    'https://silo.example/avatars/a',
    'https://silo.example/avatars/b',
  ]);
  const inspection = inspectAvatarImage(bytesB);
  assert.ok(inspection.ok);
  if (!inspection.ok) return;
  assert.equal(uploader.uploads.length, 1);
  assert.equal((await interactionOf(w)).authorAvatarUrl, uploader.publicUrl(inspection.avatar.key));
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
  assert.equal(deliveries(w), 1);
});

test('a newer observation supersedes a download in flight and stale bytes are never uploaded', async () => {
  const held = deferred<DeferredAvatarResult>();
  let started = 0;
  let handler: (descriptor: string) => Promise<DeferredAvatarResult> = () => held.promise;
  const extension = fakeExtension({
    id: 'fake',
    items: [postItem({ avatar: descriptorAvatar('https://silo.example/avatars/a') })],
    fetchAvatar: async (_ctx, _identity, _authorIdentity, descriptor) => {
      started += 1;
      return handler(descriptor);
    },
  });
  const uploader = new FakeUploader();
  const w = await walkthrough({ extension, avatarStorage: uploader });
  await w.pipeline.recordPoll(w.account.id);
  const inFlight = w.pipeline.runAvatarJobs();
  await until(() => started === 1, 'the first download attempt to start');

  w.extension.setItems([
    postItem({ avatar: descriptorAvatar('https://silo.example/avatars/b') }),
  ]);
  await w.pipeline.recordPoll(w.account.id);
  const replaced = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(replaced !== undefined);
  assert.equal(replaced.descriptor, 'https://silo.example/avatars/b');
  assert.equal(replaced.mode, 'download');
  assert.equal((await interactionOf(w)).avatarVersion, 2);

  held.resolve({ kind: 'bytes', bytes: pngBytes(71) });
  const stale = await inFlight;
  assert.equal(stale.succeeded, 0);
  assert.equal(stale.discarded, 1);
  assert.equal(uploader.uploads.length, 0, 'stale bytes never reach storage');
  assert.equal((await interactionOf(w)).authorAvatarUrl, undefined);
  const stillPending = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(stillPending !== undefined);
  assert.equal(stillPending.id, replaced.id);
  assert.equal(stillPending.mode, 'download');
  assert.equal(stillPending.descriptor, 'https://silo.example/avatars/b');

  const bytesB = pngBytes(72);
  handler = async () => ({ kind: 'bytes', bytes: bytesB });
  const recovered = await w.pipeline.runAvatarJobs();
  assert.equal(recovered.succeeded, 1);
  assert.equal(uploader.uploads.length, 1);
  const inspection = inspectAvatarImage(bytesB);
  assert.ok(inspection.ok);
  if (!inspection.ok) return;
  assert.equal((await interactionOf(w)).authorAvatarUrl, uploader.publicUrl(inspection.avatar.key));
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
  assert.equal(deliveries(w), 1);
});

test('an observation without an avatar or a tombstone cancels a pending download and rejects its in-flight completion', async () => {
  const held = deferred<DeferredAvatarResult>();
  let started = 0;
  const extension = fakeExtension({
    id: 'fake',
    items: [postItem({ avatar: descriptorAvatar('https://silo.example/avatars/a') })],
    fetchAvatar: async () => {
      started += 1;
      return held.promise;
    },
  });
  const uploader = new FakeUploader();
  const w = await walkthrough({ extension, avatarStorage: uploader });
  await w.pipeline.recordPoll(w.account.id);
  const interaction = await interactionOf(w);
  assert.ok((await w.repo.getAvatarJob((await authorOf(w)).id)) !== undefined);

  // Absent avatar supersedes the pending download.
  w.extension.setItems([postItem()]);
  await w.pipeline.recordPoll(w.account.id);
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
  assert.equal((await interactionOf(w)).avatarVersion, 2);

  // A fresh descriptor job, then a tombstone while its download is in flight.
  w.extension.setItems([
    postItem({ avatar: descriptorAvatar('https://silo.example/avatars/b') }),
  ]);
  await w.pipeline.recordPoll(w.account.id);
  assert.equal((await interactionOf(w)).avatarVersion, 3);
  const pending = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(pending !== undefined);
  const inFlight = w.pipeline.runAvatarJobs();
  await until(() => started === 1, 'the download attempt to start');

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
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined, 'the tombstone deleted the job');
  assert.equal((await interactionOf(w)).avatarVersion, 3, 'the tombstoned snapshot keeps its version');
  assert.equal((await authorOf(w)).avatarVersion, 4, 'the author version advanced so in-flight work is stale');

  held.resolve({ kind: 'bytes', bytes: pngBytes(81) });
  const summary = await inFlight;
  assert.equal(summary.succeeded, 0);
  assert.equal(summary.discarded, 1);
  assert.equal(uploader.uploads.length, 0, 'in-flight download bytes are not uploaded after a tombstone');
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
  assert.equal((await interactionOf(w)).authorAvatarUrl, undefined);
  const finalRender = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(finalRender !== undefined);
  assert.equal(finalRender.state, 'tombstone');
  assert.ok(finalRender.html.includes('Bob B.'));
  assert.ok(finalRender.html.includes('(deleted)'));
  assert.equal(deliveries(w), 2, 'only the tombstone redelivered; avatar work never does');
});

test('a dangling download job for a missing author or missing account is deleted with a warning', async () => {
  for (const missing of ['author', 'account'] as const) {
    const uploader = new FakeUploader();
    const extension = fakeExtension({
      id: 'fake',
      items: [postItem({ avatar: descriptorAvatar('https://silo.example/avatars/orphan') })],
      fetchAvatar: async () => ({ kind: 'bytes', bytes: pngBytes(91) }),
    });
    const w = await walkthrough({ extension, avatarStorage: uploader });
    await w.pipeline.recordPoll(w.account.id);
    assert.ok((await w.repo.getAvatarJob((await authorOf(w)).id)) !== undefined);
    const method = missing === 'author' ? 'getAuthor' : 'listSiloAccounts';
    const hidingRepo = new Proxy(w.repo, {
      get(target, property) {
        if (property === method) {
          return async () => (missing === 'author' ? undefined : []);
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Walkthrough['repo'];
    const summary = await runAvatarJobs({
      repo: hidingRepo,
      uploader,
      accountAccess: new SiloAccountAccess({
        repo: hidingRepo,
        registry: w.registry,
        credentialCipher: w.credentialCipher,
        logger: w.logger,
      }),
      fetch: async () => new Response('', { status: 200 }),
      clock: w.clock,
      logger: w.logger,
    });
    assert.equal(summary.discarded, 1, missing);
    assert.equal(summary.attempted, 0, missing);
    assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined, `${missing}: job deleted`);
    assert.equal(uploader.uploads.length, 0, missing);
    const discarded = w.logger.entries.find(
      (entry) => entry.message === 'avatar permanently discarded' && entry.level === 'warn',
    );
    assert.ok(discarded !== undefined, missing);
    const data = discarded.data as Record<string, unknown>;
    assert.equal(data['mode'], 'download', missing);
    assert.match(
      String(data['reason']),
      /the (author|silo account) no longer exists/,
      missing,
    );
    assert.equal(deliveries(w), 1, missing);
  }
});

test('a durable job whose author has only tombstoned pages is discarded without download, upload or snapshot changes', async () => {
  const bytes = pngBytes(96);
  let downloads = 0;
  const extension = fakeExtension({
    id: 'fake',
    items: [postItem({ avatar: descriptorAvatar('https://silo.example/avatars/tombstoned') })],
    fetchAvatar: async () => {
      downloads += 1;
      return { kind: 'bytes', bytes };
    },
  });
  const uploader = new FakeUploader();
  const w = await walkthrough({ extension, avatarStorage: uploader });
  await w.pipeline.recordPoll(w.account.id);
  const author = await authorOf(w);
  const interaction = await interactionOf(w);
  assert.ok((await w.repo.getAvatarJob(author.id)) !== undefined);
  const storedPage = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(storedPage !== undefined);
  // Tombstone directly in storage, bypassing the pipeline's own cancel, so
  // the worker itself must refuse work for an author with no live page.
  await w.repo.updateSourcePage({
    ...storedPage,
    state: 'tombstone',
    tombstoneCause: 'silo-deleted',
  });

  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.discarded, 1);
  assert.equal(summary.attempted, 0);
  assert.equal(downloads, 0, 'no deferred avatar download runs');
  assert.equal(uploader.uploads.length, 0, 'no upload runs');
  assert.equal(await w.repo.getAvatarJob(author.id), undefined, 'the orphaned job is removed');
  const authorAfter = await authorOf(w);
  assert.equal(authorAfter.avatarUrl, undefined);
  assert.equal(authorAfter.avatarVersion, 1, 'the failed job leaves the author avatar version alone');
  const interactionAfter = await interactionOf(w);
  assert.equal(interactionAfter.authorAvatarUrl, undefined);
  assert.equal(interactionAfter.avatarVersion, 1);
  assert.equal(deliveries(w), 1, 'no avatar work ever redelivers');
});

test('a successful download transitions the same job row in place to upload before an upload failure, keeping its id and snapshot version', async () => {
  const bytes = pngBytes(95);
  let failUpload = true;
  const uploader: FakeUploader = new FakeUploader(async (input) => {
    if (failUpload) {
      throw new Error('storage temporarily unavailable');
    }
    return { url: uploader.publicUrl(input.key) };
  });
  const extension = fakeExtension({
    id: 'fake',
    items: [postItem({ avatar: descriptorAvatar('https://silo.example/avatars/in-place') })],
    fetchAvatar: async () => ({ kind: 'bytes', bytes }),
  });
  const w = await walkthrough({ extension, avatarStorage: uploader });
  await w.pipeline.recordPoll(w.account.id);
  const downloadJob = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(downloadJob !== undefined);
  assert.equal(downloadJob.mode, 'download');
  const inspection = inspectAvatarImage(bytes);
  assert.ok(inspection.ok);
  if (!inspection.ok) return;

  const first = await w.pipeline.runAvatarJobs();
  assert.equal(first.attempted, 2);
  assert.equal(first.failed, 1, 'the download succeeded and the upload failed');
  assert.equal(first.discarded, 0);
  const uploadJob = await w.repo.getAvatarJob((await authorOf(w)).id);
  assert.ok(uploadJob !== undefined);
  assert.equal(uploadJob.id, downloadJob.id, 'the transition kept the job id');
  assert.equal(uploadJob.mode, 'upload');
  assert.equal(uploadJob.snapshotVersion, downloadJob.snapshotVersion);
  assert.equal(uploadJob.snapshotVersion, 1);
  assert.equal(uploadJob.descriptor, undefined, 'the download descriptor was cleared');
  assert.equal(uploadJob.attempts, 1, 'the upload attempt count restarted from the reset');
  assert.equal(uploadJob.contentHash, inspection.avatar.contentHash);
  assert.equal(uploadJob.mediaType, 'image/png');
  assert.deepEqual(Buffer.from(uploadJob.bytes ?? []), Buffer.from(bytes));
  assert.equal(uploadJob.nextAttemptAt.getTime(), w.clock.now().getTime() + 5_000);
  assert.equal(uploader.uploads.length, 1);
  assert.equal((await interactionOf(w)).authorAvatarUrl, undefined);
  assert.equal((await interactionOf(w)).avatarVersion, 1);

  w.clock.advance(5_000);
  failUpload = false;
  const second = await w.pipeline.runAvatarJobs();
  assert.equal(second.attempted, 1);
  assert.equal(second.succeeded, 1);
  assert.equal(uploader.uploads.length, 2);
  assert.equal((await interactionOf(w)).authorAvatarUrl, uploader.publicUrl(inspection.avatar.key));
  assert.equal(await w.repo.getAvatarJob((await authorOf(w)).id), undefined);
  assert.equal(deliveries(w), 1, 'neither the failed upload nor its recovery redelivered');
});
