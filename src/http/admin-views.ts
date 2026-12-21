import { escapeHtml } from '../core/html.ts';
import type { TaskView } from '../scheduling/task-registry.ts';
import { formatInterval } from './admin/format.ts';
import { ADMIN_TABS, adminTabHref } from './admin/shell.ts';
import type { AdminTab, AdminTabKey } from './admin/shell.ts';

export { ADMIN_TABS, adminTabHref };
export type { AdminTab, AdminTabKey };
export { formatInterval };
export { renderAccountsPage } from './admin/views/accounts.ts';
export type { AdminAccountView } from './admin/views/accounts.ts';
export type { AccountsPageOptions } from './admin/views/accounts.ts';
export { renderOAuthResultPage } from './admin/views/oauth-result.ts';
export { renderMappingsPage } from './admin/views/mappings.ts';
export { renderOwnSitesPage } from './admin/views/own-sites.ts';
export {
  BLOCKLIST_NOTICE_TEXT,
  renderBlocklistPage,
} from './admin/views/blocklist.ts';
export type { BlocklistNotice, BlocklistViewState } from './admin/views/blocklist.ts';
export {
  GONE_EXPLANATION,
  NO_TARGETS_EXPLANATION,
  describeTargetReason,
  interactionPath,
  renderInteractionPage,
  renderInteractionsPage,
} from './admin/views/interactions.ts';
export type {
  AdminExaminedView,
  AdminInteractionView,
  InteractionScope,
} from './admin/views/interactions.ts';

/**
 * The server-rendered read-only views under the configured admin root (ticket 05).
 *
 * The renderers are pure: every value they show is handed in, so nothing here
 * knows the management token, the repository, or the configuration file. A
 * token can therefore never leak into a link, an action, or page text.
 */

/** One scheduled task as the Tasks tab shows it. */
export type AdminTaskView = TaskView;

/** How often the Tasks page refreshes itself, in seconds, while work is in flight. */
export const TASKS_REFRESH_SECONDS = 2;

/**
 * Progressive enhancement for the admin: show every `<time datetime>` in the
 * browser's locale and local time zone. The server-rendered ISO-8601 text
 * stays in place as the no-script fallback, and the exact instant stays
 * available in `datetime` and, on hover, in `title`. The script is static, so
 * no page value can reach it.
 */
const LOCAL_TIME_SCRIPT = [
  '(() => {',
  "  const format = new Intl.DateTimeFormat(navigator.language, { dateStyle: 'medium', timeStyle: 'medium' });",
  "  for (const element of document.querySelectorAll('time[datetime]')) {",
  "    const iso = element.getAttribute('datetime');",
  '    if (iso === null) continue;',
  '    const instant = new Date(iso);',
  '    if (Number.isNaN(instant.getTime())) continue;',
  '    element.title = iso;',
  '    element.textContent = format.format(instant);',
  '  }',
  '})();',
].join('\n');

/**
 * The five scheduled tasks with their enabled state, runtime state, next check
 * and persisted due time, last pass facts, summary and error. The page carries
 * a meta refresh only while some task is running or has a pending wake.
 */
export function renderTasksPage(
  tasks: readonly AdminTaskView[],
  adminRoot = '/admin',
): string {
  const rows =
    tasks.length === 0
      ? '<tr><td colspan="10">No scheduled tasks are registered.</td></tr>'
      : tasks.map((task) => renderTaskRow(task, adminRoot)).join('');
  const refreshing = tasks.some((task) => task.running || task.pendingWake);
  return page(
    'Scheduled tasks',
    '<h1>Scheduled tasks</h1>' +
      '<p class="intro">The background passes <code>luigi</code> runs in this process. ' +
      'Runtime state — whether a pass is running or queued, when it last started and finished, ' +
      'its last result and error, and the next check — is kept in memory and clears when the ' +
      'service restarts. A next due time comes from persisted work.</p>' +
      '<table class="tasks">' +
      '<thead><tr>' +
      '<th>Task</th><th>Enabled</th><th>State</th><th>Next check</th><th>Next due</th>' +
      '<th>Last started</th><th>Last finished</th><th>Last result</th><th>Last error</th>' +
      '<th>Actions</th>' +
      '</tr></thead>' +
      `<tbody>${rows}</tbody>` +
      '</table>',
    adminRoot,
    'tasks',
    refreshing ? TASKS_REFRESH_SECONDS : undefined,
  );
}

/** The path a task row's `Run now` form posts to, under the configured admin root. */
export function taskRunPath(taskId: string, adminRoot = '/admin'): string {
  return `${adminRoot}/tasks/${encodeURIComponent(taskId)}/run`;
}

function renderTaskRow(task: AdminTaskView, adminRoot: string): string {
  const state = taskState(task);
  const pendingForce = task.pendingForce
    ? ' <span class="pending-force">forced wake pending</span>'
    : '';
  const enabled = task.enabled
    ? '<span class="task-enabled enabled">enabled</span>'
    : '<span class="task-enabled disabled">disabled</span>' +
      (task.disabledReason === undefined
        ? ''
        : `<p class="disabled-reason">${escapeHtml(task.disabledReason)}</p>`);
  const summary =
    task.lastSummary === undefined
      ? '<span class="never">no successful pass yet</span>'
      : `<span class="task-summary">${escapeHtml(task.lastSummary)}</span>`;
  const error =
    task.lastError === undefined
      ? '<span class="never">none</span>'
      : `<span class="task-error">${escapeHtml(task.lastError)}</span>`;
  const cadence =
    task.kind === 'due-driven' ? 'due-driven, idle ceiling' : 'fixed interval';
  return (
    `<tr class="task" data-task-id="${escapeHtml(task.id)}">` +
    `<td class="task-name"><span class="task-label">${escapeHtml(task.label)}</span> ` +
    `<code class="task-id">${escapeHtml(task.id)}</code>` +
    `<div class="task-meta">${cadence} ${escapeHtml(formatInterval(task.intervalMs))}</div></td>` +
    `<td class="task-enabled">${enabled}</td>` +
    `<td class="task-state">${state}${pendingForce}</td>` +
    `<td class="next-check">${timestamp(task.nextCheckAt, 'not scheduled')}</td>` +
    `<td class="next-due">${timestamp(task.nextDueAt, 'no persisted due time')}</td>` +
    `<td class="last-started">${timestamp(task.lastStartedAt, 'never')}</td>` +
    `<td class="last-finished">${timestamp(task.lastFinishedAt, 'never')}</td>` +
    `<td class="last-summary">${summary}</td>` +
    `<td class="last-error">${error}</td>` +
    `<td class="task-actions">${task.enabled ? taskRunForm(task, adminRoot) : ''}</td>` +
    '</tr>'
  );
}

/**
 * A task's runtime state: a running pass and a queued follow-up are both
 * shown, so an in-flight pass with a requested extra pass reads as both.
 */
function taskState(task: AdminTaskView): string {
  const states: string[] = [];
  if (task.running) states.push('<span class="state running">running</span>');
  if (task.pendingWake) states.push('<span class="state queued">queued</span>');
  if (states.length === 0) states.push('<span class="state idle">idle</span>');
  return states.join(' ');
}

/**
 * One task's `Run now` form: a plain POST that works without JavaScript. A
 * task that supports force also gets an unchecked `Force full run` checkbox.
 */
function taskRunForm(task: AdminTaskView, adminRoot: string): string {
  const force = task.forceSupported
    ? '<label class="task-force"><input type="checkbox" name="force" value="on"> Force full run</label>'
    : '';
  return (
    `<form class="task-run" method="post" action="${escapeHtml(taskRunPath(task.id, adminRoot))}">` +
    '<button type="submit">Run now</button>' +
    force +
    '</form>'
  );
}

function timestamp(instant: Date | undefined, fallback: string): string {
  if (instant === undefined) {
    return `<span class="never">${escapeHtml(fallback)}</span>`;
  }
  const iso = instant.toISOString();
  return `<time datetime="${iso}">${iso}</time>`;
}

function tabHeader(adminRoot: string, activeTab: AdminTabKey): string {
  const links = ADMIN_TABS.map((tab) => {
    const active = tab.key === activeTab;
    return (
      `<a class="tab${active ? ' active' : ''}"` +
      (active ? ' aria-current="page"' : '') +
      ` href="${escapeHtml(adminTabHref(tab, adminRoot))}">${escapeHtml(tab.label)}</a>`
    );
  }).join(' ');
  return `<header><nav class="tabs" aria-label="Admin views">${links}</nav></header>`;
}

function page(
  title: string,
  content: string,
  adminRoot: string,
  activeTab: AdminTabKey,
  refreshSeconds?: number,
): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    (refreshSeconds === undefined
      ? ''
      : `<meta http-equiv="refresh" content="${refreshSeconds}">`) +
    `<title>luigi admin — ${escapeHtml(title)}</title>` +
    '<style>' +
    'body{font-family:system-ui,sans-serif;margin:2rem;line-height:1.5}' +
    'table{border-collapse:collapse}' +
    'th,td{text-align:left;padding:.4rem .8rem;border-bottom:1px solid #ddd;vertical-align:top}' +
    'code{font-size:.9em}' +
    '.account-state{margin:0}' +
    '.tabs{display:flex;gap:.25rem;border-bottom:1px solid #bbb;margin-bottom:1.5rem}' +
    '.tabs a{display:block;padding:.4rem .8rem;text-decoration:none;color:#0645ad;' +
    'border-bottom:2px solid transparent;margin-bottom:-1px}' +
    '.tabs a.active{font-weight:600;color:#000;border-bottom-color:#000}' +
    '</style></head><body>' +
    tabHeader(adminRoot, activeTab) +
    `<main>${content}</main>` +
    `<script>${LOCAL_TIME_SCRIPT}</script>` +
    '</body></html>'
  );
}
