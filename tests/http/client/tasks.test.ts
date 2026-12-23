import { test } from 'node:test';
import assert from 'node:assert/strict';

import { FakeDocument } from '../../support/doubles/fake-dom.ts';
import type { FakeElementNode } from '../../support/doubles/fake-dom.ts';
import type { TaskJson } from '../../../src/http/admin/schemas/tasks.ts';
import {
  TASKS_POLL_MS,
  mountTasksPage,
  renderTasks,
  shouldPollTasks,
} from '../../../src/http/client/tasks.js';

/**
 * Ticket 48: the Tasks native ES module. It renders every task state and
 * control through safe DOM text APIs, enables force only for supported tasks,
 * triggers runs through the RESTful runs subresource, disables submit while a
 * request is in flight, shows loading/error/notice/401 states and polls only
 * while a task is running or has a pending wake.
 */

const HOSTILE = '<img src=x onerror=alert(1)>';
const NAVIGATOR = (globalThis as { navigator?: { language?: string } }).navigator;
const TIME_FORMAT = new Intl.DateTimeFormat(NAVIGATOR?.language, {
  dateStyle: 'medium',
  timeStyle: 'medium',
});
const localTime = (iso: string): string => TIME_FORMAT.format(new Date(iso));

function task(overrides: Partial<TaskJson> & Pick<TaskJson, 'id' | 'label'>): TaskJson {
  return {
    enabled: true,
    forceSupported: false,
    kind: 'due-driven',
    intervalMs: 30_000,
    running: false,
    pendingWake: false,
    pendingForce: false,
    nextCheckAt: null,
    nextDueAt: null,
    lastStartedAt: null,
    lastFinishedAt: null,
    lastSummary: null,
    lastError: null,
    disabledReason: null,
    ...overrides,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function pageFixture(): {
  readonly document: FakeDocument;
  readonly container: FakeElementNode;
} {
  const document = new FakeDocument();
  return { document, container: document.createElement('div') };
}

function rowsOf(container: FakeElementNode): Map<string, FakeElementNode> {
  const rows = new Map<string, FakeElementNode>();
  for (const child of container.querySelectorAll('tr')) {
    const id = child.getAttribute('data-task-id');
    if (id !== null) rows.set(id, child);
  }
  return rows;
}

function cellOf(row: FakeElementNode, className: string): FakeElementNode {
  const cell = row.querySelectorAll('td').find((element) => element.className.split(/\s+/).includes(className));
  assert.ok(cell !== undefined, `cell ${className} exists`);
  return cell;
}

function elementWithClass(
  parent: FakeElementNode,
  tagName: string,
  className: string,
): FakeElementNode {
  const element = parent
    .querySelectorAll(tagName)
    .find((candidate) => candidate.className.split(/\s+/).includes(className));
  assert.ok(element !== undefined, `${tagName}.${className} exists`);
  return element;
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test('shouldPollTasks is true only while some task is running or has a pending wake', () => {
  assert.equal(shouldPollTasks([]), false);
  assert.equal(
    shouldPollTasks([
      task({ id: 'poll', label: 'Account poll' }),
      task({ id: 'delivery', label: 'Webmention delivery', pendingForce: true }),
    ]),
    false,
    'a pending forced wake flag without a pending wake is not active work',
  );
  assert.equal(shouldPollTasks([task({ id: 'poll', label: 'Account poll', running: true })]), true);
  assert.equal(
    shouldPollTasks([task({ id: 'poll', label: 'Account poll', pendingWake: true })]),
    true,
  );
  assert.equal(
    shouldPollTasks([
      task({ id: 'delivery', label: 'Webmention delivery' }),
      task({ id: 'poll', label: 'Account poll', pendingWake: true, pendingForce: true }),
    ]),
    true,
  );
});

test('renderTasks shows every task field, state, placeholder and safe literal text', () => {
  const { document, container } = pageFixture();
  const nextDue = '2030-01-01T00:05:00.000Z';
  const started = '2030-01-01T00:00:00.000Z';
  const finished = '2030-01-01T00:00:02.000Z';

  renderTasks(
    document as unknown as AdminDomDocument,
    container as unknown as AdminDomElement,
    [
      task({
        id: 'poll',
        label: 'Account poll',
        forceSupported: true,
        kind: 'due-driven',
        intervalMs: 30_000,
        running: true,
        pendingWake: true,
        pendingForce: true,
        nextCheckAt: null,
        nextDueAt: nextDue,
        lastStartedAt: started,
        lastFinishedAt: finished,
        lastSummary: '2 polled, 1 quiet',
        lastError: 'the store is busy',
      }),
      task({
        id: 'delivery',
        label: 'Webmention delivery',
        kind: 'fixed',
        intervalMs: 30_000,
        forceSupported: false,
      }),
      task({
        id: 'avatars',
        label: 'Avatar work',
        enabled: false,
        disabledReason: `Avatar storage is not configured. ${HOSTILE}`,
      }),
    ],
    {},
  );

  const table = container.children[0];
  assert.ok(table !== undefined);
  assert.equal(table.tagName, 'table');
  assert.equal(table.className, 'tasks');
  assert.deepEqual(
    table.querySelectorAll('th').map((heading) => heading.textContent),
    [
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
    ],
  );

  const rows = rowsOf(container);
  assert.deepEqual([...rows.keys()], ['poll', 'delivery', 'avatars']);

  const poll = rows.get('poll')!;
  const pollName = cellOf(poll, 'task-name');
  assert.match(pollName.textContent, /Account poll/);
  assert.equal(pollName.querySelector('code')?.textContent, 'poll');
  assert.match(elementWithClass(pollName, 'div', 'task-meta').textContent, /due-driven, idle ceiling/);
  assert.match(elementWithClass(pollName, 'div', 'task-meta').textContent, /30s \(30000 ms\)/);
  assert.equal(cellOf(poll, 'task-enabled').textContent, 'enabled');
  const pollStates = poll.querySelectorAll('span').filter((element) => element.className.startsWith('state '));
  assert.deepEqual(
    pollStates.map((element) => [element.className, element.textContent]),
    [
      ['state running', 'running'],
      ['state queued', 'queued'],
    ],
  );
  assert.match(cellOf(poll, 'task-state').textContent, /forced wake pending/);
  const pollNextCheck = cellOf(poll, 'next-check');
  assert.equal(pollNextCheck.querySelector('time'), null);
  assert.match(pollNextCheck.textContent, /not scheduled/);
  const nextDueTime = cellOf(poll, 'next-due').querySelector('time');
  assert.equal(nextDueTime?.getAttribute('datetime'), nextDue);
  assert.equal(nextDueTime?.getAttribute('title'), nextDue);
  assert.equal(nextDueTime?.textContent, localTime(nextDue));
  assert.equal(
    cellOf(poll, 'last-started').querySelector('time')?.getAttribute('datetime'),
    started,
  );
  assert.equal(cellOf(poll, 'last-started').querySelector('time')?.getAttribute('title'), started);
  assert.equal(
    cellOf(poll, 'last-started').querySelector('time')?.textContent,
    localTime(started),
  );
  assert.equal(
    cellOf(poll, 'last-finished').querySelector('time')?.getAttribute('datetime'),
    finished,
  );
  assert.equal(
    cellOf(poll, 'last-finished').querySelector('time')?.textContent,
    localTime(finished),
  );
  assert.equal(cellOf(poll, 'last-summary').textContent, '2 polled, 1 quiet');
  assert.equal(cellOf(poll, 'last-error').textContent, 'the store is busy');
  const pollActions = cellOf(poll, 'task-actions');
  const pollForm = pollActions.querySelector('form');
  assert.ok(pollForm !== null, 'enabled task has a run form');
  assert.equal(pollForm.querySelector('button')?.textContent, 'Run now');
  const pollForce = pollForm.querySelector('input');
  assert.ok(pollForce !== null);
  assert.equal(pollForce.getAttribute('type'), 'checkbox');
  assert.equal(pollForce.getAttribute('name'), 'force');
  assert.equal(pollForce.checked, false, 'the force checkbox starts unchecked');
  assert.match(pollActions.textContent, /Force full run/);

  const delivery = rows.get('delivery')!;
  assert.match(elementWithClass(cellOf(delivery, 'task-name'), 'div', 'task-meta').textContent, /fixed interval/);
  assert.equal(cellOf(delivery, 'task-state').textContent, 'idle');
  for (const name of [
    'next-check',
    'next-due',
    'last-started',
    'last-finished',
    'last-summary',
    'last-error',
  ]) {
    const cell = cellOf(delivery, name);
    assert.ok(cell.textContent.length > 0, `${name} has a placeholder`);
    assert.equal(cell.querySelector('span')?.className, 'never', `${name} is marked absent`);
  }
  assert.equal(cellOf(delivery, 'next-check').textContent, 'not scheduled');
  assert.equal(cellOf(delivery, 'next-due').textContent, 'no persisted due time');
  assert.equal(cellOf(delivery, 'last-started').textContent, 'never');
  assert.equal(cellOf(delivery, 'last-finished').textContent, 'never');
  assert.equal(cellOf(delivery, 'last-summary').textContent, 'no successful pass yet');
  assert.equal(cellOf(delivery, 'last-error').textContent, 'none');
  assert.equal(
    cellOf(delivery, 'task-actions').querySelector('input'),
    null,
    'unsupported tasks render no force checkbox',
  );
  assert.equal(
    cellOf(delivery, 'task-actions').textContent.includes('Force full run'),
    false,
  );

  const avatars = rows.get('avatars')!;
  const enabledCell = cellOf(avatars, 'task-enabled');
  assert.match(enabledCell.textContent, /disabled/);
  assert.ok(enabledCell.textContent.includes(`Avatar storage is not configured. ${HOSTILE}`));
  assert.equal(cellOf(avatars, 'task-actions').children.length, 0, 'disabled task has no trigger control');
  assert.equal(document.createdTags.includes('img'), false, 'hostile text never becomes markup');
  for (const element of [poll, delivery, avatars]) {
    for (const cell of element.children) {
      for (const child of cell.querySelectorAll('*')) {
        assert.equal(child.tagName === 'img' || child.tagName === 'script', false);
      }
    }
  }
});

test('renderTasks renders an empty task collection with a clear placeholder', () => {
  const { document, container } = pageFixture();
  renderTasks(
    document as unknown as AdminDomDocument,
    container as unknown as AdminDomElement,
    [],
    {},
  );
  assert.equal(rowsOf(container).size, 0);
  assert.match(container.textContent, /No scheduled tasks are registered\./);
});

test('force is offered only for enabled tasks whose descriptor supports it and starts unchecked every render', () => {
  const { document, container } = pageFixture();
  const tasks = [
    task({ id: 'poll', label: 'Account poll', forceSupported: true, pendingWake: true, pendingForce: true }),
    task({ id: 'delivery', label: 'Webmention delivery', kind: 'fixed', forceSupported: false }),
    task({
      id: 'avatars',
      label: 'Avatar work',
      enabled: false,
      forceSupported: true,
      disabledReason: 'Avatar storage is not configured.',
    }),
  ];
  renderTasks(
    document as unknown as AdminDomDocument,
    container as unknown as AdminDomElement,
    tasks,
    {},
  );
  const inputs = container.querySelectorAll('input');
  assert.equal(inputs.length, 1, 'only the enabled force-supported row has a checkbox');
  assert.equal(rowsOf(container).get('poll')?.querySelector('input')?.checked, false);
  assert.equal(rowsOf(container).get('avatars')?.querySelector('input'), null);
  assert.equal(container.querySelectorAll('form').length, 2, 'disabled avatars renders no form');

  renderTasks(
    document as unknown as AdminDomDocument,
    container as unknown as AdminDomElement,
    tasks.map((entry) => ({
      ...entry,
      pendingWake: false,
      pendingForce: false,
      running: false,
      forceSupported: true,
    })),
    {},
  );
  const rendered = rowsOf(container);
  assert.equal(rendered.get('poll')?.querySelector('input')?.checked, false);
  assert.equal(rendered.get('avatars')?.querySelector('input'), null, 'disabled rows stay without triggers');
  assert.equal(container.querySelectorAll('input').length, 2);
});

test('submitting a run form disables the button during the request and passes the checked force flag', async () => {
  const { document, container } = pageFixture();
  const calls: Array<{ id: string; force: boolean }> = [];
  let release: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });

  renderTasks(
    document as unknown as AdminDomDocument,
    container as unknown as AdminDomElement,
    [task({ id: 'poll', label: 'Account poll', forceSupported: true })],
    {
      onRun: (runTask, force) => {
        calls.push({ id: runTask.id, force });
        return pending;
      },
    },
  );

  const form = container.querySelector('form');
  assert.ok(form !== null);
  const button = form.querySelector('button');
  const checkbox = form.querySelector('input');
  assert.ok(button !== null && checkbox !== null);
  checkbox.checked = true;
  const submit = { type: 'submit' };
  form.dispatchEvent(submit);
  assert.deepEqual(calls, [{ id: 'poll', force: true }]);
  assert.equal(button.disabled, true, 'the submit button is disabled while the request is pending');
  assert.equal(checkbox.disabled, true);
  form.dispatchEvent(submit);
  assert.equal(calls.length, 1, 'a second submit is ignored while the button is disabled');
  release?.();
  await flush();
  assert.equal(button.disabled, false, 'the button is enabled again after the request settles');

  renderTasks(
    document as unknown as AdminDomDocument,
    container as unknown as AdminDomElement,
    [task({ id: 'poll', label: 'Account poll', forceSupported: true })],
    {
      onRun: (runTask, force) => {
        calls.push({ id: runTask.id, force });
      },
    },
  );
  const nextForm = container.querySelector('form');
  assert.ok(nextForm !== null);
  assert.equal(nextForm.querySelector('input')?.checked, false, 'a fresh render resets force to unchecked');
  nextForm.dispatchEvent(submit);
  assert.deepEqual(calls.at(-1), { id: 'poll', force: false });
});

test('mountTasksPage shows loading, reads the admin root, fetches the task list and renders errors and 401 notices', async () => {
  const { document, container } = pageFixture();
  container.setAttribute('data-admin-root', '/luigi/admin');
  const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
  let resolveResponse: ((response: Response) => void) | undefined;
  const response = new Promise<Response>((resolve) => {
    resolveResponse = resolve;
  });
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    requests.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      init,
    });
    return response;
  }) as typeof globalThis.fetch;

  const mounted = mountTasksPage({
    document: document as unknown as AdminDomDocument,
    container: container as unknown as AdminDomElement,
    fetch: fetchImpl,
    schedule: () => {
      throw new Error('no poll should be scheduled during initial loading');
    },
  });
  assert.match(container.textContent, /Loading scheduled tasks/);
  assert.equal(container.children[0]?.getAttribute('role'), 'status');
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, '/luigi/admin/api/tasks');
  assert.equal(requests[0]?.init?.method, 'GET');
  assert.equal(requests[0]?.init?.credentials, 'same-origin');
  const headers = new Headers(requests[0]?.init?.headers);
  assert.equal(headers.get('accept'), 'application/json');
  assert.equal(headers.get('authorization'), null);
  assert.equal(headers.get('cookie'), null);
  resolveResponse?.(jsonResponse(200, { items: [task({ id: 'poll', label: 'Account poll' })] }));
  const result = await mounted;
  assert.equal(result.ok, true);
  assert.equal(container.querySelectorAll('tr').length, 2);

  const errorCases: readonly {
    readonly label: string;
    readonly fetchImpl: typeof globalThis.fetch;
    readonly expected: RegExp;
    readonly sessionExpired?: boolean;
  }[] = [
    {
      label: 'API error',
      fetchImpl: (async () =>
        jsonResponse(500, {
          statusCode: 500,
          error: 'Internal Server Error',
          message: 'tasks are unavailable',
        })) as typeof globalThis.fetch,
      expected: /tasks are unavailable/,
    },
    {
      label: 'malformed response',
      fetchImpl: (async () => jsonResponse(200, { items: [{ id: 42 }] })) as typeof globalThis.fetch,
      expected: /invalid task list/i,
    },
    {
      label: 'network failure',
      fetchImpl: (async () => {
        throw new TypeError('connection reset');
      }) as typeof globalThis.fetch,
      expected: /connection reset/,
    },
    {
      label: 'session expired',
      fetchImpl: (async () =>
        jsonResponse(401, { statusCode: 401, error: 'Unauthorized', message: 'unauthorized' })) as typeof globalThis.fetch,
      expected: /luigi link/,
      sessionExpired: true,
    },
  ];
  for (const testCase of errorCases) {
    const fixture = pageFixture();
    const failed = await mountTasksPage({
      document: fixture.document as unknown as AdminDomDocument,
      container: fixture.container as unknown as AdminDomElement,
      adminRoot: '/admin',
      fetch: testCase.fetchImpl,
      schedule: () => {
        throw new Error('no poll after error');
      },
    });
    assert.equal(failed.ok, false, testCase.label);
    const notice = fixture.container.children[0];
    assert.ok(notice !== undefined, testCase.label);
    assert.equal(notice.getAttribute('role'), 'alert', testCase.label);
    assert.match(fixture.container.textContent, testCase.expected, testCase.label);
    if (testCase.sessionExpired === true) {
      assert.match(notice.className, /notice-session-expired/);
      assert.match(fixture.container.textContent, /Session expired/i);
    } else {
      assert.equal(notice.className, 'notice notice-error', testCase.label);
      assert.equal(fixture.container.textContent.includes('luigi link'), false, testCase.label);
    }
  }
});

test('mountTasksPage polls while a task is running or pendingWake and stops once all tasks are idle', async () => {
  const { document, container } = pageFixture();
  const scheduled: Array<{ callback: () => void; milliseconds: number }> = [];
  const cancelled: unknown[] = [];
  let nextHandle = 0;
  const scheduledHandles: number[] = [];
  let listCall = 0;
  const fetchImpl = (async () => {
    listCall += 1;
    return jsonResponse(200, {
      items: [
        task({
          id: 'poll',
          label: 'Account poll',
          running: listCall === 1,
          pendingWake: listCall === 2,
        }),
      ],
    });
  }) as typeof globalThis.fetch;

  const result = await mountTasksPage({
    document: document as unknown as AdminDomDocument,
    container: container as unknown as AdminDomElement,
    adminRoot: '/admin',
    fetch: fetchImpl,
    schedule: (callback: () => void, milliseconds: number) => {
      nextHandle += 1;
      scheduledHandles.push(nextHandle);
      scheduled.push({ callback, milliseconds });
      return nextHandle;
    },
    cancel: (handle: unknown) => {
      cancelled.push(handle);
    },
  });
  assert.equal(result.ok, true);
  assert.equal(scheduled.length, 1, 'a running task starts polling');
  assert.equal(scheduled[0]?.milliseconds, TASKS_POLL_MS);
  assert.equal(TASKS_POLL_MS, 2_000);
  assert.match(container.textContent, /running/);

  scheduled[0]?.callback();
  await flush();
  assert.equal(listCall, 2);
  assert.match(container.textContent, /queued/, 'the refreshed resource shows the pending wake');
  assert.equal(scheduled.length, 2, 'a pendingWake task keeps polling');
  assert.equal(cancelled.length, 0);

  scheduled[1]?.callback();
  await flush();
  assert.equal(listCall, 3);
  assert.match(container.textContent, /idle/);
  assert.equal(scheduled.length, 2, 'polling stops once no task is running or pendingWake');

  // No idle mount schedules a timer at all.
  const idleFixture = pageFixture();
  const idle = await mountTasksPage({
    document: idleFixture.document as unknown as AdminDomDocument,
    container: idleFixture.container as unknown as AdminDomElement,
    adminRoot: '/admin',
    fetch: (async () =>
      jsonResponse(200, { items: [task({ id: 'poll', label: 'Account poll' })] })) as typeof globalThis.fetch,
    schedule: () => {
      throw new Error('idle lists schedule no poll');
    },
  });
  assert.equal(idle.ok, true);
});

test('a mounted run submits the REST runs resource with force, disables submit, shows a notice and re-fetches without optimistic updates', async () => {
  const { document, container } = pageFixture();
  const requests: Array<{ url: string; method: string; body: string | undefined; init: RequestInit | undefined }> = [];
  let postResolve: ((response: Response) => void) | undefined;
  const postResponse = new Promise<Response>((resolve) => {
    postResolve = resolve;
  });
  const scheduled: Array<{ callback: () => void; milliseconds: number }> = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, method: init?.method ?? 'GET', body: init?.body as string | undefined, init });
    if (init?.method === 'POST') return postResponse;
    if (requests.length === 1) {
      return Promise.resolve(
        jsonResponse(200, { items: [task({ id: 'poll', label: 'Account poll', forceSupported: true })] }),
      );
    }
    return Promise.resolve(
      jsonResponse(200, {
        items: [task({ id: 'poll', label: 'Account poll', forceSupported: true, running: true })],
      }),
    );
  }) as typeof globalThis.fetch;

  const mounted = mountTasksPage({
    document: document as unknown as AdminDomDocument,
    container: container as unknown as AdminDomElement,
    adminRoot: '/admin',
    fetch: fetchImpl,
    schedule: (callback: () => void, milliseconds: number) => {
      scheduled.push({ callback, milliseconds });
      return scheduled.length;
    },
    cancel: () => {},
  });
  const initial = await mounted;
  assert.equal(initial.ok, true);
  assert.equal(requests.length, 1);
  assert.equal(scheduled.length, 0);

  const form = container.querySelector('form');
  assert.ok(form !== null);
  const checkbox = form.querySelector('input');
  const button = form.querySelector('button');
  assert.ok(checkbox !== null && button !== null);
  checkbox.checked = true;
  form.dispatchEvent({ type: 'submit' });
  assert.equal(button.disabled, true, 'submit is disabled during the run request');
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.url, '/admin/api/tasks/poll/runs');
  assert.equal(requests[1]?.method, 'POST');
  assert.equal(requests[1]?.body, JSON.stringify({ force: true }));
  assert.equal(requests[1]?.init?.credentials, 'same-origin');
  const headers = new Headers(requests[1]?.init?.headers);
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(headers.get('accept'), 'application/json');
  assert.equal(headers.get('authorization'), null);
  assert.equal(headers.get('cookie'), null);
  assert.match(container.textContent, /idle/, 'no optimistic state change before the 202 response');

  postResolve?.(
    jsonResponse(202, {
      task: task({ id: 'poll', label: 'Account poll', forceSupported: true, running: true }),
    }),
  );
  await flush();
  await flush();
  assert.equal(requests.length, 3, 'a successful run re-fetches the affected task list');
  assert.equal(requests[2]?.url, '/admin/api/tasks');
  assert.equal(requests[2]?.method, 'GET');
  assert.match(container.textContent, /Run requested/);
  assert.match(container.textContent, /running/, 'the refreshed resource shows the new state');
  assert.equal(scheduled.length, 1, 'a newly running task starts polling');
  assert.equal(scheduled[0]?.milliseconds, TASKS_POLL_MS);

  // A failed run keeps the list and shows the API message in a notice.
  const failureFixture = pageFixture();
  const failureFetch = ((_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'POST') {
      return Promise.resolve(
        jsonResponse(409, {
          statusCode: 409,
          error: 'Conflict',
          message: 'scheduled task is disabled: poll',
        }),
      );
    }
    return Promise.resolve(
      jsonResponse(200, {
        items: [task({ id: 'poll', label: 'Account poll', forceSupported: true })],
      }),
    );
  }) as typeof globalThis.fetch;
  const failureMount = await mountTasksPage({
    document: failureFixture.document as unknown as AdminDomDocument,
    container: failureFixture.container as unknown as AdminDomElement,
    adminRoot: '/admin',
    fetch: failureFetch,
    schedule: () => {
      throw new Error('no poll for an idle failure fixture');
    },
  });
  assert.equal(failureMount.ok, true);
  const failureForm = failureFixture.container.querySelector('form');
  assert.ok(failureForm !== null);
  const failureButton = failureForm.querySelector('button');
  assert.ok(failureButton !== null);
  failureForm.dispatchEvent({ type: 'submit' });
  await flush();
  await flush();
  assert.equal(failureButton.disabled, false, 'the trigger is enabled again after a failed request');
  assert.match(failureFixture.container.textContent, /scheduled task is disabled: poll/);
  assert.match(failureFixture.container.textContent, /Account poll/, 'the last good list stays visible');
  assert.equal(failureFixture.container.querySelectorAll('tr').length, 2);
});

test('a 401 during a mounted run shows the session-expired notice pointing to luigi link', async () => {
  const { document, container } = pageFixture();
  const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'POST') {
      return Promise.resolve(
        jsonResponse(401, { statusCode: 401, error: 'Unauthorized', message: 'unauthorized' }),
      );
    }
    return Promise.resolve(
      jsonResponse(200, { items: [task({ id: 'poll', label: 'Account poll' })] }),
    );
  }) as typeof globalThis.fetch;
  const mounted = await mountTasksPage({
    document: document as unknown as AdminDomDocument,
    container: container as unknown as AdminDomElement,
    adminRoot: '/admin',
    fetch: fetchImpl,
    schedule: () => {
      throw new Error('no poll for idle');
    },
  });
  assert.equal(mounted.ok, true);
  const form = container.querySelector('form');
  assert.ok(form !== null);
  form.dispatchEvent({ type: 'submit' });
  await flush();
  await flush();
  assert.match(container.textContent, /Session expired/i);
  assert.match(container.textContent, /luigi link/);
  const notice = elementWithClass(container, 'div', 'notice-session-expired');
  assert.equal(notice.getAttribute('role'), 'alert');
});
