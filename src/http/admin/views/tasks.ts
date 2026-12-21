import type { TaskKind, TaskView } from '../../../scheduling/task-registry.ts';
import { renderTemplate } from '../../template-engine.ts';
import type { AdminTimestampView } from '../format.ts';
import { formatInterval, timestampView } from '../format.ts';
import { adminPageShell } from '../shell.ts';

/**
 * The scheduled-tasks family (ticket 39): the pure view model and the thin
 * wrapper over the shared Eta templates. Every fact the page shows is handed
 * in; the template owns structure and escaping.
 */

/** One scheduled task as the Tasks tab shows it. */
export type AdminTaskView = TaskView;

/** How often the Tasks page refreshes itself, in seconds, while work is in flight. */
export const TASKS_REFRESH_SECONDS = 2;

type TaskStateKind = 'running' | 'queued' | 'idle';

interface AdminTaskStateView {
  readonly kind: TaskStateKind;
  readonly label: string;
}

interface AdminTaskRowView {
  readonly id: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly disabledReason?: string;
  readonly cadence: string;
  readonly interval: string;
  readonly states: readonly AdminTaskStateView[];
  readonly pendingForce: boolean;
  readonly nextCheck: AdminTimestampView;
  readonly nextDue: AdminTimestampView;
  readonly lastStarted: AdminTimestampView;
  readonly lastFinished: AdminTimestampView;
  readonly lastSummary?: string;
  readonly lastError?: string;
  readonly runPath: string;
  readonly forceSupported: boolean;
}

/**
 * Every registered scheduled task with its enabled state, runtime state, next
 * check and persisted due time, last pass facts, summary and error. The shell
 * carries a meta refresh only while some task is running or has a pending
 * wake; the shared inline script also honours that declaration.
 */
export function renderTasksPage(
  tasks: readonly AdminTaskView[],
  adminRoot = '/admin',
): string {
  const refreshing = tasks.some((task) => task.running || task.pendingWake);
  return renderTemplate('admin/tasks', {
    ...adminPageShell({
      title: 'Scheduled tasks',
      adminRoot,
      activeTab: 'tasks',
      ...(refreshing ? { refreshSeconds: TASKS_REFRESH_SECONDS } : {}),
    }),
    tasks: tasks.map((task) => taskRowView(task, adminRoot)),
  });
}

/** The path a task row's `Run now` form posts to, under the configured admin root. */
export function taskRunPath(taskId: string, adminRoot = '/admin'): string {
  return `${adminRoot}/tasks/${encodeURIComponent(taskId)}/run`;
}

function taskRowView(task: AdminTaskView, adminRoot: string): AdminTaskRowView {
  return {
    id: task.id,
    label: task.label,
    enabled: task.enabled,
    ...(task.disabledReason === undefined ? {} : { disabledReason: task.disabledReason }),
    cadence: cadenceLabel(task.kind),
    interval: formatInterval(task.intervalMs),
    states: taskStates(task),
    pendingForce: task.pendingForce,
    nextCheck: timestampView(task.nextCheckAt, 'not scheduled'),
    nextDue: timestampView(task.nextDueAt, 'no persisted due time'),
    lastStarted: timestampView(task.lastStartedAt, 'never'),
    lastFinished: timestampView(task.lastFinishedAt, 'never'),
    ...(task.lastSummary === undefined ? {} : { lastSummary: task.lastSummary }),
    ...(task.lastError === undefined ? {} : { lastError: task.lastError }),
    runPath: taskRunPath(task.id, adminRoot),
    forceSupported: task.forceSupported,
  };
}

function cadenceLabel(kind: TaskKind): string {
  return kind === 'due-driven' ? 'due-driven, idle ceiling' : 'fixed interval';
}

/**
 * A task's runtime state: a running pass and a queued follow-up are both
 * shown, so an in-flight pass with a requested extra pass reads as both.
 */
function taskStates(task: AdminTaskView): AdminTaskStateView[] {
  const states: AdminTaskStateView[] = [];
  if (task.running) states.push({ kind: 'running', label: 'running' });
  if (task.pendingWake) states.push({ kind: 'queued', label: 'queued' });
  if (states.length === 0) states.push({ kind: 'idle', label: 'idle' });
  return states;
}
