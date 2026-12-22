import type { TaskView } from '../../../scheduling/task-registry.ts';
import type { TaskJson } from '../schemas/tasks.ts';

/**
 * The Tasks wire view (ADR-0041): the HTTP layer maps the scheduling-owned
 * `TaskView` to the schema-derived `TaskJson` resource, with absent values as
 * explicit `null`s. Scheduling keeps only its own vocabulary.
 */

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
