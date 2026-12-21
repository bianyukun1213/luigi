import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { TaskId, TaskView } from '../scheduling/task-registry.ts';
import {
  attributeOf,
  attributesOfTag,
  descendantElements,
  elementsOf,
  elementsOfTag,
  elementsWithClass,
  hasClass,
  refreshContentOf,
  styleTextOf,
  textOf,
  titleOf,
  visibleBodyTextOf,
} from '../fixtures/html-dom.ts';
import type { HtmlElement } from '../fixtures/html-dom.ts';
import { renderTasksPage } from './admin-views.ts';

/**
 * Ticket 39: the Tasks page renderer, exercised as a pure function through the
 * shared Eta admin shell. Assertions read the parsed document, its attributes,
 * roles and text; no test freezes whitespace, attribute order or tag adjacency.
 */

const STARTED = new Date('2026-01-01T00:00:00.000Z');
const FINISHED = new Date('2026-01-01T00:00:02.000Z');
const NEXT_CHECK = new Date('2026-01-01T00:00:32.000Z');
const NEXT_DUE = new Date('2026-01-01T00:05:00.000Z');

function task(overrides: Partial<TaskView> & Pick<TaskView, 'id' | 'label'>): TaskView {
  return {
    enabled: true,
    forceSupported: false,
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
    ...overrides,
  };
}

function compact(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function visibleText(element: HtmlElement): string {
  return compact(textOf(element));
}

function taskRow(html: string, id: string): HtmlElement {
  const row = elementsWithClass(html, 'task').find(
    (element) => element.tagName === 'tr' && attributeOf(element, 'data-task-id') === id,
  );
  assert.ok(row !== undefined, `row ${id} is rendered`);
  return row;
}

function taskCell(row: HtmlElement, name: string): HtmlElement {
  const cell = descendantElements(row).find(
    (element) => element.tagName === 'td' && hasClass(element, name),
  );
  assert.ok(cell !== undefined, `cell ${name} is rendered`);
  return cell;
}

function timesIn(element: HtmlElement): Array<{ datetime: string | undefined; text: string }> {
  return descendantElements(element)
    .filter((child) => child.tagName === 'time')
    .map((child) => ({ datetime: attributeOf(child, 'datetime'), text: textOf(child) }));
}

function inlineScript(html: string): HtmlElement {
  const scripts = elementsOfTag(html, 'script');
  assert.equal(scripts.length, 1, 'the page carries one shared inline script');
  const script = scripts[0];
  assert.ok(script !== undefined);
  assert.equal(attributeOf(script, 'src'), undefined, 'the shared script is inline');
  return script;
}

test('the Tasks page renders through the shared shell with every task field, ISO time elements, placeholders and no refresh when idle', () => {
  const html = renderTasksPage(
    [
      task({
        id: 'poll',
        label: 'Account poll',
        nextCheckAt: NEXT_CHECK,
        nextDueAt: NEXT_DUE,
        lastStartedAt: STARTED,
        lastFinishedAt: FINISHED,
        lastSummary: '2 polled, 1 quiet',
      }),
      task({
        id: 'delivery',
        label: 'Webmention delivery',
        kind: 'fixed',
        intervalMs: 30_000,
        lastStartedAt: STARTED,
        lastFinishedAt: FINISHED,
        lastSummary: '1 attempted, 0 sent, 0 skipped, 0 failed, 1 errored',
        lastError: 'the store is busy',
      }),
      task({
        id: 'avatars',
        label: 'Avatar work',
        enabled: false,
        disabledReason: 'Avatar storage is not configured, so avatar jobs are not enabled.',
      }),
    ],
    '/admin',
  );

  assert.equal(titleOf(html), 'luigi admin — Scheduled tasks');
  assert.equal(attributesOfTag(html, 'html')[0]?.lang, 'en');
  assert.equal(elementsOfTag(html, 'main').length, 1);
  const heading = elementsOfTag(html, 'h1');
  assert.equal(heading.length, 1);
  assert.equal(textOf(heading[0] as HtmlElement), 'Scheduled tasks');
  assert.match(visibleBodyTextOf(html), /background passes/);

  assert.ok(inlineScript(html).childNodes.length > 0);
  assert.match(textOf(inlineScript(html)), /Intl\.DateTimeFormat/);
  assert.equal(elementsOfTag(html, 'link').length, 0, 'no external stylesheet link');
  assert.match(styleTextOf(html), /\.tabs/, 'the shared inline styles are present');
  assert.equal(refreshContentOf(html), undefined, 'idle tasks never refresh the page');

  const nav = elementsOf(html).find(
    (element) => element.tagName === 'nav' && attributeOf(element, 'aria-label') === 'Admin views',
  );
  assert.ok(nav !== undefined);
  const links = descendantElements(nav)
    .filter((element) => element.tagName === 'a')
    .map((element) => ({
      label: textOf(element).trim(),
      href: attributeOf(element, 'href'),
      current: attributeOf(element, 'aria-current') === 'page',
    }));
  assert.deepEqual(
    links.map((link) => link.label),
    ['Accounts', 'Interactions', 'Authors', 'Blocklist', 'Mappings', 'Tasks', 'Own sites'],
  );
  assert.deepEqual(
    links.map((link) => link.href),
    [
      '/admin',
      '/admin/interactions',
      '/admin/authors',
      '/admin/blocklist',
      '/admin/mappings',
      '/admin/tasks',
      '/admin/own-sites',
    ],
  );
  assert.deepEqual(
    links.filter((link) => link.current).map((link) => link.label),
    ['Tasks'],
  );

  const table = elementsWithClass(html, 'tasks')[0];
  assert.ok(table !== undefined, 'the tasks table is present');
  assert.deepEqual(
    descendantElements(table)
      .filter((element) => element.tagName === 'th')
      .map((element) => textOf(element).trim()),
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

  const poll = taskRow(html, 'poll');
  const pollName = taskCell(poll, 'task-name');
  assert.match(visibleText(pollName), /Account poll/);
  assert.ok(
    descendantElements(pollName).some(
      (element) => element.tagName === 'code' && textOf(element) === 'poll',
    ),
  );
  assert.match(visibleText(pollName), /due-driven/);
  assert.match(visibleText(pollName), /30s \(30000 ms\)/);
  assert.match(visibleText(taskCell(poll, 'task-enabled')), /\benabled\b/);
  assert.equal(visibleText(taskCell(poll, 'task-state')), 'idle');
  assert.deepEqual(timesIn(taskCell(poll, 'next-check')), [
    { datetime: NEXT_CHECK.toISOString(), text: NEXT_CHECK.toISOString() },
  ]);
  assert.deepEqual(timesIn(taskCell(poll, 'next-due')), [
    { datetime: NEXT_DUE.toISOString(), text: NEXT_DUE.toISOString() },
  ]);
  assert.deepEqual(timesIn(taskCell(poll, 'last-started')), [
    { datetime: STARTED.toISOString(), text: STARTED.toISOString() },
  ]);
  assert.deepEqual(timesIn(taskCell(poll, 'last-finished')), [
    { datetime: FINISHED.toISOString(), text: FINISHED.toISOString() },
  ]);
  assert.equal(visibleText(taskCell(poll, 'last-summary')), '2 polled, 1 quiet');
  assert.match(visibleText(taskCell(poll, 'last-error')), /none/);
  assert.equal(elementsWithClassElement(taskCell(poll, 'last-error'), 'never'), true);

  const delivery = taskRow(html, 'delivery');
  assert.match(visibleText(taskCell(delivery, 'task-name')), /fixed interval/);
  assert.equal(visibleText(taskCell(delivery, 'next-check')), 'not scheduled');
  assert.equal(visibleText(taskCell(delivery, 'next-due')), 'no persisted due time');
  assert.equal(
    visibleText(taskCell(delivery, 'last-summary')),
    '1 attempted, 0 sent, 0 skipped, 0 failed, 1 errored',
  );
  assert.equal(visibleText(taskCell(delivery, 'last-error')), 'the store is busy');
  for (const name of ['next-check', 'next-due']) {
    assert.equal(elementsWithClassElement(taskCell(delivery, name), 'never'), true);
  }

  const avatars = taskRow(html, 'avatars');
  assert.match(visibleText(taskCell(avatars, 'task-enabled')), /disabled/);
  assert.match(visibleText(taskCell(avatars, 'task-enabled')), /Avatar storage is not configured/);
  assert.equal(visibleText(taskCell(avatars, 'task-state')), 'idle');
  for (const name of [
    'next-check',
    'next-due',
    'last-started',
    'last-finished',
    'last-summary',
    'last-error',
  ]) {
    const cell = taskCell(avatars, name);
    assert.ok(visibleText(cell).length > 0, `${name}: absent values show a useful placeholder`);
    assert.equal(elementsWithClassElement(cell, 'never'), true, `${name}: placeholder is marked as absent`);
  }
});

function elementsWithClassElement(element: HtmlElement, className: string): boolean {
  return descendantElements(element).some((child) => hasClass(child, className));
}

test('a running or pending-wake task emits a meta refresh and shows running with queued when an extra pass is pending', () => {
  const both = renderTasksPage(
    [
      task({
        id: 'poll',
        label: 'Account poll',
        running: true,
        pendingWake: true,
        pendingForce: true,
      }),
    ],
    '/admin',
  );
  assert.equal(refreshContentOf(both), '2');
  const bothState = taskCell(taskRow(both, 'poll'), 'task-state');
  const bothSpans = descendantElements(bothState).filter((element) => hasClass(element, 'state'));
  assert.deepEqual(
    bothSpans.map((element) => ({ text: textOf(element), classes: attributeOf(element, 'class') })),
    [
      { text: 'running', classes: 'state running' },
      { text: 'queued', classes: 'state queued' },
    ],
    'the running state leads and the queued extra pass follows',
  );
  assert.match(visibleText(bothState), /forced/, 'a pending forced wake is visible on the page');

  const runningOnly = renderTasksPage(
    [task({ id: 'poll', label: 'Account poll', running: true })],
    '/admin',
  );
  assert.equal(refreshContentOf(runningOnly), '2');
  const runningOnlyCell = taskCell(taskRow(runningOnly, 'poll'), 'task-state');
  assert.deepEqual(
    descendantElements(runningOnlyCell)
      .filter((element) => hasClass(element, 'state'))
      .map((element) => textOf(element)),
    ['running'],
  );
  assert.equal(visibleText(runningOnlyCell), 'running');

  const queued = renderTasksPage(
    [
      task({ id: 'poll', label: 'Account poll', pendingWake: true }),
      task({ id: 'delivery', label: 'Webmention delivery', kind: 'fixed' }),
    ],
    '/admin',
  );
  assert.equal(refreshContentOf(queued), '2');
  const queuedCell = taskCell(taskRow(queued, 'poll'), 'task-state');
  assert.equal(visibleText(queuedCell), 'queued');
  assert.equal(/running/.test(visibleText(queuedCell)), false);
  assert.equal(visibleText(taskCell(taskRow(queued, 'delivery'), 'task-state')), 'idle');
  assert.equal(visibleText(queuedCell).includes('forced'), false);
  assert.equal(elementsWithClassElement(queuedCell, 'pending-force'), false);

  const queuedForced = renderTasksPage(
    [task({ id: 'poll', label: 'Account poll', pendingWake: true, pendingForce: true })],
    '/admin',
  );
  const queuedForcedState = taskCell(taskRow(queuedForced, 'poll'), 'task-state');
  assert.equal(visibleText(queuedForcedState), 'queued forced wake pending');
  assert.equal(elementsWithClassElement(queuedForcedState, 'pending-force'), true);

  const idle = renderTasksPage([task({ id: 'poll', label: 'Account poll' })], '/admin');
  assert.equal(refreshContentOf(idle), undefined);
});

test('every enabled task row has a Run now form posting under the admin root, and disabled rows have no trigger', () => {
  const html = renderTasksPage(
    [
      task({ id: 'poll', label: 'Account poll', forceSupported: true }),
      task({ id: 'delivery', label: 'Webmention delivery', kind: 'fixed', forceSupported: true }),
      task({ id: 'discovery', label: 'Own-site discovery', kind: 'fixed', forceSupported: true }),
      task({ id: 'author-refresh', label: 'Author refresh', forceSupported: true }),
      task({
        id: 'avatars',
        label: 'Avatar work',
        enabled: false,
        disabledReason: 'Avatar storage is not configured.',
      }),
    ],
    '/sub/admin',
  );

  for (const id of ['poll', 'delivery', 'discovery', 'author-refresh']) {
    const row = taskRow(html, id);
    const forms = descendantElements(row).filter((element) => element.tagName === 'form');
    assert.equal(forms.length, 1, `${id} row renders one form`);
    const form = forms[0] as HtmlElement;
    assert.equal((attributeOf(form, 'method') ?? '').toLowerCase(), 'post');
    assert.equal(attributeOf(form, 'action'), `/sub/admin/tasks/${id}/run`);
    const buttons = descendantElements(form).filter((element) => element.tagName === 'button');
    assert.equal(buttons.length, 1);
    assert.equal(attributeOf(buttons[0] as HtmlElement, 'type'), 'submit');
    assert.equal(textOf(buttons[0] as HtmlElement), 'Run now');
    const inputs = descendantElements(form).filter((element) => element.tagName === 'input');
    assert.equal(inputs.length, 1);
    const checkbox = inputs[0] as HtmlElement;
    assert.equal(attributeOf(checkbox, 'type'), 'checkbox');
    assert.equal(attributeOf(checkbox, 'name'), 'force');
    assert.equal(attributeOf(checkbox, 'value'), 'on');
    assert.equal(attributeOf(checkbox, 'checked'), undefined, 'the force checkbox is unchecked by default');
    const labels = descendantElements(form).filter((element) => element.tagName === 'label');
    assert.equal(labels.length, 1);
    assert.match(visibleText(labels[0] as HtmlElement), /Force full run/);
    assert.ok(descendantElements(labels[0] as HtmlElement).includes(checkbox), 'the checkbox has an accessible label');
  }

  const disabled = taskRow(html, 'avatars');
  assert.equal(
    descendantElements(disabled).some((element) => ['form', 'button', 'input'].includes(element.tagName)),
    false,
    'a disabled task has no trigger control',
  );
  assert.equal(visibleText(disabled).includes('Force full run'), false);
  assert.equal(html.includes('token'), false, 'the forms carry no token');
});

test('Force full run appears on rows whose descriptor supports force, starts unchecked on every render and is absent from unsupported rows', () => {
  const render = (overrides: Partial<TaskView> = {}): string =>
    renderTasksPage(
      [
        task({ id: 'poll', label: 'Account poll', forceSupported: true, ...overrides }),
        task({ id: 'delivery', label: 'Webmention delivery', kind: 'fixed', forceSupported: true }),
        task({ id: 'discovery', label: 'Own-site discovery', kind: 'fixed', forceSupported: true }),
        task({ id: 'author-refresh', label: 'Author refresh', forceSupported: true }),
        task({ id: 'avatars', label: 'Avatar work', forceSupported: false }),
      ],
      '/admin',
    );

  const idle = render();
  for (const id of ['poll', 'delivery', 'discovery', 'author-refresh']) {
    const row = taskRow(idle, id);
    const checkbox = descendantElements(row).find(
      (element) => element.tagName === 'input' && attributeOf(element, 'name') === 'force',
    );
    assert.ok(checkbox !== undefined, `${id} has a force checkbox`);
    assert.equal(attributeOf(checkbox, 'type'), 'checkbox');
    assert.equal(attributeOf(checkbox, 'checked'), undefined);
    const label = descendantElements(row).find((element) => element.tagName === 'label');
    assert.match(visibleText(label as HtmlElement), /Force full run/);
    assert.equal(
      descendantElements(row).some(
        (element) => element.tagName === 'button' && textOf(element) === 'Run now',
      ),
      true,
      'the checkbox sits beside Run now',
    );
  }

  for (const overrides of [
    { running: true, pendingWake: true, pendingForce: true },
    { pendingWake: true, pendingForce: true },
  ] as const) {
    const rendered = render(overrides);
    for (const id of ['poll', 'delivery', 'discovery', 'author-refresh']) {
      const checkbox = descendantElements(taskRow(rendered, id)).find(
        (element) => element.tagName === 'input' && attributeOf(element, 'name') === 'force',
      );
      assert.ok(checkbox !== undefined);
      assert.equal(
        attributeOf(checkbox, 'checked'),
        undefined,
        'a pending forced wake does not pre-check the next render',
      );
    }
  }

  const avatars = taskRow(idle, 'avatars');
  assert.equal(
    descendantElements(avatars).some((element) => attributeOf(element, 'name') === 'force'),
    false,
  );
  assert.equal(visibleText(avatars).includes('Force full run'), false);
  assert.equal(
    descendantElements(avatars).some((element) => element.tagName === 'input'),
    false,
  );
});

test('a task row gets the force checkbox when its own descriptor flag is on', () => {
  const html = renderTasksPage(
    [
      task({ id: 'poll', label: 'Account poll', forceSupported: true }),
      task({ id: 'delivery', label: 'Webmention delivery', kind: 'fixed', forceSupported: true }),
      task({ id: 'discovery', label: 'Own-site discovery', kind: 'fixed', forceSupported: true }),
      task({ id: 'author-refresh', label: 'Author refresh', forceSupported: true }),
      task({ id: 'avatars', label: 'Avatar work', forceSupported: true }),
    ],
    '/admin',
  );
  for (const id of ['poll', 'delivery', 'discovery', 'author-refresh', 'avatars']) {
    const row = taskRow(html, id);
    const checkbox = descendantElements(taskCell(row, 'task-actions')).find(
      (element) => element.tagName === 'input',
    );
    assert.ok(checkbox !== undefined, `${id} enables force through its descriptor flag`);
    assert.equal(attributeOf(checkbox, 'type'), 'checkbox');
    assert.equal(attributeOf(checkbox, 'name'), 'force');
    assert.equal(attributeOf(checkbox, 'checked'), undefined);
    assert.match(visibleText(taskCell(row, 'task-actions')), /Force full run/);
  }
});

test('a disabled avatars row has no force checkbox or trigger even when its descriptor flags force support', () => {
  const html = renderTasksPage(
    [
      task({
        id: 'avatars',
        label: 'Avatar work',
        enabled: false,
        forceSupported: true,
        disabledReason: 'Avatar storage is not configured, so avatar jobs are not enabled.',
      }),
    ],
    '/admin',
  );
  const disabled = taskRow(html, 'avatars');
  assert.equal(
    descendantElements(disabled).some((element) => ['form', 'button', 'input'].includes(element.tagName)),
    false,
  );
  assert.equal(visibleText(disabled).includes('Force full run'), false);
});

test('the Tasks page marks Tasks active, builds its link from the configured admin root and escapes every shown value in content and attributes', () => {
  const attack = `</script><script>alert("label")</script><img src=x onerror=alert(1)>&'"`;
  const hostileId = `poll${attack}`;
  const html = renderTasksPage(
    [
      task({
        id: hostileId as TaskId,
        label: `<script>alert("label")</script>${attack}`,
        kind: 'fixed',
        intervalMs: 31_000,
        forceSupported: true,
        lastSummary: `<img src=x onerror=alert(1)>${attack}`,
        lastError: `<b>boom & bust</b>${attack}`,
        lastStartedAt: STARTED,
        lastFinishedAt: FINISHED,
        nextCheckAt: NEXT_CHECK,
      }),
      task({
        id: 'avatars',
        label: 'Avatar work',
        enabled: false,
        disabledReason: `<i>why</i>${attack}`,
      }),
    ],
    '/sub/admin',
  );

  const nav = elementsOf(html).find(
    (element) => element.tagName === 'nav' && attributeOf(element, 'aria-label') === 'Admin views',
  );
  assert.ok(nav !== undefined);
  const tasksLink = descendantElements(nav).find(
    (element) => element.tagName === 'a' && textOf(element).trim() === 'Tasks',
  );
  assert.ok(tasksLink !== undefined);
  assert.equal(attributeOf(tasksLink, 'href'), '/sub/admin/tasks');
  assert.equal(attributeOf(tasksLink, 'aria-current'), 'page');
  assert.equal(hasClass(tasksLink, 'active'), true);
  for (const link of descendantElements(nav).filter((element) => element.tagName === 'a')) {
    assert.ok((attributeOf(link, 'href') ?? '').startsWith('/sub/admin'));
  }

  assert.equal(elementsOfTag(html, 'script').length, 1, 'a label cannot inject another script');
  assert.equal(elementsOfTag(html, 'img').length, 0, 'hostile markup creates no image element');
  assert.equal(elementsOfTag(html, 'b').length, 0, 'hostile markup creates no element');
  assert.equal(elementsOfTag(html, 'i').length, 0, 'hostile markup creates no element');
  for (const element of elementsOf(html)) {
    for (const attribute of element.attrs) {
      assert.equal(attribute.name.startsWith('on'), false, `no event-handler attribute ${attribute.name}`);
    }
  }
  const row = taskRow(html, hostileId);
  assert.equal(attributeOf(row, 'data-task-id'), hostileId, 'an id stays one escaped attribute value');
  const rowText = visibleText(row);
  assert.ok(rowText.includes(`<script>alert("label")</script>${attack}`), 'the label text stays text');
  assert.ok(rowText.includes(`<img src=x onerror=alert(1)>${attack}`), 'the summary stays text');
  assert.ok(rowText.includes(`<b>boom & bust</b>${attack}`), 'the error stays text');
  assert.ok(visibleText(taskRow(html, 'avatars')).includes(`<i>why</i>${attack}`), 'the reason stays text');
  const form = descendantElements(row).find((element) => element.tagName === 'form');
  assert.ok(form !== undefined);
  const action = attributeOf(form, 'action') ?? '';
  assert.equal(action, `/sub/admin/tasks/${encodeURIComponent(hostileId)}/run`);
  assert.equal(action.includes('"'), false, 'the form action carries no attribute break-out');
  assert.equal(action.includes('<') || action.includes('>'), false, 'the encoded path keeps the hostile id inert');
  assert.equal(textOf(inlineScript(html)).includes(attack), false, 'hostile text never reaches the shared script');
});

test('an empty task registry renders a clear placeholder through the shared shell', () => {
  const html = renderTasksPage([], '/admin');
  assert.equal(titleOf(html), 'luigi admin — Scheduled tasks');
  assert.match(visibleBodyTextOf(html), /No scheduled tasks are registered\./);
  assert.equal(elementsWithClass(html, 'task').length, 0);
  assert.equal(elementsOfTag(html, 'form').length, 0);
  assert.equal(refreshContentOf(html), undefined);
});
