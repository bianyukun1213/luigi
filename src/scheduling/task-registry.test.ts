import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { ScheduledLoopStatus, ScheduledLoopWakeOptions } from './scheduled-loop.ts';
import type { TaskDescriptor, TaskId } from './task-registry.ts';
import {
  TaskRegistry,
  summarizeAuthorRefresh,
  summarizeAvatars,
  summarizeDelivery,
  summarizeDiscovery,
  summarizePoll,
  taskJson,
  taskViews,
} from './task-registry.ts';

/**
 * The task registry's public shape: five stable task ids in a fixed order,
 * descriptors that lend the loop status and due time to a view, and the exact
 * task JSON resource contract shared by the API and its clients.
 */

const AT = new Date('2026-01-01T00:00:00.000Z');
const DUE = new Date('2026-01-01T00:05:00.000Z');

function status(overrides: Partial<ScheduledLoopStatus> = {}): ScheduledLoopStatus {
  return {
    running: false,
    pendingWake: false,
    pendingForce: false,
    nextCheckAt: undefined,
    lastStartedAt: undefined,
    lastFinishedAt: undefined,
    lastOutcome: undefined,
    lastError: undefined,
    ...overrides,
  };
}

interface DescriptorFields {
  readonly id: TaskId;
  readonly label?: string;
  readonly enabled?: boolean;
  readonly forceSupported?: boolean;
  readonly kind?: TaskDescriptor['kind'];
  readonly intervalMs?: number;
  readonly current?: () => ScheduledLoopStatus;
  readonly wake?: (options?: ScheduledLoopWakeOptions) => void;
  readonly nextDueAt?: () => Promise<Date | undefined>;
  readonly summarize?: (outcome: unknown) => string | undefined;
  readonly disabledReason?: string;
}

function descriptor(fields: DescriptorFields): TaskDescriptor {
  const loop =
    fields.current === undefined
      ? undefined
      : {
          status: fields.current,
          wake: fields.wake ?? (() => {}),
        };
  return {
    id: fields.id,
    label: fields.label ?? fields.id,
    enabled: fields.enabled ?? true,
    forceSupported: fields.forceSupported ?? false,
    kind: fields.kind ?? 'fixed',
    intervalMs: fields.intervalMs ?? 30_000,
    ...(loop === undefined ? {} : { loop }),
    ...(fields.nextDueAt === undefined ? {} : { nextDueAt: fields.nextDueAt }),
    ...(fields.summarize === undefined ? {} : { summarize: fields.summarize }),
    ...(fields.disabledReason === undefined ? {} : { disabledReason: fields.disabledReason }),
  };
}

test('the registry lists the five tasks in their fixed order regardless of registration order', () => {
  const registry = new TaskRegistry();
  for (const id of ['avatars', 'poll', 'author-refresh', 'discovery', 'delivery'] as const) {
    registry.register(descriptor({ id }));
  }

  assert.deepEqual(
    registry.list().map((task) => task.id),
    ['poll', 'delivery', 'discovery', 'author-refresh', 'avatars'],
  );
  assert.equal(registry.get('discovery')?.id, 'discovery');
  assert.equal(registry.get('unknown'), undefined);
});

test('a task view reads loop status, formats the last outcome and asks the due provider', async () => {
  const registry = new TaskRegistry();
  let wakeOptions: ScheduledLoopWakeOptions | undefined;
  registry.register(
    descriptor({
      id: 'poll',
      label: 'Account poll',
      forceSupported: true,
      kind: 'due-driven',
      intervalMs: 30_000,
      current: () =>
        status({
          running: false,
          pendingWake: true,
          pendingForce: true,
          lastStartedAt: AT,
          lastFinishedAt: new Date('2026-01-01T00:00:01.000Z'),
          lastOutcome: {
            runs: [
              { siloAccountId: 'a', outcome: 'new-interactions' },
              { siloAccountId: 'b', outcome: 'quiet' },
            ],
            skippedInFlight: [],
          },
          lastError: undefined,
        }),
      wake: (options) => {
        wakeOptions = options;
      },
      nextDueAt: async () => DUE,
      summarize: summarizePoll,
    }),
  );

  const [view] = await taskViews(registry);
  assert.ok(view !== undefined);
  assert.equal(view.id, 'poll');
  assert.equal(view.label, 'Account poll');
  assert.equal(view.enabled, true);
  assert.equal(view.forceSupported, true, 'the view carries the descriptor force support flag');
  assert.equal(view.kind, 'due-driven');
  assert.equal(view.intervalMs, 30_000);
  assert.equal(view.running, false);
  assert.equal(view.pendingWake, true);
  assert.equal(view.pendingForce, true);
  assert.equal(view.nextDueAt, DUE);
  assert.equal(view.lastStartedAt, AT);
  assert.equal(view.lastSummary, '2 polled, 1 with new interactions, 1 quiet');
  assert.equal(view.lastError, undefined);

  const loop = registry.get('poll')?.loop;
  assert.ok(loop !== undefined);
  loop.wake({ force: true });
  assert.deepEqual(wakeOptions, { force: true }, 'the descriptor lends its loop wake operation to callers');
});

test('a disabled task with no loop reports empty runtime fields and keeps its explanation', async () => {
  const registry = new TaskRegistry();
  registry.register(
    descriptor({
      id: 'avatars',
      label: 'Avatar work',
      enabled: false,
      kind: 'due-driven',
      intervalMs: 30_000,
      disabledReason: 'Avatar storage is not configured.',
    }),
  );

  const [view] = await taskViews(registry);
  assert.ok(view !== undefined);
  assert.equal(view.enabled, false);
  assert.equal(view.forceSupported, false);
  assert.equal(view.running, false);
  assert.equal(view.pendingWake, false);
  assert.equal(view.pendingForce, false);
  assert.equal(view.nextCheckAt, undefined);
  assert.equal(view.nextDueAt, undefined);
  assert.equal(view.lastStartedAt, undefined);
  assert.equal(view.lastFinishedAt, undefined);
  assert.equal(view.lastSummary, undefined);
  assert.equal(view.lastError, undefined);
  assert.equal(view.disabledReason, 'Avatar storage is not configured.');
});

test('a failed pass keeps the previous successful summary beside its last error', async () => {
  const registry = new TaskRegistry();
  registry.register(
    descriptor({
      id: 'delivery',
      label: 'Webmention delivery',
      current: () =>
        status({
          lastOutcome: { attempted: 1, sent: 1, skipped: 0, failed: 0, errored: 0 },
          lastError: 'the store is busy',
        }),
      summarize: summarizeDelivery,
    }),
  );

  const [view] = await taskViews(registry);
  assert.ok(view !== undefined);
  assert.equal(view.lastSummary, '1 attempted, 1 sent, 0 skipped, 0 failed, 0 errored');
  assert.equal(view.lastError, 'the store is busy');
});

test('taskJson exposes forceSupported and disabledReason (null when absent) with the other agreed fields', () => {
  const json = taskJson({
    id: 'avatars',
    label: 'Avatar work',
    enabled: true,
    forceSupported: false,
    kind: 'due-driven',
    intervalMs: 30_000,
    running: true,
    pendingWake: true,
    pendingForce: false,
    nextCheckAt: undefined,
    nextDueAt: DUE,
    lastStartedAt: AT,
    lastFinishedAt: undefined,
    lastSummary: '1 attempted',
    lastError: undefined,
    disabledReason: 'Avatar storage is not configured.',
  });

  assert.deepEqual(Object.keys(json), [
    'id',
    'label',
    'enabled',
    'forceSupported',
    'kind',
    'intervalMs',
    'running',
    'pendingWake',
    'pendingForce',
    'nextCheckAt',
    'nextDueAt',
    'lastStartedAt',
    'lastFinishedAt',
    'lastSummary',
    'lastError',
    'disabledReason',
  ]);
  assert.equal(json.forceSupported, false);
  assert.equal(json.disabledReason, 'Avatar storage is not configured.');
  assert.equal(json.nextCheckAt, null);
  assert.equal(json.nextDueAt, DUE.toISOString());
  assert.equal(json.lastStartedAt, AT.toISOString());
  assert.equal(json.lastFinishedAt, null);
  assert.equal(json.lastSummary, '1 attempted');
  assert.equal(json.lastError, null);

  const noReason = taskJson({
    id: 'poll',
    label: 'Account poll',
    enabled: true,
    forceSupported: true,
    kind: 'due-driven',
    intervalMs: 30_000,
    running: false,
    pendingWake: false,
    pendingForce: false,
    nextCheckAt: undefined,
    nextDueAt: undefined,
    lastStartedAt: undefined,
    lastFinishedAt: undefined,
    lastSummary: undefined,
    lastError: undefined,
    disabledReason: null,
  });
  assert.equal(noReason.forceSupported, true);
  assert.equal(noReason.disabledReason, null);
});

test('a view without a disabled explanation reports null rather than omitting the field', async () => {
  const registry = new TaskRegistry();
  registry.register(descriptor({ id: 'poll', label: 'Account poll' }));
  const [view] = await taskViews(registry);
  assert.ok(view !== undefined);
  assert.equal(view.disabledReason, null);
  assert.equal(view.forceSupported, false);
});

test('each summary formatter renders a short readable result and tolerates an unknown shape', () => {
  assert.equal(
    summarizePoll({
      runs: [
        { siloAccountId: 'a', outcome: 'new-interactions' },
        { siloAccountId: 'b', outcome: 'quiet' },
        { siloAccountId: 'c', outcome: 'failed' },
      ],
      skippedInFlight: ['d'],
    }),
    '3 polled, 1 with new interactions, 1 quiet, 1 not settled, 1 skipped in flight',
  );
  assert.equal(
    summarizeDelivery({ attempted: 2, sent: 1, skipped: 0, failed: 0, errored: 1 }),
    '2 attempted, 1 sent, 0 skipped, 0 failed, 1 errored',
  );
  assert.equal(
    summarizeDiscovery({
      ranAt: AT,
      documentsFetched: 3,
      feedsProcessed: 1,
      entriesExamined: 12,
      ownSitePagesFetched: 2,
      mappingsSeen: 4,
    }),
    '3 documents fetched, 12 entries examined, 4 mappings seen',
  );
  assert.equal(
    summarizeAuthorRefresh({ attempted: [{ ok: true }, { ok: false }], deferred: 3 }),
    '2 attempted, 1 succeeded, 1 failed, 3 deferred',
  );
  assert.equal(
    summarizeAvatars({ attempted: 2, succeeded: 1, failed: 1, discarded: 0, skipped: 4 }),
    '2 attempted, 1 succeeded, 1 failed, 0 discarded, 4 skipped',
  );

  for (const summarize of [
    summarizePoll,
    summarizeDelivery,
    summarizeDiscovery,
    summarizeAuthorRefresh,
    summarizeAvatars,
  ]) {
    assert.equal(summarize(undefined), undefined, 'an absent or unknown outcome has no summary');
    assert.equal(summarize('not an outcome'), undefined);
    assert.equal(summarize({}), undefined);
  }
});
