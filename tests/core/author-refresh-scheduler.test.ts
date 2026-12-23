import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AuthorProfileResult, ExtensionContext, SiloIdentity } from '../../src/extension/interface.ts';
import { SiloError } from '../../src/extension/interface.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import type { FakeExtension, FakeItem } from '../support/doubles/fake-extension.ts';
import { countingIds, item, link, testCredentialCipher, walkthrough } from '../support/harness/harness.ts';
import type { Walkthrough } from '../support/harness/harness.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  CollectingLogger,
  ControllableWait,
  FakeClock,
  deferred,
  settle,
} from '../support/doubles/test-doubles.ts';
import type { Repository } from '../../src/repository/interface.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import {
  AUTHOR_REFRESH_INTERVAL_MS,
  AUTHOR_REFRESH_RETRY_MAX_MS,
  authorRefreshRetryDelayMs,
} from '../../src/core/author-refresh.ts';
import type { AuthorRefreshTickOptions, AuthorRefreshTickReport } from '../../src/core/author-refresh.ts';
import { AuthorRefreshScheduler } from '../../src/core/author-refresh-scheduler.ts';

/**
 * Ticket 07: automatic author refresh driven by one due-driven ScheduledLoop.
 * Due state, eligibility, account choice, account and author concurrency,
 * retry-after hints, backoff and unavailable handling all live in
 * AuthorRefreshService; the loop only carries wake timing.
 */

const START = '2026-01-01T00:00:00.000Z';

const BOB_NATIVE = 'bob-native';
const BOB_IDENTITY = 'fake:bob';
const CAROL_NATIVE = 'carol-native';
const CAROL_IDENTITY = 'fake:carol';
const DAVE_NATIVE = 'dave-native';
const DAVE_IDENTITY = 'fake:dave';

const BOB_PROFILE = {
  displayName: 'Bob B.',
  handle: '@bob@fake.example',
  profileUrl: 'https://fake.example/@bob',
};
const CAROL_PROFILE = {
  displayName: 'Carol C.',
  handle: '@carol@fake.example',
  profileUrl: 'https://fake.example/@carol',
};
const DAVE_PROFILE = {
  displayName: 'Dave D.',
  handle: '@dave@fake.example',
  profileUrl: 'https://fake.example/@dave',
};

function authorItem(
  id: string,
  nativeId: string,
  identity: string,
  profile: Record<string, unknown>,
): FakeItem {
  return item({
    id,
    classified: 'in-reply-to',
    nativeId,
    author: identity,
    links: [link(`https://own.example/post/${id}`)],
    body: `Reply ${id}`,
    profile,
  });
}

function bobItem(id: string): FakeItem {
  return authorItem(id, BOB_NATIVE, BOB_IDENTITY, BOB_PROFILE);
}

function carolItem(id = 'carol-1'): FakeItem {
  return authorItem(id, CAROL_NATIVE, CAROL_IDENTITY, CAROL_PROFILE);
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
  readonly clock: FakeClock;
  readonly lookups: LookupCall[];
  readonly scheduler: AuthorRefreshScheduler;
  setLookup(next: Lookup): void;
  setItems(items: readonly FakeItem[]): void;
  author(nativeId?: string): Promise<Awaited<ReturnType<Repository['getAuthor']>>>;
  nextDue(): Promise<Date | undefined>;
  tick(now?: Date, options?: AuthorRefreshTickOptions): Promise<AuthorRefreshTickReport>;
}

async function setup(options: {
  items?: readonly FakeItem[];
  lookup?: Lookup;
  random?: () => number;
  repo?: Repository;
  clock?: FakeClock;
  batchSize?: number;
  concurrency?: number;
  idleSleepMs?: number;
  waits?: ControllableWait;
  logger?: CollectingLogger;
  extension?: FakeExtension;
} = {}): Promise<Fixture> {
  const clock = options.clock ?? new FakeClock(START);
  const lookups: LookupCall[] = [];
  let lookup: Lookup = options.lookup ?? (() => ({ kind: 'ok', profile: BOB_PROFILE }));
  const extension =
    options.extension ??
    fakeExtension({
      id: 'fake',
      items: options.items ?? [],
      fetchAuthorProfile: async (ctx, identity, authorNativeId, credential) => {
        const call = { ctx, identity, nativeId: authorNativeId, credential };
        lookups.push(call);
        return lookup(call);
      },
    });
  const w = await walkthrough({
    extension,
    clock,
    ...(options.repo === undefined ? {} : { repo: options.repo }),
    ...(options.random === undefined ? {} : { random: options.random }),
    ...(options.batchSize === undefined ? {} : { authorRefreshBatchSize: options.batchSize }),
    ...(options.concurrency === undefined
      ? {}
      : { authorRefreshConcurrency: options.concurrency }),
  });
  const scheduler = new AuthorRefreshScheduler({
    authorRefresh: w.pipeline.authorRefresh,
    clock,
    logger: options.logger ?? w.logger,
    waitUntil: options.waits?.waitUntil,
    ...(options.idleSleepMs === undefined ? {} : { idleSleepMs: options.idleSleepMs }),
  });
  return {
    w,
    extension,
    clock,
    lookups,
    scheduler,
    setLookup(next) {
      lookup = next;
    },
    setItems(items) {
      extension.setItems(items);
    },
    async author(nativeId = BOB_NATIVE) {
      return w.repo.findAuthorByNativeId('fake', nativeId);
    },
    nextDue() {
      return w.pipeline.authorRefresh.nextDueAt();
    },
    tick(now?: Date, options?: AuthorRefreshTickOptions) {
      return w.pipeline.authorRefresh.tick(now ?? clock.now(), options);
    },
  };
}

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function ok(profile: Record<string, unknown>): AuthorProfileResult {
  return { kind: 'ok', profile };
}

async function setDue(f: Fixture, due: Date, nativeId = BOB_NATIVE): Promise<void> {
  const author = await f.author(nativeId);
  assert.ok(author !== undefined);
  await f.w.repo.setAuthorRefreshState(author.id, { ...author.refresh, nextDueAt: due });
}

async function dueOf(f: Fixture, nativeId = BOB_NATIVE): Promise<Date> {
  const author = await f.author(nativeId);
  assert.ok(author?.refresh.nextDueAt !== undefined);
  return author.refresh.nextDueAt;
}

test('a due author is refreshed once, the next due time is persisted now plus 24 hours with jitter, and an author not yet due is left alone', async () => {
  const f = await setup({
    items: [bobItem('reply-1')],
    random: () => 0.5,
  });
  await f.w.pipeline.recordPoll(f.w.account.id);
  const bob = await f.author();
  assert.ok(bob !== undefined);
  assert.equal(
    (await f.nextDue())?.getTime(),
    new Date(START).getTime() + AUTHOR_REFRESH_INTERVAL_MS,
  );

  // A not-yet-due author is not refreshed by a pass.
  const early = await f.tick(f.clock.now());
  assert.equal(f.lookups.length, 0);
  assert.equal(early.attempted.length, 0);
  assert.equal((await f.author())?.refresh.nextDueAt?.getTime(), bob.refresh.nextDueAt?.getTime());

  // At the persisted due time the scheduled pass refreshes the author.
  const due = await dueOf(f);
  f.clock.set(due);
  const ticked = await f.tick(due);
  assert.equal(ticked.attempted.length, 1);
  assert.equal(f.lookups.length, 1, 'a due author makes one lookup');
  assert.equal(f.lookups[0]?.nativeId, BOB_NATIVE);
  const refreshed = await f.author();
  assert.equal(refreshed?.refresh.lastSuccessAt?.getTime(), due.getTime());
  assert.equal(
    refreshed?.refresh.nextDueAt?.getTime(),
    due.getTime() + AUTHOR_REFRESH_INTERVAL_MS,
    'success sets next due to now plus 24 hours (fixed random sample 0.5)',
  );
});

test('scheduled jitter stays inside the lower and upper ten percent bounds and is persisted on the author record', async () => {
  const lower = await setup({ items: [bobItem('reply-1')], random: () => 0 });
  await lower.w.pipeline.recordPoll(lower.w.account.id);
  const lowerDue = await dueOf(lower);
  lower.clock.set(lowerDue);
  await lower.tick(lowerDue);
  const lowerAuthor = await lower.author();
  assert.equal(
    lowerAuthor?.refresh.nextDueAt?.getTime(),
    lowerDue.getTime() + Math.round(AUTHOR_REFRESH_INTERVAL_MS * 0.9),
    'random 0 gives the lower bound of 21.6 hours',
  );

  const upper = await setup({ items: [bobItem('reply-1')], random: () => 1 });
  await upper.w.pipeline.recordPoll(upper.w.account.id);
  const upperDue = await dueOf(upper);
  upper.clock.set(upperDue);
  await upper.tick(upperDue);
  const upperAuthor = await upper.author();
  assert.equal(
    upperAuthor?.refresh.nextDueAt?.getTime(),
    upperDue.getTime() + Math.round(AUTHOR_REFRESH_INTERVAL_MS * 1.1),
    'random 1 gives the upper bound of 26.4 hours',
  );
});

test('the scheduler is one due-driven ScheduledLoop: a far due time is capped by the idle ceiling, a near due time is honoured, wake runs a pass, and stop cancels the wait', async () => {
  const waits = new ControllableWait();
  const clock = new FakeClock(START);
  const f = await setup({
    items: [bobItem('reply-1')],
    clock,
    waits,
    idleSleepMs: 30_000,
    random: () => 0.5,
  });
  await f.w.pipeline.recordPoll(f.w.account.id);
  const scheduler = new AuthorRefreshScheduler({
    authorRefresh: f.w.pipeline.authorRefresh,
    clock,
    logger: f.w.logger,
    waitUntil: waits.waitUntil,
    idleSleepMs: 30_000,
  });
  scheduler.start();
  await settle();

  assert.equal(f.lookups.length, 0, 'the first immediate pass does not refresh an author before its due time');
  assert.equal(waits.calls.length, 1);
  assert.equal(
    waits.calls[0]?.at.getTime(),
    clock.now().getTime() + 30_000,
    'a due time 24 hours away is capped by the idle ceiling',
  );

  // Move the persisted due time near, then wake the loop: the immediate pass
  // is not due yet, and the next wait targets the exact near due time.
  const nearDue = new Date(clock.now().getTime() + 4_000);
  await setDue(f, nearDue);
  scheduler.wake();
  await settle();
  assert.equal(f.lookups.length, 0, 'the wake pass runs before the near due time');
  assert.equal(waits.calls.length, 2);
  assert.equal(waits.calls[1]?.at.getTime(), nearDue.getTime(), 'a near due time is honoured exactly');

  await waits.fire(clock);
  await settle();
  assert.equal(f.lookups.length, 1, 'the due author is refreshed when the wait fires');
  const refreshed = await f.author();
  assert.equal(refreshed?.refresh.lastSuccessAt?.getTime(), nearDue.getTime());
  assert.equal(
    refreshed?.refresh.nextDueAt?.getTime(),
    nearDue.getTime() + AUTHOR_REFRESH_INTERVAL_MS,
  );
  assert.equal(waits.calls.length, 3);
  assert.equal(
    waits.calls[2]?.at.getTime(),
    nearDue.getTime() + 30_000,
    'after success the next far due time is capped by the idle ceiling again',
  );

  await scheduler.stop();
  assert.equal(
    waits.calls[2]?.signal.aborted,
    true,
    'stop cancels the pending wait',
  );
  const calls = waits.calls.length;
  scheduler.wake();
  await settle();
  assert.equal(waits.calls.length, calls, 'wake after stop starts no pass or wait');
});

test('a restart on the same SQLite database resumes the persisted due time as the loop wait target', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-author-refresh-loop-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(directory);
  });
  const clock = new FakeClock(START);
  const dataDirectory = join(directory, 'data');
  const lookups: string[] = [];
  const extension = fakeExtension({
    id: 'fake',
    items: [bobItem('reply-1')],
    fetchAuthorProfile: async (_ctx, _identity, nativeId) => {
      lookups.push(nativeId);
      return ok(nativeId === BOB_NATIVE ? BOB_PROFILE : CAROL_PROFILE);
    },
  });

  const first = new SqliteRepository({
    dataDirectory,
    clock,
    newId: countingIds('rec'),
  });
  opened.push(first);
  const w1 = await walkthrough({
    extension,
    repo: first,
    clock,
    items: [bobItem('reply-1')],
    random: () => 0.5,
  });
  await w1.pipeline.recordPoll(w1.account.id);
  const before = await first.findAuthorByNativeId('fake', BOB_NATIVE);
  assert.ok(before?.refresh.nextDueAt !== undefined);
  const persistedDue = before.refresh.nextDueAt;
  assert.equal(persistedDue.getTime(), new Date(START).getTime() + AUTHOR_REFRESH_INTERVAL_MS);
  await first.close();

  const reopened = new SqliteRepository({
    dataDirectory,
    clock,
    newId: countingIds('rec2'),
  });
  opened.push(reopened);
  const w2 = await walkthrough({
    extension,
    repo: reopened,
    clock,
    items: [bobItem('reply-1')],
    random: () => 0.5,
  });
  const afterRestart = await reopened.findAuthorByNativeId('fake', BOB_NATIVE);
  assert.equal(afterRestart?.refresh.nextDueAt?.getTime(), persistedDue.getTime());

  const waits = new ControllableWait();
  const scheduler = new AuthorRefreshScheduler({
    authorRefresh: w2.pipeline.authorRefresh,
    clock,
    logger: w2.logger,
    waitUntil: waits.waitUntil,
    idleSleepMs: 48 * 60 * 60 * 1_000,
  });
  scheduler.start();
  await settle();
  assert.equal(lookups.length, 0, 'a restarted process does not refresh before the persisted due time');
  assert.equal(waits.calls.length, 1);
  assert.equal(
    waits.calls[0]?.at.getTime(),
    persistedDue.getTime(),
    'the wait target is the persisted due time, not a fresh 24 hours from startup',
  );

  await waits.fire(clock);
  await settle();
  assert.equal(lookups.length, 1);
  assert.equal(lookups[0], BOB_NATIVE);
  const refreshed = await reopened.findAuthorByNativeId('fake', BOB_NATIVE);
  assert.equal(refreshed?.refresh.lastSuccessAt?.getTime(), persistedDue.getTime());
  assert.equal(
    refreshed?.refresh.nextDueAt?.getTime(),
    persistedDue.getTime() + AUTHOR_REFRESH_INTERVAL_MS,
  );
  assert.equal(
    waits.calls[1]?.at.getTime(),
    persistedDue.getTime() + AUTHOR_REFRESH_INTERVAL_MS,
    'the next persisted due time also survives into the running loop',
  );
  await scheduler.stop();
});

test('automatic refresh skips an author whose source pages are all tombstones without touching its due time', async () => {
  const f = await setup({ items: [bobItem('reply-1')], random: () => 0.5 });
  await f.w.pipeline.recordPoll(f.w.account.id);
  const due = await dueOf(f);
  f.clock.set(due);

  // The poll no longer sees the item: its source page becomes a tombstone.
  f.setItems([]);
  await f.w.pipeline.recordPoll(f.w.account.id);
  const interaction = await f.w.repo.findInteractionBySiloItem(f.w.account.id, 'reply-1');
  assert.ok(interaction !== undefined);
  const page = await f.w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const requested = await f.w.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(requested?.statusCode, 200, 'the triggering request serves the stored snapshot');
  await settle();
  assert.equal((await f.w.pipeline.renderSourcePage(page.opaqueId))?.statusCode, 410);
  const ticked = await f.tick(due);
  assert.equal(f.lookups.length, 0, 'a tombstoned-only author causes no silo lookup');
  assert.equal(ticked.attempted.length, 0);
  assert.equal(await f.nextDue(), undefined, 'ineligible authors do not wake the loop');
  assert.equal(
    (await f.author())?.refresh.nextDueAt?.getTime(),
    due.getTime(),
    'skipping leaves the persisted due time and refresh state untouched',
  );
});

test('automatic refresh uses all usable accounts of the extension, preferring the earliest usable one, skipping unusable ones, and pausing only when none is usable', async () => {
  const f = await setup({ items: [bobItem('reply-1')], random: () => 0.5 });
  await f.w.pipeline.recordPoll(f.w.account.id);
  const due = await dueOf(f);
  f.clock.set(due);

  const second = await f.w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: 'fake:second', displayName: 'Second' },
    credential: f.w.credentialCipher.encrypt('second-credential'),
  });
  const brokenCipher = testCredentialCipher('ff'.repeat(32));
  const broken = await f.w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: 'fake:broken', displayName: 'Broken' },
    credential: brokenCipher.encrypt('broken-credential'),
  });

  // Earliest usable account answers first.
  await f.tick(due);
  assert.equal(f.lookups.length, 1);
  assert.equal(f.lookups[0]?.identity.accountId, f.w.account.identity.accountId);
  assert.equal(f.lookups[0]?.credential, 'a-credential');
  assert.equal(
    (await f.w.repo.getSiloAccount(broken.id))?.credentialError,
    undefined,
    'an unchosen account is neither decrypted nor marked',
  );

  // Disable the earliest: the next usable account answers for the shared author.
  await setDue(f, due);
  const firstAccount = (await f.w.repo.getSiloAccount(f.w.account.id))!;
  await f.w.repo.updateSiloAccount({ ...firstAccount, disabledAt: due });
  await f.tick(due);
  assert.equal(f.lookups.length, 2);
  assert.equal(f.lookups[1]?.identity.accountId, 'fake:second');
  assert.equal(f.lookups[1]?.credential, 'second-credential');

  // Disable the second too: the remaining candidate is undecryptable, so the
  // author is paused with no lookup and no refresh state change.
  await setDue(f, due);
  const secondAccount = (await f.w.repo.getSiloAccount(second.id))!;
  await f.w.repo.updateSiloAccount({ ...secondAccount, disabledAt: due });
  const beforePaused = await f.author();
  const paused = await f.tick(due);
  assert.equal(f.lookups.length, 2, 'no unusable account makes a silo request');
  assert.equal(paused.attempted.length, 0, 'a paused author is not attempted at all');
  assert.deepEqual(await f.author(), beforePaused, 'a paused author keeps its due time and bookkeeping');
  assert.equal(await f.nextDue(), undefined, 'a paused author does not wake the loop');
  const brokenAfter = await f.w.repo.getSiloAccount(broken.id);
  assert.ok(brokenAfter?.credentialError !== undefined, 'the undecryptable account is marked for reconnect');

  // Re-enabling the earliest account resumes the author at its persisted due time.
  const firstReloaded = (await f.w.repo.getSiloAccount(f.w.account.id))!;
  await f.w.repo.updateSiloAccount({ ...firstReloaded, disabledAt: undefined });
  assert.equal((await f.nextDue())?.getTime(), due.getTime());
  await f.tick(due);
  assert.equal(f.lookups.length, 3);
  assert.equal(f.lookups[2]?.identity.accountId, f.w.account.identity.accountId);
});

test('at most one refresh request is in flight per extension account even when several due authors share it', async () => {
  const f = await setup({
    items: [
      bobItem('bob-1'),
      carolItem('carol-1'),
      authorItem('dave-1', DAVE_NATIVE, DAVE_IDENTITY, DAVE_PROFILE),
    ],
    random: () => 0.5,
    concurrency: 4,
  });
  await f.w.pipeline.recordPoll(f.w.account.id);
  const due = await dueOf(f);
  f.clock.set(due);

  const resolvers: (() => void)[] = [];
  let active = 0;
  let mostActive = 0;
  f.setLookup(async (call) => {
    active += 1;
    mostActive = Math.max(mostActive, active);
    await new Promise<void>((resolve) => {
      resolvers.push(resolve);
    });
    active -= 1;
    const profile =
      call.nativeId === BOB_NATIVE ? BOB_PROFILE : call.nativeId === CAROL_NATIVE ? CAROL_PROFILE : DAVE_PROFILE;
    return ok(profile);
  });
  const ticking = f.tick(due);
  for (let index = 0; index < 3; index += 1) {
    await settle();
    assert.equal(f.lookups.length, index + 1, `lookup ${index + 1} started in order`);
    assert.equal(active, 1, 'only one lookup is active for the single shared account');
    assert.equal(mostActive, 1, 'no two lookups for the account overlap');
    resolvers[index]?.();
  }
  const report = await ticking;
  await settle();
  assert.equal(report.attempted.length, 3);
  assert.equal(report.attempted.every((summary) => summary.ok), true);
  assert.equal(f.lookups.length, 3, 'every due author was refreshed once');
  assert.equal(mostActive, 1);
});

test('one automatic pass processes a bounded batch of due authors and leaves the rest due for a later pass', async () => {
  const f = await setup({
    items: [
      bobItem('bob-1'),
      carolItem('carol-1'),
      authorItem('dave-1', DAVE_NATIVE, DAVE_IDENTITY, DAVE_PROFILE),
    ],
    random: () => 0.5,
    batchSize: 2,
  });
  await f.w.pipeline.recordPoll(f.w.account.id);
  const due = await dueOf(f);
  f.clock.set(due);
  f.setLookup((call) => {
    const profile =
      call.nativeId === BOB_NATIVE ? BOB_PROFILE : call.nativeId === CAROL_NATIVE ? CAROL_PROFILE : DAVE_PROFILE;
    return ok(profile);
  });

  const first = await f.tick(due);
  assert.equal(first.attempted.length, 2, 'the batch size bounds the work one pass starts');
  assert.equal(first.deferred, 1, 'the remaining eligible author is deferred');
  assert.equal(f.lookups.length, 2);
  assert.deepEqual(
    f.lookups.map((call) => call.nativeId),
    ['bob-native', 'carol-native'],
    'earliest due authors are processed first, with ties in stable author order',
  );
  const daveAfterFirst = await f.author(DAVE_NATIVE);
  assert.equal(daveAfterFirst?.refresh.lastSuccessAt, undefined);
  assert.equal(daveAfterFirst?.refresh.nextDueAt?.getTime(), due.getTime(), 'the deferred author stays due');

  const second = await f.tick(due);
  assert.equal(second.attempted.length, 1);
  assert.equal(second.deferred, 0);
  assert.equal(f.lookups.length, 3);
  assert.equal(f.lookups[2]?.nativeId, DAVE_NATIVE);
  assert.equal((await f.author(DAVE_NATIVE))?.refresh.lastSuccessAt?.getTime(), due.getTime());
});

test('automatic concurrency is bounded per pass even when each due author has its own account', async () => {
  const f = await setup({
    items: [
      bobItem('bob-1'),
      carolItem('carol-1'),
      authorItem('dave-1', DAVE_NATIVE, DAVE_IDENTITY, DAVE_PROFILE),
    ],
    random: () => 0.5,
    concurrency: 2,
  });
  await f.w.pipeline.recordPoll(f.w.account.id);
  for (const name of ['second', 'third']) {
    await f.w.repo.createSiloAccount({
      extensionId: 'fake',
      identity: { accountId: `fake:${name}`, displayName: name },
      credential: f.w.credentialCipher.encrypt(`${name}-credential`),
    });
  }
  const due = await dueOf(f);
  f.clock.set(due);

  const resolvers: (() => void)[] = [];
  let active = 0;
  let mostActive = 0;
  f.setLookup(async (call) => {
    active += 1;
    mostActive = Math.max(mostActive, active);
    await new Promise<void>((resolve) => {
      resolvers.push(resolve);
    });
    active -= 1;
    const profile =
      call.nativeId === BOB_NATIVE ? BOB_PROFILE : call.nativeId === CAROL_NATIVE ? CAROL_PROFILE : DAVE_PROFILE;
    return ok(profile);
  });
  const ticking = f.tick(due);
  await settle();
  assert.equal(f.lookups.length, 2, 'only the configured concurrency of lookups starts together');
  assert.equal(active, 2);
  assert.equal(mostActive, 2);
  resolvers[0]?.();
  await settle();
  assert.equal(f.lookups.length, 3, 'the third due author starts once a slot frees');
  assert.equal(mostActive, 2, 'the concurrency bound is never exceeded');
  resolvers[1]?.();
  resolvers[2]?.();
  const report = await ticking;
  assert.equal(report.attempted.length, 3);
  assert.equal(report.attempted.every((summary) => summary.ok), true);
  assert.equal(mostActive, 2);
});

test('a retryAfterMs hint raises the failing author persisted due time, cools its account for every author on it, and automatic work resumes after the hint', async () => {
  const f = await setup({
    items: [bobItem('bob-1'), carolItem('carol-1')],
    random: () => 0.5,
    concurrency: 1,
  });
  await f.w.pipeline.recordPoll(f.w.account.id);
  const due = await dueOf(f);
  f.clock.set(due);
  let first = true;
  f.setLookup((call) => {
    if (call.nativeId === BOB_NATIVE && first) {
      first = false;
      throw new SiloError('slow down', 429, 90_000);
    }
    return ok(call.nativeId === BOB_NATIVE ? BOB_PROFILE : CAROL_PROFILE);
  });

  const firstTick = await f.tick(due);
  assert.equal(f.lookups.length, 1, 'only one lookup before the rate limit stops the pass');
  assert.equal(firstTick.attempted[0]?.outcome, 'failed');
  const bobAfterFailure = await f.author();
  assert.equal(bobAfterFailure?.refresh.consecutiveFailures, 1);
  assert.equal(
    bobAfterFailure?.refresh.nextDueAt?.getTime(),
    due.getTime() + 90_000,
    'the author due time honours the longer retry-after hint',
  );
  const accountAfterFailure = await f.w.repo.getSiloAccount(f.w.account.id);
  assert.equal(
    accountAfterFailure?.refreshRetryAfterAt?.getTime(),
    due.getTime() + 90_000,
    'the retry-after hint is persisted on the account',
  );
  const carolAfterFailure = await f.author(CAROL_NATIVE);
  assert.equal(carolAfterFailure?.refresh.lastSuccessAt, undefined);
  assert.equal(carolAfterFailure?.refresh.nextDueAt?.getTime(), due.getTime());
  assert.equal(
    (await f.nextDue())?.getTime(),
    due.getTime() + 90_000,
    'the loop wake target waits for the account cooldown even when another author is already due',
  );

  // While the account is cooling, another due author on the same account is
  // not attempted, even though its own due time has arrived.
  f.clock.set(new Date(due.getTime() + 60_000));
  const coolingTick = await f.tick(new Date(due.getTime() + 60_000));
  assert.equal(coolingTick.attempted.length, 0);
  assert.equal(f.lookups.length, 1, 'no author is refreshed through a cooling account');
  assert.equal((await f.author(CAROL_NATIVE))?.refresh.lastSuccessAt, undefined);
  assert.equal((await f.nextDue())?.getTime(), due.getTime() + 90_000);

  // At the hint time automatic work resumes with normal backoff reset on success.
  const afterHint = new Date(due.getTime() + 90_000);
  f.clock.set(afterHint);
  const resumed = await f.tick(afterHint);
  assert.equal(f.lookups.length, 3, 'both the failing and the deferred author refresh after the hint');
  assert.equal(resumed.attempted.every((summary) => summary.ok), true);
  const bobAfterSuccess = await f.author();
  assert.equal(bobAfterSuccess?.refresh.consecutiveFailures, 0);
  assert.equal(bobAfterSuccess?.refresh.lastError, undefined);
  assert.equal(
    bobAfterSuccess?.refresh.nextDueAt?.getTime(),
    afterHint.getTime() + AUTHOR_REFRESH_INTERVAL_MS,
  );
  assert.equal((await f.author(CAROL_NATIVE))?.refresh.lastSuccessAt?.getTime(), afterHint.getTime());
});

test('automatic retries use the persisted exponential backoff, skip before each due time, and a success resets the backoff', async () => {
  const f = await setup({ items: [bobItem('bob-1')], random: () => 0.5 });
  await f.w.pipeline.recordPoll(f.w.account.id);
  const due = await dueOf(f);
  f.clock.set(due);
  let failing = true;
  f.setLookup(() => {
    if (failing) throw new SiloError('temporary outage', 503);
    return ok(BOB_PROFILE);
  });

  let expectedFailures = 0;
  let attemptAt = due;
  for (let step = 1; step <= 3; step += 1) {
    f.clock.set(attemptAt);
    // A tick just before the persisted due time does nothing.
    const early = new Date(attemptAt.getTime() - 1);
    const earlyReport = await f.tick(early);
    assert.equal(earlyReport.attempted.length, 0, `attempt ${step}: before due is skipped`);
    const before = f.lookups.length;
    await f.tick(attemptAt);
    expectedFailures += 1;
    assert.equal(f.lookups.length, before + 1, `attempt ${step}: one automatic lookup`);
    const author = await f.author();
    assert.equal(author?.refresh.consecutiveFailures, expectedFailures);
    const delay = authorRefreshRetryDelayMs(expectedFailures);
    assert.equal(
      author?.refresh.nextDueAt?.getTime(),
      attemptAt.getTime() + delay,
      `attempt ${step}: the persisted backoff is ${delay}ms from the stored failure count`,
    );
    attemptAt = new Date(attemptAt.getTime() + delay);
    assert.equal((await f.nextDue())?.getTime(), attemptAt.getTime());
  }
  assert.equal(authorRefreshRetryDelayMs(1), 60_000);
  assert.equal(authorRefreshRetryDelayMs(2), 120_000);
  assert.equal(authorRefreshRetryDelayMs(3), 240_000);
  assert.equal(authorRefreshRetryDelayMs(20), AUTHOR_REFRESH_RETRY_MAX_MS);

  failing = false;
  f.clock.set(attemptAt);
  const success = await f.tick(attemptAt);
  assert.equal(success.attempted.length, 1);
  assert.equal(success.attempted[0]?.outcome, 'unchanged');
  const reset = await f.author();
  assert.equal(reset?.refresh.consecutiveFailures, 0);
  assert.equal(reset?.refresh.lastError, undefined);
  assert.equal(reset?.refresh.lastSuccessAt?.getTime(), attemptAt.getTime());
  assert.equal(
    reset?.refresh.nextDueAt?.getTime(),
    attemptAt.getTime() + AUTHOR_REFRESH_INTERVAL_MS,
  );

  // After the reset, a new failure starts at one minute again.
  failing = true;
  const nextAttemptAt = new Date(attemptAt.getTime() + AUTHOR_REFRESH_INTERVAL_MS);
  f.clock.set(nextAttemptAt);
  await f.tick(nextAttemptAt);
  const afterReset = await f.author();
  assert.equal(afterReset?.refresh.consecutiveFailures, 1);
  assert.equal(
    afterReset?.refresh.nextDueAt?.getTime(),
    nextAttemptAt.getTime() + 60_000,
  );
});

test('an unavailable author is skipped by automatic refresh until a manual success clears the mark and resumes its schedule', async () => {
  const f = await setup({ items: [bobItem('bob-1')], random: () => 0.5 });
  await f.w.pipeline.recordPoll(f.w.account.id);
  const due = await dueOf(f);
  f.clock.set(due);
  f.setLookup(() => ({ kind: 'unavailable' }));

  const marked = await f.tick(due);
  assert.equal(marked.attempted[0]?.outcome, 'unavailable');
  assert.equal((await f.author())?.refresh.unavailableAt?.getTime(), due.getTime());
  assert.equal(await f.nextDue(), undefined, 'an unavailable author does not wake the loop');

  // Automatic passes never ask about the unavailable author again.
  f.clock.set(new Date(due.getTime() + 48 * 60 * 60 * 1_000));
  const skipped = await f.tick(f.clock.now());
  assert.equal(skipped.attempted.length, 0);
  assert.equal(f.lookups.length, 1);

  // A manual success bypasses the mark, clears it and sets a fresh jittered due time.
  f.setLookup(() => ok(BOB_PROFILE));
  const manualAt = f.clock.now();
  const manual = await f.w.pipeline.authorRefresh.refreshAuthor(
    (await f.author())!.id,
    'manual',
  );
  assert.equal(manual.ok, true);
  const recovered = await f.author();
  assert.equal(recovered?.refresh.unavailableAt, undefined);
  assert.equal(recovered?.refresh.lastSuccessAt?.getTime(), manualAt.getTime());
  assert.equal(
    recovered?.refresh.nextDueAt?.getTime(),
    manualAt.getTime() + AUTHOR_REFRESH_INTERVAL_MS,
  );
  assert.equal((await f.nextDue())?.getTime(), recovered?.refresh.nextDueAt?.getTime());

  // The automatic schedule resumes at the persisted due time.
  const resumedAt = recovered!.refresh.nextDueAt!;
  f.clock.set(resumedAt);
  const resumed = await f.tick(resumedAt);
  assert.equal(resumed.attempted.length, 1);
  assert.equal(resumed.attempted[0]?.trigger, 'scheduled');
  assert.equal(resumed.attempted[0]?.ok, true);
  assert.equal(f.lookups.length, 3);
});

test('an unavailable author resumes when an ordinary observation succeeds, and the next persisted due time drives automatic refresh', async () => {
  const f = await setup({ items: [bobItem('bob-1')], random: () => 0.5 });
  await f.w.pipeline.recordPoll(f.w.account.id);
  const due = await dueOf(f);
  f.clock.set(due);
  f.setLookup(() => ({ kind: 'unavailable' }));
  await f.tick(due);
  assert.equal((await f.author())?.refresh.unavailableAt?.getTime(), due.getTime());

  // A successful ordinary poll observation clears the mark and resumes the schedule.
  f.setItems([bobItem('bob-1')]);
  const observedAt = new Date(due.getTime() + 60_000);
  f.clock.set(observedAt);
  await f.w.pipeline.recordPoll(f.w.account.id);
  const observed = await f.author();
  assert.equal(observed?.refresh.unavailableAt, undefined);
  assert.equal(
    observed?.refresh.nextDueAt?.getTime(),
    observedAt.getTime() + AUTHOR_REFRESH_INTERVAL_MS,
  );
  assert.equal(f.lookups.length, 1, 'the poll itself is not an author refresh lookup');
  assert.equal((await f.nextDue())?.getTime(), observed?.refresh.nextDueAt?.getTime());

  f.setLookup(() => ok(BOB_PROFILE));
  const resumedAt = observed!.refresh.nextDueAt!;
  f.clock.set(resumedAt);
  const resumed = await f.tick(resumedAt);
  assert.equal(resumed.attempted.length, 1);
  assert.equal(resumed.attempted[0]?.trigger, 'scheduled');
  assert.equal(resumed.attempted[0]?.ok, true);
  assert.equal(f.lookups.length, 2);
});

test('a manual refresh meeting an in-flight scheduled refresh joins its result; automatic refresh joins a manual one; a later manual starts another', async () => {
  const f = await setup({ items: [bobItem('bob-1')], random: () => 0.5 });
  await f.w.pipeline.recordPoll(f.w.account.id);
  const due = await dueOf(f);
  f.clock.set(due);
  const bob = (await f.author())!;
  const firstStarted = deferred<void>();
  const firstGate = deferred<void>();
  let gated = true;
  f.setLookup(async () => {
    if (gated) {
      firstStarted.resolve();
      await firstGate.promise;
    }
    return ok(BOB_PROFILE);
  });

  // Scheduled refresh starts first; the manual request joins the same promise.
  const ticking = f.tick(due);
  await firstStarted.promise;
  const service = f.w.pipeline.authorRefresh;
  const manual = service.refreshAuthor(bob.id, 'manual');
  const manualAgain = service.refreshAuthor(bob.id, 'manual');
  assert.equal(manual, manualAgain, 'the manual refresh shares the scheduled in-flight promise');
  assert.equal(f.lookups.length, 1);
  firstGate.resolve();
  const [report, manualSummary] = await Promise.all([ticking, manual]);
  assert.equal(report.attempted.length, 1);
  assert.deepEqual(report.attempted[0], manualSummary);
  assert.equal(manualSummary.trigger, 'scheduled');
  assert.equal(manualSummary.ok, true);
  assert.equal(f.lookups.length, 1);

  // Manual refresh starts first; the automatic pass joins the same promise.
  gated = true;
  const secondStarted = deferred<void>();
  const secondGate = deferred<void>();
  f.setLookup(async () => {
    if (gated) {
      secondStarted.resolve();
      await secondGate.promise;
    }
    return ok(BOB_PROFILE);
  });
  const manualAt = new Date(due.getTime() + AUTHOR_REFRESH_INTERVAL_MS);
  await setDue(f, manualAt);
  f.clock.set(manualAt);
  const secondManual = service.refreshAuthor(bob.id, 'manual');
  await secondStarted.promise;
  const joiningTick = f.tick(manualAt);
  // The tick resolves once the in-flight manual refresh settles.
  let tickSettled = false;
  void joiningTick.then(() => {
    tickSettled = true;
  });
  await settle();
  assert.equal(tickSettled, false, 'the scheduled pass waits for the in-flight manual refresh');
  assert.equal(f.lookups.length, 2, 'the automatic pass sends no second lookup');
  secondGate.resolve();
  const [secondSummary, joinedReport] = await Promise.all([secondManual, joiningTick]);
  assert.equal(joinedReport.attempted.length, 1);
  assert.deepEqual(joinedReport.attempted[0], secondSummary);
  assert.equal(secondSummary.trigger, 'manual');
  assert.equal(f.lookups.length, 2);

  // After completion, a later manual request starts a fresh refresh.
  gated = false;
  f.clock.set(new Date(manualAt.getTime() + 60_000));
  const later = await service.refreshAuthor(bob.id, 'manual');
  assert.equal(later.trigger, 'manual');
  assert.equal(later.ok, true);
  assert.equal(f.lookups.length, 3);
  assert.notEqual(later, secondSummary);
});

test('a forced pass refreshes not-due, unavailable, backing-off and beyond-batch authors, excludes ineligible authors and writes normal bookkeeping', async () => {
  const f = await setup({
    items: [
      bobItem('bob-1'),
      carolItem('carol-1'),
      authorItem('dave-1', DAVE_NATIVE, DAVE_IDENTITY, DAVE_PROFILE),
    ],
    random: () => 0.5,
    batchSize: 2,
  });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const bob = await f.author();
  const carol = await f.author(CAROL_NATIVE);
  const dave = await f.author(DAVE_NATIVE);
  assert.ok(bob && carol && dave);

  // An author on the lookup-capable extension with a usable account, but no live page.
  const ghost = await w.repo.createAuthor({
    extensionId: 'fake',
    authorNativeId: 'ghost-native',
    authorIdentity: 'fake:ghost',
  });

  // An extension with a usable account and a live page, but no profile lookup.
  const plain = fakeExtension({
    id: 'plain',
    items: [
      authorItem('plain-1', 'plain-native', 'plain:user', {
        displayName: 'Plain P.',
        handle: '@plain@plain.example',
        profileUrl: 'https://plain.example/@plain',
      }),
    ],
  });
  w.registry.register(plain);
  const plainAccount = await w.pipeline.connectAccount({
    extensionId: 'plain',
    credential: 'plain-credential',
  });
  await w.pipeline.recordPoll(plainAccount.id);
  const plainAuthor = await w.repo.findAuthorByNativeId('plain', 'plain-native');
  assert.ok(plainAuthor !== undefined);

  // An extension with profile lookup and a live page, but its only account is disabled.
  const otherLookups: string[] = [];
  const other = fakeExtension({
    id: 'other',
    items: [
      authorItem('other-1', 'other-native', 'other:user', {
        displayName: 'Other O.',
        handle: '@other@other.example',
        profileUrl: 'https://other.example/@other',
      }),
    ],
    fetchAuthorProfile: async (_ctx, _identity, nativeId) => {
      otherLookups.push(nativeId);
      return ok(BOB_PROFILE);
    },
  });
  w.registry.register(other);
  const otherAccount = await w.pipeline.connectAccount({
    extensionId: 'other',
    credential: 'other-credential',
  });
  await w.pipeline.recordPoll(otherAccount.id);
  const otherAuthor = await w.repo.findAuthorByNativeId('other', 'other-native');
  assert.ok(otherAuthor !== undefined);
  const loadedOtherAccount = await w.repo.getSiloAccount(otherAccount.id);
  assert.ok(loadedOtherAccount !== undefined);
  await w.repo.updateSiloAccount({ ...loadedOtherAccount, disabledAt: w.clock.now() });

  const far = new Date(w.clock.now().getTime() + 48 * 60 * 60 * 1_000);
  // Bob has a live page and no persisted due time at all.
  await w.repo.setAuthorRefreshState(bob.id, { consecutiveFailures: 0 });
  // Carol carries the permanent unavailable mark and a far due time.
  await w.repo.setAuthorRefreshState(carol.id, {
    nextDueAt: far,
    consecutiveFailures: 0,
    unavailableAt: new Date(w.clock.now().getTime() - 1_000),
  });
  // Dave is backing off after repeated failures.
  await w.repo.setAuthorRefreshState(dave.id, {
    nextDueAt: far,
    consecutiveFailures: 3,
    lastError: 'temporary outage',
  });
  // The page-less author looks due.
  await w.repo.setAuthorRefreshState(ghost.id, {
    nextDueAt: w.clock.now(),
    consecutiveFailures: 0,
  });

  const renamed = {
    bob: { ...BOB_PROFILE, displayName: 'Bobby' },
    carol: { ...CAROL_PROFILE, displayName: 'Carol C.' },
    dave: { ...DAVE_PROFILE, displayName: 'Dave D.' },
  };
  f.setLookup((call) =>
    ok(
      call.nativeId === BOB_NATIVE
        ? renamed.bob
        : call.nativeId === CAROL_NATIVE
          ? renamed.carol
          : renamed.dave,
    ),
  );

  const now = w.clock.now();
  const ordinary = await f.tick(now);
  assert.equal(
    ordinary.attempted.length,
    0,
    'an ordinary tick leaves not-due, unavailable and backing-off authors alone',
  );
  assert.equal(f.lookups.length, 0);

  const forced = await f.tick(now, { force: true });
  assert.deepEqual(
    f.lookups.map((call) => call.nativeId),
    [BOB_NATIVE, CAROL_NATIVE, DAVE_NATIVE],
    'only the eligible lookup-capable authors with a live page and a usable account are refreshed',
  );
  assert.equal(otherLookups.length, 0, 'an author with no usable account is excluded');
  assert.equal(forced.attempted.length, 3, 'the forced pass ignores the batch cap of two');
  assert.equal(
    forced.attempted.every((summary) => summary.ok && summary.trigger === 'scheduled'),
    true,
  );
  assert.equal(forced.deferred, 0);

  const expectedDue = now.getTime() + AUTHOR_REFRESH_INTERVAL_MS;
  const bobAfter = await f.author();
  assert.equal(bobAfter?.displayName, 'Bobby');
  assert.equal(bobAfter?.refresh.lastSuccessAt?.getTime(), now.getTime());
  assert.equal(bobAfter?.refresh.nextDueAt?.getTime(), expectedDue);
  assert.equal(bobAfter?.refresh.consecutiveFailures, 0);
  assert.equal(bobAfter?.refresh.unavailableAt, undefined);
  const bobInteraction = await w.repo.findInteractionBySiloItem(w.account.id, 'bob-1');
  assert.equal(bobInteraction?.authorDisplayName, 'Bobby', 'live snapshots receive the refreshed profile text');

  const carolAfter = await f.author(CAROL_NATIVE);
  assert.equal(carolAfter?.refresh.unavailableAt, undefined, 'a forced success clears the unavailable mark');
  assert.equal(carolAfter?.refresh.lastSuccessAt?.getTime(), now.getTime());
  assert.equal(carolAfter?.refresh.nextDueAt?.getTime(), expectedDue);
  const daveAfter = await f.author(DAVE_NATIVE);
  assert.equal(daveAfter?.refresh.consecutiveFailures, 0);
  assert.equal(daveAfter?.refresh.lastError, undefined);
  assert.equal(daveAfter?.refresh.lastSuccessAt?.getTime(), now.getTime());
  assert.equal(daveAfter?.refresh.nextDueAt?.getTime(), expectedDue);

  assert.equal((await w.repo.getAuthor(ghost.id))?.refresh.lastSuccessAt, undefined);
  assert.equal((await w.repo.getAuthor(ghost.id))?.refresh.nextDueAt?.getTime(), now.getTime());
  assert.equal((await w.repo.getAuthor(plainAuthor.id))?.displayName, 'Plain P.');
  assert.equal((await w.repo.getAuthor(plainAuthor.id))?.refresh.lastSuccessAt, undefined);
  assert.equal((await w.repo.getAuthor(otherAuthor.id))?.displayName, 'Other O.');
  assert.equal((await w.repo.getAuthor(otherAuthor.id))?.refresh.lastSuccessAt, undefined);

  const after = await f.tick(now);
  assert.equal(
    after.attempted.length,
    0,
    'the ordinary schedule resumes after the forced pass wrote future due times',
  );
});

test('a forced pass makes no request while all usable accounts are cooling and refreshes once an account is free or the hint passes', async () => {
  const f = await setup({ items: [bobItem('bob-1')], random: () => 0.5 });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const bob = await f.author();
  assert.ok(bob?.refresh.nextDueAt !== undefined);
  const dueBefore = bob.refresh.nextDueAt;
  const at = w.clock.now();
  const coolingUntil = new Date(at.getTime() + 90_000);
  const firstAccount = await w.repo.getSiloAccount(w.account.id);
  assert.ok(firstAccount !== undefined);
  await w.repo.updateSiloAccount({ ...firstAccount, refreshRetryAfterAt: coolingUntil });

  const cooling = await f.tick(at, { force: true });
  assert.equal(f.lookups.length, 0, 'a cooling account produces no request');
  assert.equal(cooling.attempted.length, 0);
  assert.equal(cooling.deferred, 1, 'the cooling author is deferred until its account cooldown ends');
  const paused = await f.author();
  assert.equal(paused?.refresh.lastSuccessAt, undefined);
  assert.equal(
    paused?.refresh.nextDueAt?.getTime(),
    dueBefore.getTime(),
    'no bookkeeping is written while no account can be used',
  );

  // A second usable account that is not cooling lets the forced pass proceed.
  const second = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: 'fake:second', displayName: 'Second' },
    credential: w.credentialCipher.encrypt('second-credential'),
  });
  const throughSecond = await f.tick(at, { force: true });
  assert.equal(throughSecond.attempted.length, 1);
  assert.equal(f.lookups.length, 1);
  assert.equal(f.lookups[0]?.identity.accountId, 'fake:second');
  assert.equal((await f.author())?.refresh.lastSuccessAt?.getTime(), at.getTime());

  // When every usable account is cooling again, a forced pass still sends nothing.
  const loadedSecond = await w.repo.getSiloAccount(second.id);
  assert.ok(loadedSecond !== undefined);
  await w.repo.updateSiloAccount({ ...loadedSecond, refreshRetryAfterAt: coolingUntil });
  const bothCooling = await f.tick(at, { force: true });
  assert.equal(bothCooling.attempted.length, 0);
  assert.equal(f.lookups.length, 1);

  // At the cooldown end the forced pass refreshes through the first usable account.
  w.clock.set(coolingUntil);
  const resumed = await f.tick(coolingUntil, { force: true });
  assert.equal(resumed.attempted.length, 1);
  assert.equal(f.lookups.length, 2);
  assert.equal(f.lookups[1]?.identity.accountId, w.account.identity.accountId);
  assert.equal((await f.author())?.refresh.lastSuccessAt?.getTime(), coolingUntil.getTime());
});

test('overlapping forced passes keep per-author and per-account single-flight so each author is requested once', async () => {
  const f = await setup({
    items: [
      bobItem('bob-1'),
      carolItem('carol-1'),
      authorItem('dave-1', DAVE_NATIVE, DAVE_IDENTITY, DAVE_PROFILE),
    ],
    random: () => 0.5,
    concurrency: 4,
  });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const far = new Date(w.clock.now().getTime() + 48 * 60 * 60 * 1_000);
  for (const native of [BOB_NATIVE, CAROL_NATIVE, DAVE_NATIVE]) {
    const author = await f.author(native);
    assert.ok(author !== undefined);
    await w.repo.setAuthorRefreshState(author.id, { nextDueAt: far, consecutiveFailures: 0 });
  }

  const gates: (() => void)[] = [];
  let active = 0;
  let mostActive = 0;
  f.setLookup(async (call) => {
    active += 1;
    mostActive = Math.max(mostActive, active);
    await new Promise<void>((resolve) => {
      gates.push(resolve);
    });
    active -= 1;
    return ok(
      call.nativeId === BOB_NATIVE
        ? BOB_PROFILE
        : call.nativeId === CAROL_NATIVE
          ? CAROL_PROFILE
          : DAVE_PROFILE,
    );
  });

  const now = w.clock.now();
  const first = f.tick(now, { force: true });
  await waitFor(() => f.lookups.length === 1, 'the first forced lookup to start');
  const second = f.tick(now, { force: true });
  await settle();
  assert.equal(f.lookups.length, 1, 'a second forced trigger sends no extra request while the first is in flight');

  for (let index = 0; index < 3; index += 1) {
    await waitFor(() => f.lookups.length === index + 1, `lookup ${index + 1} to start`);
    const gate = gates[index];
    assert.ok(gate !== undefined);
    gate();
    await settle();
  }
  const [firstReport, secondReport] = await Promise.all([first, second]);
  assert.equal(firstReport.attempted.length, 3);
  assert.equal(secondReport.attempted.length, 3);
  assert.equal(f.lookups.length, 3, 'each eligible author is refreshed exactly once across overlapping triggers');
  assert.equal(mostActive, 1, 'a single shared account never has two requests in flight');
  assert.deepEqual(
    f.lookups.map((call) => call.nativeId).sort(),
    [BOB_NATIVE, CAROL_NATIVE, DAVE_NATIVE],
  );
});

test('forced concurrency stays bounded by the configured limit even when each author has its own usable account', async () => {
  const f = await setup({
    items: [
      bobItem('bob-1'),
      carolItem('carol-1'),
      authorItem('dave-1', DAVE_NATIVE, DAVE_IDENTITY, DAVE_PROFILE),
    ],
    random: () => 0.5,
    concurrency: 2,
  });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  for (const name of ['second', 'third']) {
    await w.repo.createSiloAccount({
      extensionId: 'fake',
      identity: { accountId: `fake:${name}`, displayName: name },
      credential: w.credentialCipher.encrypt(`${name}-credential`),
    });
  }
  const far = new Date(w.clock.now().getTime() + 48 * 60 * 60 * 1_000);
  for (const native of [BOB_NATIVE, CAROL_NATIVE, DAVE_NATIVE]) {
    const author = await f.author(native);
    assert.ok(author !== undefined);
    await w.repo.setAuthorRefreshState(author.id, { nextDueAt: far, consecutiveFailures: 0 });
  }

  const gates: (() => void)[] = [];
  let active = 0;
  let mostActive = 0;
  f.setLookup(async (call) => {
    active += 1;
    mostActive = Math.max(mostActive, active);
    await new Promise<void>((resolve) => {
      gates.push(resolve);
    });
    active -= 1;
    return ok(
      call.nativeId === BOB_NATIVE
        ? BOB_PROFILE
        : call.nativeId === CAROL_NATIVE
          ? CAROL_PROFILE
          : DAVE_PROFILE,
    );
  });

  const ticking = f.tick(w.clock.now(), { force: true });
  await waitFor(() => f.lookups.length === 2, 'two forced lookups to start together');
  assert.equal(active, 2);
  assert.equal(mostActive, 2);
  assert.equal(gates.length, 2, 'only the configured concurrency of lookups starts together');
  gates[0]?.();
  await waitFor(() => f.lookups.length === 3, 'the third forced lookup to start when a slot frees');
  assert.equal(mostActive, 2, 'the concurrency bound is never exceeded');
  gates[1]?.();
  await waitFor(() => gates.length === 3, 'the third lookup to be gated');
  gates[2]?.();
  const report = await ticking;
  assert.equal(report.attempted.length, 3);
  assert.equal(report.attempted.every((summary) => summary.ok), true);
  assert.equal(mostActive, 2);
});

test('the author refresh loop forwards force from a forced wake to its tick, keeps the scheduled trigger, and leaves an ordinary wake ordinary', async () => {
  const waits = new ControllableWait();
  const clock = new FakeClock(START);
  const f = await setup({
    items: [bobItem('bob-1')],
    clock,
    waits,
    idleSleepMs: 30_000,
    random: () => 0.5,
  });
  const { w } = f;
  await w.pipeline.recordPoll(w.account.id);
  const bob = await f.author();
  assert.ok(bob?.refresh.nextDueAt !== undefined);
  assert.ok(bob.refresh.nextDueAt.getTime() > clock.now().getTime(), 'the author is not yet due');

  const scheduler = new AuthorRefreshScheduler({
    authorRefresh: w.pipeline.authorRefresh,
    clock,
    logger: w.logger,
    waitUntil: waits.waitUntil,
    idleSleepMs: 30_000,
  });
  scheduler.start();
  await settle();
  assert.equal(f.lookups.length, 0, 'the startup pass is ordinary and skips the not-due author');

  scheduler.wake();
  await settle();
  assert.equal(f.lookups.length, 0, 'an ordinary wake passes force false and leaves the not-due author alone');

  scheduler.wake({ force: true });
  await waitFor(() => f.lookups.length === 1, 'the forced loop pass to refresh the not-due author');
  const after = await f.author();
  assert.equal(after?.refresh.lastSuccessAt?.getTime(), clock.now().getTime());
  assert.equal(
    after?.refresh.nextDueAt?.getTime(),
    clock.now().getTime() + AUTHOR_REFRESH_INTERVAL_MS,
  );
  const succeeded = w.logger.entries.filter(
    (entry) => entry.level === 'info' && entry.message === 'author refresh succeeded',
  );
  assert.equal(succeeded.length, 1);
  assert.equal((succeeded[0]?.data as { trigger?: string } | undefined)?.trigger, 'scheduled');
  assert.equal(scheduler.status().pendingForce, false);
  await scheduler.stop();
});
