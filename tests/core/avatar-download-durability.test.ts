import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { renderSourcePageHtml } from '../../src/http/source-page-renderer.ts';
import type { AvatarUploader, AvatarUploadInput } from '../../src/core/avatar-storage.ts';
import { inspectAvatarImage } from '../../src/core/avatar.ts';
import { Pipeline } from '../../src/core/pipeline.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { pngBytes } from '../support/fixtures/avatar-images.ts';
import { countingIds, item, link, testCredentialCipher } from '../support/harness/harness.ts';
import { attributeOf, elementsWithClass } from '../support/assertions/html-dom.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  CollectingLogger,
  FakeClock,
  ScriptedTransport,
  stubFetch,
} from '../support/doubles/test-doubles.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';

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

const DOWNLOAD_ITEM = item({
  id: 'durable-reply',
  classified: 'in-reply-to',
  nativeId: 'fake-native-1',
  body: 'A reply whose avatar downloads later.',
  links: [link('https://own.example/post/1')],
  profile: {
    displayName: 'Bob B.',
    handle: '@bob@fake.example',
    profileUrl: 'https://fake.example/@bob',
    avatar: { kind: 'descriptor', descriptor: 'https://silo.example/avatars/bob' },
  },
});

test('a pending download job survives SQLite close and reopen, retries with backoff, then transitions in place to upload and renders the avatar without redelivery', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-avatar-download-durable-'));
  const dataDirectory = join(directory, 'data');
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(directory);
  });

  const clock = new FakeClock('2026-03-01T00:00:00.000Z');
  const logger = new CollectingLogger();
  const transport = new ScriptedTransport();
  const uploader = new FakeUploader();
  const bytes = pngBytes(93);
  let failing = true;
  const credentialsSeen: string[] = [];
  const extension = fakeExtension({
    id: 'fake',
    items: [DOWNLOAD_ITEM],
    fetchAvatar: async (_ctx, _identity, _authorIdentity, descriptor, credential) => {
      credentialsSeen.push(`${descriptor}|${credential}`);
      if (failing) throw new Error('the silo temporarily answered 503');
      return { kind: 'bytes', bytes };
    },
  });
  const registry = new ExtensionRegistry();
  registry.register(extension);
  const cipher = testCredentialCipher();

  const firstRepo = new SqliteRepository({
    dataDirectory,
    clock,
    newId: countingIds('rec-a'),
  });
  opened.push(firstRepo);
  const firstPipeline = new Pipeline({
    repo: firstRepo,
    registry,
    transport,
    credentialCipher: cipher,
    sourcePageRenderer: renderSourcePageHtml,
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger,
    fetch: stubFetch(),
    avatarStorage: uploader,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await firstPipeline.connectAccount({
    extensionId: 'fake',
    credential: 'first-credential',
  });
  const poll = await firstPipeline.recordPoll(account.id);
  assert.equal(poll.created, 1);
  assert.equal(transport.requests.length, 1);
  const interaction = await firstRepo.findInteractionBySiloItem(account.id, 'durable-reply');
  assert.ok(interaction !== undefined);
  const author = await firstRepo.findAuthorByNativeId('fake', 'fake-native-1');
  assert.ok(author !== undefined);
  const page = await firstRepo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const before = await firstPipeline.renderSourcePage(page.opaqueId);
  assert.ok(before !== undefined);
  assert.equal(before.html.includes('<img'), false);

  const failed = await firstPipeline.runAvatarJobs();
  assert.equal(failed.attempted, 1);
  assert.equal(failed.failed, 1);
  const pending = await firstRepo.getAvatarJob(author.id);
  assert.ok(pending !== undefined);
  assert.equal(pending.mode, 'download');
  assert.equal(pending.attempts, 1);
  assert.equal(pending.nextAttemptAt.getTime(), clock.now().getTime() + 5_000);
  assert.equal(pending.descriptor, 'https://silo.example/avatars/bob');
  await firstRepo.close();

  // A brand new repository and pipeline resume from SQLite after the backoff.
  clock.advance(5_000);
  const secondRepo = new SqliteRepository({
    dataDirectory,
    clock,
    newId: countingIds('rec-b'),
  });
  opened.push(secondRepo);
  const reopenedJob = await secondRepo.getAvatarJob(author.id);
  assert.ok(reopenedJob !== undefined);
  assert.equal(reopenedJob.id, pending.id);
  assert.equal(reopenedJob.mode, 'download');
  assert.equal(reopenedJob.attempts, 1);
  assert.equal(reopenedJob.descriptor, 'https://silo.example/avatars/bob');
  assert.equal(reopenedJob.lastError, pending.lastError);
  const reopenedInteraction = await secondRepo.getInteraction(interaction.id);
  assert.ok(reopenedInteraction !== undefined);
  assert.equal(reopenedInteraction.avatarVersion, 1);

  const secondPipeline = new Pipeline({
    repo: secondRepo,
    registry,
    transport,
    credentialCipher: cipher,
    sourcePageRenderer: renderSourcePageHtml,
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger,
    fetch: stubFetch(),
    avatarStorage: uploader,
    mintOpaqueId: countingIds('opaque-b'),
  });
  failing = false;
  const recovered = await secondPipeline.runAvatarJobs();
  assert.equal(recovered.attempted, 2, 'download then upload in the same pass');
  assert.equal(recovered.succeeded, 1);
  assert.equal(recovered.failed, 0);
  assert.deepEqual(credentialsSeen, [
    'https://silo.example/avatars/bob|first-credential',
    'https://silo.example/avatars/bob|first-credential',
  ]);
  assert.equal(uploader.uploads.length, 1);
  const inspection = inspectAvatarImage(bytes);
  assert.ok(inspection.ok);
  if (!inspection.ok) return;
  const storedAfter = await secondRepo.getInteraction(interaction.id);
  assert.ok(storedAfter !== undefined);
  assert.equal(storedAfter.authorAvatarUrl, uploader.publicUrl(inspection.avatar.key));
  assert.equal(storedAfter.avatarVersion, 1, 'the in-place transition kept the snapshot version');
  assert.equal(await secondRepo.getAvatarJob(author.id), undefined);
  assert.equal((await secondRepo.getAuthor(author.id))?.avatarUrl, uploader.publicUrl(inspection.avatar.key));
  assert.equal((await secondRepo.getAuthor(author.id))?.avatarVersion, 1);

  const after = await secondPipeline.renderSourcePage(page.opaqueId);
  assert.ok(after !== undefined);
  assert.notEqual(after.etag, before.etag, 'the page ETag changed after recovery');
  const photos = elementsWithClass(after.html, 'u-photo');
  assert.equal(photos.length, 1, 'the recovered avatar renders as the u-photo');
  assert.equal(
    attributeOf(photos[0]!, 'src'),
    uploader.publicUrl(inspection.avatar.key),
  );
  assert.equal(transport.requests.length, 1, 'recovery and restart never redeliver the Webmention');
  const targetPage = await secondRepo.findSourcePageByOpaqueId(page.opaqueId);
  assert.ok(targetPage !== undefined);
  const targets = await secondRepo.listTargets(targetPage.id);
  assert.equal(targets.length, 1);
  assert.equal(targets[0]?.state, 'sent');
  assert.equal(targets[0]?.attempts, 1);

  const messages = logger.messages();
  for (const message of [
    'avatar job enqueued',
    'avatar download attempted',
    'avatar download failed',
    'avatar download recovered',
    'avatar upload attempted',
    'avatar upload recovered',
  ]) {
    assert.ok(messages.includes(message), `logged ${message}`);
  }
  assert.equal(JSON.stringify(logger.entries).includes('first-credential'), false);
});
