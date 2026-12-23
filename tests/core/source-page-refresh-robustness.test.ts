import { test } from 'node:test';
import assert from 'node:assert/strict';

import { fakeExtension } from '../support/doubles/fake-extension.ts';
import type { FakeItem } from '../support/doubles/fake-extension.ts';
import { countingIds, item, link, walkthrough } from '../support/harness/harness.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import type { Repository } from '../../src/repository/interface.ts';
import {
  FakeClock,
  ScriptedTransport,
  deferred,
  entriesFor,
  fields,
  settle,
  type Deferred,
} from '../support/doubles/test-doubles.ts';

/**
 * Robustness of the background source page refresh at the pipeline seam:
 * early failures still emit the started/failed-finished log pair, and a
 * cancelled refresh stops its write chain at the next safe point.
 */

const OWN = 'https://own.example';

function mention(id: string, body: string): FakeItem {
  return item({
    id,
    classified: 'mention-of',
    author: '@bob@fake.example',
    nativeId: 'bob-native',
    body,
    links: [link(`${OWN}/post/1`), link(`${OWN}/post/2`)],
  });
}

async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function waitFor(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function finishedLogs(logger: { readonly entries: Parameters<typeof entriesFor>[0] }) {
  return entriesFor(logger.entries, 'source page refresh finished');
}

test('a repository read failure before the started log still logs started and a failed finished with the enqueued identifiers', async () => {
  const clock = new FakeClock();
  const memory = new InMemoryRepository({ clock, newId: countingIds('rec') });
  let opaqueIdReads = 0;
  const repo = new Proxy(memory, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== 'findSourcePageByOpaqueId' || typeof value !== 'function') {
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return async (...args: unknown[]) => {
        opaqueIdReads += 1;
        // The first read serves the triggering request; the queued refresh's
        // own re-read is the fault this test injects.
        if (opaqueIdReads === 2) throw new Error('repository read failed');
        return value.apply(target, args);
      };
    },
  }) as Repository;

  const original = mention('mention-1', 'Stored snapshot.');
  const w = await walkthrough({
    repo,
    clock,
    items: [original],
    extension: fakeExtension({ id: 'fake', items: [original] }),
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'mention-1');
  assert.ok(interaction !== undefined);

  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined, 'the triggering request still gets its snapshot');
  assert.equal(rendered.statusCode, 200);
  assert.ok(rendered.html.includes('Stored snapshot.'));

  await waitFor(
    () => finishedLogs(w.logger).length === 1,
    'the failed source page refresh to log its completion',
  );
  const startedEntries = entriesFor(w.logger.entries, 'source page refresh started');
  const finishedEntries = finishedLogs(w.logger);
  assert.equal(startedEntries.length, 1);
  assert.equal(finishedEntries.length, 1);
  assert.ok(
    w.logger.entries.indexOf(startedEntries[0]!) < w.logger.entries.indexOf(finishedEntries[0]!),
    'started is logged before finished',
  );

  const started = fields(startedEntries[0]!);
  assert.equal(started['opaqueId'], page.opaqueId);
  assert.equal(started['interactionId'], interaction.id);
  const finished = fields(finishedEntries[0]!);
  assert.equal(finished['opaqueId'], page.opaqueId);
  assert.equal(finished['interactionId'], interaction.id);
  assert.equal(finished['outcome'], 'failed');
  assert.equal(typeof finished['durationMs'], 'number');
  assert.equal(finished['error'], 'repository read failed');

  // The failed refresh changed nothing stored.
  assert.deepEqual(await w.repo.getInteraction(interaction.id), interaction);
  assert.deepEqual(await w.repo.getSourcePage(page.id), page);
  assert.equal(opaqueIdReads, 2);
});

interface InterceptState {
  armed: boolean;
  calls: string[];
  paused: boolean;
  readonly intercept: string;
  readonly reached: Deferred<void>;
  readonly release: Deferred<void>;
}

function newInterceptState(intercept: string): InterceptState {
  return {
    armed: false,
    calls: [],
    paused: false,
    intercept,
    reached: deferred<void>(),
    release: deferred<void>(),
  };
}

/**
 * Record repository calls once armed and hold the first `intercept` call after
 * its write has completed, so the test can cancel the refresh at a known point
 * in the middle of its write chain.
 */
function interceptedRepository(repository: Repository, state: InterceptState): Repository {
  return new Proxy(repository, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      const name = String(property);
      return async (...args: unknown[]) => {
        if (!state.armed) return value.apply(target, args);
        state.calls.push(name);
        if (name === state.intercept && !state.paused) {
          state.paused = true;
          const result = await value.apply(target, args);
          state.reached.resolve(undefined);
          await state.release.promise;
          return result;
        }
        return value.apply(target, args);
      };
    },
  });
}

test('cancelling a refresh while an edit is staging targets stops before the next repository write, delivery and finished log', async () => {
  const clock = new FakeClock();
  const memory = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const state = newInterceptState('updateTarget');
  const repo = interceptedRepository(memory, state);
  const transport = new ScriptedTransport();
  const original = mention('mention-1', 'Before the edit.');
  const edited = mention('mention-1', 'After the edit.');
  const extension = fakeExtension({
    id: 'fake',
    items: [original],
    availability: () => ({ kind: 'ok', item: edited }),
  });
  const controller = new AbortController();
  const w = await walkthrough({
    repo,
    clock,
    transport,
    extension,
    signal: controller.signal,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'mention-1');
  assert.ok(interaction !== undefined);
  const baseline = await memory.listTargets(page.id);
  assert.equal(baseline.length, 2);
  const baselineRequests = transport.requests.length;

  state.armed = true;
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes('Before the edit.'));
  await within(state.reached.promise, 3_000, 'the refresh to stage its first target');

  // From the moment the service stops, the refresh must make no further
  // repository call of any kind.
  state.calls.length = 0;
  controller.abort();
  state.release.resolve(undefined);
  await settle();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await settle();

  assert.deepEqual(
    state.calls,
    [],
    'after cancellation the write chain performs no further repository read or write',
  );
  assert.equal(finishedLogs(w.logger).length, 0, 'a cancelled refresh logs no finished outcome');
  assert.equal(entriesFor(w.logger.entries, 'source page refresh started').length, 1);
  assert.equal(transport.requests.length, baselineRequests, 'no delivery is requested after abort');

  const after = await memory.getInteraction(interaction.id);
  assert.equal(after?.body, 'Before the edit.', 'the edit was not committed');
  const targets = await memory.listTargets(page.id);
  assert.equal(targets[0]?.state, 'unsent', 'the target staged before the abort stays durable');
  assert.equal(targets[1]?.state, baseline[1]?.state, 'the second target was never staged');
  assert.equal((await memory.getSourcePage(page.id))?.state, 'live');
});

test('cancelling a refresh while a deletion is staging targets stops before the tombstone and further writes', async () => {
  const clock = new FakeClock();
  const memory = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const state = newInterceptState('updateTarget');
  const repo = interceptedRepository(memory, state);
  const transport = new ScriptedTransport();
  const original = mention('mention-1', 'Still stored.');
  const extension = fakeExtension({
    id: 'fake',
    items: [original],
    availability: () => ({ kind: 'deleted' }),
  });
  const controller = new AbortController();
  const w = await walkthrough({
    repo,
    clock,
    transport,
    extension,
    signal: controller.signal,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const baseline = await memory.listTargets(page.id);
  assert.equal(baseline.length, 2);
  const baselineRequests = transport.requests.length;

  state.armed = true;
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.equal(rendered.statusCode, 200);
  await within(state.reached.promise, 3_000, 'the deletion refresh to stage its first target');

  state.calls.length = 0;
  controller.abort();
  state.release.resolve(undefined);
  await settle();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await settle();

  assert.deepEqual(
    state.calls,
    [],
    'after cancellation the tombstone chain performs no further repository read or write',
  );
  assert.equal(finishedLogs(w.logger).length, 0, 'a cancelled refresh logs no finished outcome');
  assert.equal(entriesFor(w.logger.entries, 'source page refresh started').length, 1);
  assert.equal(transport.requests.length, baselineRequests, 'no delivery is requested after abort');

  const afterPage = await memory.getSourcePage(page.id);
  assert.equal(afterPage?.state, 'live', 'the page was not tombstoned');
  const targets = await memory.listTargets(page.id);
  assert.equal(targets[0]?.state, 'unsent', 'the target staged before the abort stays durable');
  assert.equal(targets[1]?.state, baseline[1]?.state, 'the second target was never staged');
});
