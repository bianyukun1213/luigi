import {
  adminResourceUrl,
  clearElement,
  createTextElement,
  fetchAdminJson,
  noticeForError,
  showLoading,
  showNotice,
} from './shared.js';

/**
 * The Tasks Admin page client (ticket 48).
 *
 * The Eta shell renders navigation and an empty mount; this native ES module
 * reads and triggers the RESTful task resources through the same-origin admin
 * cookie, renders every task fact with DOM text APIs and polls the collection
 * only while some task is running or has a pending wake.
 */

/** How often the page re-reads the task collection while work is active. */
export const TASKS_POLL_MS = 2000;

/**
 * @typedef {object} AdminTask
 * @property {string} id
 * @property {string} label
 * @property {boolean} enabled
 * @property {boolean} forceSupported
 * @property {'due-driven' | 'fixed'} kind
 * @property {number} intervalMs
 * @property {boolean} running
 * @property {boolean} pendingWake
 * @property {boolean} pendingForce
 * @property {string | null} nextCheckAt
 * @property {string | null} nextDueAt
 * @property {string | null} lastStartedAt
 * @property {string | null} lastFinishedAt
 * @property {string | null} lastSummary
 * @property {string | null} lastError
 * @property {string | null} disabledReason
 */

/**
 * @typedef {object} RenderTasksOptions
 * @property {(task: AdminTask, force: boolean, controls: { button: AdminDomElement, checkbox: AdminDomElement | undefined }) => unknown} [onRun]
 */

/**
 * @typedef {object} MountTasksPageOptions
 * @property {AdminDomDocument} [document]
 * @property {AdminDomElement} [container]
 * @property {string} [adminRoot]
 * @property {typeof globalThis.fetch} [fetch]
 * @property {(callback: () => void, milliseconds: number) => unknown} [schedule]
 * @property {(handle: unknown) => void} [cancel]
 * @property {number} [pollIntervalMs]
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

/**
 * @param {unknown} value
 * @returns {value is string | null}
 */
function isNullableString(value) {
  return value === null || typeof value === 'string';
}

/**
 * Validate one task resource boundary value.
 * @param {unknown} value
 * @returns {value is AdminTask}
 */
function isTask(value) {
  if (!isRecord(value)) return false;
  return (
    typeof value['id'] === 'string' &&
    typeof value['label'] === 'string' &&
    typeof value['enabled'] === 'boolean' &&
    typeof value['forceSupported'] === 'boolean' &&
    (value['kind'] === 'due-driven' || value['kind'] === 'fixed') &&
    typeof value['intervalMs'] === 'number' &&
    Number.isFinite(value['intervalMs']) &&
    typeof value['running'] === 'boolean' &&
    typeof value['pendingWake'] === 'boolean' &&
    typeof value['pendingForce'] === 'boolean' &&
    isNullableString(value['nextCheckAt']) &&
    isNullableString(value['nextDueAt']) &&
    isNullableString(value['lastStartedAt']) &&
    isNullableString(value['lastFinishedAt']) &&
    isNullableString(value['lastSummary']) &&
    isNullableString(value['lastError']) &&
    isNullableString(value['disabledReason'])
  );
}

/**
 * Validate a task collection response body.
 * @param {unknown} payload
 * @returns {AdminTask[]}
 */
function readTaskList(payload) {
  if (!isRecord(payload) || !Array.isArray(payload['items'])) {
    throw new Error('the service returned an invalid task list');
  }
  const items = payload['items'];
  for (const item of items) {
    if (!isTask(item)) throw new Error('the service returned an invalid task list');
  }
  return /** @type {AdminTask[]} */ (items);
}

/**
 * The polling decision: continue polling only while some task is running or
 * has a pending (queued) wake.
 * @param {readonly AdminTask[]} tasks
 * @returns {boolean}
 */
export function shouldPollTasks(tasks) {
  return tasks.some((task) => task.running === true || task.pendingWake === true);
}

/**
 * A cadence as a person reads it, with the exact milliseconds kept visible.
 * @param {number} ms
 * @returns {string}
 */
export function formatInterval(ms) {
  const seconds = ms / 1000;
  let human;
  if (seconds < 60) {
    human = `${round(seconds)}s`;
  } else {
    const minutes = seconds / 60;
    if (minutes < 60) {
      human = `${round(minutes)} min`;
    } else {
      const hours = minutes / 60;
      human = hours < 24 ? `${round(hours)} h` : `${round(hours / 24)} d`;
    }
  }
  return `${human} (${ms} ms)`;
}

/**
 * @param {number} value
 * @returns {string}
 */
function round(value) {
  return String(Number(value.toFixed(1)));
}

/**
 * @param {'due-driven' | 'fixed'} kind
 * @returns {string}
 */
export function cadenceLabel(kind) {
  return kind === 'due-driven' ? 'due-driven, idle ceiling' : 'fixed interval';
}

/**
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {readonly AdminTask[]} tasks
 * @param {RenderTasksOptions} [options]
 */
export function renderTasks(document, container, tasks, options = {}) {
  const table = document.createElement('table');
  table.className = 'tasks';
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const heading of [
    'Task',
    'Enabled',
    'State',
    'Next check',
    'Next due',
    'Last started',
    'Last finished',
    'Last result',
    'Last error',
    'Actions',
  ]) {
    headRow.appendChild(createTextElement(document, 'th', heading));
  }
  head.appendChild(headRow);
  table.appendChild(head);

  const body = document.createElement('tbody');
  if (tasks.length === 0) {
    const row = document.createElement('tr');
    const cell = createTextElement(document, 'td', 'No scheduled tasks are registered.', {
      attributes: { colspan: '10' },
    });
    row.appendChild(cell);
    body.appendChild(row);
  }
  for (const task of tasks) {
    body.appendChild(taskRow(document, task, options));
  }
  table.appendChild(body);
  container.replaceChildren(table);
}

/**
 * @param {AdminDomDocument} document
 * @param {AdminTask} task
 * @param {RenderTasksOptions} options
 * @returns {AdminDomElement}
 */
function taskRow(document, task, options) {
  const row = document.createElement('tr');
  row.className = 'task';
  row.setAttribute('data-task-id', task.id);

  const nameCell = document.createElement('td');
  nameCell.className = 'task-name';
  nameCell.appendChild(createTextElement(document, 'span', task.label, { className: 'task-label' }));
  nameCell.appendChild(createTextElement(document, 'code', task.id, { className: 'task-id' }));
  nameCell.appendChild(
    createTextElement(
      document,
      'div',
      `${cadenceLabel(task.kind)} ${formatInterval(task.intervalMs)}`,
      { className: 'task-meta' },
    ),
  );
  row.appendChild(nameCell);

  const enabledCell = document.createElement('td');
  enabledCell.className = 'task-enabled';
  if (task.enabled) {
    enabledCell.appendChild(
      createTextElement(document, 'span', 'enabled', { className: 'task-enabled enabled' }),
    );
  } else {
    enabledCell.appendChild(
      createTextElement(document, 'span', 'disabled', { className: 'task-enabled disabled' }),
    );
    if (task.disabledReason !== null && task.disabledReason !== '') {
      enabledCell.appendChild(
        createTextElement(document, 'p', task.disabledReason, { className: 'disabled-reason' }),
      );
    }
  }
  row.appendChild(enabledCell);

  const stateCell = document.createElement('td');
  stateCell.className = 'task-state';
  if (task.running) {
    stateCell.appendChild(createTextElement(document, 'span', 'running', { className: 'state running' }));
  }
  if (task.pendingWake) {
    stateCell.appendChild(createTextElement(document, 'span', 'queued', { className: 'state queued' }));
  }
  if (!task.running && !task.pendingWake) {
    stateCell.appendChild(createTextElement(document, 'span', 'idle', { className: 'state idle' }));
  }
  if (task.pendingForce) {
    stateCell.appendChild(
      createTextElement(document, 'span', 'forced wake pending', { className: 'pending-force' }),
    );
  }
  row.appendChild(stateCell);

  row.appendChild(timestampCell(document, 'next-check', task.nextCheckAt, 'not scheduled'));
  row.appendChild(timestampCell(document, 'next-due', task.nextDueAt, 'no persisted due time'));
  row.appendChild(timestampCell(document, 'last-started', task.lastStartedAt, 'never'));
  row.appendChild(timestampCell(document, 'last-finished', task.lastFinishedAt, 'never'));
  row.appendChild(
    textCell(
      document,
      'last-summary',
      'task-summary',
      task.lastSummary,
      'no successful pass yet',
    ),
  );
  row.appendChild(textCell(document, 'last-error', 'task-error', task.lastError, 'none'));
  row.appendChild(actionsCell(document, task, options));
  return row;
}

/**
 * @param {AdminDomDocument} document
 * @param {string} className
 * @param {string | null} iso
 * @param {string} fallbackText
 * @returns {AdminDomElement}
 */
function timestampCell(document, className, iso, fallbackText) {
  const cell = document.createElement('td');
  cell.className = className;
  if (iso === null) {
    cell.appendChild(createTextElement(document, 'span', fallbackText, { className: 'never' }));
  } else {
    cell.appendChild(createTextElement(document, 'time', iso, { attributes: { datetime: iso } }));
  }
  return cell;
}

/**
 * @param {AdminDomDocument} document
 * @param {string} className
 * @param {string} valueClassName
 * @param {string | null} value
 * @param {string} fallbackText
 * @returns {AdminDomElement}
 */
function textCell(document, className, valueClassName, value, fallbackText) {
  const cell = document.createElement('td');
  cell.className = className;
  if (value === null) {
    cell.appendChild(createTextElement(document, 'span', fallbackText, { className: 'never' }));
  } else {
    cell.appendChild(createTextElement(document, 'span', value, { className: valueClassName }));
  }
  return cell;
}

/**
 * @param {AdminDomDocument} document
 * @param {AdminTask} task
 * @param {RenderTasksOptions} options
 * @returns {AdminDomElement}
 */
function actionsCell(document, task, options) {
  const cell = document.createElement('td');
  cell.className = 'task-actions';
  if (!task.enabled) return cell;

  const form = document.createElement('form');
  form.className = 'task-run';
  const button = document.createElement('button');
  button.setAttribute('type', 'submit');
  button.textContent = 'Run now';
  form.appendChild(button);

  /** @type {AdminDomElement | undefined} */
  let checkbox;
  if (task.forceSupported) {
    const label = document.createElement('label');
    label.className = 'task-force';
    checkbox = document.createElement('input');
    checkbox.setAttribute('type', 'checkbox');
    checkbox.setAttribute('name', 'force');
    checkbox.setAttribute('value', 'on');
    checkbox.checked = false;
    label.appendChild(checkbox);
    label.appendChild(createTextElement(document, 'span', 'Force full run'));
    form.appendChild(label);
  }

  if (form.addEventListener !== undefined) {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (options.onRun === undefined) return;
      if (button.disabled === true) return;
      const force = checkbox !== undefined && checkbox.checked === true;
      button.disabled = true;
      if (checkbox !== undefined) checkbox.disabled = true;
      let outcome;
      try {
        outcome = options.onRun(task, force, { button, checkbox });
      } catch {
        button.disabled = false;
        if (checkbox !== undefined) checkbox.disabled = false;
        return;
      }
      void Promise.resolve(outcome)
        .catch(() => {})
        .finally(() => {
          button.disabled = false;
          if (checkbox !== undefined) checkbox.disabled = false;
        });
    });
  }
  cell.appendChild(form);
  return cell;
}

/**
 * Trigger one task run through the RESTful runs subresource.
 * @param {{ fetch: typeof globalThis.fetch, adminRoot: string, taskId: string, force?: boolean }} options
 * @returns {Promise<AdminTask>}
 */
export async function runTask({ fetch: fetchImpl, adminRoot, taskId, force = false }) {
  const payload = await fetchAdminJson(
    fetchImpl,
    adminResourceUrl(adminRoot, `/api/tasks/${encodeURIComponent(taskId)}/runs`),
    { method: 'POST', body: { force: force === true } },
  );
  if (!isRecord(payload) || !isTask(payload['task'])) {
    throw new Error('the service returned an invalid task');
  }
  return payload['task'];
}

/**
 * Render a positive run notice through the DOM text APIs.
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {string} message
 */
function showSuccessNotice(document, container, message) {
  const box = document.createElement('div');
  box.className = 'notice notice-success';
  box.setAttribute('role', 'status');
  box.appendChild(createTextElement(document, 'strong', 'Run requested', { className: 'notice-title' }));
  box.appendChild(createTextElement(document, 'p', message, { className: 'notice-message' }));
  container.replaceChildren(box);
}

/**
 * Resolve the shell's mount attributes, load the task collection and keep it
 * fresh while work is active. Tests can inject `schedule` and `cancel` so no
 * real timers are started.
 * @param {MountTasksPageOptions} [options]
 * @returns {Promise<{ ok: true, tasks: readonly AdminTask[] } | { ok: false, error: unknown }>}
 */
export async function mountTasksPage(options = {}) {
  const globalDocument = /** @type {{ document?: AdminDomDocument }} */ (globalThis).document;
  const documentRef = options.document ?? globalDocument;
  if (documentRef === undefined) {
    return { ok: false, error: new Error('the document is unavailable') };
  }
  const resolvedContainer =
    options.container ??
    /** @type {AdminDomElement | null} */ (documentRef.querySelector('[data-tasks-root]'));
  if (resolvedContainer === null || resolvedContainer === undefined) {
    return { ok: false, error: new Error('the tasks mount is missing') };
  }
  const doc = documentRef;
  const container = resolvedContainer;
  const main = container.closest('[data-admin-root]');
  const adminRoot =
    options.adminRoot ??
    container.getAttribute('data-admin-root') ??
    main?.getAttribute('data-admin-root') ??
    doc.querySelector('main[data-admin-root]')?.getAttribute('data-admin-root') ??
    '/admin';
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const pollMs = options.pollIntervalMs ?? TASKS_POLL_MS;
  const schedule = options.schedule ?? ((callback, milliseconds) => setTimeout(callback, milliseconds));
  const cancel =
    options.cancel ??
    ((handle) => {
      clearTimeout(/** @type {ReturnType<typeof setTimeout>} */ (handle));
    });

  /** @type {unknown} */
  let timer;
  /** @type {AdminDomElement | undefined} */
  let noticeRoot;
  /** @type {AdminDomElement | undefined} */
  let tableRoot;

  function stopTimer() {
    if (timer !== undefined) {
      cancel(timer);
      timer = undefined;
    }
  }

  function schedulePoll() {
    if (timer !== undefined) return;
    timer = schedule(() => {
      timer = undefined;
      void refresh();
    }, pollMs);
  }

  /**
   * @param {AdminTask} task
   * @param {boolean} force
   * @returns {Promise<boolean>}
   */
  async function handleRun(task, force) {
    if (noticeRoot === undefined) return false;
    clearElement(noticeRoot);
    try {
      await runTask({ fetch: fetchImpl, adminRoot, taskId: task.id, force });
    } catch (error) {
      showNotice(doc, noticeRoot, noticeForError(error));
      return false;
    }
    const refreshed = await refresh();
    if (!refreshed.ok) return false;
    if (noticeRoot !== undefined) {
      showSuccessNotice(doc, noticeRoot, `Run requested for ${task.label}.`);
    }
    return true;
  }

  /**
   * @returns {Promise<{ ok: true, tasks: readonly AdminTask[] } | { ok: false, error: unknown }>}
   */
  async function refresh() {
    stopTimer();
    try {
      const payload = await fetchAdminJson(
        fetchImpl,
        adminResourceUrl(adminRoot, '/api/tasks'),
      );
      const tasks = readTaskList(payload);
      if (tableRoot === undefined) {
        const page = doc.createElement('div');
        page.className = 'tasks-page';
        noticeRoot = doc.createElement('div');
        noticeRoot.className = 'tasks-notice';
        tableRoot = doc.createElement('div');
        tableRoot.className = 'tasks-list';
        page.appendChild(/** @type {AdminDomElement} */ (noticeRoot));
        page.appendChild(/** @type {AdminDomElement} */ (tableRoot));
        container.replaceChildren(page);
      }
      renderTasks(doc, tableRoot, tasks, { onRun: handleRun });
      if (shouldPollTasks(tasks)) schedulePoll();
      else stopTimer();
      return { ok: true, tasks };
    } catch (error) {
      stopTimer();
      showNotice(doc, container, noticeForError(error));
      return { ok: false, error };
    }
  }

  showLoading(doc, container, 'Loading scheduled tasks…');
  return refresh();
}

const browserDocument = /** @type {{ document?: AdminDomDocument }} */ (globalThis).document;
if (browserDocument !== undefined) {
  void mountTasksPage({ document: browserDocument });
}
