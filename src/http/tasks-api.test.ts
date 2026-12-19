import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfiguration } from '../config/configuration.ts';
import type { Configuration } from '../config/configuration.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import type { FakeExtension } from '../fixtures/fake-extension.ts';
import { item, link, testCredentialCipher } from '../fixtures/harness.ts';
import {
  CollectingLogger,
  FakeClock,
  ScriptedTransport,
  deferred,
  recordingWait,
  stubFetch,
} from '../fixtures/test-doubles.ts';
import type { WaitCall } from '../fixtures/test-doubles.ts';
import type { WaitUntil } from '../scheduling/scheduled-loop.ts';
import { startService } from '../service/service.ts';
import type { ConfiguredService } from '../service/service.ts';
import type { TaskJson } from '../scheduling/task-registry.ts';

/**
 * Ticket 02: the Tasks tab and `GET <admin root>/api/tasks`, through the
 * running service on a loopback listener. Time is a fake clock and every wait
 * is recorded by hand, so runtime state and due times are deterministic.
 */

const ADMIN_TOKEN = 'management-secret';
const START = '2030-01-01T00:00:00.000Z';

const TASK_IDS = ['poll', 'delivery', 'discovery', 'author-refresh', 'avatars'] as const;
const TASK_KEYS = [
  'id',
  'label',
  'enabled',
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
];

const LABELS: Record<string, string> = {
  poll: 'Account poll',
  delivery: 'Webmention delivery',
  discovery: 'Own-site discovery',
  'author-refresh': 'Author refresh',
  avatars: 'Avatar jobs',
};

function configuration(directory: string, avatarStorage: boolean): Configuration {
  const config: Record<string, unknown> = {
    ownSites: ['own.example'],
    publicUrl: 'https://public.example',
    dataDir: join(directory, 'data'),
    listen: '127.0.0.1:0',
    adminToken: ADMIN_TOKEN,
  };
  if (avatarStorage) {
    config['avatarStorage'] = {
      endpoint: 'http://127.0.0.1:1',
      bucket: 'bucket-name',
      publicBaseUrl: 'https://cdn.example/avatars',
    };
  }
  const env = avatarStorage
    ? {
        AWS_ACCESS_KEY_ID: 'AKIDTESTEXAMPLE',
        AWS_SECRET_ACCESS_KEY: 'SECRETTESTEXAMPLE',
      }
    : {};
  return parseConfiguration(JSON.stringify(config), { env });
}

interface StartOptions {
  readonly directory: string;
  readonly clock?: FakeClock;
  readonly waitUntil?: WaitUntil;
  readonly avatarStorage?: boolean;
  readonly fetch?: typeof globalThis.fetch;
  readonly extension?: FakeExtension;
  readonly idleSleepMs?: number;
  readonly deliveryIntervalMs?: number;
  readonly discoveryIntervalMs?: number;
  readonly avatarIdleSleepMs?: number;
  readonly authorRefreshIdleSleepMs?: number;
}

function newDirectory(): string {
  return mkdtempSync(join(tmpdir(), 'luigi-tasks-'));
}

/** Register after the service's stop hook so the store is closed before removal. */
function removeDirectory(t: TestContext, directory: string): void {
  t.after(() => rmSync(directory, { recursive: true, force: true }));
}

function dormantWait(): WaitUntil {
  return (_at, signal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
}

async function start(options: StartOptions): Promise<ConfiguredService> {
  const registry = new ExtensionRegistry();
  registry.register(options.extension ?? fakeExtension({ id: 'fake', items: [] }));
  const service = await startService({
    config: configuration(options.directory, options.avatarStorage === true),
    credentialCipher: testCredentialCipher(),
    registry,
    transport: new ScriptedTransport(),
    fetch: options.fetch ?? stubFetch(),
    clock: options.clock ?? new FakeClock(START),
    logger: new CollectingLogger(),
    waitUntil: options.waitUntil ?? dormantWait(),
    ...(options.idleSleepMs === undefined ? {} : { idleSleepMs: options.idleSleepMs }),
    ...(options.deliveryIntervalMs === undefined
      ? {}
      : { deliveryIntervalMs: options.deliveryIntervalMs }),
    ...(options.discoveryIntervalMs === undefined
      ? {}
      : { discoveryIntervalMs: options.discoveryIntervalMs }),
    ...(options.avatarIdleSleepMs === undefined
      ? {}
      : { avatarIdleSleepMs: options.avatarIdleSleepMs }),
    ...(options.authorRefreshIdleSleepMs === undefined
      ? {}
      : { authorRefreshIdleSleepMs: options.authorRefreshIdleSleepMs }),
  });
  return service;
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${ADMIN_TOKEN}`, ...extra };
}

interface TasksBody {
  readonly tasks: readonly TaskJson[];
}

async function getTasks(base: string): Promise<readonly TaskJson[]> {
  const response = await fetch(`${base}/admin/api/tasks`, { headers: authHeaders() });
  const text = await response.text();
  assert.equal(response.status, 200, `GET /admin/api/tasks answered ${response.status}: ${text}`);
  const body = JSON.parse(text) as TasksBody;
  return body.tasks;
}

async function taskOf(base: string, id: string): Promise<TaskJson> {
  const tasks = await getTasks(base);
  const task = tasks.find((entry) => entry.id === id);
  assert.ok(task !== undefined, `task ${id} is listed`);
  return task;
}

function baseOf(service: ConfiguredService): string {
  return `http://127.0.0.1:${service.address.port}`;
}

function taskRows(html: string): Map<string, string> {
  const table = /<table class="tasks">([\s\S]*?)<\/table>/.exec(html)?.[1] ?? '';
  const rows = new Map<string, string>();
  for (const match of table.matchAll(
    /<tr class="task" data-task-id="([^"]+)">([\s\S]*?)<\/tr>/g,
  )) {
    rows.set(match[1] ?? '', match[2] ?? '');
  }
  return rows;
}

function cell(rowHtml: string, name: string): string {
  const match = new RegExp(`<td class="${name}">([\\s\\S]*?)</td>`).exec(rowHtml);
  assert.ok(match !== null, `the ${name} cell is rendered`);
  return match[1] ?? '';
}

function plainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function taskLinks(html: string): Array<{ label: string; href: string; current: boolean }> {
  const nav = /<nav\b[^>]*aria-label="Admin views"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? '';
  return [...nav.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((match) => {
    const attrs = match[1] ?? '';
    return {
      label: plainText(match[2] ?? ''),
      href: /\bhref="([^"]*)"/.exec(attrs)?.[1] ?? '',
      current: /\baria-current="page"/.test(attrs),
    };
  });
}

async function enterAdmin(base: string): Promise<string> {
  const response = await fetch(`${base}/admin?token=${encodeURIComponent(ADMIN_TOKEN)}`, {
    redirect: 'manual',
  });
  assert.equal(response.status, 302);
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

test('GET /admin/api/tasks returns the five-task contract with the existing auth and method rules', async (t) => {
  const directory = newDirectory();
  const waits = recordingWait();
  const service = await start({ directory, waitUntil: waits.waitUntil });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'all four loops (no avatar storage) to wait');
  const base = baseOf(service);

  // A disabled avatars task reports no due time even when avatar job rows exist.
  const author = await service.repository.createAuthor({
    extensionId: 'fake',
    authorNativeId: 'native-1',
    authorIdentity: 'fake:native-1',
  });
  await service.repository.replaceAvatarJob({
    authorId: author.id,
    mode: 'download',
    descriptor: 'descriptor',
    snapshotVersion: 0,
    nextAttemptAt: new Date('2030-01-01T01:00:00.000Z'),
  });

  const response = await fetch(`${base}/admin/api/tasks`, { headers: authHeaders() });
  const raw = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  const body = JSON.parse(raw) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body), ['tasks']);
  const tasks = body['tasks'] as TaskJson[];
  assert.deepEqual(tasks.map((task) => task.id), TASK_IDS);

  for (const task of tasks) {
    assert.deepEqual(Object.keys(task), TASK_KEYS, `${task.id} has exactly the agreed fields`);
    assert.equal(task.label, LABELS[task.id]);
    assert.equal(typeof task.enabled, 'boolean');
    assert.ok(task.kind === 'due-driven' || task.kind === 'fixed');
    assert.equal(typeof task.intervalMs, 'number');
    for (const flag of ['running', 'pendingWake', 'pendingForce'] as const) {
      assert.equal(typeof task[flag], 'boolean', `${task.id}.${flag} is a boolean`);
    }
    for (const field of [
      'nextCheckAt',
      'nextDueAt',
      'lastStartedAt',
      'lastFinishedAt',
      'lastSummary',
      'lastError',
    ] as const) {
      assert.ok(
        task[field] === null || typeof task[field] === 'string',
        `${task.id}.${field} is a string or null`,
      );
    }
    for (const field of ['nextCheckAt', 'nextDueAt', 'lastStartedAt', 'lastFinishedAt'] as const) {
      if (task[field] !== null) {
        assert.equal(new Date(task[field]).toISOString(), task[field], `${task.id}.${field} is ISO-8601`);
      }
    }
  }

  const byId = new Map(tasks.map((task) => [task.id, task]));
  const poll = byId.get('poll');
  const delivery = byId.get('delivery');
  const discovery = byId.get('discovery');
  const authorRefresh = byId.get('author-refresh');
  const avatars = byId.get('avatars');
  assert.ok(poll && delivery && discovery && authorRefresh && avatars);

  assert.deepEqual(
    [poll.kind, poll.intervalMs, poll.enabled],
    ['due-driven', 30_000, true],
  );
  assert.deepEqual([delivery.kind, delivery.intervalMs, delivery.enabled], ['fixed', 30_000, true]);
  assert.deepEqual([discovery.kind, discovery.intervalMs, discovery.enabled], ['fixed', 900_000, true]);
  assert.deepEqual(
    [authorRefresh.kind, authorRefresh.intervalMs, authorRefresh.enabled],
    ['due-driven', 60_000, true],
  );
  assert.deepEqual([avatars.kind, avatars.intervalMs, avatars.enabled], ['due-driven', 30_000, false]);

  // All enabled startup passes completed at the fake clock: every wait target is now plus its interval.
  for (const task of [poll, delivery, discovery, authorRefresh]) {
    assert.equal(task.running, false, `${task.id} is idle`);
    assert.equal(task.pendingWake, false);
    assert.equal(task.pendingForce, false);
    assert.equal(task.lastStartedAt, new Date(START).toISOString());
    assert.equal(task.lastFinishedAt, new Date(START).toISOString());
    assert.equal(typeof task.lastSummary, 'string', `${task.id} has a formatted last summary`);
    assert.ok((task.lastSummary ?? '').length > 0);
    assert.equal(task.lastError, null);
  }
  assert.equal(poll.nextCheckAt, '2030-01-01T00:00:30.000Z');
  assert.equal(delivery.nextCheckAt, '2030-01-01T00:00:30.000Z');
  assert.equal(discovery.nextCheckAt, '2030-01-01T00:15:00.000Z');
  assert.equal(authorRefresh.nextCheckAt, '2030-01-01T00:01:00.000Z');

  assert.equal(poll.nextDueAt, null, 'no accounts are scheduled yet');
  assert.equal(delivery.nextDueAt, null, 'delivery has no persisted business due time');
  assert.equal(discovery.nextDueAt, null, 'discovery has no persisted business due time');
  assert.equal(authorRefresh.nextDueAt, null, 'no eligible authors are scheduled yet');

  assert.equal(avatars.running, false);
  assert.equal(avatars.pendingWake, false);
  assert.equal(avatars.pendingForce, false);
  assert.equal(avatars.nextCheckAt, null);
  assert.equal(avatars.nextDueAt, null, 'a disabled avatars task reports no due time even with job rows');
  assert.equal(avatars.lastStartedAt, null);
  assert.equal(avatars.lastFinishedAt, null);
  assert.equal(avatars.lastSummary, null);
  assert.equal(avatars.lastError, null);

  // HEAD carries the same headers and no body.
  const head = await fetch(`${base}/admin/api/tasks`, {
    method: 'HEAD',
    headers: authHeaders(),
  });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.ok(Number(head.headers.get('content-length')) > 0);

  // Authentication: header, browser cookie, and refusal for anything else.
  const cookie = await enterAdmin(base);
  const withCookie = await fetch(`${base}/admin/api/tasks`, { headers: { cookie } });
  assert.equal(withCookie.status, 200);
  assert.equal(((await withCookie.json()) as TasksBody).tasks.length, 5);

  const anonymous = await fetch(`${base}/admin/api/tasks`);
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get('content-type') ?? '', /^application\/json/);
  assert.deepEqual(await anonymous.json(), { error: 'unauthorized' });

  const wrong = await fetch(`${base}/admin/api/tasks`, {
    headers: { authorization: 'Bearer wrong' },
  });
  assert.equal(wrong.status, 401);

  // Only GET and HEAD; trigger routes belong to the later ticket.
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const rejected = await fetch(`${base}/admin/api/tasks`, {
      method,
      headers: authHeaders(),
    });
    assert.equal(rejected.status, 405, `${method} is not allowed`);
    assert.equal(rejected.headers.get('allow'), 'GET, HEAD');
    assert.deepEqual(await rejected.json(), { error: 'method not allowed' });
  }
});

test('the Tasks tab lists all five tasks, marks itself active between Mappings and Own sites, and shows placeholders and ISO time elements', async (t) => {
  const directory = newDirectory();
  const waits = recordingWait();
  const service = await start({ directory, waitUntil: waits.waitUntil });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'all startup passes to complete');
  const base = baseOf(service);

  const response = await fetch(`${base}/admin/tasks`, { headers: authHeaders() });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
  const html = await response.text();

  assert.match(html, /^<!doctype html><html lang="en">/);
  assert.equal(/<script\b/i.test(html), false, 'the Tasks page stays script-free');
  assert.equal(/<form\b|<input\b|<button\b/i.test(html), false, 'ticket 02 exposes no trigger controls');
  assert.equal(html.includes(ADMIN_TOKEN), false, 'the token never appears in the markup');

  const links = taskLinks(html);
  assert.deepEqual(
    links.map((link) => link.label),
    ['Accounts', 'Interactions', 'Blocklist', 'Mappings', 'Tasks', 'Own sites'],
  );
  assert.deepEqual(
    links.map((link) => link.href),
    [
      '/admin',
      '/admin/interactions',
      '/admin/blocklist',
      '/admin/mappings',
      '/admin/tasks',
      '/admin/own-sites',
    ],
  );
  assert.equal(links.find((link) => link.label === 'Tasks')?.current, true);
  assert.equal(links.filter((link) => link.current).length, 1);

  const rows = taskRows(html);
  assert.deepEqual([...rows.keys()], TASK_IDS);
  const tasks = await getTasks(base);
  const byId = new Map(tasks.map((task) => [task.id, task]));
  for (const id of TASK_IDS) {
    const row = rows.get(id) ?? '';
    assert.ok(plainText(cell(row, 'task-name')).includes(LABELS[id] ?? ''), `${id}: readable label`);
    assert.ok(cell(row, 'task-name').includes(`>${id}<`), `${id}: stable id`);
  }

  for (const id of ['poll', 'delivery', 'discovery', 'author-refresh'] as const) {
    const row = rows.get(id) ?? '';
    const task = byId.get(id);
    assert.ok(task !== undefined);
    assert.match(cell(row, 'task-enabled'), />enabled</, `${id} is shown enabled`);
    assert.match(plainText(cell(row, 'task-state')), /\bidle\b/, `${id} is idle`);
    const nextCheck = cell(row, 'next-check');
    assert.equal(
      nextCheck,
      `<time datetime="${task.nextCheckAt}">${task.nextCheckAt}</time>`,
      `${id}: next check is an ISO time element`,
    );
    assert.match(cell(row, 'last-started'), /^<time datetime="[^"]+">[^<]+<\/time>$/);
    assert.match(cell(row, 'last-finished'), /^<time datetime="[^"]+">[^<]+<\/time>$/);
    assert.ok(
      plainText(cell(row, 'last-summary')).length > 0 &&
        !cell(row, 'last-summary').includes('class="never"'),
      `${id}: last result summary is shown`,
    );
    assert.match(cell(row, 'last-error'), /class="never"/, `${id}: absent error uses a placeholder`);
  }

  // Delivery and discovery have no persisted business due time; poll has none yet either.
  for (const id of ['poll', 'delivery', 'discovery']) {
    const row = rows.get(id) ?? '';
    assert.match(cell(row, 'next-due'), /class="never"/, `${id}: absent due time uses a placeholder`);
    assert.ok(plainText(cell(row, 'next-due')).length > 0);
  }

  const avatarsRow = rows.get('avatars') ?? '';
  assert.match(cell(avatarsRow, 'task-enabled'), />disabled</);
  assert.match(plainText(avatarsRow), /Avatar storage is not configured/i);
  assert.match(plainText(cell(avatarsRow, 'task-state')), /\bidle\b/);
  assert.match(cell(avatarsRow, 'next-check'), /class="never"/);
  assert.match(cell(avatarsRow, 'next-due'), /class="never"/);
  assert.match(cell(avatarsRow, 'last-started'), /class="never"/);
  assert.match(cell(avatarsRow, 'last-finished'), /class="never"/);
  assert.match(cell(avatarsRow, 'last-summary'), /class="never"/);
  assert.match(cell(avatarsRow, 'last-error'), /class="never"/);

  assert.equal(html.includes('http-equiv="refresh"'), false, 'an all-idle page does not refresh itself');
});

test('running and pending-wake states show up in the API and page, and meta refresh exists only while work is in flight', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  const siloUrl = 'https://silo.example/items';
  const gate = deferred();
  let siloCalls = 0;
  const fetchImpl: typeof globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === siloUrl) {
      const first = siloCalls === 0;
      siloCalls += 1;
      if (first) await gate.promise;
    }
    return new Response('', { status: 200 });
  };
  const extension = fakeExtension({ id: 'fake', items: [], fetchedUrls: [siloUrl] });
  const service = await start({
    directory,
    clock,
    waitUntil: waits.waitUntil,
    fetch: fetchImpl,
    extension,
    idleSleepMs: 45_000,
  });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);
  assert.equal((await taskOf(base, 'poll')).nextCheckAt, '2030-01-01T00:00:45.000Z');

  // Connect an account through the real admin API; this wakes poll, whose pass blocks on the silo.
  const connected = await fetch(`${base}/admin/api/accounts`, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'fake', credential: 'silo-token' }),
  });
  assert.equal(connected.status, 200);
  await waitFor(async () => (await taskOf(base, 'poll')).running, 'the poll pass to be in flight');

  let poll = await taskOf(base, 'poll');
  assert.equal(poll.running, true);
  assert.equal(poll.pendingWake, false);
  assert.equal(poll.pendingForce, false);
  assert.equal(poll.nextCheckAt, null, 'no timer target while a pass is running');

  let html = await (await fetch(`${base}/admin/tasks`, { headers: authHeaders() })).text();
  assert.ok(html.includes('http-equiv="refresh"'), 'a running task makes the page refresh itself');
  assert.match(plainText(cell(taskRows(html).get('poll') ?? '', 'task-state')), /\brunning\b/);

  // A wake during the in-flight pass queues exactly one more pass, forced here to observe stickiness.
  service.scheduler.wake({ force: true });
  await waitFor(
    async () => {
      const task = await taskOf(base, 'poll');
      return task.running && task.pendingWake && task.pendingForce;
    },
    'the queued forced wake to be visible',
  );
  poll = await taskOf(base, 'poll');
  assert.equal(poll.nextCheckAt, null);

  html = await (await fetch(`${base}/admin/tasks`, { headers: authHeaders() })).text();
  assert.ok(html.includes('http-equiv="refresh"'), 'a pending wake keeps the refresh on');

  gate.resolve();
  await waitFor(
    async () => {
      const task = await taskOf(base, 'poll');
      return !task.running && !task.pendingWake && task.nextCheckAt !== null;
    },
    'the queued ordinary follow-up pass to run and the loop to wait again',
  );
  poll = await taskOf(base, 'poll');
  assert.equal(poll.pendingWake, false);
  assert.equal(poll.pendingForce, false);
  assert.equal(poll.running, false);
  assert.equal(
    poll.lastSummary,
    '0 polled',
    'the queued follow-up pass ran immediately and found nothing due',
  );
  assert.equal(poll.lastError, null);
  assert.equal(
    poll.nextCheckAt,
    '2030-01-01T00:00:45.000Z',
    'nextCheckAt is the poll idle-ceiling target from the new wait',
  );
  assert.ok(
    waits.calls.some((call: WaitCall) => call.at.toISOString() === poll.nextCheckAt),
    'the reported next check is a target actually handed to the wait',
  );
  assert.equal(
    waits.calls.at(-1)?.signal.aborted,
    false,
    'the wait for the reported next check is live',
  );

  html = await (await fetch(`${base}/admin/tasks`, { headers: authHeaders() })).text();
  assert.equal(html.includes('http-equiv="refresh"'), false, 'no refresh once every task is idle');
  const pollRow = taskRows(html).get('poll') ?? '';
  assert.match(plainText(cell(pollRow, 'task-state')), /\bidle\b/);
  assert.equal(
    cell(pollRow, 'next-check'),
    `<time datetime="${poll.nextCheckAt}">${poll.nextCheckAt}</time>`,
  );
  assert.ok(plainText(cell(pollRow, 'last-summary')).includes('0 polled'));
});

test('poll nextDueAt is the earliest nextPollAt among enabled credential-valid accounts and nextCheckAt caps it at the idle ceiling', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  const service = await start({ directory, clock, waitUntil: waits.waitUntil });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);

  const account = async (
    suffix: string,
    nextPollAt?: string,
    extra: { disabledAt?: Date; disabledReason?: string; credentialError?: string } = {},
  ): Promise<void> => {
    await service.repository.createSiloAccount({
      extensionId: 'fake',
      identity: { accountId: `@${suffix}@fake.example`, displayName: suffix },
      credential: 'encrypted',
      ...(nextPollAt === undefined ? {} : { nextPollAt: new Date(nextPollAt) }),
      ...extra,
    });
  };
  await account('disabled', '2030-01-01T00:00:01.000Z', { disabledAt: new Date(START), disabledReason: 'gone' });
  await account('credential-error', '2030-01-01T00:00:02.000Z', { credentialError: 're-enter' });
  await account('unscheduled');
  await account('later', '2030-01-01T03:00:00.000Z');
  await account('earliest', '2030-01-01T00:00:05.000Z');

  service.scheduler.wake();
  await waitFor(
    async () => (await taskOf(base, 'poll')).nextDueAt === '2030-01-01T00:00:05.000Z',
    'the poll due provider to report the earliest pollable account',
  );
  const poll = await taskOf(base, 'poll');
  assert.equal(poll.nextDueAt, '2030-01-01T00:00:05.000Z', 'disabled, credential-error and unscheduled accounts are ignored');
  assert.equal(poll.nextCheckAt, '2030-01-01T00:00:05.000Z', 'the due time inside the ceiling is the exact wait target');
  assert.ok(waits.calls.some((call) => call.at.toISOString() === poll.nextCheckAt));

  // A persisted due time beyond the idle ceiling is reported as due while the timer target is capped.
  await service.repository.updateSiloAccount({
    ...(await service.repository.listSiloAccounts()).find((entry) => entry.identity.displayName === 'earliest')!,
    nextPollAt: new Date('2030-01-01T02:00:00.000Z'),
  });
  service.scheduler.wake();
  await waitFor(
    async () => (await taskOf(base, 'poll')).nextDueAt === '2030-01-01T02:00:00.000Z',
    'the next earliest pollable due time',
  );
  const capped = await taskOf(base, 'poll');
  assert.equal(capped.nextDueAt, '2030-01-01T02:00:00.000Z');
  assert.equal(capped.nextCheckAt, '2030-01-01T00:00:30.000Z', 'nextCheckAt stays capped at now plus the idle ceiling');
});

test('author-refresh nextDueAt uses the scheduler earliest persisted due time and nextCheckAt follows the due when earlier than the ceiling', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  const profile = {
    displayName: 'Bob B.',
    handle: '@bob@fake.example',
    profileUrl: 'https://fake.example/@bob',
  };
  const extension = fakeExtension({
    id: 'fake',
    items: [
      item({
        id: 'reply-1',
        classified: 'in-reply-to',
        nativeId: 'bob-native',
        author: 'fake:bob',
        links: [link('https://own.example/post/1')],
        profile,
      }),
    ],
    fetchAuthorProfile: async () => ({ kind: 'ok', profile }),
  });
  const service = await start({ directory, clock, waitUntil: waits.waitUntil, extension });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);

  const account = await service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'silo-token',
  });
  await service.pipeline.recordPoll(account.id);
  const author = (await service.repository.listAuthors())[0];
  assert.ok(author !== undefined, 'the poll recorded the author');
  const due = '2030-01-01T00:00:20.000Z';
  await service.repository.setAuthorRefreshState(author.id, {
    nextDueAt: new Date(due),
    consecutiveFailures: 0,
  });

  service.authorRefreshScheduler.wake();
  await waitFor(
    async () => (await taskOf(base, 'author-refresh')).nextDueAt === due,
    'the author refresh due provider',
  );
  const task = await taskOf(base, 'author-refresh');
  assert.equal(task.nextDueAt, due);
  assert.equal(task.nextCheckAt, due, 'the earlier persisted due time is the exact wait target');
  assert.ok(waits.calls.some((call) => call.at.toISOString() === due));
  assert.equal(task.kind, 'due-driven');
});

test('avatars with storage enabled reports the earliest avatar job next attempt and can be woken, while delivery and discovery stay due-less', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  const service = await start({
    directory,
    clock,
    waitUntil: waits.waitUntil,
    avatarStorage: true,
  });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 5, 'all five loops to wait');
  const base = baseOf(service);

  const tasks = await getTasks(base);
  const avatars = tasks.find((task) => task.id === 'avatars');
  assert.ok(avatars !== undefined);
  assert.equal(avatars.enabled, true);
  assert.equal(avatars.kind, 'due-driven');
  assert.equal(avatars.intervalMs, 30_000);
  assert.equal(avatars.nextCheckAt, '2030-01-01T00:00:30.000Z');
  assert.equal(avatars.nextDueAt, null);
  assert.equal(avatars.lastSummary, '0 attempted, 0 succeeded, 0 failed, 0 discarded, 0 skipped');

  const author = await service.repository.createAuthor({
    extensionId: 'fake',
    authorNativeId: 'native-avatar',
    authorIdentity: 'fake:native-avatar',
  });
  await service.repository.replaceAvatarJob({
    authorId: author.id,
    mode: 'download',
    descriptor: 'descriptor',
    snapshotVersion: 0,
    nextAttemptAt: new Date('2030-01-01T00:00:10.000Z'),
  });
  await service.repository.replaceAvatarJob({
    authorId: (await service.repository.createAuthor({
      extensionId: 'fake',
      authorNativeId: 'native-avatar-later',
      authorIdentity: 'fake:native-avatar-later',
    })).id,
    mode: 'download',
    descriptor: 'descriptor',
    snapshotVersion: 0,
    nextAttemptAt: new Date('2030-01-01T00:05:00.000Z'),
  });

  service.avatarWorker?.wake();
  await waitFor(
    async () => (await taskOf(base, 'avatars')).nextDueAt === '2030-01-01T00:00:10.000Z',
    'the avatar due provider to report the earliest job',
  );
  const afterWake = await taskOf(base, 'avatars');
  assert.equal(afterWake.nextDueAt, '2030-01-01T00:00:10.000Z');
  assert.equal(afterWake.nextCheckAt, '2030-01-01T00:00:10.000Z', 'the job time inside the ceiling is the wait target');

  const delivery = tasks.find((task) => task.id === 'delivery');
  const discovery = tasks.find((task) => task.id === 'discovery');
  assert.equal(delivery?.nextDueAt, null);
  assert.equal(discovery?.nextDueAt, null);
});

test('after a real SQLite service stop and restart the runtime state is freshly process-local while poll, author and avatar due times persist', async (t) => {
  const directory = newDirectory();
  const profile = {
    displayName: 'Bob B.',
    handle: '@bob@fake.example',
    profileUrl: 'https://fake.example/@bob',
  };
  const startExtension = (): FakeExtension =>
    fakeExtension({
      id: 'fake',
      items: [
        item({
          id: 'reply-1',
          classified: 'in-reply-to',
          nativeId: 'bob-native',
          author: 'fake:bob',
          links: [link('https://own.example/post/1')],
          profile,
        }),
      ],
      fetchAuthorProfile: async () => ({ kind: 'ok', profile }),
    });
  const DUE_POLL = '2030-01-01T02:00:00.000Z';
  const DUE_AUTHOR = '2030-01-01T03:00:00.000Z';
  const DUE_AVATAR = '2030-01-01T04:00:00.000Z';
  const T0 = START;
  const T1 = '2030-01-01T00:10:00.000Z';

  const firstClock = new FakeClock(T0);
  const firstWaits = recordingWait();
  const first = await start({
    directory,
    clock: firstClock,
    waitUntil: firstWaits.waitUntil,
    avatarStorage: true,
    extension: startExtension(),
  });
  let second: ConfiguredService | undefined;
  t.after(async () => {
    await second?.stop();
    await first.stop();
  });
  removeDirectory(t, directory);
  await waitFor(() => firstWaits.calls.length >= 5, 'first process startup passes');

  const account = await first.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'silo-token',
  });
  await first.pipeline.recordPoll(account.id);
  const author = (await first.repository.listAuthors())[0];
  assert.ok(author !== undefined);

  const storedAccount = await first.repository.getSiloAccount(account.id);
  assert.ok(storedAccount !== undefined);
  await first.repository.updateSiloAccount({ ...storedAccount, nextPollAt: new Date(DUE_POLL) });
  await first.repository.setAuthorRefreshState(author.id, {
    nextDueAt: new Date(DUE_AUTHOR),
    consecutiveFailures: 0,
  });
  await first.repository.replaceAvatarJob({
    authorId: author.id,
    mode: 'download',
    descriptor: 'descriptor',
    snapshotVersion: 0,
    nextAttemptAt: new Date(DUE_AVATAR),
  });

  const firstBase = baseOf(first);
  const before = await getTasks(firstBase);
  const beforeById = new Map(before.map((task) => [task.id, task]));
  assert.equal(beforeById.get('poll')?.nextDueAt, DUE_POLL);
  assert.equal(beforeById.get('author-refresh')?.nextDueAt, DUE_AUTHOR);
  assert.equal(beforeById.get('avatars')?.nextDueAt, DUE_AVATAR);
  const oldStartedAt = beforeById.get('poll')?.lastStartedAt ?? null;
  const oldFinishedAt = beforeById.get('poll')?.lastFinishedAt ?? null;
  const oldNextCheck = beforeById.get('poll')?.nextCheckAt ?? null;
  assert.equal(oldStartedAt, new Date(T0).toISOString());

  await first.stop();

  const secondClock = new FakeClock(T1);
  const secondWaits = recordingWait();
  second = await start({
    directory,
    clock: secondClock,
    waitUntil: secondWaits.waitUntil,
    avatarStorage: true,
    extension: startExtension(),
  });
  await waitFor(() => secondWaits.calls.length >= 5, 'second process startup passes');
  const restarted = await getTasks(baseOf(second));
  const afterById = new Map(restarted.map((task) => [task.id, task]));

  assert.equal(afterById.get('poll')?.nextDueAt, DUE_POLL, 'poll due time survives the restart');
  assert.equal(afterById.get('author-refresh')?.nextDueAt, DUE_AUTHOR, 'author refresh due time survives');
  assert.equal(afterById.get('avatars')?.nextDueAt, DUE_AVATAR, 'avatar job due time survives');
  assert.equal(afterById.get('delivery')?.nextDueAt, null);
  assert.equal(afterById.get('discovery')?.nextDueAt, null);

  // Runtime observations are process-local: the new process's status only ever
  // reflects its own startup passes, never the previous process's timestamps.
  for (const task of restarted) {
    assert.equal(task.running, false, `${task.id} is not running after restart`);
    assert.equal(task.pendingWake, false, `${task.id} has no pending wake after restart`);
    assert.equal(task.pendingForce, false);
    assert.equal(task.lastError, null);
  }
  const poll = afterById.get('poll');
  assert.ok(poll !== undefined);
  assert.notEqual(poll.lastStartedAt, oldStartedAt, 'the old process start time is not reported');
  assert.notEqual(poll.lastFinishedAt, oldFinishedAt, 'the old process finish time is not reported');
  assert.ok(
    poll.lastStartedAt === null || poll.lastStartedAt === new Date(T1).toISOString(),
    'the restarted process reports only its own pass start time (or none)',
  );
  assert.ok(
    poll.lastFinishedAt === null || poll.lastFinishedAt === new Date(T1).toISOString(),
    'the restarted process reports only its own pass finish time (or none)',
  );
  assert.equal(
    poll.nextCheckAt,
    '2030-01-01T00:10:30.000Z',
    'next check is recomputed from the restart clock and the idle ceiling',
  );
  assert.notEqual(poll.nextCheckAt, oldNextCheck);
});
