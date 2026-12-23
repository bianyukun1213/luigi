import { test } from 'node:test';
import assert from 'node:assert/strict';

import { inspectAvatarImage } from '../../src/core/avatar.ts';
import type { AvatarUploader, AvatarUploadInput, AvatarUploadResult } from '../../src/core/avatar-storage.ts';
import { AvatarWorker } from '../../src/core/avatar-worker.ts';
import type { AvatarWorkerOptions } from '../../src/core/avatar-worker.ts';
import { SiloAccountAccess } from '../../src/core/silo-account-access.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { pngBytes } from '../support/fixtures/avatar-images.ts';
import {
  CollectingLogger,
  ControllableWait,
  FakeClock,
  deferred,
  one,
  settle,
} from '../support/doubles/test-doubles.ts';
import type { AvatarJobRecord } from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { testCredentialCipher } from '../support/harness/harness.ts';

/**
 * AvatarWorker's scheduling contract at its own seam: a started worker resumes
 * persisted due work, the next wait comes from the avatar job store capped by
 * the idle ceiling, `wake()` reaches the loop, failures log with the avatar
 * message, and stop resolves. The generic ScheduledLoop lifecycle lives in
 * scheduled-loop.test.ts; time here is a fake clock and a controllable wait.
 */

const START = '2026-01-01T00:00:00.000Z';
const INTERVAL_MS = 30_000;

/**
 * The real in-memory repository, observed at its public methods: a pass starts
 * when due jobs are listed, and the next target comes from `nextAvatarJobAt`.
 */
class ObservedRepository extends InMemoryRepository {
  passes = 0;
  allQueries = 0;
  dueQueries = 0;
  inFlightPasses = 0;
  mostInFlightPasses = 0;
  onPass: ((pass: number) => Promise<void> | void) | undefined;
  failPass: unknown;
  failDue: unknown;
  nextDueOverride: (() => Promise<Date | undefined> | Date | undefined) | undefined;

  override async listDueAvatarJobs(now: Date): Promise<AvatarJobRecord[]> {
    this.passes += 1;
    const pass = this.passes;
    this.inFlightPasses += 1;
    this.mostInFlightPasses = Math.max(this.mostInFlightPasses, this.inFlightPasses);
    try {
      await this.onPass?.(pass);
      if (this.failPass !== undefined) throw this.failPass;
      return await super.listDueAvatarJobs(now);
    } finally {
      this.inFlightPasses -= 1;
    }
  }

  override async listAllAvatarJobs(): Promise<AvatarJobRecord[]> {
    this.allQueries += 1;
    return await super.listAllAvatarJobs();
  }

  override async nextAvatarJobAt(): Promise<Date | undefined> {
    this.dueQueries += 1;
    if (this.failDue !== undefined) throw this.failDue;
    if (this.nextDueOverride !== undefined) return this.nextDueOverride();
    return super.nextAvatarJobAt();
  }
}

class RecordingUploader implements AvatarUploader {
  readonly uploads: AvatarUploadInput[] = [];

  async upload(input: AvatarUploadInput): Promise<AvatarUploadResult> {
    this.uploads.push({ ...input, bytes: Uint8Array.from(input.bytes) });
    return { url: this.publicUrl(input.key) };
  }

  publicUrl(key: string): string {
    return `https://avatars.example.test/${key}`;
  }
}

interface World {
  readonly repo: ObservedRepository;
  readonly clock: FakeClock;
  readonly uploader: RecordingUploader;
  readonly logger: CollectingLogger;
  readonly waits: ControllableWait;
  readonly interactionId: string;
  readonly authorId: string;
  readonly credentialCipher: ReturnType<typeof testCredentialCipher>;
  readonly accountAccess: SiloAccountAccess;
}

const image = pngBytes(31);
const inspection = inspectAvatarImage(image);
if (!inspection.ok) throw new Error('the fixture image must be a valid avatar');
const avatarImage = inspection.avatar;

async function world(): Promise<World> {
  const clock = new FakeClock(START);
  const repo = new ObservedRepository({ clock });
  const uploader = new RecordingUploader();
  const logger = new CollectingLogger();
  const waits = new ControllableWait();
  const credentialCipher = testCredentialCipher();
  const registry = new ExtensionRegistry();
  registry.register(fakeExtension({ id: 'fake' }));
  const account = await repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    credential: 'encrypted-credential',
  });
  const interaction = await repo.createInteraction({
    siloAccountId: account.id,
    siloItemId: 'avatar-item-1',
    type: 'in-reply-to',
    authorIdentity: '@bob@fake.example',
    body: 'A reply.',
    links: [],
    contentHash: 'content-hash',
    publishedAt: clock.now(),
  });
  const page = await repo.createSourcePage({
    interactionId: interaction.id,
    opaqueId: 'opaque-avatar-item-1',
    state: 'live',
  });
  assert.ok(page !== undefined);
  const author = await repo.createAuthor({
    extensionId: 'fake',
    authorNativeId: 'fake-native-1',
    authorIdentity: '@bob@fake.example',
  });
  await repo.updateInteraction({ ...interaction, authorId: author.id });
  const accountAccess = new SiloAccountAccess({
    repo,
    registry,
    credentialCipher,
    logger,
  });
  return {
    repo,
    clock,
    uploader,
    logger,
    waits,
    interactionId: interaction.id,
    authorId: author.id,
    credentialCipher,
    accountAccess,
  };
}

async function enqueueUpload(w: World, nextAttemptAt: Date): Promise<void> {
  await w.repo.replaceAvatarJob({
    authorId: w.authorId,
    mode: 'upload',
    bytes: image,
    mediaType: avatarImage.mediaType,
    contentHash: avatarImage.contentHash,
    snapshotVersion: 0,
    nextAttemptAt,
  });
}

function workerFor(w: World, overrides: Partial<AvatarWorkerOptions> = {}): AvatarWorker {
  return new AvatarWorker({
    repo: w.repo,
    uploader: w.uploader,
    accountAccess: w.accountAccess,
    clock: w.clock,
    logger: w.logger,
    idleSleepMs: INTERVAL_MS,
    waitUntil: w.waits.waitUntil,
    ...overrides,
  });
}

test('a started AvatarWorker resumes persisted due jobs immediately and waits at the next job time or its idle ceiling', async (t) => {
  const w = await world();
  await enqueueUpload(w, w.clock.now());
  const worker = workerFor(w);
  t.after(() => worker.stop());

  worker.start();
  await settle();

  assert.equal(w.repo.passes, 1, 'the first pass ran without the clock advancing');
  assert.equal(w.uploader.uploads.length, 1, 'the due job was uploaded in that first pass');
  assert.equal(await w.repo.getAvatarJob(w.authorId), undefined, 'the completed job was removed');
  assert.equal(w.waits.calls.length, 1);
  assert.equal(
    w.waits.calls[0]?.at.toISOString(),
    '2026-01-01T00:00:30.000Z',
    'with no job left the full idle ceiling is the wait target',
  );

  await enqueueUpload(w, new Date(w.clock.now().getTime() + 4_000));
  worker.wake();
  await settle();
  assert.equal(w.repo.passes, 2, 'the wake ran a pass at once');
  assert.equal(w.uploader.uploads.length, 1, 'a job in the future is not attempted early');
  assert.equal(
    w.waits.calls[1]?.at.toISOString(),
    '2026-01-01T00:00:04.000Z',
    'a near next job time is honoured',
  );

  await w.waits.fire(w.clock);
  assert.equal(w.repo.passes, 3);
  assert.equal(w.uploader.uploads.length, 2, 'the job ran when its time arrived');
  assert.equal(
    w.waits.calls[2]?.at.toISOString(),
    '2026-01-01T00:00:34.000Z',
    'with nothing left the idle ceiling is measured from now',
  );

  await enqueueUpload(w, new Date(w.clock.now().getTime() + 60_000));
  worker.wake();
  await settle();
  assert.equal(w.repo.passes, 4);
  assert.equal(w.uploader.uploads.length, 2, 'a far future job is not attempted early');
  assert.equal(
    w.waits.calls[3]?.at.toISOString(),
    '2026-01-01T00:00:34.000Z',
    'a far next job time is capped at now plus the idle ceiling',
  );

  await worker.stop();
  assert.equal(w.waits.calls[3]?.signal.aborted, true, 'stop cancels the pending wait');
});

test('a past next job time waits the full idle interval instead of spinning', async (t) => {
  const w = await world();
  w.repo.nextDueOverride = () => new Date(w.clock.now().getTime() - 5_000);
  const worker = workerFor(w);
  t.after(() => worker.stop());

  worker.start();
  await settle();
  assert.equal(w.repo.passes, 1);
  assert.equal(w.waits.calls.length, 1);
  assert.equal(
    w.waits.calls[0]?.at.toISOString(),
    '2026-01-01T00:00:30.000Z',
    'a due time already in the past waits the full idle ceiling measured from now',
  );

  await worker.stop();
});

test('wake() during a wait runs newly enqueued due work at once', async (t) => {
  const w = await world();
  const worker = workerFor(w);
  t.after(() => worker.stop());

  worker.start();
  await settle();
  assert.equal(w.repo.passes, 1);
  assert.equal(w.uploader.uploads.length, 0);
  assert.equal(w.waits.calls.length, 1);
  const firstSignal = w.waits.calls[0]?.signal;
  assert.ok(firstSignal !== undefined);
  assert.equal(firstSignal.aborted, false);

  await enqueueUpload(w, w.clock.now());
  worker.wake();
  assert.equal(firstSignal.aborted, true, 'the pending wait is cancelled');
  await settle();
  assert.equal(w.repo.passes, 2, 'the wake ran a pass without the clock reaching the target');
  assert.equal(w.uploader.uploads.length, 1, 'the due work enqueued during the wait ran immediately');
  assert.equal(await w.repo.getAvatarJob(w.authorId), undefined, 'the completed job was removed');
  assert.equal(w.waits.calls.length, 2, 'the loop waits again after that pass');
  assert.equal(w.waits.calls[1]?.at.toISOString(), '2026-01-01T00:00:30.000Z');

  await worker.stop();
});

test('a forced wake and a forced runOnce process a future job at once, while an ordinary wake leaves it waiting', async (t) => {
  const w = await world();
  const future = new Date(w.clock.now().getTime() + 60_000);
  await enqueueUpload(w, future);
  const worker = workerFor(w);
  t.after(() => worker.stop());

  worker.start();
  await settle();
  assert.equal(w.repo.passes, 1);
  assert.equal(w.repo.allQueries, 0, 'the startup pass listed due jobs only');
  assert.equal(w.uploader.uploads.length, 0, 'the future job is not attempted by the startup pass');

  worker.wake();
  await settle();
  assert.equal(w.repo.passes, 2);
  assert.equal(w.repo.allQueries, 0);
  assert.equal(w.uploader.uploads.length, 0, 'an ordinary wake leaves the future job alone');
  assert.equal((await w.repo.getAvatarJob(w.authorId))?.nextAttemptAt.toISOString(), future.toISOString());

  worker.wake({ force: true });
  await settle();
  assert.equal(w.repo.allQueries, 1, 'the forced wake listed every queued job');
  assert.equal(w.uploader.uploads.length, 1, 'the future job was attempted without waiting');
  assert.equal(await w.repo.getAvatarJob(w.authorId), undefined, 'the completed job was removed');

  await enqueueUpload(w, new Date(w.clock.now().getTime() + 120_000));
  const summary = await worker.runOnce({ force: true });
  assert.equal(w.repo.allQueries, 2, 'a forced runOnce also lists every queued job');
  assert.equal(summary.attempted, 1);
  assert.equal(summary.succeeded, 1);
  assert.equal(summary.failed, 0);
  assert.equal(summary.discarded, 0);
  assert.equal(summary.skipped, 0);
  assert.equal(w.uploader.uploads.length, 2);
  assert.equal(await w.repo.getAvatarJob(w.authorId), undefined);

  await worker.stop();
});

test('a wake during an avatar pass runs exactly one follow-up pass and passes never overlap', async (t) => {
  const w = await world();
  const gates = [deferred(), deferred()];
  w.repo.onPass = async (pass) => {
    const gate = gates[pass - 1];
    if (gate !== undefined) await gate.promise;
  };
  const worker = workerFor(w);
  t.after(() => worker.stop());

  worker.start();
  await settle();
  assert.equal(w.repo.passes, 1);
  worker.wake();
  worker.wake();
  worker.wake();
  assert.equal(w.repo.passes, 1, 'no pass starts alongside the one in flight');
  assert.equal(w.waits.calls.length, 0);

  gates[0]?.resolve();
  await settle();
  assert.equal(w.repo.passes, 2, 'the in-flight pass is followed by exactly one more');
  assert.equal(w.waits.calls.length, 0, 'the follow-up pass starts without waiting');

  gates[1]?.resolve();
  await settle();
  assert.equal(w.repo.passes, 2, 'repeated wakes collapse into that one follow-up');
  assert.equal(w.repo.mostInFlightPasses, 1, 'passes never overlap');
  assert.equal(w.waits.calls.length, 1, 'the loop waits again after the follow-up pass');

  await worker.stop();
});

test('wake before start and after stop is harmless', async (t) => {
  const w = await world();
  const worker = workerFor(w);
  t.after(() => worker.stop());

  worker.wake();
  await settle();
  assert.equal(w.repo.passes, 0, 'a wake before start runs nothing');
  assert.equal(w.waits.calls.length, 0, 'and creates no wait');

  worker.start();
  await settle();
  assert.equal(w.repo.passes, 1);
  const stopped = worker.stop();
  worker.wake();
  await stopped;
  await settle();
  assert.equal(w.repo.passes, 1, 'a wake after stop starts no pass');
  assert.equal(w.waits.calls.length, 1, 'and creates no new wait');
});

test('a failed avatar pass logs an avatar pass failed with the error text and the loop continues after the idle wait', async (t) => {
  const w = await world();
  w.repo.failPass = new Error('the avatar store is busy');
  const worker = workerFor(w);
  t.after(() => worker.stop());

  worker.start();
  await settle();

  const failure = one(w.logger.entries, 'an avatar pass failed');
  assert.equal(failure.level, 'error');
  assert.deepEqual(failure.data, { error: 'Error: the avatar store is busy' });
  assert.equal(w.repo.dueQueries, 0, 'the due query is skipped for the failed iteration');
  assert.equal(w.waits.calls.length, 1);
  assert.equal(
    w.waits.calls[0]?.at.toISOString(),
    '2026-01-01T00:00:30.000Z',
    'the failed iteration waits the full idle interval',
  );

  w.repo.failPass = undefined;
  w.repo.nextDueOverride = () => new Date(w.clock.now().getTime() + 4_000);
  await w.waits.fire(w.clock);
  assert.equal(w.repo.passes, 2, 'the loop kept running after the failure');
  assert.equal(w.repo.dueQueries, 1, 'the next successful pass queries its due time again');
  assert.equal(w.logger.entries.length, 1, 'the successful pass logs nothing');
  assert.equal(w.waits.calls[1]?.at.toISOString(), '2026-01-01T00:00:34.000Z');

  await worker.stop();
});

test('a failed avatar due query logs an avatar pass failed and falls back to the idle wait', async (t) => {
  const w = await world();
  let queries = 0;
  w.repo.nextDueOverride = () => {
    queries += 1;
    if (queries === 1) throw new Error('the avatar due query failed');
    return new Date(w.clock.now().getTime() + 4_000);
  };
  const worker = workerFor(w);
  t.after(() => worker.stop());

  worker.start();
  await settle();

  const failure = one(w.logger.entries, 'an avatar pass failed');
  assert.equal(failure.level, 'error');
  assert.deepEqual(failure.data, { error: 'Error: the avatar due query failed' });
  assert.equal(w.repo.passes, 1);
  assert.equal(w.repo.dueQueries, 1);
  assert.equal(w.waits.calls.length, 1);
  assert.equal(
    w.waits.calls[0]?.at.toISOString(),
    '2026-01-01T00:00:30.000Z',
    'a failed due query falls back to the idle interval',
  );

  await w.waits.fire(w.clock);
  assert.equal(w.repo.passes, 2, 'the loop kept running after the failed due query');
  assert.equal(w.repo.dueQueries, 2);
  assert.equal(w.logger.entries.length, 1);
  assert.equal(w.waits.calls[1]?.at.toISOString(), '2026-01-01T00:00:34.000Z');

  await worker.stop();
});

test('stop cancels the pending wait and starts no further pass', async (t) => {
  const w = await world();
  const worker = workerFor(w);
  t.after(() => worker.stop());

  worker.start();
  await settle();
  assert.equal(w.repo.passes, 1);
  const pending = w.waits.calls[0];
  assert.ok(pending !== undefined);

  await worker.stop();
  assert.equal(pending.signal.aborted, true, 'the pending wait was cancelled');
  assert.equal(w.repo.passes, 1, 'stop starts no further pass');
  assert.equal(w.waits.calls.length, 1, 'stop creates no new wait');
});

test('stop during an avatar pass waits for it to settle and starts nothing more', async (t) => {
  const w = await world();
  const gate = deferred();
  w.repo.onPass = async () => {
    await gate.promise;
  };
  const worker = workerFor(w);
  t.after(() => worker.stop());

  worker.start();
  await settle();
  assert.equal(w.repo.passes, 1);

  let stopped = false;
  const stopping = worker.stop().then(() => {
    stopped = true;
  });
  await settle();
  assert.equal(stopped, false, 'stop waits for the in-flight pass');

  gate.resolve();
  await stopping;
  assert.equal(stopped, true);
  assert.equal(w.repo.passes, 1, 'no second pass started after stop');
  assert.equal(w.repo.dueQueries, 0, 'no due query ran after the stopping pass');
  assert.equal(w.waits.calls.length, 0, 'no wait was started after stop');
});

test('an external abort behaves like stop and prevents the worker starting again', async () => {
  const w = await world();
  const external = new AbortController();
  const worker = workerFor(w, { signal: external.signal });

  worker.start();
  await settle();
  assert.equal(w.repo.passes, 1);
  const pending = w.waits.calls[0];
  assert.ok(pending !== undefined);

  external.abort();
  await settle();
  assert.equal(pending.signal.aborted, true, 'the external abort cancelled the wait');
  await worker.stop();
  assert.equal(w.repo.passes, 1, 'no pass ran after the external abort');

  worker.start();
  await settle();
  assert.equal(w.repo.passes, 1, 'an externally aborted worker cannot start again');
  assert.equal(w.waits.calls.length, 1, 'and creates no new wait');

  const pre = await world();
  const preAborted = workerFor(pre, { signal: AbortSignal.abort() });
  preAborted.start();
  await settle();
  assert.equal(pre.repo.passes, 0, 'a worker constructed with an aborted signal never starts');
  assert.equal(pre.waits.calls.length, 0);
  await preAborted.stop();
});

test('a stopped AvatarWorker can be started again', async (t) => {
  const w = await world();
  const worker = workerFor(w);
  t.after(() => worker.stop());

  worker.start();
  await settle();
  assert.equal(w.repo.passes, 1);
  assert.equal(w.waits.calls.length, 1);

  await worker.stop();
  worker.start();
  await settle();
  assert.equal(w.repo.passes, 2, 'restart runs a pass immediately');
  assert.equal(w.waits.calls.length, 2, 'and waits again');

  await worker.stop();
});

test('an upload job for an extension absent from the startup registry is preserved and resumes when registered', async () => {
  const w = await world();
  await enqueueUpload(w, w.clock.now());

  const absentRegistry = new ExtensionRegistry();
  const absentAccess = new SiloAccountAccess({
    repo: w.repo,
    registry: absentRegistry,
    credentialCipher: w.credentialCipher,
    logger: w.logger,
  });
  const skipped = await workerFor(w, { accountAccess: absentAccess }).runOnce();
  assert.deepEqual(skipped, { attempted: 0, succeeded: 0, failed: 0, discarded: 0, skipped: 1 });
  assert.equal(w.uploader.uploads.length, 0, 'a disabled extension performs no avatar work');
  assert.ok(
    (await w.repo.getAvatarJob(w.authorId)) !== undefined,
    'the upload job and its stored bytes stay queued for a later enabled start',
  );

  const forced = await workerFor(w, { accountAccess: absentAccess }).runOnce({ force: true });
  assert.equal(forced.skipped, 1, 'a forced pass also preserves the job');
  assert.equal(w.uploader.uploads.length, 0);

  const enabledRegistry = new ExtensionRegistry();
  enabledRegistry.register(fakeExtension({ id: 'fake' }));
  const enabledAccess = new SiloAccountAccess({
    repo: w.repo,
    registry: enabledRegistry,
    credentialCipher: w.credentialCipher,
    logger: w.logger,
  });
  const resumed = await workerFor(w, { accountAccess: enabledAccess }).runOnce();
  assert.equal(resumed.succeeded, 1);
  assert.equal(resumed.discarded, 0);
  assert.equal(w.uploader.uploads.length, 1, 'registering the extension resumes the retained upload');
  assert.equal(await w.repo.getAvatarJob(w.authorId), undefined);
});
