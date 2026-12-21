import type { ScheduledLoopStatus, ScheduledLoopWakeOptions } from './scheduled-loop.ts';

/**
 * The admin-facing scheduled tasks: one descriptor per background loop, plus
 * the task list shape shared by the Tasks page and the JSON API.
 *
 * A descriptor is the only thing the admin surface sees of a loop: its stable
 * identity, how often it checks, how to read its runtime status and wake it,
 * the persisted business due time where one exists, and how to render the
 * outcome of its last successful pass. Nothing here persists anything.
 */

/** The five scheduled tasks, in the order the admin lists them. */
export const TASK_IDS = [
  'poll',
  'delivery',
  'discovery',
  'author-refresh',
  'avatars',
] as const;

export type TaskId = (typeof TASK_IDS)[number];

/** `due-driven` loops wake for persisted due work; `fixed` loops wait their interval. */
export type TaskKind = 'due-driven' | 'fixed';

/** The part of a scheduled loop a task descriptor lends to its callers. */
export interface TaskLoopHandle {
  status(): ScheduledLoopStatus;
  wake(options?: ScheduledLoopWakeOptions): void;
}

export interface TaskDescriptor {
  readonly id: TaskId;
  readonly label: string;
  readonly enabled: boolean;
  /**
   * Whether this task's pass understands force. Callers refuse a forced
   * trigger for a task that does not, and the Tasks page offers no checkbox.
   */
  readonly forceSupported: boolean;
  readonly kind: TaskKind;
  /** The idle ceiling for due-driven tasks; the fixed interval for fixed tasks. */
  readonly intervalMs: number;
  /** Absent for a task whose service is not configured (no loop exists). */
  readonly loop?: TaskLoopHandle;
  /** The earliest persisted due time among this task's work, where such a time exists. */
  readonly nextDueAt?: () => Promise<Date | undefined>;
  /** A short readable rendering of the last successful pass outcome. */
  readonly summarize?: (outcome: unknown) => string | undefined;
  /** Why a disabled task has no loop; carried by the task resource and Tasks page. */
  readonly disabledReason?: string;
}

/** One task as the page renders it. Runtime values are absent when there are none. */
export interface TaskView {
  readonly id: TaskId;
  readonly label: string;
  readonly enabled: boolean;
  readonly forceSupported: boolean;
  readonly kind: TaskKind;
  readonly intervalMs: number;
  readonly running: boolean;
  readonly pendingWake: boolean;
  readonly pendingForce: boolean;
  readonly nextCheckAt: Date | undefined;
  readonly nextDueAt: Date | undefined;
  readonly lastStartedAt: Date | undefined;
  readonly lastFinishedAt: Date | undefined;
  readonly lastSummary: string | undefined;
  readonly lastError: string | undefined;
  /** Why a disabled task has no loop; null when there is no explanation. */
  readonly disabledReason: string | null;
}

/** The exact JSON shape of one task resource in `GET <admin root>/api/tasks`. */
export interface TaskJson {
  readonly id: TaskId;
  readonly label: string;
  readonly enabled: boolean;
  readonly forceSupported: boolean;
  readonly kind: TaskKind;
  readonly intervalMs: number;
  readonly running: boolean;
  readonly pendingWake: boolean;
  readonly pendingForce: boolean;
  readonly nextCheckAt: string | null;
  readonly nextDueAt: string | null;
  readonly lastStartedAt: string | null;
  readonly lastFinishedAt: string | null;
  readonly lastSummary: string | null;
  readonly lastError: string | null;
  readonly disabledReason: string | null;
}

/**
 * The registry the service fills as it builds its loops and hands to the admin
 * surface. `list()` is always in canonical {@link TASK_IDS} order.
 */
export class TaskRegistry {
  readonly #tasks = new Map<string, TaskDescriptor>();

  register(descriptor: TaskDescriptor): void {
    if (this.#tasks.has(descriptor.id)) {
      throw new Error(`scheduled task is already registered: ${descriptor.id}`);
    }
    this.#tasks.set(descriptor.id, descriptor);
  }

  get(id: string): TaskDescriptor | undefined {
    return this.#tasks.get(id);
  }

  list(): readonly TaskDescriptor[] {
    const listed: TaskDescriptor[] = [];
    for (const id of TASK_IDS) {
      const descriptor = this.#tasks.get(id);
      if (descriptor !== undefined) listed.push(descriptor);
    }
    return listed;
  }
}

/** One task's current state, reading its loop and its persisted due time. */
export async function taskView(descriptor: TaskDescriptor): Promise<TaskView> {
  const status = descriptor.loop?.status();
  const nextDueAt =
    descriptor.enabled && descriptor.nextDueAt !== undefined
      ? await descriptor.nextDueAt()
      : undefined;
  const lastSummary =
    status !== undefined && status.lastOutcome !== undefined && descriptor.summarize !== undefined
      ? descriptor.summarize(status.lastOutcome)
      : undefined;
  return {
    id: descriptor.id,
    label: descriptor.label,
    enabled: descriptor.enabled,
    forceSupported: descriptor.forceSupported,
    kind: descriptor.kind,
    intervalMs: descriptor.intervalMs,
    running: status?.running ?? false,
    pendingWake: status?.pendingWake ?? false,
    pendingForce: status?.pendingForce ?? false,
    nextCheckAt: status?.nextCheckAt,
    nextDueAt,
    lastStartedAt: status?.lastStartedAt,
    lastFinishedAt: status?.lastFinishedAt,
    lastSummary,
    lastError: status?.lastError,
    disabledReason: descriptor.disabledReason ?? null,
  };
}

/** Every registered task's current state, in canonical task order. */
export async function taskViews(registry: TaskRegistry): Promise<TaskView[]> {
  const views: TaskView[] = [];
  for (const descriptor of registry.list()) {
    views.push(await taskView(descriptor));
  }
  return views;
}

function iso(instant: Date | undefined): string | null {
  return instant?.toISOString() ?? null;
}

/** The stable task JSON contract, with absent values as `null`. */
export function taskJson(task: TaskView): TaskJson {
  return {
    id: task.id,
    label: task.label,
    enabled: task.enabled,
    forceSupported: task.forceSupported,
    kind: task.kind,
    intervalMs: task.intervalMs,
    running: task.running,
    pendingWake: task.pendingWake,
    pendingForce: task.pendingForce,
    nextCheckAt: iso(task.nextCheckAt),
    nextDueAt: iso(task.nextDueAt),
    lastStartedAt: iso(task.lastStartedAt),
    lastFinishedAt: iso(task.lastFinishedAt),
    lastSummary: task.lastSummary ?? null,
    lastError: task.lastError ?? null,
    disabledReason: task.disabledReason,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function count(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

interface OutcomeCounts<K extends string> {
  readonly fields: Record<string, unknown>;
  readonly counts: Record<K, number>;
}

/**
 * Read an outcome as an object and require every named field to be a finite
 * number. Any other shape (a non-object, a missing field, a non-number) has no
 * summary.
 */
function outcomeCounts<K extends string>(
  outcome: unknown,
  keys: readonly K[],
): OutcomeCounts<K> | undefined {
  const fields = asRecord(outcome);
  if (fields === undefined) return undefined;
  const counts = {} as Record<K, number>;
  for (const key of keys) {
    const value = count(fields, key);
    if (value === undefined) return undefined;
    counts[key] = value;
  }
  return { fields, counts };
}

/** One poll pass: what was polled and what each attempt settled on. */
export function summarizePoll(outcome: unknown): string | undefined {
  const report = asRecord(outcome);
  if (report === undefined) return undefined;
  const runs = report['runs'];
  const skipped = report['skippedInFlight'];
  if (!Array.isArray(runs) || !Array.isArray(skipped)) return undefined;
  let changed = 0;
  let quiet = 0;
  let other = 0;
  for (const entry of runs) {
    const run = asRecord(entry);
    if (run === undefined) return undefined;
    switch (run['outcome']) {
      case 'new-interactions':
        changed += 1;
        break;
      case 'quiet':
        quiet += 1;
        break;
      default:
        other += 1;
    }
  }
  const parts = [`${runs.length} polled`];
  if (changed > 0) parts.push(`${changed} with new interactions`);
  if (quiet > 0) parts.push(`${quiet} quiet`);
  if (other > 0) parts.push(`${other} not settled`);
  if (skipped.length > 0) parts.push(`${skipped.length} skipped in flight`);
  return parts.join(', ');
}

/** One delivery pass: the attempt counts. */
export function summarizeDelivery(outcome: unknown): string | undefined {
  const parsed = outcomeCounts(outcome, [
    'attempted',
    'sent',
    'skipped',
    'failed',
    'errored',
  ] as const);
  if (parsed === undefined) return undefined;
  const { attempted, sent, skipped, failed, errored } = parsed.counts;
  return `${attempted} attempted, ${sent} sent, ${skipped} skipped, ${failed} failed, ${errored} errored`;
}

/** One discovery run: fetched, examined, and what it claimed. */
export function summarizeDiscovery(outcome: unknown): string | undefined {
  const parsed = outcomeCounts(outcome, [
    'documentsFetched',
    'entriesExamined',
    'mappingsSeen',
  ] as const);
  if (parsed === undefined) return undefined;
  const { documentsFetched, entriesExamined, mappingsSeen } = parsed.counts;
  return `${documentsFetched} documents fetched, ${entriesExamined} entries examined, ${mappingsSeen} mappings seen`;
}

/** One author refresh pass: the per-author outcomes and what a later pass gets. */
export function summarizeAuthorRefresh(outcome: unknown): string | undefined {
  const parsed = outcomeCounts(outcome, ['deferred'] as const);
  if (parsed === undefined) return undefined;
  const attempted = parsed.fields['attempted'];
  if (!Array.isArray(attempted)) return undefined;
  let succeeded = 0;
  for (const entry of attempted) {
    const summary = asRecord(entry);
    if (summary !== undefined && summary['ok'] === true) succeeded += 1;
  }
  const failed = attempted.length - succeeded;
  return `${attempted.length} attempted, ${succeeded} succeeded, ${failed} failed, ${parsed.counts.deferred} deferred`;
}

/** One avatar pass: the job outcome counts. */
export function summarizeAvatars(outcome: unknown): string | undefined {
  const parsed = outcomeCounts(outcome, [
    'attempted',
    'succeeded',
    'failed',
    'discarded',
    'skipped',
  ] as const);
  if (parsed === undefined) return undefined;
  const { attempted, succeeded, failed, discarded, skipped } = parsed.counts;
  return `${attempted} attempted, ${succeeded} succeeded, ${failed} failed, ${discarded} discarded, ${skipped} skipped`;
}
