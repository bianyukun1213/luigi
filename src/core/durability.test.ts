import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { Clock } from './clock.ts';
import { Pipeline } from './pipeline.ts';
import { defaultDeliveryBackoff } from '../delivery/delivery.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import type { FakeExtension, FakeItem } from '../fixtures/fake-extension.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { BASE_URL, countingIds, item, link } from '../fixtures/harness.ts';
import type { OutcomeScript } from '../fixtures/test-doubles.ts';
import {
  CollectingLogger,
  FakeClock,
  ScriptedTransport,
  erroredOutcome,
  failedOutcome,
  sentOutcome,
  stubFetch,
} from '../fixtures/test-doubles.ts';
import { InMemoryRepository } from '../repository/memory.ts';
import type {
  Repository,
  SiloAccountRecord,
  SourcePageRecord,
  TargetRecord,
  UserRecord,
} from '../repository/interface.ts';
import { SqliteRepository } from '../repository/sqlite.ts';
import { PollScheduler } from '../scheduling/poll-scheduler.ts';

/**
 * The pipeline of ticket 01, made durable.
 *
 * A clean restart is modelled by closing the repository and opening a new one
 * over the same data directory; the kill test runs a real second process and
 * terminates it with the database still open, which is the case a clean close
 * would hide. The pipeline's own tests run against the in-memory implementation
 * and never touch a database; these run the same pipeline over the shipped one,
 * and the equivalence test asserts that both reach the same state.
 *
 * Every assertion here is externally observable: what the repository still
 * holds, what the page still renders, what the next poll was handed, and what
 * was sent. Nothing asserts which statement ran.
 */

const OWN = 'https://own.example';
const NOW = '2026-01-01T00:00:00.000Z';

interface Storage {
  readonly dataDirectory: string;
  /** Open the shipped storage here, sharing the process's clock. Closed at the end. */
  open(clock: Clock): SqliteRepository;
}

function sqliteStorage(t: TestContext): Storage {
  const dataDirectory = mkdtempSync(join(tmpdir(), 'luigi-durable-'));
  const opened: SqliteRepository[] = [];

  t.after(async () => {
    for (const repo of opened) {
      await repo.close();
    }
    rmSync(dataDirectory, { recursive: true, force: true });
  });

  return {
    dataDirectory,
    open(clock: Clock): SqliteRepository {
      const repo = new SqliteRepository({ dataDirectory, clock, newId: countingIds('rec') });
      opened.push(repo);
      return repo;
    },
  };
}

interface BootOptions {
  readonly items?: readonly FakeItem[];
  readonly nextCursor?: string;
  readonly script?: OutcomeScript;
  /** What the previous boot left behind, so this one adopts it. */
  readonly seed?: { readonly user: UserRecord; readonly account: SiloAccountRecord };
}

interface Boot {
  readonly pipeline: Pipeline;
  readonly registry: ExtensionRegistry;
  readonly extension: FakeExtension;
  readonly transport: ScriptedTransport;
  readonly user: UserRecord;
  readonly account: SiloAccountRecord;
}

/**
 * One start of the process: a fresh pipeline and fixture extension over storage
 * that may already hold a user, an account, and a cursor.
 */
async function boot(repo: Repository, clock: Clock, options: BootOptions = {}): Promise<Boot> {
  const registry = new ExtensionRegistry();
  const logger = new CollectingLogger();
  const transport = new ScriptedTransport(options.script);
  const extension = fakeExtension({
    id: 'fake',
    items: options.items ?? [],
    nextCursor: options.nextCursor,
  });
  registry.register(extension);

  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    baseUrl: BASE_URL,
    clock,
    logger,
    mintOpaqueId: countingIds('opaque'),
    fetch: stubFetch(),
  });

  if (options.seed !== undefined) {
    const account = await repo.getSiloAccount(options.seed.account.id);
    assert.ok(account !== undefined, 'the silo account is still connected after a restart');
    assert.deepEqual(account.identity, options.seed.account.identity, 'its identity is unchanged');
    return { pipeline, registry, extension, transport, user: options.seed.user, account };
  }

  const user = await repo.createUser({ meUrl: `${OWN}/` });
  await repo.addOwnSite(user.id, 'own.example', clock.now());
  const account = await pipeline.connectAccount({
    userId: user.id,
    extensionId: 'fake',
    credential: 'a-credential',
  });
  return { pipeline, registry, extension, transport, user, account };
}

/** A scheduler over one boot, polling through that boot's pipeline. */
function schedulerFor(booted: Boot, repo: Repository, clock: Clock): PollScheduler {
  return new PollScheduler({
    repo,
    registry: booted.registry,
    clock,
    poll: (siloAccountId) => booted.pipeline.recordPoll(siloAccountId),
  });
}

/** Every source page this account has, in the order its interactions were recorded. */
async function pagesOf(repo: Repository, accountId: string): Promise<SourcePageRecord[]> {
  const interactions = await repo.listInteractions(accountId);
  const found = await Promise.all(
    interactions.map((interaction) => repo.findSourcePageByInteraction(interaction.id)),
  );
  return found.filter((page): page is SourcePageRecord => page !== undefined);
}

async function targetsOf(repo: Repository, accountId: string): Promise<TargetRecord[]> {
  const pages = await pagesOf(repo, accountId);
  const perPage = await Promise.all(pages.map((page) => repo.listTargets(page.id)));
  return perPage.flat();
}

/** What the extension was handed as a cursor, in call order. */
function cursorsHandedTo(extension: FakeExtension): (string | null)[] {
  return extension.log.calls
    .filter((call) => call.method === 'fetchItems')
    .map((call) => call.values[0] ?? null);
}

interface KilledWriter {
  readonly userId: string;
  readonly targetId: string;
}

/**
 * Start a second process that writes through the same storage and then waits
 * forever, and terminate it while the database is open.
 *
 * The child writes its ids to a marker file once they have committed, which is
 * the only synchronisation needed: a commit that returned is a commit the store
 * claims to have. Killing it there is the case a clean `close()` hides — no
 * orderly shutdown, no flush on the way out, just a write-ahead log left behind
 * to recover from.
 */
async function killAWriter(dataDirectory: string, t: TestContext): Promise<KilledWriter> {
  const scratch = mkdtempSync(join(tmpdir(), 'luigi-kill-'));
  const scriptFile = join(scratch, 'write-then-hang.mjs');
  const markerFile = join(scratch, 'committed.json');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const repository = pathToFileURL(join(import.meta.dirname, '..', 'repository', 'sqlite.ts'));
  writeFileSync(scriptFile, writerScript(repository.href), 'utf8');

  const child = spawn(process.execPath, [scriptFile, dataDirectory, markerFile], {
    stdio: 'ignore',
  });
  t.after(() => {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
  });

  const exitedEarly = once(child, 'exit').then(([code]) => {
    throw new Error(`the writer process exited before committing (code ${String(code)})`);
  });
  await Promise.race([waitForFile(markerFile), exitedEarly]);

  child.kill('SIGKILL');
  await once(child, 'exit');

  return JSON.parse(readFileSync(markerFile, 'utf8')) as KilledWriter;
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`nothing was written to ${path}`);
}

/**
 * The child's whole program. It uses ids that cannot collide with the parent's,
 * and it deliberately neither closes the database nor exits.
 */
function writerScript(repositoryUrl: string): string {
  return `
import { writeFileSync } from 'node:fs';
import { SqliteRepository } from ${JSON.stringify(repositoryUrl)};

const [dataDirectory, markerFile] = process.argv.slice(2);
let next = 0;
const repo = new SqliteRepository({ dataDirectory, newId: () => \`child-\${(next += 1)}\` });

const user = await repo.createUser({ meUrl: 'https://child.example/' });
const account = await repo.createSiloAccount({
  userId: user.id,
  extensionId: 'fake',
  identity: { accountId: '@child@fake.example', displayName: 'Child' },
  credential: 'a-credential',
});
const interaction = await repo.createInteraction({
  userId: user.id,
  siloAccountId: account.id,
  siloItemId: 'like-child',
  kind: 'like-of',
  authorIdentity: '@bob@fake.example',
  body: 'Written by a process that never exited cleanly.',
  publishedAt: new Date(),
  links: [],
  contentHash: 'hash-child',
});
const page = await repo.createSourcePage({
  userId: user.id,
  interactionId: interaction.id,
  opaqueId: 'opaque-child',
  state: 'live',
});
const target = await repo.createTarget({
  userId: user.id,
  sourcePageId: page.id,
  targetUrl: 'https://own.example/post/9',
  state: 'unsent',
  attempts: 0,
});

writeFileSync(markerFile, JSON.stringify({ userId: user.id, targetId: target.id }));
setInterval(() => {}, 1000);
`;
}

test('a restart leaves the source page at its URL and every target row in its delivery state', async (t) => {
  const storage = sqliteStorage(t);
  const clock = new FakeClock(NOW);
  const items = [
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      links: [link(`${OWN}/post/1`), link(`${OWN}/post/2`)],
    }),
  ];
  // One destination accepts and one refuses, so a restart has two different
  // delivery states to preserve.
  const script: OutcomeScript = (request) =>
    request.target.endsWith('/post/2') ? failedOutcome(404) : sentOutcome(201);

  const before = storage.open(clock);
  const first = await boot(before, clock, { items, nextCursor: 'cursor-1', script });
  const poll = await first.pipeline.recordPoll(first.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);

  const urlBefore = first.pipeline.sourceUrl(page.opaqueId);
  const renderedBefore = await first.pipeline.renderSourcePage(page.opaqueId);
  const targetsBefore = await before.listTargets(page.id);
  const interactionsBefore = await before.listInteractions(first.account.id);
  assert.deepEqual(
    targetsBefore.map((target) => [target.targetUrl, target.state, target.attempts]),
    [
      [`${OWN}/post/1`, 'sent', 1],
      [`${OWN}/post/2`, 'failed', 1],
    ],
    'the fixture really did leave two different states behind',
  );
  await before.close();

  const after = storage.open(clock);
  const second = await boot(after, clock, {
    items,
    nextCursor: 'cursor-1',
    seed: { user: first.user, account: first.account },
  });

  const pageAfter = await after.findSourcePageByOpaqueId(page.opaqueId);
  assert.ok(pageAfter !== undefined, 'the source page is still served');
  assert.equal(pageAfter.id, page.id, 'and it is the same row, not a new one');
  assert.equal(second.pipeline.sourceUrl(pageAfter.opaqueId), urlBefore, 'at the same URL');
  assert.deepEqual(await after.listInteractions(second.account.id), interactionsBefore);
  assert.deepEqual(
    await after.listTargets(pageAfter.id),
    targetsBefore,
    'every target row is present with its previous delivery state',
  );

  const renderedAfter = await second.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(renderedAfter !== undefined);
  assert.equal(renderedAfter.sourceUrl, renderedBefore?.sourceUrl);
  assert.equal(renderedAfter.html, renderedBefore?.html, 'the page renders identically');
});

test('a process killed with the database still open leaves every committed row behind', async (t) => {
  const storage = sqliteStorage(t);
  const clock = new FakeClock(NOW);
  const items = [
    item({ id: 'reply-1', classified: 'in-reply-to', links: [link(`${OWN}/post/1`)] }),
  ];

  const before = storage.open(clock);
  const first = await boot(before, clock, { items, script: () => failedOutcome(404) });
  const poll = await first.pipeline.recordPoll(first.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const interactionsBefore = await before.listInteractions(first.account.id);
  const targetsBefore = await before.listTargets(page.id);
  assert.equal(targetsBefore[0]?.state, 'failed');
  await before.close();

  const killed = await killAWriter(storage.dataDirectory, t);

  const after = storage.open(clock);
  assert.ok(await after.getUser(killed.userId), "the killed process's last commit survived");
  assert.ok(await after.getTarget(killed.targetId), 'including the row it wrote last');
  assert.deepEqual(
    await after.listInteractions(first.account.id),
    interactionsBefore,
    'and everything written before it is untouched',
  );
  assert.deepEqual(await after.listTargets(page.id), targetsBefore);

  const rendered = await boot(after, clock, {
    items,
    seed: { user: first.user, account: first.account },
  }).then((restarted) => restarted.pipeline.renderSourcePage(page.opaqueId));
  assert.ok(rendered !== undefined, 'the source page still renders after the kill');
  assert.equal(rendered.state, 'live');
});

test('the next poll after a restart resumes from the persisted cursor and records nothing twice', async (t) => {
  const storage = sqliteStorage(t);
  const clock = new FakeClock(NOW);
  const items = [
    item({ id: 'reply-1', classified: 'in-reply-to', links: [link(`${OWN}/post/1`)] }),
    item({ id: 'like-1', classified: 'like-of', links: [link(`${OWN}/post/2`)] }),
  ];

  const before = storage.open(clock);
  const first = await boot(before, clock, { items, nextCursor: 'cursor-1' });
  const firstPoll = await first.pipeline.recordPoll(first.account.id);
  assert.equal(firstPoll.created, 2);
  assert.equal(first.transport.requests.length, 2);

  const interactionsBefore = await before.listInteractions(first.account.id);
  const pagesBefore = await pagesOf(before, first.account.id);
  const targetsBefore = await targetsOf(before, first.account.id);
  await before.close();

  const after = storage.open(clock);
  const second = await boot(after, clock, {
    items,
    nextCursor: 'cursor-2',
    seed: { user: first.user, account: first.account },
  });
  const secondPoll = await second.pipeline.recordPoll(second.account.id);

  assert.deepEqual(
    cursorsHandedTo(second.extension),
    ['cursor-1'],
    'the poll started where the last one stopped',
  );
  assert.equal(secondPoll.created, 0);
  assert.equal(secondPoll.updated, 0);
  assert.equal(secondPoll.unchanged, 2);
  assert.deepEqual(secondPoll.sourcePagesMinted, [], 'no second source page was minted');
  assert.deepEqual(secondPoll.targetsCreated, [], 'no duplicate target row');
  assert.equal(second.transport.requests.length, 0, 'nothing was re-sent');

  assert.deepEqual(await after.listInteractions(second.account.id), interactionsBefore);
  assert.deepEqual(await pagesOf(after, second.account.id), pagesBefore);
  assert.deepEqual(await targetsOf(after, second.account.id), targetsBefore);
  assert.equal(
    (await after.getSiloAccount(second.account.id))?.cursor,
    'cursor-2',
    'and the new cursor is persisted',
  );
});

test('the poll cadence a restart resumes is the one the store already holds', async (t) => {
  const storage = sqliteStorage(t);
  const clock = new FakeClock(NOW);
  const items = [
    item({ id: 'reply-1', classified: 'in-reply-to', links: [link(`${OWN}/post/1`)] }),
  ];

  const before = storage.open(clock);
  const first = await boot(before, clock, { items, nextCursor: 'cursor-1' });
  await schedulerFor(first, before, clock).tick();

  const scheduled = (await before.getSiloAccount(first.account.id))?.nextPollAt;
  const interval = (await before.getSiloAccount(first.account.id))?.pollIntervalMs;
  assert.ok(scheduled !== undefined && interval !== undefined, 'a next run was written down');
  assert.ok(scheduled.getTime() > clock.now().getTime(), 'and it is in the future');
  assert.equal(cursorsHandedTo(first.extension).length, 1, 'after one poll of the silo');
  await before.close();

  // The process comes back part way through the interval, over the same store.
  clock.set(new Date(scheduled.getTime() - interval / 2));
  const after = storage.open(clock);
  const second = await boot(after, clock, {
    items,
    nextCursor: 'cursor-1',
    seed: { user: first.user, account: first.account },
  });
  const restarted = schedulerFor(second, after, clock);

  assert.deepEqual((await restarted.tick()).runs, [], 'a restart does not poll immediately');
  assert.equal(cursorsHandedTo(second.extension).length, 0, 'and the silo was not asked');
  assert.equal(
    (await after.getSiloAccount(second.account.id))?.nextPollAt?.getTime(),
    scheduled.getTime(),
    'a pass that polls nothing leaves the schedule exactly as the last process left it',
  );

  clock.set(scheduled);
  assert.equal((await restarted.tick()).runs.length, 1, 'the stored time is when it runs');
  assert.equal(cursorsHandedTo(second.extension).length, 1, 'and the silo was asked again');
  assert.equal(
    (await after.getSiloAccount(second.account.id))?.cursor,
    'cursor-1',
    'with the cursor the poll wrote, which scheduling it did not undo',
  );
});

test('a target in error waits out its back-off, and a failed one is left for a human, across a restart', async (t) => {
  const storage = sqliteStorage(t);
  const clock = new FakeClock(NOW);
  const items = [
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      links: [link(`${OWN}/post/1`), link(`${OWN}/post/2`)],
    }),
  ];
  // post/1 is unreachable for now, post/2 is refused outright.
  const script: OutcomeScript = (request) =>
    request.target.endsWith('/post/1') ? erroredOutcome('server-error') : failedOutcome(404);

  const before = storage.open(clock);
  const first = await boot(before, clock, { items, nextCursor: 'cursor-1', script });
  const poll = await first.pipeline.recordPoll(first.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const targetsBefore = await before.listTargets(page.id);
  assert.deepEqual(
    targetsBefore.map((target) => [target.targetUrl, target.state, target.attempts]),
    [
      [`${OWN}/post/1`, 'error', 1],
      [`${OWN}/post/2`, 'failed', 1],
    ],
  );
  const unreachable = targetsBefore[0];
  assert.ok(unreachable?.nextAttemptAt !== undefined);
  await before.close();

  const after = storage.open(clock);
  const second = await boot(after, clock, {
    items,
    nextCursor: 'cursor-1',
    script,
    seed: { user: first.user, account: first.account },
  });

  const notYetDue = await second.pipeline.deliverPending();
  assert.equal(notYetDue.attempted, 0, 'the back-off has not elapsed');
  assert.equal(second.transport.requests.length, 0);

  clock.advance(defaultDeliveryBackoff.baseMs);
  const due = await second.pipeline.deliverPending();
  assert.deepEqual(
    second.transport.requests.map((request) => request.target),
    [`${OWN}/post/1`],
    'the one that was temporarily unreachable is retried; the refused one is left alone',
  );
  assert.equal(due.attempted, 1);
  assert.equal((await after.getTarget(unreachable.id))?.attempts, 2);
});

test('the pipeline reaches the same state over SQLite and over the in-memory repository', async (t) => {
  const storage = sqliteStorage(t);
  const clock = new FakeClock(NOW);
  const items = checklist();

  const overSqlite = await observe(storage.open(clock), clock, items);
  const overMemory = await observe(
    new InMemoryRepository({ clock, newId: countingIds('rec') }),
    clock,
    items,
  );

  // Same ids, same clock, same fixture: any difference is the storage's.
  assert.deepEqual(overSqlite, overMemory);
});

/**
 * The fixture of the equivalence test: an interaction whose edit drops a link,
 * an own post, and an item classified as nothing.
 */
function checklist(): FakeItem[] {
  return [
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      links: [link(`${OWN}/post/1`), link(`${OWN}/post/2`)],
    }),
    item({ id: 'like-1', classified: 'like-of', links: [link(`${OWN}/post/1`)] }),
    item({ id: 'own-post-1', classified: 'own-post', author: '@alice@fake.example' }),
    item({ id: 'noise-1', classified: null }),
  ];
}

/** Everything one poll and its deliveries leave observable, in a comparable shape. */
async function observe(repo: Repository, clock: Clock, items: readonly FakeItem[]) {
  const started = await boot(repo, clock, { items, nextCursor: 'cursor-1' });
  const poll = await started.pipeline.recordPoll(started.account.id);
  const pages = await pagesOf(repo, started.account.id);

  const rendered: { opaqueId: string; sourceUrl: string; state: string; html: string }[] = [];
  for (const page of pages) {
    const view = await started.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(view !== undefined);
    rendered.push({
      opaqueId: view.opaqueId,
      sourceUrl: view.sourceUrl,
      state: view.state,
      html: view.html,
    });
  }

  const account = await repo.getSiloAccount(started.account.id);
  return {
    // The summary's record objects are conveniences for tests and the UI, so the
    // parts compared here are the values, not their shape.
    summary: {
      fetched: poll.fetched,
      ownPosts: poll.ownPosts,
      created: poll.created,
      updated: poll.updated,
      unchanged: poll.unchanged,
      dropped: poll.dropped,
      suppressed: poll.suppressed,
      delivery: poll.delivery,
      minted: poll.sourcePagesMinted.map((page) => page.opaqueId),
      createdTargets: poll.targetsCreated.map((target) => [target.targetUrl, target.state]),
    },
    ownSites: await repo.listOwnSites(started.user.id),
    interactions: await repo.listInteractions(started.account.id),
    pages,
    targets: await targetsOf(repo, started.account.id),
    rendered,
    account: { cursor: account?.cursor, identity: account?.identity },
  };
}
