import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { TaskView } from '../scheduling/task-registry.ts';
import { renderTasksPage } from './admin-views.ts';

/**
 * The Tasks page renderer, exercised as a pure function: every fact it shows is
 * handed in. The renderer is the server side of the page, so its output is the
 * HTML a browser receives.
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

function plain(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function row(html: string, id: string): string {
  const match = new RegExp(`<tr class="task" data-task-id="${id}">([\\s\\S]*?)</tr>`).exec(html);
  assert.ok(match !== null, `row ${id} is rendered`);
  return match[1] ?? '';
}

function cell(rowHtml: string, name: string): string {
  const match = new RegExp(`<td class="${name}">([\\s\\S]*?)</td>`).exec(rowHtml);
  assert.ok(match !== null, `cell ${name} is rendered`);
  return match[1] ?? '';
}

test('the renderer shows every task field, ISO time elements, clear placeholders, and no refresh when all tasks are idle', () => {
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

  assert.match(html, /^<!doctype html><html lang="en">/);
  assert.equal((html.match(/<script\b/gi) ?? []).length, 1, 'the page carries only the shared time-formatting script');
  assert.match(html, /Intl\.DateTimeFormat/, 'the shared script formats times in the browser');
  assert.equal(html.includes('http-equiv="refresh"'), false, 'idle tasks never refresh the page');

  const poll = row(html, 'poll');
  assert.match(plain(cell(poll, 'task-name')), /Account poll/);
  assert.match(cell(poll, 'task-name'), />poll</);
  assert.match(plain(cell(poll, 'task-name')), /due-driven/);
  assert.match(plain(cell(poll, 'task-name')), /30s \(30000 ms\)/);
  assert.match(cell(poll, 'task-enabled'), />enabled</);
  assert.match(plain(cell(poll, 'task-state')), /^idle$/);
  assert.equal(
    cell(poll, 'next-check'),
    `<time datetime="${NEXT_CHECK.toISOString()}">${NEXT_CHECK.toISOString()}</time>`,
  );
  assert.equal(
    cell(poll, 'next-due'),
    `<time datetime="${NEXT_DUE.toISOString()}">${NEXT_DUE.toISOString()}</time>`,
  );
  assert.equal(
    cell(poll, 'last-started'),
    `<time datetime="${STARTED.toISOString()}">${STARTED.toISOString()}</time>`,
  );
  assert.equal(
    cell(poll, 'last-finished'),
    `<time datetime="${FINISHED.toISOString()}">${FINISHED.toISOString()}</time>`,
  );
  assert.equal(plain(cell(poll, 'last-summary')), '2 polled, 1 quiet');
  assert.match(cell(poll, 'last-error'), /class="never"/, 'an absent error is a placeholder');

  const delivery = row(html, 'delivery');
  assert.match(plain(cell(delivery, 'task-name')), /fixed interval/);
  assert.match(cell(delivery, 'next-check'), /class="never"/);
  assert.match(cell(delivery, 'next-due'), /class="never"/);
  assert.equal(plain(cell(delivery, 'last-summary')), '1 attempted, 0 sent, 0 skipped, 0 failed, 1 errored');
  assert.equal(plain(cell(delivery, 'last-error')), 'the store is busy');

  const avatars = row(html, 'avatars');
  assert.match(cell(avatars, 'task-enabled'), />disabled</);
  assert.match(plain(cell(avatars, 'task-enabled')), /Avatar storage is not configured/);
  for (const name of ['next-check', 'next-due', 'last-started', 'last-finished', 'last-summary', 'last-error']) {
    assert.ok(plain(cell(avatars, name)).length > 0, `${name}: absent values show a useful placeholder`);
    assert.match(cell(avatars, name), /class="never"/, `${name}: placeholder is marked as absent`);
  }
});

test('a running or pending-wake task emits a plain HTML meta refresh and shows running with queued when an extra pass is waiting', () => {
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
  assert.match(both, /<meta http-equiv="refresh" content="\d+">/);
  const bothStateCell = cell(row(both, 'poll'), 'task-state');
  assert.match(bothStateCell, /<span class="state running">running<\/span>/);
  assert.match(bothStateCell, /<span class="state queued">queued<\/span>/);
  const bothState = plain(bothStateCell);
  assert.match(bothState, /\brunning\b/);
  assert.match(bothState, /\bqueued\b/, 'the queued extra pass stays visible while the current pass runs');
  assert.ok(
    bothState.indexOf('running') < bothState.indexOf('queued'),
    'the running state leads and the queued extra pass follows',
  );
  assert.match(bothState, /forced/, 'a pending forced wake is visible on the page');

  const runningOnly = renderTasksPage(
    [task({ id: 'poll', label: 'Account poll', running: true })],
    '/admin',
  );
  assert.match(runningOnly, /<meta http-equiv="refresh" content="\d+">/);
  const runningOnlyCell = cell(row(runningOnly, 'poll'), 'task-state');
  assert.match(runningOnlyCell, /<span class="state running">running<\/span>/);
  assert.equal(
    runningOnlyCell.includes('queued'),
    false,
    'a running pass with no pending wake shows no queued state',
  );
  assert.equal(plain(runningOnlyCell), 'running');

  const queued = renderTasksPage(
    [
      task({
        id: 'poll',
        label: 'Account poll',
        pendingWake: true,
      }),
      task({ id: 'delivery', label: 'Webmention delivery', kind: 'fixed' }),
    ],
    '/admin',
  );
  assert.match(queued, /<meta http-equiv="refresh" content="\d+">/);
  assert.match(cell(row(queued, 'poll'), 'task-state'), /<span class="state queued">queued<\/span>/);
  assert.equal(cell(row(queued, 'poll'), 'task-state').includes('running'), false);
  assert.match(plain(cell(row(queued, 'poll'), 'task-state')), /^queued$/);
  assert.match(plain(cell(row(queued, 'delivery'), 'task-state')), /^idle$/);
  assert.equal(
    plain(cell(row(queued, 'poll'), 'task-state')).includes('forced'),
    false,
    'an ordinary queued wake carries no forced marker',
  );

  const queuedForced = renderTasksPage(
    [task({ id: 'poll', label: 'Account poll', pendingWake: true, pendingForce: true })],
    '/admin',
  );
  const queuedForcedState = plain(cell(row(queuedForced, 'poll'), 'task-state'));
  assert.match(queuedForcedState, /^queued\b/);
  assert.match(queuedForcedState, /forced/, 'a queued forced wake is visible on the page');

  const idle = renderTasksPage(
    [task({ id: 'poll', label: 'Account poll' })],
    '/admin',
  );
  assert.equal(idle.includes('http-equiv="refresh"'), false);
});

test('every enabled task row has a Run now form posting to the task run path under the admin root, and disabled rows have no trigger', () => {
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
    const rowHtml = row(html, id);
    const form = /<form\b([^>]*)>([\s\S]*?)<\/form>/.exec(rowHtml);
    assert.ok(form !== null, `${id} row renders a form`);
    const attrs = form[1] ?? '';
    assert.match(attrs, /\bmethod="post"/i, `${id} form posts`);
    assert.equal(
      /\baction="([^"]*)"/.exec(attrs)?.[1],
      `/sub/admin/tasks/${id}/run`,
      `${id} form action carries the admin root and the task id`,
    );
    assert.match(
      form[2] ?? '',
      /<button\b[^>]*type="submit"[^>]*>Run now<\/button>/,
      `${id} form has a Run now submit button`,
    );
    assert.match(
      form[2] ?? '',
      /<input\b[^>]*\btype="checkbox"[^>]*\bname="force"[^>]*>/,
      `${id} row has a force checkbox inside its Run now form`,
    );
    assert.match(plain(form[2] ?? ''), /Force full run/);
    assert.equal(/\bchecked\b/.test(rowHtml), false, 'the force checkbox is unchecked by default');
  }

  const disabled = row(html, 'avatars');
  assert.equal(/<form\b|<button\b|<input\b/i.test(disabled), false, 'a disabled task has no trigger control');
  assert.equal(html.includes('token'), false, 'the forms carry no token');
});

test('the Force full run checkbox appears on rows whose task supports force, stays unchecked on every render, and is absent from unsupported rows', () => {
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
    const forcedRow = row(idle, id);
    const form = /<form\b[^>]*>([\s\S]*?)<\/form>/.exec(forcedRow)?.[1] ?? '';
    assert.match(form, /<input\b[^>]*\btype="checkbox"[^>]*\bname="force"[^>]*>/);
    assert.match(form, /<button\b[^>]*type="submit"[^>]*>Run now<\/button>/, 'the checkbox sits beside Run now');
    assert.match(plain(form), /Force full run/);
    assert.equal(/\bchecked\b/.test(forcedRow), false, 'the checkbox starts unchecked');
    assert.equal(/<input\b[^>]*\bchecked\b/.test(forcedRow), false);
  }

  const queuedForced = render({ running: true, pendingWake: true, pendingForce: true });
  const pending = render({ pendingWake: true, pendingForce: true });
  for (const id of ['poll', 'delivery', 'discovery', 'author-refresh']) {
    assert.equal(
      /\bchecked\b/.test(row(queuedForced, id)),
      false,
      'a pending forced wake does not pre-check the next render',
    );
    assert.equal(/\bchecked\b/.test(row(pending, id)), false, 'every render starts unchecked');
  }

  for (const id of ['avatars']) {
    const rowHtml = row(idle, id);
    assert.equal(rowHtml.includes('name="force"'), false, `${id} has no force control`);
    assert.equal(rowHtml.includes('Force full run'), false, `${id} has no force label`);
    assert.equal(/<input\b/i.test(rowHtml), false, `${id} has no input`);
  }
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
    assert.match(
      cell(row(html, id), 'task-actions'),
      /<input\b[^>]*\btype="checkbox"[^>]*\bname="force"[^>]*>/,
      `${id} enables force through its descriptor flag`,
    );
    assert.match(plain(cell(row(html, id), 'task-actions')), /Force full run/);
    assert.equal(/\bchecked\b/.test(row(html, id)), false, `${id} force checkbox is unchecked by default`);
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
  const disabled = row(html, 'avatars');
  assert.equal(/<form\b|<button\b|<input\b/i.test(disabled), false, 'a disabled row renders no trigger controls');
  assert.equal(disabled.includes('Force full run'), false);
});

test('the Tasks page marks Tasks active, builds its link from the configured admin root, and escapes every shown value', () => {
  const html = renderTasksPage(
    [
      task({
        id: 'poll',
        label: '<script>alert("label")</script>',
        lastSummary: '<img src=x onerror=alert(1)>',
        lastError: '<b>boom & bust</b>',
        lastStartedAt: STARTED,
        lastFinishedAt: FINISHED,
        nextCheckAt: NEXT_CHECK,
      }),
    ],
    '/sub/admin',
  );

  const nav = /<nav\b[^>]*aria-label="Admin views"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[0] ?? '';
  assert.ok(nav.includes('href="/sub/admin/tasks"'), 'the Tasks tab link carries the admin root');
  const tasksLink = /<a\b([^>]*)>Tasks<\/a>/.exec(nav)?.[1] ?? '';
  assert.match(tasksLink, /aria-current="page"/);
  assert.match(tasksLink, /class="tab active"/);
  for (const link of nav.matchAll(/<a\b[^>]*href="([^"]*)"/g)) {
    assert.ok((link[1] ?? '').startsWith('/sub/admin'), `${link[1]} stays under the configured admin root`);
  }

  assert.equal((html.match(/<script\b/gi) ?? []).length, 1, 'a label cannot inject another script');
  assert.equal(html.includes('<img src=x'), false, 'a summary is escaped');
  assert.equal(html.includes('<b>boom'), false, 'an error is escaped');
  assert.ok(html.includes('&lt;script&gt;alert(&quot;label&quot;)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('&lt;b&gt;boom &amp; bust&lt;/b&gt;'));
});
