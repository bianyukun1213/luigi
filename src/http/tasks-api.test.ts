import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfiguration } from '../config/configuration.ts';
import type { Configuration } from '../config/configuration.ts';
import { isLoopbackAddress } from '../core/address-guard.ts';
import { inspectAvatarImage } from '../core/avatar.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import { pngBytes } from '../fixtures/avatar-images.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import type { FakeExtension } from '../fixtures/fake-extension.ts';
import { startServer } from '../fixtures/local-server.ts';
import { item, link, testCredentialCipher } from '../fixtures/harness.ts';
import {
  CollectingLogger,
  FakeClock,
  ScriptedTransport,
  deferred,
  erroredOutcome,
  recordingWait,
  sentOutcome,
  stubFetch,
} from '../fixtures/test-doubles.ts';
import type { WaitCall } from '../fixtures/test-doubles.ts';
import type { WaitUntil } from '../scheduling/scheduled-loop.ts';
import { startService } from '../service/service.ts';
import type { ConfiguredService } from '../service/service.ts';
import type { TaskJson } from '../scheduling/task-registry.ts';
import type { TargetRecord } from '../repository/interface.ts';

/**
 * Ticket 02: the Tasks tab and `GET <admin root>/api/tasks`, through the
 * running service on a loopback listener. Time is a fake clock and every wait
 * is recorded by hand, so runtime state and due times are deterministic.
 */

const ADMIN_TOKEN = 'management-secret';
const START = '2030-01-01T00:00:00.000Z';
const COPY_1 = 'https://silo.example/copy/1';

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
  avatars: 'Avatar work',
};

function configuration(
  directory: string,
  avatarStorage: boolean,
  publicUrl = 'https://public.example',
  avatarEndpoint = 'http://127.0.0.1:1',
): Configuration {
  const config: Record<string, unknown> = {
    ownSites: ['own.example'],
    publicUrl,
    dataDir: join(directory, 'data'),
    listen: '127.0.0.1:0',
    adminToken: ADMIN_TOKEN,
  };
  if (avatarStorage) {
    config['avatarStorage'] = {
      endpoint: avatarEndpoint,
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
  readonly avatarEndpoint?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly extension?: FakeExtension;
  readonly idleSleepMs?: number;
  readonly deliveryIntervalMs?: number;
  readonly discoveryIntervalMs?: number;
  readonly avatarIdleSleepMs?: number;
  readonly authorRefreshIdleSleepMs?: number;
  readonly transport?: ScriptedTransport;
  readonly logger?: CollectingLogger;
  readonly publicUrl?: string;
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
    config: configuration(
      options.directory,
      options.avatarStorage === true,
      options.publicUrl,
      options.avatarEndpoint,
    ),
    credentialCipher: testCredentialCipher(),
    registry,
    transport: options.transport ?? new ScriptedTransport(),
    fetch: options.fetch ?? stubFetch(),
    clock: options.clock ?? new FakeClock(START),
    logger: options.logger ?? new CollectingLogger(),
    waitUntil: options.waitUntil ?? dormantWait(),
    isAddressAllowed: isLoopbackAddress,
    lookup: async () => ['127.0.0.1'],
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
  assert.equal((html.match(/<script\b/gi) ?? []).length, 1, 'the Tasks page carries only the shared time-formatting script');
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

  // A forced trigger during the in-flight pass queues exactly one more forced pass.
  const queuedResponse = await runTaskWithBody(base, 'poll', '{"force":true}');
  assert.equal(queuedResponse.status, 202);
  const queuedBody = (await queuedResponse.json()) as { task: TaskJson };
  assert.equal(queuedBody.task.running, true, 'the current pass is still in flight');
  assert.equal(queuedBody.task.pendingWake, true);
  assert.equal(queuedBody.task.pendingForce, true, 'the 202 body reports the queued pass as forced');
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
  const queuedState = plainText(cell(taskRows(html).get('poll') ?? '', 'task-state'));
  assert.match(queuedState, /\brunning\b/);
  assert.match(queuedState, /\bqueued\b/, 'the page shows the queued extra pass beside the running pass');
  assert.match(queuedState, /forced/, 'the page shows the queued pass is forced, as the API reports');

  gate.resolve();
  await waitFor(
    async () => {
      const task = await taskOf(base, 'poll');
      return !task.running && !task.pendingWake && task.nextCheckAt !== null;
    },
    'the queued forced follow-up pass to run and the loop to wait again',
  );
  poll = await taskOf(base, 'poll');
  assert.equal(poll.pendingWake, false);
  assert.equal(poll.pendingForce, false);
  assert.equal(poll.running, false);
  assert.equal(
    poll.lastSummary,
    '1 polled, 1 quiet',
    'the queued forced follow-up pass ran immediately and polled the account even though it was not due',
  );
  assert.equal(siloCalls, 2, 'the forced follow-up pass made a second silo request');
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
  assert.ok(
    plainText(cell(pollRow, 'last-summary')).includes('1 polled, 1 quiet'),
    'the page shows the summary of the forced pass that actually ran',
  );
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

async function runTask(
  base: string,
  id: string,
  headers: Record<string, string> = authHeaders(),
): Promise<Response> {
  return fetch(`${base}/admin/api/tasks/${id}/run`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(3_000),
  });
}

async function runTaskWithBody(
  base: string,
  id: string,
  body: string | undefined,
  contentType = 'application/json',
): Promise<Response> {
  return fetch(`${base}/admin/api/tasks/${id}/run`, {
    method: 'POST',
    headers: {
      ...authHeaders(),
      ...(body === undefined ? {} : { 'content-type': contentType }),
    },
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(3_000),
  });
}

test('POST /admin/api/tasks/:id/run answers 202 before a blocked pass finishes, shows running then queued, and coalesces queued wakes into one extra ordinary pass', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  const logger = new CollectingLogger();
  const siloUrl = 'https://silo.example/items';
  const gate = deferred();
  let hold = false;
  let siloCalls = 0;
  let activePolls = 0;
  let maxActivePolls = 0;
  const fetchImpl: typeof globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === siloUrl) {
      siloCalls += 1;
      activePolls += 1;
      maxActivePolls = Math.max(maxActivePolls, activePolls);
      try {
        if (hold) await gate.promise;
      } finally {
        activePolls -= 1;
      }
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
    logger,
  });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);

  // Connect through the real admin API: this wakes poll once, which polls the new unscheduled account.
  const connected = await fetch(`${base}/admin/api/accounts`, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'fake', credential: 'silo-token' }),
  });
  assert.equal(connected.status, 200);
  await waitFor(async () => {
    const task = await taskOf(base, 'poll');
    return (
      !task.running &&
      !task.pendingWake &&
      (task.lastSummary ?? '').startsWith('1 polled') &&
      siloCalls === 1
    );
  }, 'the connect-triggered poll pass to finish');

  const account = (await service.repository.listSiloAccounts())[0];
  assert.ok(account !== undefined);
  clock.advance(1_000);
  await service.repository.updateSiloAccount({ ...account, nextPollAt: clock.now() });
  hold = true;
  const before = await taskOf(base, 'poll');
  assert.ok((before.lastSummary ?? '').startsWith('1 polled'));

  // The silo fetch blocks until the gate opens; the HTTP response must not wait for it.
  const response = await fetch(`${base}/admin/api/tasks/poll/run`, {
    method: 'POST',
    headers: authHeaders(),
    signal: AbortSignal.timeout(3_000),
  });
  const text = await response.text();
  assert.equal(response.status, 202, text);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  const body = JSON.parse(text) as { task: TaskJson };
  assert.deepEqual(Object.keys(body), ['task']);
  assert.deepEqual(Object.keys(body.task), TASK_KEYS);
  assert.equal(body.task.id, 'poll');
  assert.ok(
    body.task.running || body.task.pendingWake,
    'the task is already shown running or queued in the 202 body',
  );
  assert.equal(body.task.pendingForce, false);
  assert.equal(body.task.lastFinishedAt, before.lastFinishedAt, 'the blocked pass has not finished yet');

  await waitFor(async () => {
    const task = await taskOf(base, 'poll');
    return task.running && siloCalls === 2;
  }, 'the triggered pass to block on the silo');
  let poll = await taskOf(base, 'poll');
  assert.equal(poll.running, true);
  assert.equal(poll.pendingWake, false);
  assert.equal(poll.pendingForce, false);
  assert.equal(poll.nextCheckAt, null);
  assert.equal(poll.lastStartedAt, clock.now().toISOString());
  assert.equal(poll.lastFinishedAt, before.lastFinishedAt);

  // Two more triggers during the in-flight pass coalesce into one pending ordinary pass.
  const second = await runTask(base, 'poll');
  assert.equal(second.status, 202);
  const secondBody = (await second.json()) as { task: TaskJson };
  assert.equal(secondBody.task.running, true);
  assert.equal(secondBody.task.pendingWake, true);
  assert.equal(secondBody.task.pendingForce, false);
  const third = await runTask(base, 'poll');
  assert.equal(third.status, 202);
  const thirdBody = (await third.json()) as { task: TaskJson };
  assert.equal(thirdBody.task.running, true);
  assert.equal(thirdBody.task.pendingWake, true);
  assert.equal(thirdBody.task.pendingForce, false);
  assert.equal(siloCalls, 2, 'a queued wake starts no pass while the current pass is blocked');

  const mid = await taskOf(base, 'poll');
  assert.equal(mid.running, true);
  assert.equal(mid.pendingWake, true);
  assert.equal(mid.nextCheckAt, null);
  const midHtml = await (await fetch(`${base}/admin/tasks`, { headers: authHeaders() })).text();
  assert.ok(midHtml.includes('http-equiv="refresh"'), 'the page refreshes while a pass is running or queued');
  const midStateCell = cell(taskRows(midHtml).get('poll') ?? '', 'task-state');
  assert.match(midStateCell, /<span class="state running">running<\/span>/);
  assert.match(
    midStateCell,
    /<span class="state queued">queued<\/span>/,
    'the page shows the queued extra pass beside the running pass',
  );
  const midStateText = plainText(midStateCell);
  assert.match(midStateText, /\brunning\b/);
  assert.match(midStateText, /\bqueued\b/);
  assert.equal(mid.pendingWake, true, 'the API still reports the pending wake');

  gate.resolve();
  await waitFor(async () => {
    const task = await taskOf(base, 'poll');
    return (
      !task.running &&
      !task.pendingWake &&
      task.nextCheckAt !== null &&
      task.lastSummary === '0 polled'
    );
  }, 'the one extra pass to run and the loop to wait again');

  poll = await taskOf(base, 'poll');
  const expectedNextCheck = new Date(clock.now().getTime() + 30_000).toISOString();
  assert.equal(poll.running, false);
  assert.equal(poll.pendingWake, false);
  assert.equal(poll.pendingForce, false);
  assert.equal(poll.lastStartedAt, clock.now().toISOString());
  assert.equal(poll.lastFinishedAt, clock.now().toISOString());
  assert.equal(
    poll.lastSummary,
    '0 polled',
    'the queued extra pass ran immediately and, as an ordinary pass, polled no non-due account',
  );
  assert.equal(poll.lastError, null);
  assert.equal(poll.nextCheckAt, expectedNextCheck);
  assert.ok(
    waits.calls.some((call: WaitCall) => call.at.toISOString() === expectedNextCheck),
    'the reported next check is the target handed to the new wait',
  );
  assert.equal(siloCalls, 2, 'only the due account was polled; the extra pass made no silo request');
  assert.equal(maxActivePolls, 1, 'passes of one task never overlap');
  assert.equal(activePolls, 0);

  const idleHtml = await (await fetch(`${base}/admin/tasks`, { headers: authHeaders() })).text();
  assert.equal(idleHtml.includes('http-equiv="refresh"'), false, 'the page stops refreshing once idle');
  const pollRow = taskRows(idleHtml).get('poll') ?? '';
  assert.match(plainText(cell(pollRow, 'task-state')), /\bidle\b/);
  assert.ok(plainText(cell(pollRow, 'last-summary')).includes('0 polled'));
  assert.equal(
    cell(pollRow, 'next-check'),
    `<time datetime="${expectedNextCheck}">${expectedNextCheck}</time>`,
  );
  assert.match(cell(pollRow, 'task-actions'), /<form\b[^>]*action="\/admin\/tasks\/poll\/run"[^>]*>/);

  const triggers = logger.entries.filter(
    (entry) => entry.level === 'info' && entry.message === 'task run requested',
  );
  assert.equal(triggers.length, 3, 'every accepted trigger is logged once');
  for (const entry of triggers) {
    assert.deepEqual(entry.data, { taskId: 'poll', force: false });
    const serialized = JSON.stringify(entry);
    assert.equal(serialized.includes(ADMIN_TOKEN), false, 'the trigger log carries no admin token');
    assert.equal(serialized.includes('silo-token'), false, 'the trigger log carries no credential');
  }
});

test('POST /admin/api/tasks/:id/run answers 404 for unknown ids, 409 for a disabled task, 405 with Allow for other methods, 400 for malformed encoding, and 401 without authentication', async (t) => {
  const directory = newDirectory();
  const waits = recordingWait();
  const logger = new CollectingLogger();
  const service = await start({ directory, waitUntil: waits.waitUntil, logger });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);

  // Missing and invalid authentication keep the existing JSON 401 guard.
  for (const headers of [{}, { authorization: 'Bearer wrong' }]) {
    const anonymous = await fetch(`${base}/admin/api/tasks/poll/run`, { method: 'POST', headers });
    assert.equal(anonymous.status, 401);
    assert.match(anonymous.headers.get('content-type') ?? '', /^application\/json/);
    assert.deepEqual(await anonymous.json(), { error: 'unauthorized' });
  }

  const unknown = await runTask(base, 'no-such-task');
  assert.equal(unknown.status, 404);
  assert.match(unknown.headers.get('content-type') ?? '', /^application\/json/);
  const unknownBody = (await unknown.json()) as { error: string };
  assert.equal(typeof unknownBody.error, 'string');
  assert.ok(unknownBody.error.includes('no-such-task'));

  const disabled = await runTask(base, 'avatars');
  assert.equal(disabled.status, 409, 'avatars without avatar storage is disabled');
  const disabledBody = (await disabled.json()) as { error: string };
  assert.equal(typeof disabledBody.error, 'string');
  assert.match(disabledBody.error, /disabled/i);

  const malformed = await runTask(base, '%E0%A4%A');
  assert.equal(malformed.status, 400, 'a malformed path segment decodes safely');
  const malformedBody = (await malformed.json()) as { error: string };
  assert.equal(typeof malformedBody.error, 'string');

  for (const method of ['GET', 'PUT', 'DELETE']) {
    const rejected = await fetch(`${base}/admin/api/tasks/poll/run`, {
      method,
      headers: authHeaders(),
    });
    assert.equal(rejected.status, 405, `${method} is not allowed on the run route`);
    assert.equal(rejected.headers.get('allow'), 'POST');
    assert.deepEqual(await rejected.json(), { error: 'method not allowed' });
  }
  const head = await fetch(`${base}/admin/api/tasks/poll/run`, {
    method: 'HEAD',
    headers: authHeaders(),
  });
  assert.equal(head.status, 405);
  assert.equal(head.headers.get('allow'), 'POST');

  // Only the exact run path is a trigger: sibling and deeper paths stay unknown JSON routes.
  for (const path of ['/admin/api/tasks/poll', '/admin/api/tasks/poll/run/extra', '/admin/api/tasks/run']) {
    const response = await fetch(`${base}${path}`, { method: 'POST', headers: authHeaders() });
    assert.equal(response.status, 404, `${path} is not a trigger route`);
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  }

  // The id is percent-decoded with the shared safe decoder: an encoded known id still resolves.
  const decoded = await runTask(base, 'p%6Fll');
  assert.equal(decoded.status, 202);
  const decodedBody = (await decoded.json()) as { task: TaskJson };
  assert.equal(decodedBody.task.id, 'poll');

  const triggers = logger.entries.filter(
    (entry) => entry.level === 'info' && entry.message === 'task run requested',
  );
  assert.equal(triggers.length, 1, 'rejected triggers emit no lifecycle event');
  assert.deepEqual(triggers[0]?.data, { taskId: 'poll', force: false });
});

test('Run now forms and POST /admin/tasks/:id/run redirect 303 back to the Tasks tab, show a slow pass running, and answer the same error statuses', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  const logger = new CollectingLogger();
  const discoveryGate = deferred();
  let holdDiscovery = false;
  const fetchImpl: typeof globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(url);
    if (parsed.hostname === 'own.example') {
      if (holdDiscovery) await discoveryGate.promise;
      if (parsed.pathname.startsWith('/feed')) {
        return new Response(
          '<!doctype html><html><body><div class="h-feed"></div></body></html>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      return new Response(
        '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    }
    return new Response('', { status: 200 });
  };
  const service = await start({ directory, clock, waitUntil: waits.waitUntil, fetch: fetchImpl, logger });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);

  const pageResponse = await fetch(`${base}/admin/tasks`, { headers: authHeaders() });
  assert.equal(pageResponse.status, 200);
  const html = await pageResponse.text();
  assert.equal(html.includes(ADMIN_TOKEN), false);
  for (const id of ['poll', 'delivery', 'discovery', 'author-refresh']) {
    const actions = cell(taskRows(html).get(id) ?? '', 'task-actions');
    assert.match(
      actions,
      new RegExp(`^<form class="task-run" method="post" action="/admin/tasks/${id}/run"><button type="submit">Run now</button><label class="task-force"><input type="checkbox" name="force" value="on"> Force full run</label></form>$`),
      `${id} row renders Run now plus an unchecked Force full run checkbox inside the form`,
    );
    assert.equal(/\bchecked\b/.test(actions), false, 'the force checkbox is unchecked by default');
  }
  assert.equal(
    (html.match(/name="force"/g) ?? []).length,
    4,
    'the poll, delivery, discovery and author-refresh rows have force checkboxes',
  );
  const avatarsRow = taskRows(html).get('avatars') ?? '';
  assert.equal(/<form\b|<button\b|<input\b/i.test(avatarsRow), false, 'disabled avatars has no trigger control');
  assert.equal((html.match(/<script\b/gi) ?? []).length, 1, 'only the shared time-formatting script is present');
  assert.equal(
    (html.match(/<input\b/g) ?? []).length,
    4,
    'the four force checkboxes are the only inputs on the page',
  );

  // A trigger while the discovery fetch is blocked redirects before the pass finishes.
  holdDiscovery = true;
  clock.advance(500);
  const before = await taskOf(base, 'discovery');
  const triggered = await fetch(`${base}/admin/tasks/discovery/run`, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/x-www-form-urlencoded' },
    body: '',
    redirect: 'manual',
    signal: AbortSignal.timeout(3_000),
  });
  assert.equal(triggered.status, 303);
  assert.equal(triggered.headers.get('location'), '/admin/tasks');
  assert.equal(await triggered.text(), '');
  await waitFor(async () => (await taskOf(base, 'discovery')).running, 'the slow discovery pass to run');
  const inFlight = await taskOf(base, 'discovery');
  assert.equal(inFlight.pendingWake, false);
  assert.equal(inFlight.nextCheckAt, null);
  assert.equal(inFlight.lastStartedAt, clock.now().toISOString());
  assert.equal(inFlight.lastFinishedAt, before.lastFinishedAt, 'the pass has not finished yet');
  const runningHtml = await (await fetch(`${base}/admin/tasks`, { headers: authHeaders() })).text();
  assert.ok(runningHtml.includes('http-equiv="refresh"'), 'the redirected page refreshes while the pass is running');
  const discoveryRow = taskRows(runningHtml).get('discovery') ?? '';
  assert.match(plainText(cell(discoveryRow, 'task-state')), /\brunning\b/);
  assert.match(cell(discoveryRow, 'task-actions'), /action="\/admin\/tasks\/discovery\/run"/);

  // A browser cookie from the management link authenticates the form post without any token in markup.
  const cookie = await enterAdmin(base);
  const viaCookie = await fetch(`${base}/admin/tasks/poll/run`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: '',
    redirect: 'manual',
  });
  assert.equal(viaCookie.status, 303);
  assert.equal(viaCookie.headers.get('location'), '/admin/tasks');

  discoveryGate.resolve();
  await waitFor(async () => {
    const task = await taskOf(base, 'discovery');
    return !task.running && !task.pendingWake && task.nextCheckAt !== null;
  }, 'the triggered discovery pass to finish and the loop to wait again');
  const finished = await taskOf(base, 'discovery');
  assert.equal(finished.lastStartedAt, clock.now().toISOString());
  assert.equal(finished.lastFinishedAt, clock.now().toISOString());
  assert.equal(finished.lastError, null);
  assert.equal(finished.lastSummary, '2 documents fetched, 0 entries examined, 0 mappings seen');
  const expectedNextCheck = new Date(clock.now().getTime() + 15 * 60_000).toISOString();
  assert.equal(finished.nextCheckAt, expectedNextCheck);
  const idleHtml = await (await fetch(`${base}/admin/tasks`, { headers: authHeaders() })).text();
  assert.equal(idleHtml.includes('http-equiv="refresh"'), false, 'the page stops refreshing when the pass ends');
  const idleDiscoveryRow = taskRows(idleHtml).get('discovery') ?? '';
  assert.match(plainText(cell(idleDiscoveryRow, 'task-state')), /\bidle\b/);
  assert.ok(plainText(cell(idleDiscoveryRow, 'last-summary')).includes('2 documents fetched'));
  assert.equal(
    cell(idleDiscoveryRow, 'next-check'),
    `<time datetime="${expectedNextCheck}">${expectedNextCheck}</time>`,
  );

  // Missing authentication keeps the existing HTML guard.
  const anonymous = await fetch(`${base}/admin/tasks/poll/run`, { method: 'POST' });
  assert.equal(anonymous.status, 401);
  assert.equal(await anonymous.text(), 'unauthorized');

  // The HTML trigger errors use the same statuses as the API.
  const wrongMethod = await fetch(`${base}/admin/tasks/poll/run`, { headers: authHeaders() });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
  const unknown = await fetch(`${base}/admin/tasks/no-such-task/run`, {
    method: 'POST',
    headers: authHeaders(),
  });
  assert.equal(unknown.status, 404);
  const disabled = await fetch(`${base}/admin/tasks/avatars/run`, {
    method: 'POST',
    headers: authHeaders(),
  });
  assert.equal(disabled.status, 409);
  const malformed = await fetch(`${base}/admin/tasks/%E0%A4%A/run`, {
    method: 'POST',
    headers: authHeaders(),
  });
  assert.equal(malformed.status, 400);

  const triggers = logger.entries.filter(
    (entry) => entry.level === 'info' && entry.message === 'task run requested',
  );
  assert.deepEqual(
    triggers.map((entry) => entry.data),
    [
      { taskId: 'discovery', force: false },
      { taskId: 'poll', force: false },
    ],
    'HTML triggers log the same event shape as the API',
  );
});

test('a subdirectory deployment renders task run forms and redirects under the configured admin root', async (t) => {
  const directory = newDirectory();
  const waits = recordingWait();
  const service = await start({
    directory,
    waitUntil: waits.waitUntil,
    publicUrl: 'https://public.example/luigi/',
  });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);
  const root = '/luigi/admin';

  const page = await fetch(`${base}${root}/tasks`, { headers: authHeaders() });
  assert.equal(page.status, 200);
  const html = await page.text();
  for (const id of ['poll', 'delivery', 'discovery', 'author-refresh']) {
    assert.match(
      cell(taskRows(html).get(id) ?? '', 'task-actions'),
      new RegExp(`action="${root}/tasks/${id}/run"`),
      `${id} form action carries the subdirectory admin root`,
    );
  }
  assert.equal(html.includes('action="/admin/tasks/'), false, 'no unprefixed form action is rendered');

  const login = await fetch(`${base}${root}?token=${encodeURIComponent(ADMIN_TOKEN)}`, {
    redirect: 'manual',
  });
  assert.equal(login.status, 302);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  assert.match(login.headers.get('set-cookie') ?? '', /Path=\/luigi\/admin/i);
  const triggered = await fetch(`${base}${root}/tasks/poll/run`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: '',
    redirect: 'manual',
  });
  assert.equal(triggered.status, 303);
  assert.equal(triggered.headers.get('location'), `${root}/tasks`);
  const unknown = await fetch(`${base}${root}/tasks/no-such-task/run`, {
    method: 'POST',
    headers: authHeaders(),
  });
  assert.equal(unknown.status, 404);
});

test('Run now on poll wakes an ordinary pass: the due account is polled and the not-due account is left alone', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  const siloUrl = 'https://silo.example/items';
  let siloCalls = 0;
  const fetchImpl: typeof globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === siloUrl) siloCalls += 1;
    return new Response('', { status: 200 });
  };
  const extension = fakeExtension({ id: 'fake', items: [], fetchedUrls: [siloUrl] });
  const service = await start({
    directory,
    clock,
    waitUntil: waits.waitUntil,
    fetch: fetchImpl,
    extension,
  });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);

  const connected = await fetch(`${base}/admin/api/accounts`, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'fake', credential: 'silo-token' }),
  });
  assert.equal(connected.status, 200);
  await waitFor(async () => {
    const task = await taskOf(base, 'poll');
    return (
      !task.running &&
      !task.pendingWake &&
      (task.lastSummary ?? '').startsWith('1 polled') &&
      siloCalls === 1
    );
  }, 'the connect-triggered poll pass to finish');

  const account = (await service.repository.listSiloAccounts())[0];
  assert.ok(account !== undefined);
  assert.ok(account.nextPollAt !== undefined);
  assert.ok(account.nextPollAt.getTime() > clock.now().getTime(), 'the cadence keeps the account not due');

  // An ordinary trigger right after a poll leaves the not-due account untouched.
  const firstTrigger = await runTask(base, 'poll');
  assert.equal(firstTrigger.status, 202);
  await waitFor(async () => {
    const task = await taskOf(base, 'poll');
    return !task.running && !task.pendingWake && task.lastSummary === '0 polled';
  }, 'the ordinary pass to skip the not-due account');
  assert.equal(siloCalls, 1, 'the not-due account made no silo request');
  assert.equal((await taskOf(base, 'poll')).nextDueAt, account.nextPollAt.toISOString());

  // Make the account due; the next trigger polls it and writes cadence normally.
  clock.advance(1_000);
  await service.repository.updateSiloAccount({ ...account, nextPollAt: clock.now() });
  const dueTrigger = await runTask(base, 'poll');
  assert.equal(dueTrigger.status, 202);
  await waitFor(async () => {
    const task = await taskOf(base, 'poll');
    return !task.running && !task.pendingWake && (task.lastSummary ?? '').startsWith('1 polled');
  }, 'the due account to be polled');
  assert.equal(siloCalls, 2);
  const after = await taskOf(base, 'poll');
  assert.equal(after.lastError, null);
  const updated = (await service.repository.listSiloAccounts())[0];
  assert.ok(updated?.nextPollAt !== undefined && updated.nextPollAt.getTime() > clock.now().getTime());
  assert.equal(after.nextDueAt, updated.nextPollAt.toISOString(), 'the updated cadence shows as the next due time');
});

test('Run now on delivery wakes an ordinary pass: targets awaiting delivery now are attempted, a future retry stays untouched', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  const transport = new ScriptedTransport();
  const ownPost = 'https://own.example/post/1';
  const extension = fakeExtension({
    id: 'fake',
    items: [item({ id: 'like-1', classified: 'like-of', links: [link(ownPost)] })],
  });
  const service = await start({ directory, clock, waitUntil: waits.waitUntil, transport, extension });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);

  const connected = await fetch(`${base}/admin/api/accounts`, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'fake', credential: 'silo-token' }),
  });
  assert.equal(connected.status, 200);
  await waitFor(() => transport.requests.length === 1, 'the poll pass to deliver its target once');
  await waitFor(async () => !(await taskOf(base, 'poll')).running, 'the poll pass to settle');
  assert.equal(transport.requests[0]?.target, ownPost);

  const account = (await service.repository.listSiloAccounts())[0];
  assert.ok(account !== undefined);
  const interaction = (await service.repository.listInteractions(account.id))[0];
  assert.ok(interaction !== undefined);
  const page = await service.repository.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const target = (await service.repository.listTargets(page.id))[0];
  assert.ok(target !== undefined && target.state === 'sent');

  // A retry scheduled for the future is not due: the ordinary delivery pass must leave it alone.
  clock.advance(1_000);
  await service.repository.updateTarget({
    ...target,
    state: 'error',
    attempts: 1,
    nextAttemptAt: new Date(clock.now().getTime() + 60_000),
  });
  const notDue = await runTask(base, 'delivery');
  assert.equal(notDue.status, 202);
  await waitFor(async () => {
    const task = await taskOf(base, 'delivery');
    return (
      !task.running &&
      !task.pendingWake &&
      task.lastStartedAt === clock.now().toISOString() &&
      task.nextCheckAt !== null
    );
  }, 'the ordinary delivery pass to finish');
  assert.equal((await taskOf(base, 'delivery')).lastSummary, '0 attempted, 0 sent, 0 skipped, 0 failed, 0 errored');
  assert.equal(transport.requests.length, 1, 'the future retry was not attempted');
  assert.equal((await service.repository.getTarget(target.id))?.state, 'error');

  // An unsent target is awaiting delivery now, even with a leftover retry time.
  const current = await service.repository.getTarget(target.id);
  assert.ok(current !== undefined);
  await service.repository.updateTarget({ ...current, state: 'unsent' });
  clock.advance(1_000);
  const due = await runTask(base, 'delivery');
  assert.equal(due.status, 202);
  await waitFor(async () => transport.requests.length === 2, 'the unsent target to be attempted');
  await waitFor(async () => {
    const task = await taskOf(base, 'delivery');
    return (
      !task.running &&
      !task.pendingWake &&
      task.lastStartedAt === clock.now().toISOString() &&
      task.nextCheckAt !== null
    );
  }, 'the triggered delivery pass to finish');
  assert.equal(transport.requests[1]?.target, ownPost);
  assert.equal((await taskOf(base, 'delivery')).lastSummary, '1 attempted, 1 sent, 0 skipped, 0 failed, 0 errored');
  assert.equal((await service.repository.getTarget(target.id))?.state, 'sent');
});

test('POST /admin/api/tasks/delivery/run with force true attempts a future retry and an unsent target, leaves terminal states untouched, and writes normal bookkeeping and back-off', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  const logger = new CollectingLogger();
  const ownPost = (name: string): string => `https://own.example/post/${name}`;
  const names = ['unsent', 'future', 'failed', 'skipped', 'sent'] as const;
  type Name = (typeof names)[number];
  let phase: 'initial' | 'forced' = 'initial';
  const transport = new ScriptedTransport((request) => {
    if (phase === 'forced' && request.target === ownPost('future')) {
      return erroredOutcome('server-error');
    }
    return sentOutcome(200);
  });
  const extension = fakeExtension({
    id: 'fake',
    items: names.map((name) =>
      item({
        id: `item-${name}`,
        classified: 'like-of',
        links: [link(ownPost(name))],
      }),
    ),
  });
  const service = await start({
    directory,
    clock,
    waitUntil: waits.waitUntil,
    transport,
    extension,
    logger,
  });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);

  const connected = await fetch(`${base}/admin/api/accounts`, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'fake', credential: 'silo-token' }),
  });
  assert.equal(connected.status, 200);
  await waitFor(() => transport.requests.length === 5, 'the poll pass to deliver its five targets once');
  await waitFor(async () => !(await taskOf(base, 'poll')).running, 'the poll pass to settle');
  assert.deepEqual(
    transport.requests.map((request) => request.target),
    names.map(ownPost),
    'the poll delivered every target once in creation order',
  );

  const account = (await service.repository.listSiloAccounts())[0];
  assert.ok(account !== undefined);
  const targets: TargetRecord[] = [];
  for (const interaction of await service.repository.listInteractions(account.id)) {
    const page = await service.repository.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    targets.push(...(await service.repository.listTargets(page.id)));
  }
  assert.equal(targets.length, 5);
  const byName = new Map<string, TargetRecord>(
    targets.map((target) => [target.targetUrl.slice(target.targetUrl.lastIndexOf('/') + 1), target]),
  );
  const targetOf = (name: Name): TargetRecord => {
    const found = byName.get(name);
    assert.ok(found !== undefined, `target ${name} exists`);
    return found;
  };
  const clearOutcome = {
    endpoint: undefined,
    statusCode: undefined,
    statusUrl: undefined,
    lastReason: undefined,
    lastError: undefined,
    nextAttemptAt: undefined,
  };

  // Stage the persisted delivery state behind a real poll pass: one future
  // error, one unsent target with a leftover retry time, and terminal targets.
  clock.advance(1_000);
  const now = clock.now();
  const future = new Date(now.getTime() + 60 * 60 * 1_000);
  await service.repository.updateTarget({
    ...targetOf('unsent'),
    ...clearOutcome,
    state: 'unsent',
    attempts: 2,
    nextAttemptAt: future,
  });
  await service.repository.updateTarget({
    ...targetOf('future'),
    ...clearOutcome,
    state: 'error',
    attempts: 4,
    lastAttemptAt: new Date(now.getTime() - 5_000),
    nextAttemptAt: future,
    lastReason: 'rate-limited',
    lastError: 'destination rate-limited',
    statusCode: 429,
  });
  await service.repository.updateTarget({
    ...targetOf('failed'),
    ...clearOutcome,
    state: 'failed',
    attempts: 3,
    lastAttemptAt: new Date(now.getTime() - 10_000),
    lastReason: 'client-error',
    lastError: 'destination answered 404',
    statusCode: 404,
  });
  await service.repository.updateTarget({
    ...targetOf('skipped'),
    ...clearOutcome,
    state: 'skipped',
    attempts: 2,
    lastAttemptAt: new Date(now.getTime() - 15_000),
    lastReason: 'no-endpoint',
  });
  const untouchedBefore = new Map<Name, TargetRecord>();
  for (const name of ['sent', 'skipped', 'failed'] as const) {
    const snapshot = await service.repository.getTarget(targetOf(name).id);
    assert.ok(snapshot !== undefined);
    untouchedBefore.set(name, snapshot);
  }

  phase = 'forced';
  const response = await runTaskWithBody(base, 'delivery', '{"force": true}');
  const responseText = await response.text();
  assert.equal(response.status, 202, responseText);
  const body = JSON.parse(responseText) as { task: TaskJson };
  assert.equal(body.task.id, 'delivery');
  assert.ok(body.task.running || body.task.pendingWake, 'the accepted trigger is already visible in the 202 body');

  const forcedSummary = '2 attempted, 1 sent, 0 skipped, 0 failed, 1 errored';
  await waitFor(async () => {
    const task = await taskOf(base, 'delivery');
    return (
      !task.running &&
      !task.pendingWake &&
      task.nextCheckAt !== null &&
      task.lastStartedAt === now.toISOString() &&
      task.lastSummary === forcedSummary &&
      transport.requests.length === 7
    );
  }, 'the forced delivery pass to finish');
  assert.deepEqual(
    transport.requests.slice(5).map((request) => request.target),
    [ownPost('unsent'), ownPost('future')],
    'the forced pass attempted every unsent and error target in creation order',
  );
  const afterForced = await taskOf(base, 'delivery');
  assert.equal(afterForced.lastError, null);
  assert.equal(afterForced.lastSummary, forcedSummary);
  assert.equal(afterForced.pendingForce, false);

  const unsentAfter = await service.repository.getTarget(targetOf('unsent').id);
  assert.ok(unsentAfter !== undefined);
  assert.equal(unsentAfter.state, 'sent');
  assert.equal(unsentAfter.attempts, 3, 'the forced attempt incremented the existing count');
  assert.equal(unsentAfter.lastAttemptAt?.toISOString(), now.toISOString());
  assert.equal(unsentAfter.endpoint, 'https://own.example/webmention');
  assert.equal(unsentAfter.statusCode, 200);
  assert.equal(unsentAfter.lastReason, undefined);
  assert.equal(unsentAfter.lastError, undefined);
  assert.equal(unsentAfter.nextAttemptAt, undefined);

  const futureAfter = await service.repository.getTarget(targetOf('future').id);
  assert.ok(futureAfter !== undefined);
  assert.equal(futureAfter.state, 'error');
  assert.equal(futureAfter.attempts, 5, 'the forced attempt incremented the existing count');
  assert.equal(futureAfter.lastAttemptAt?.toISOString(), now.toISOString());
  assert.equal(futureAfter.statusCode, 500);
  assert.equal(futureAfter.lastReason, 'server-error');
  assert.equal(futureAfter.lastError, 'destination server-error');
  const retryAt = new Date(now.getTime() + 960_000);
  assert.equal(
    futureAfter.nextAttemptAt?.toISOString(),
    retryAt.toISOString(),
    'the fifth attempt schedules the normal doubled back-off',
  );

  for (const name of ['sent', 'skipped', 'failed'] as const) {
    const after = await service.repository.getTarget(targetOf(name).id);
    assert.ok(after !== undefined);
    assert.deepEqual(after, untouchedBefore.get(name), `${name} stays untouched by the forced pass`);
  }

  const triggers = logger.entries.filter(
    (entry) => entry.level === 'info' && entry.message === 'task run requested',
  );
  assert.deepEqual(triggers.map((entry) => entry.data), [{ taskId: 'delivery', force: true }]);

  // An ordinary trigger straight after the forced pass keeps waiting for the
  // retry time the forced attempt wrote.
  phase = 'initial';
  clock.advance(1_000);
  const ordinaryNow = clock.now();
  const ordinary = await runTaskWithBody(base, 'delivery', undefined);
  assert.equal(ordinary.status, 202);
  await waitFor(async () => {
    const task = await taskOf(base, 'delivery');
    return (
      !task.running &&
      !task.pendingWake &&
      task.lastStartedAt === ordinaryNow.toISOString() &&
      task.lastSummary === '0 attempted, 0 sent, 0 skipped, 0 failed, 0 errored'
    );
  }, 'the ordinary delivery pass to respect the future retry time');
  assert.equal(transport.requests.length, 7, 'the ordinary pass attempted nothing');
  assert.equal((await service.repository.getTarget(targetOf('future').id))?.attempts, 5);

  // Once that back-off elapses, ordinary delivery retries the target normally.
  clock.set(retryAt);
  const recoveryNow = clock.now();
  const recovery = await runTaskWithBody(base, 'delivery', undefined);
  assert.equal(recovery.status, 202);
  await waitFor(async () => {
    const task = await taskOf(base, 'delivery');
    return (
      !task.running &&
      !task.pendingWake &&
      task.lastStartedAt === recoveryNow.toISOString() &&
      task.lastSummary === '1 attempted, 1 sent, 0 skipped, 0 failed, 0 errored' &&
      transport.requests.length === 8
    );
  }, 'the ordinary delivery pass to retry after the back-off');
  const recovered = await service.repository.getTarget(targetOf('future').id);
  assert.ok(recovered !== undefined);
  assert.equal(recovered.state, 'sent');
  assert.equal(recovered.attempts, 6);
  assert.equal(recovered.nextAttemptAt, undefined);

  // The HTML form force checkbox posts the same forced pass and stays unchecked
  // on every render. Stage the future target for one more forced attempt.
  const htmlNow = clock.now();
  const futureAgain = new Date(htmlNow.getTime() + 60 * 60 * 1_000);
  await service.repository.updateTarget({
    ...recovered,
    ...clearOutcome,
    state: 'error',
    attempts: 6,
    lastAttemptAt: new Date(htmlNow.getTime() - 5_000),
    nextAttemptAt: futureAgain,
    lastReason: 'rate-limited',
    lastError: 'destination rate-limited',
    statusCode: 429,
  });
  phase = 'forced';
  clock.advance(1_000);
  const formNow = clock.now();
  const form = await fetch(`${base}/admin/tasks/delivery/run`, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/x-www-form-urlencoded' },
    body: 'force=on',
    redirect: 'manual',
    signal: AbortSignal.timeout(3_000),
  });
  assert.equal(form.status, 303);
  assert.equal(form.headers.get('location'), '/admin/tasks');
  assert.equal(await form.text(), '');
  await waitFor(async () => {
    const task = await taskOf(base, 'delivery');
    return (
      !task.running &&
      !task.pendingWake &&
      task.lastStartedAt === formNow.toISOString() &&
      task.lastSummary === '1 attempted, 0 sent, 0 skipped, 0 failed, 1 errored' &&
      transport.requests.length === 9
    );
  }, 'the HTML-forced delivery pass to finish');
  assert.equal(transport.requests[8]?.target, ownPost('future'));
  const afterHtml = await service.repository.getTarget(targetOf('future').id);
  assert.ok(afterHtml !== undefined);
  assert.equal(afterHtml.state, 'error');
  assert.equal(afterHtml.attempts, 7);
  assert.equal(afterHtml.lastAttemptAt?.toISOString(), formNow.toISOString());
  assert.equal(
    afterHtml.nextAttemptAt?.toISOString(),
    new Date(formNow.getTime() + 3_840_000).toISOString(),
    'the HTML-forced seventh attempt wrote the normal doubled back-off',
  );
  const page = await fetch(`${base}/admin/tasks`, { headers: authHeaders() });
  assert.equal(page.status, 200);
  const html = await page.text();
  const deliveryActions = cell(taskRows(html).get('delivery') ?? '', 'task-actions');
  assert.match(deliveryActions, /name="force"/, 'the delivery checkbox is rendered again after the redirect');
  assert.match(deliveryActions, /Force full run/);
  assert.equal(/\bchecked\b/.test(deliveryActions), false, 'every render resets the delivery checkbox to unchecked');
  const allTriggers = logger.entries.filter(
    (entry) => entry.level === 'info' && entry.message === 'task run requested',
  );
  assert.deepEqual(
    allTriggers.map((entry) => entry.data),
    [
      { taskId: 'delivery', force: true },
      { taskId: 'delivery', force: false },
      { taskId: 'delivery', force: false },
      { taskId: 'delivery', force: true },
    ],
  );
});

test('Run now on discovery wakes an ordinary crawl that keeps the persisted negative-result cache', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  const permalink = 'https://own.example/posts/negative';
  const requests: string[] = [];
  const feed =
    '<!doctype html><html><body><div class="h-feed">' +
    `<article class="h-entry"><a class="u-url" href="${permalink}">post</a></article>` +
    '</div></body></html>';
  const fetchImpl: typeof globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(url);
    requests.push(`${parsed.origin}${parsed.pathname}`);
    if (parsed.hostname === 'own.example') {
      if (parsed.pathname === '/feed') {
        return new Response(feed, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      if (parsed.pathname === '/posts/negative') {
        return new Response('<!doctype html><html><body>nothing yet</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    return new Response('', { status: 200 });
  };
  const service = await start({ directory, clock, waitUntil: waits.waitUntil, fetch: fetchImpl });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);
  assert.equal(requests.filter((url) => url === permalink).length, 1, 'the startup crawl fetched the permalink once');
  const startup = await taskOf(base, 'discovery');
  assert.equal(startup.lastSummary, '2 documents fetched, 1 entries examined, 0 mappings seen');
  assert.equal((await service.repository.listSyndicationMappings()).length, 0);

  clock.advance(1_000);
  const response = await runTask(base, 'discovery');
  assert.equal(response.status, 202);
  await waitFor(async () => {
    const task = await taskOf(base, 'discovery');
    return (
      !task.running &&
      !task.pendingWake &&
      task.lastStartedAt === clock.now().toISOString() &&
      task.nextCheckAt !== null
    );
  }, 'the triggered ordinary discovery pass to finish');
  const after = await taskOf(base, 'discovery');
  assert.equal(after.lastError, null);
  assert.equal(after.lastSummary, '2 documents fetched, 1 entries examined, 0 mappings seen');
  assert.equal(
    requests.filter((url) => url === permalink).length,
    1,
    'the negative result kept the unchanged permalink from being fetched again',
  );
  assert.equal(
    requests.filter((url) => url === 'https://own.example/feed').length,
    2,
    'the ordinary crawl still read the feed again',
  );
  assert.equal((await service.repository.listSyndicationMappings()).length, 0);
});

/** An own site with one feed entry whose fallback permalink starts with no syndication link. */
function discoveryForceFixture(): {
  readonly permalink: string;
  readonly requests: readonly string[];
  readonly fetch: typeof globalThis.fetch;
  setPage(html: string): void;
} {
  const permalink = 'https://own.example/posts/negative';
  const requests: string[] = [];
  let permalinkBody = '<!doctype html><html><body>nothing yet</body></html>';
  const feed =
    '<!doctype html><html><body><div class="h-feed">' +
    `<article class="h-entry"><a class="u-url" href="${permalink}">post</a></article>` +
    '</div></body></html>';
  const fetchImpl: typeof globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(url);
    requests.push(`${parsed.origin}${parsed.pathname}`);
    if (parsed.hostname === 'own.example') {
      if (parsed.pathname === '/feed') {
        return new Response(feed, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      if (parsed.pathname === '/posts/negative') {
        return new Response(permalinkBody, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response(
        '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    }
    return new Response('', { status: 200 });
  };
  return {
    permalink,
    requests,
    fetch: fetchImpl,
    setPage(html: string) {
      permalinkBody = html;
    },
  };
}

function permalinkWithCopy(copy: string): string {
  return (
    '<!doctype html><html><body><article class="h-entry">' +
    `<a class="u-syndication" href="${copy}">copy</a>` +
    '</article></body></html>'
  );
}

test('POST /admin/api/tasks/discovery/run with force true re-fetches a negative-cached permalink and records the run time', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  const logger = new CollectingLogger();
  const site = discoveryForceFixture();
  const service = await start({
    directory,
    clock,
    waitUntil: waits.waitUntil,
    fetch: site.fetch,
    logger,
  });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);
  const permalinkRequests = (): number =>
    site.requests.filter((url) => url === site.permalink).length;

  assert.equal(permalinkRequests(), 1, 'the startup crawl fetched the permalink once');
  assert.equal((await service.repository.getCrawledPage(site.permalink))?.hasSyndication, false);
  assert.equal(
    (await taskOf(base, 'discovery')).lastSummary,
    '2 documents fetched, 1 entries examined, 0 mappings seen',
  );

  // The permalink now carries a syndication link; the feed entry and its
  // version are unchanged. An ordinary Run now keeps the cached negative
  // result, while a forced one re-fetches the page.
  clock.advance(1_000);
  const ordinaryBefore = clock.now();
  site.setPage(permalinkWithCopy(COPY_1));
  const ordinary = await runTask(base, 'discovery');
  assert.equal(ordinary.status, 202);
  await waitFor(async () => {
    const task = await taskOf(base, 'discovery');
    return (
      !task.running &&
      !task.pendingWake &&
      task.nextCheckAt !== null &&
      task.lastStartedAt === ordinaryBefore.toISOString()
    );
  }, 'the ordinary discovery pass to finish');
  assert.equal(permalinkRequests(), 1, 'the ordinary Run now skipped the negative-cached permalink');
  assert.equal((await service.repository.listSyndicationMappings({ activeOnly: true })).length, 0);

  clock.advance(1_000);
  const forcedAt = clock.now();
  const response = await runTaskWithBody(base, 'discovery', '{"force":true}');
  const text = await response.text();
  assert.equal(response.status, 202, text);
  const body = JSON.parse(text) as { task: TaskJson };
  assert.equal(body.task.id, 'discovery');
  await waitFor(async () => {
    const task = await taskOf(base, 'discovery');
    return (
      !task.running &&
      !task.pendingWake &&
      task.nextCheckAt !== null &&
      task.lastStartedAt === forcedAt.toISOString()
    );
  }, 'the forced discovery pass to finish');
  const after = await taskOf(base, 'discovery');
  assert.equal(after.lastError, null);
  assert.equal(after.lastSummary, '2 documents fetched, 1 entries examined, 1 mappings seen');
  assert.equal(permalinkRequests(), 2, 'the forced pass re-fetched the negative-cached permalink');
  assert.deepEqual(
    (await service.repository.listSyndicationMappings({ activeOnly: true })).map((mapping) => [
      mapping.ownSiteUrl,
      mapping.siloUrl,
    ]),
    [[site.permalink, COPY_1]],
  );
  assert.equal((await service.repository.getCrawledPage(site.permalink))?.hasSyndication, true);
  assert.deepEqual((await service.repository.getDiscoveryState()).lastRunAt, forcedAt);
  assert.equal(after.nextCheckAt, new Date(forcedAt.getTime() + 15 * 60_000).toISOString());
  const triggers = logger.entries.filter(
    (entry) => entry.level === 'info' && entry.message === 'task run requested',
  );
  assert.deepEqual(
    triggers.map((entry) => entry.data),
    [
      { taskId: 'discovery', force: false },
      { taskId: 'discovery', force: true },
    ],
  );

  // A forced pass whose re-examination finds no link records the new negative
  // reading; the next ordinary Run now skips the unchanged permalink again.
  clock.advance(1_000);
  const secondForcedAt = clock.now();
  site.setPage('<!doctype html><html><body>nothing yet</body></html>');
  const negative = await runTaskWithBody(base, 'discovery', '{"force":true}');
  assert.equal(negative.status, 202);
  await waitFor(async () => {
    const task = await taskOf(base, 'discovery');
    return (
      !task.running &&
      !task.pendingWake &&
      task.nextCheckAt !== null &&
      task.lastStartedAt === secondForcedAt.toISOString()
    );
  }, 'the second forced discovery pass to finish');
  assert.equal(permalinkRequests(), 3);
  assert.equal((await service.repository.listSyndicationMappings({ activeOnly: true })).length, 0);
  const negativeReading = await service.repository.getCrawledPage(site.permalink);
  assert.equal(negativeReading?.hasSyndication, false);
  assert.equal(negativeReading?.lastExaminedAt.getTime(), secondForcedAt.getTime());
  assert.deepEqual((await service.repository.getDiscoveryState()).lastRunAt, secondForcedAt);

  clock.advance(1_000);
  const ordinaryAt = clock.now();
  const ordinaryAfter = await runTask(base, 'discovery');
  assert.equal(ordinaryAfter.status, 202);
  await waitFor(async () => {
    const task = await taskOf(base, 'discovery');
    return (
      !task.running &&
      !task.pendingWake &&
      task.nextCheckAt !== null &&
      task.lastStartedAt === ordinaryAt.toISOString()
    );
  }, 'the following ordinary discovery pass to finish');
  assert.equal(permalinkRequests(), 3, 'the ordinary pass kept the new negative reading');
  assert.deepEqual((await service.repository.getDiscoveryState()).lastRunAt, ordinaryAt);
  const serialized = JSON.stringify(triggers.map((entry) => entry.data));
  assert.equal(serialized.includes(ADMIN_TOKEN), false);
});

test('the discovery row force checkbox posts a forced pass through the HTML form and is unchecked again on every render', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  const logger = new CollectingLogger();
  const site = discoveryForceFixture();
  const service = await start({
    directory,
    clock,
    waitUntil: waits.waitUntil,
    fetch: site.fetch,
    logger,
  });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);
  const permalinkRequests = (): number =>
    site.requests.filter((url) => url === site.permalink).length;
  const pageHtml = async (): Promise<string> =>
    (await fetch(`${base}/admin/tasks`, { headers: authHeaders() })).text();

  const initial = await pageHtml();
  const initialDiscovery = cell(taskRows(initial).get('discovery') ?? '', 'task-actions');
  assert.match(
    initialDiscovery,
    /^<form class="task-run" method="post" action="\/admin\/tasks\/discovery\/run"><button type="submit">Run now<\/button><label class="task-force"><input type="checkbox" name="force" value="on"> Force full run<\/label><\/form>$/,
    'the discovery row renders Run now plus an unchecked Force full run checkbox inside the form',
  );
  assert.equal(/\bchecked\b/.test(initialDiscovery), false, 'the discovery checkbox starts unchecked');

  const postForm = async (body: string): Promise<Response> =>
    fetch(`${base}/admin/tasks/discovery/run`, {
      method: 'POST',
      headers: { ...authHeaders(), 'content-type': 'application/x-www-form-urlencoded' },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(3_000),
    });
  const settled = async (startedAt: string): Promise<void> => {
    await waitFor(async () => {
      const task = await taskOf(base, 'discovery');
      return (
        !task.running &&
        !task.pendingWake &&
        task.nextCheckAt !== null &&
        task.lastStartedAt === startedAt
      );
    }, 'the triggered discovery pass to finish');
  };

  // An unchecked form (an empty body) stays ordinary and keeps the negative-result cache.
  clock.advance(1_000);
  const ordinary = await postForm('');
  assert.equal(ordinary.status, 303);
  assert.equal(ordinary.headers.get('location'), '/admin/tasks');
  assert.equal(await ordinary.text(), '');
  await settled(clock.now().toISOString());
  assert.equal(permalinkRequests(), 1, 'the ordinary form post kept the negative-result cache');
  assert.equal(
    (await taskOf(base, 'discovery')).lastSummary,
    '2 documents fetched, 1 entries examined, 0 mappings seen',
  );

  // A checked force checkbox posts a forced pass that re-fetches the negative-cached permalink.
  clock.advance(1_000);
  site.setPage(permalinkWithCopy(COPY_1));
  const forcedAt = clock.now();
  const forced = await postForm('force=on');
  assert.equal(forced.status, 303);
  assert.equal(forced.headers.get('location'), '/admin/tasks');
  assert.equal(await forced.text(), '');
  await settled(forcedAt.toISOString());
  const after = await taskOf(base, 'discovery');
  assert.equal(after.lastError, null);
  assert.equal(after.lastSummary, '2 documents fetched, 1 entries examined, 1 mappings seen');
  assert.equal(permalinkRequests(), 2);
  assert.equal((await service.repository.listSyndicationMappings({ activeOnly: true })).length, 1);
  const rendered = await pageHtml();
  const discoveryActions = cell(taskRows(rendered).get('discovery') ?? '', 'task-actions');
  assert.match(discoveryActions, /name="force"/, 'the checkbox is rendered again after the redirect');
  assert.equal(
    /\bchecked\b/.test(discoveryActions),
    false,
    'every render resets the discovery checkbox to unchecked',
  );

  const triggers = logger.entries.filter(
    (entry) => entry.level === 'info' && entry.message === 'task run requested',
  );
  assert.deepEqual(
    triggers.map((entry) => entry.data),
    [
      { taskId: 'discovery', force: false },
      { taskId: 'discovery', force: true },
    ],
  );
});

test('Run now on author-refresh wakes an ordinary pass: a due eligible author is refreshed and a not-due author is skipped', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  let profile = {
    displayName: 'Bob B.',
    handle: '@bob@fake.example',
    profileUrl: 'https://fake.example/@bob',
  };
  let profileCalls = 0;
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
    fetchAuthorProfile: async () => {
      profileCalls += 1;
      return { kind: 'ok', profile };
    },
  });
  const service = await start({ directory, clock, waitUntil: waits.waitUntil, extension });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);

  const connected = await fetch(`${base}/admin/api/accounts`, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'fake', credential: 'silo-token' }),
  });
  assert.equal(connected.status, 200);
  await waitFor(async () => (await service.repository.listAuthors()).length === 1, 'the author to be recorded');
  await waitFor(async () => !(await taskOf(base, 'poll')).running, 'the poll pass to settle');
  const author = (await service.repository.listAuthors())[0];
  assert.ok(author !== undefined);

  await service.repository.setAuthorRefreshState(author.id, {
    nextDueAt: new Date(clock.now().getTime() + 24 * 60 * 60 * 1_000),
    consecutiveFailures: 0,
  });
  const notDue = await runTask(base, 'author-refresh');
  assert.equal(notDue.status, 202);
  await waitFor(async () => {
    const task = await taskOf(base, 'author-refresh');
    return (
      !task.running &&
      !task.pendingWake &&
      task.lastStartedAt === clock.now().toISOString() &&
      task.nextCheckAt !== null
    );
  }, 'the ordinary author refresh pass to finish');
  assert.equal(
    (await taskOf(base, 'author-refresh')).lastSummary,
    '0 attempted, 0 succeeded, 0 failed, 0 deferred',
  );
  assert.equal(profileCalls, 0, 'the not-due author was not refreshed');

  await service.repository.setAuthorRefreshState(author.id, {
    nextDueAt: clock.now(),
    consecutiveFailures: 0,
  });
  clock.advance(1_000);
  const due = await runTask(base, 'author-refresh');
  assert.equal(due.status, 202);
  await waitFor(async () => profileCalls === 1, 'the due author to be refreshed');
  await waitFor(async () => {
    const task = await taskOf(base, 'author-refresh');
    return (
      !task.running &&
      !task.pendingWake &&
      task.lastStartedAt === clock.now().toISOString() &&
      task.nextCheckAt !== null
    );
  }, 'the triggered author refresh pass to finish');
  const after = await taskOf(base, 'author-refresh');
  assert.equal(after.lastError, null);
  assert.equal(after.lastSummary, '1 attempted, 1 succeeded, 0 failed, 0 deferred');
  assert.equal(profileCalls, 1);
  const updated = await service.repository.getAuthor(author.id);
  assert.ok(updated?.refresh.nextDueAt !== undefined);
  assert.ok(updated.refresh.nextDueAt.getTime() > clock.now().getTime(), 'normal bookkeeping wrote the next due time');
  assert.equal(after.nextDueAt, updated.refresh.nextDueAt.toISOString());

  // A forced API trigger refreshes the not-due author carrying the unavailable
  // mark and failure backoff, updating its profile and clearing the mark.
  await service.repository.setAuthorRefreshState(author.id, {
    ...updated.refresh,
    nextDueAt: new Date(clock.now().getTime() + 48 * 60 * 60 * 1_000),
    consecutiveFailures: 3,
    lastError: 'temporary outage',
    unavailableAt: new Date(clock.now().getTime() - 1_000),
  });
  profile = { ...profile, displayName: 'Bobby' };
  clock.advance(1_000);
  const forced = await runTaskWithBody(base, 'author-refresh', '{"force": true}');
  assert.equal(forced.status, 202);
  await waitFor(() => profileCalls === 2, 'the forced trigger to refresh the not-due unavailable author');
  await waitFor(async () => {
    const task = await taskOf(base, 'author-refresh');
    return (
      !task.running &&
      !task.pendingWake &&
      task.lastStartedAt === clock.now().toISOString() &&
      task.nextCheckAt !== null
    );
  }, 'the forced author refresh pass to finish');
  const forcedTask = await taskOf(base, 'author-refresh');
  assert.equal(forcedTask.lastError, null);
  assert.equal(forcedTask.lastSummary, '1 attempted, 1 succeeded, 0 failed, 0 deferred');
  const forcedAuthor = await service.repository.getAuthor(author.id);
  assert.equal(forcedAuthor?.displayName, 'Bobby');
  assert.equal(forcedAuthor?.refresh.unavailableAt, undefined, 'forced success clears the unavailable mark');
  assert.equal(forcedAuthor?.refresh.consecutiveFailures, 0);
  assert.equal(forcedAuthor?.refresh.lastError, undefined);
  assert.equal(forcedAuthor?.refresh.lastSuccessAt?.getTime(), clock.now().getTime());
  assert.ok(
    (forcedAuthor?.refresh.nextDueAt?.getTime() ?? 0) > clock.now().getTime(),
    'normal bookkeeping wrote the next jittered due time',
  );
  assert.equal(forcedTask.nextDueAt, forcedAuthor?.refresh.nextDueAt?.toISOString());
});

test('Run now on avatars wakes an ordinary pass: a future job is skipped and a due job is processed', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  let avatarCalls = 0;
  const extension = fakeExtension({
    id: 'fake',
    items: [item({ id: 'like-1', classified: 'like-of', nativeId: 'bob-native', author: 'fake:bob' })],
    fetchAvatar: async () => {
      avatarCalls += 1;
      return { kind: 'unavailable' };
    },
  });
  const service = await start({
    directory,
    clock,
    waitUntil: waits.waitUntil,
    extension,
    avatarStorage: true,
  });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 5, 'all five loops to wait');
  const base = baseOf(service);

  const connected = await fetch(`${base}/admin/api/accounts`, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'fake', credential: 'silo-token' }),
  });
  assert.equal(connected.status, 200);
  await waitFor(async () => (await service.repository.listAuthors()).length === 1, 'the author to be recorded');
  await waitFor(async () => !(await taskOf(base, 'poll')).running, 'the poll pass to settle');
  const author = (await service.repository.listAuthors())[0];
  assert.ok(author !== undefined);

  const future = new Date(clock.now().getTime() + 60_000);
  const job = await service.repository.replaceAvatarJob({
    authorId: author.id,
    mode: 'download',
    descriptor: 'descriptor',
    snapshotVersion: author.avatarVersion,
    nextAttemptAt: future,
  });

  clock.advance(1_000);
  const notDue = await runTask(base, 'avatars');
  assert.equal(notDue.status, 202);
  await waitFor(async () => {
    const task = await taskOf(base, 'avatars');
    return (
      !task.running &&
      !task.pendingWake &&
      task.lastStartedAt === clock.now().toISOString() &&
      task.nextCheckAt !== null
    );
  }, 'the ordinary avatar pass to finish');
  assert.equal(
    (await taskOf(base, 'avatars')).lastSummary,
    '0 attempted, 0 succeeded, 0 failed, 0 discarded, 0 skipped',
  );
  assert.equal(avatarCalls, 0, 'the future job was not attempted');
  const untouched = await service.repository.getAvatarJob(author.id);
  assert.equal(untouched?.id, job.id);
  assert.equal(untouched?.attempts, 0);
  assert.equal(untouched?.nextAttemptAt.toISOString(), future.toISOString());
  assert.equal((await taskOf(base, 'avatars')).nextDueAt, future.toISOString());

  const current = await service.repository.getAvatarJob(author.id);
  assert.ok(current !== undefined);
  await service.repository.updateAvatarJob({ ...current, nextAttemptAt: clock.now() });
  clock.advance(1_000);
  const due = await runTask(base, 'avatars');
  assert.equal(due.status, 202);
  await waitFor(async () => avatarCalls === 1, 'the due job to be processed');
  await waitFor(async () => {
    const task = await taskOf(base, 'avatars');
    return (
      !task.running &&
      !task.pendingWake &&
      task.lastStartedAt === clock.now().toISOString() &&
      task.nextCheckAt !== null &&
      task.lastSummary === '1 attempted, 0 succeeded, 0 failed, 1 discarded, 0 skipped'
    );
  }, 'the triggered avatar pass to finish');
  const after = await taskOf(base, 'avatars');
  assert.equal(after.lastError, null);
  assert.equal(after.nextDueAt, null, 'the processed job is gone from persisted due times');
  assert.equal(await service.repository.getAvatarJob(author.id), undefined);
});

test('avatars force true processes a future job through the Tasks trigger with normal upload, version, summary, and failure-backoff bookkeeping', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  const logger = new CollectingLogger();
  const s3 = await startServer((request, response) => {
    if (request.method === 'PUT') {
      response.writeHead(200);
      response.end();
      return;
    }
    response.writeHead(404);
    response.end();
  });
  t.after(() => s3.close());
  const bytes = pngBytes(61);
  const inspection = inspectAvatarImage(bytes);
  assert.ok(inspection.ok);
  if (!inspection.ok) return;
  let avatarCalls = 0;
  let failing = false;
  const extension = fakeExtension({
    id: 'fake',
    items: [item({ id: 'like-1', classified: 'like-of', nativeId: 'bob-native', author: 'fake:bob' })],
    fetchAvatar: async () => {
      avatarCalls += 1;
      if (failing) throw new Error('the silo rejected the deferred avatar');
      return { kind: 'bytes', bytes, mediaType: 'image/png' };
    },
  });
  const service = await start({
    directory,
    clock,
    waitUntil: waits.waitUntil,
    extension,
    avatarStorage: true,
    avatarEndpoint: s3.origin,
    logger,
  });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 5, 'all five loops to wait');
  const base = baseOf(service);

  const connected = await fetch(`${base}/admin/api/accounts`, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'fake', credential: 'silo-token' }),
  });
  assert.equal(connected.status, 200);
  await waitFor(async () => (await service.repository.listAuthors()).length === 1, 'the author to be recorded');
  await waitFor(async () => !(await taskOf(base, 'poll')).running, 'the poll pass to settle');
  const author = (await service.repository.listAuthors())[0];
  assert.ok(author !== undefined);

  const future = new Date(clock.now().getTime() + 60_000);
  const job = await service.repository.replaceAvatarJob({
    authorId: author.id,
    mode: 'download',
    descriptor: 'https://silo.example/avatars/forced',
    snapshotVersion: author.avatarVersion,
    nextAttemptAt: future,
  });

  const pageHtml = await (await fetch(`${base}/admin/tasks`, { headers: authHeaders() })).text();
  const actions = cell(taskRows(pageHtml).get('avatars') ?? '', 'task-actions');
  assert.match(
    actions,
    /<form\b[^>]*action="\/admin\/tasks\/avatars\/run"[^>]*>[\s\S]*<input\b[^>]*type="checkbox"[^>]*name="force"[^>]*>[\s\S]*Force full run[\s\S]*<\/form>/,
    'the enabled avatars row has a forced-run checkbox in its Run now form',
  );
  assert.equal(/\bchecked\b/.test(actions), false, 'the avatars force checkbox is unchecked by default');

  // An ordinary trigger leaves the future job untouched.
  clock.advance(1_000);
  const ordinary = await runTask(base, 'avatars');
  assert.equal(ordinary.status, 202);
  await waitFor(async () => {
    const task = await taskOf(base, 'avatars');
    return (
      !task.running &&
      !task.pendingWake &&
      task.lastStartedAt === clock.now().toISOString() &&
      task.nextCheckAt !== null
    );
  }, 'the ordinary avatar pass to finish');
  assert.equal(
    (await taskOf(base, 'avatars')).lastSummary,
    '0 attempted, 0 succeeded, 0 failed, 0 discarded, 0 skipped',
  );
  assert.equal(avatarCalls, 0, 'the ordinary pass did not attempt the future job');
  const untouched = await service.repository.getAvatarJob(author.id);
  assert.equal(untouched?.id, job.id);
  assert.equal(untouched?.attempts, 0);
  assert.equal(untouched?.nextAttemptAt.toISOString(), future.toISOString());
  assert.equal((await taskOf(base, 'avatars')).nextDueAt, future.toISOString());

  // A forced trigger downloads, validates, uploads to content-addressed storage and completes the version check.
  clock.advance(1_000);
  const forced = await runTaskWithBody(base, 'avatars', '{"force": true}');
  const forcedText = await forced.text();
  assert.equal(forced.status, 202, forcedText);
  await waitFor(async () => {
    const task = await taskOf(base, 'avatars');
    return (
      !task.running &&
      !task.pendingWake &&
      task.nextCheckAt !== null &&
      task.lastSummary === '2 attempted, 1 succeeded, 0 failed, 0 discarded, 0 skipped' &&
      avatarCalls === 1
    );
  }, 'the forced avatar pass to download, upload, and finish');
  const afterForced = await taskOf(base, 'avatars');
  assert.equal(afterForced.lastError, null);
  assert.equal(afterForced.pendingForce, false);
  assert.equal(afterForced.nextDueAt, null, 'the completed job leaves no persisted due time');
  assert.equal(avatarCalls, 1, 'the future download was attempted immediately');
  assert.equal(await service.repository.getAvatarJob(author.id), undefined, 'the completed job was removed');
  const publicUrl = `https://cdn.example/avatars/avatars/${inspection.avatar.key}`;
  const refreshed = await service.repository.getAuthor(author.id);
  assert.equal(refreshed?.avatarUrl, publicUrl);
  assert.equal(refreshed?.avatarVersion, author.avatarVersion, 'completion kept the checked snapshot version');
  const puts = s3.requests.filter((request) => request.method === 'PUT');
  assert.equal(puts.length, 1, 'one content-addressed upload was made');
  assert.equal(
    new URL(puts[0]!.path, 'http://fake.example').pathname,
    `/avatars/${inspection.avatar.key}`,
  );

  // A forced failure still increments attempts and writes the normal backoff into the due time.
  failing = true;
  const retryAt = new Date(clock.now().getTime() + 90_000);
  const retryJob = await service.repository.replaceAvatarJob({
    authorId: author.id,
    mode: 'download',
    descriptor: 'https://silo.example/avatars/forced-fail',
    snapshotVersion: author.avatarVersion,
    nextAttemptAt: retryAt,
  });
  clock.advance(1_000);
  const forcedFailure = await runTaskWithBody(base, 'avatars', '{"force": true}');
  assert.equal(forcedFailure.status, 202);
  await waitFor(async () => {
    const task = await taskOf(base, 'avatars');
    return (
      !task.running &&
      !task.pendingWake &&
      task.lastSummary === '1 attempted, 0 succeeded, 1 failed, 0 discarded, 0 skipped' &&
      avatarCalls === 2
    );
  }, 'the forced failing avatar pass to finish');
  let failedJob = await service.repository.getAvatarJob(author.id);
  assert.ok(failedJob !== undefined);
  assert.equal(failedJob.id, retryJob.id);
  assert.equal(failedJob.attempts, 1);
  assert.equal(failedJob.nextAttemptAt.getTime(), clock.now().getTime() + 5_000);
  assert.match(failedJob.lastError ?? '', /silo rejected the deferred avatar/);
  assert.equal((await taskOf(base, 'avatars')).nextDueAt, failedJob.nextAttemptAt.toISOString());

  // The ordinary trigger still respects the backoff; a forced trigger retries now and doubles it.
  clock.advance(1_000);
  assert.equal((await runTask(base, 'avatars')).status, 202);
  await waitFor(async () => {
    const task = await taskOf(base, 'avatars');
    return !task.running && !task.pendingWake && task.lastSummary === '0 attempted, 0 succeeded, 0 failed, 0 discarded, 0 skipped';
  }, 'the ordinary pass to respect the forced failure backoff');
  assert.equal(avatarCalls, 2, 'the ordinary pass did not retry inside the backoff');

  clock.advance(1_000);
  const forcedRetry = await runTaskWithBody(base, 'avatars', '{"force": true}');
  assert.equal(forcedRetry.status, 202);
  await waitFor(async () => {
    const task = await taskOf(base, 'avatars');
    return !task.running && !task.pendingWake && task.lastSummary === '1 attempted, 0 succeeded, 1 failed, 0 discarded, 0 skipped' && avatarCalls === 3;
  }, 'the forced retry to run inside the backoff');
  failedJob = await service.repository.getAvatarJob(author.id);
  assert.equal(failedJob?.attempts, 2);
  assert.equal(failedJob?.nextAttemptAt.getTime(), clock.now().getTime() + 10_000, 'the forced failure doubled the normal backoff');
  assert.equal((await service.repository.getAuthor(author.id))?.avatarUrl, publicUrl, 'the failed retry kept the prior avatar');

  const triggers = logger.entries.filter(
    (entry) => entry.level === 'info' && entry.message === 'task run requested',
  );
  assert.deepEqual(
    triggers.map((entry) => entry.data),
    [
      { taskId: 'avatars', force: false },
      { taskId: 'avatars', force: true },
      { taskId: 'avatars', force: true },
      { taskId: 'avatars', force: false },
      { taskId: 'avatars', force: true },
    ],
  );
});

test('POST /admin/api/tasks/:id/run validates the optional force field and its task, method and auth rules', async (t) => {
  const directory = newDirectory();
  const waits = recordingWait();
  const logger = new CollectingLogger();
  const service = await start({ directory, waitUntil: waits.waitUntil, logger });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);
  const before = new Map((await getTasks(base)).map((task) => [task.id, task]));

  const expectNoTrigger = async (label: string): Promise<void> => {
    for (const task of await getTasks(base)) {
      const original = before.get(task.id);
      assert.ok(original !== undefined);
      assert.equal(task.running, false, `${label}: ${task.id} is not running`);
      assert.equal(task.pendingWake, false, `${label}: ${task.id} has no pending wake`);
      assert.equal(task.pendingForce, false, `${label}: ${task.id} has no pending force`);
      assert.equal(task.lastStartedAt, original.lastStartedAt, `${label}: ${task.id} did not start a pass`);
      assert.equal(task.lastFinishedAt, original.lastFinishedAt, `${label}: ${task.id} did not finish a pass`);
    }
  };

  for (const body of ['{', '{"force":true', 'not json']) {
    const response = await runTaskWithBody(base, 'poll', body);
    assert.equal(response.status, 400, `${JSON.stringify(body)} is invalid JSON`);
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
    const parsed = (await response.json()) as { error: string };
    assert.equal(typeof parsed.error, 'string');
    assert.match(parsed.error, /json/i);
  }
  await expectNoTrigger('invalid JSON');

  for (const body of ['[]', 'null', 'true', '"force"', '42']) {
    const response = await runTaskWithBody(base, 'poll', body);
    assert.equal(response.status, 400, `${body} is not a JSON object`);
    const parsed = (await response.json()) as { error: string };
    assert.match(parsed.error, /object/i);
  }
  await expectNoTrigger('non-object JSON');

  for (const body of [
    '{"force":"true"}',
    '{"force":1}',
    '{"force":0}',
    '{"force":null}',
    '{"force":{}}',
    '{"force":[]}',
  ]) {
    const response = await runTaskWithBody(base, 'poll', body);
    assert.equal(response.status, 400, `${body} has a non-boolean force`);
    const parsed = (await response.json()) as { error: string };
    assert.equal(typeof parsed.error, 'string');
    assert.match(parsed.error, /force/);
  }
  await expectNoTrigger('non-boolean force');

  // A disabled task answers 409 before force support is considered.
  const disabled = await runTaskWithBody(base, 'avatars', '{"force":true}');
  assert.equal(disabled.status, 409, 'disabled avatars answers 409 even with force true');
  assert.match(((await disabled.json()) as { error: string }).error, /disabled/i);
  const unknown = await runTaskWithBody(base, 'no-such-task', '{"force":true}');
  assert.equal(unknown.status, 404, 'an unknown id is still 404 with force true');

  const rejected = logger.entries.filter(
    (entry) => entry.level === 'info' && entry.message === 'task run requested',
  );
  assert.deepEqual(rejected, [], 'a rejected request never logs an accepted trigger');

  // Discovery understands force: a forced request is accepted and wakes its loop.
  const forcedDiscovery = await runTaskWithBody(base, 'discovery', '{"force":true}');
  assert.equal(forcedDiscovery.status, 202, 'discovery accepts force true');
  await waitFor(async () => {
    const task = await taskOf(base, 'discovery');
    return !task.running && !task.pendingWake && task.nextCheckAt !== null;
  }, 'the forced discovery pass to finish');

  // Every accepted body shape answers 202 with the current task state, and
  // omitted, empty, {} and false all remain ordinary while true is forced.
  const settled = async (): Promise<void> => {
    await waitFor(async () => {
      const task = await taskOf(base, 'poll');
      return !task.running && !task.pendingWake;
    }, 'the poll pass to finish');
  };
  const accepted: Array<{ body: string | undefined; force: boolean }> = [
    { body: undefined, force: false },
    { body: '', force: false },
    { body: '{}', force: false },
    { body: '{"force":false}', force: false },
    { body: '{"force":true}', force: true },
  ];
  for (const variant of accepted) {
    const response = await runTaskWithBody(base, 'poll', variant.body);
    const text = await response.text();
    assert.equal(response.status, 202, `${JSON.stringify(variant.body)}: ${text}`);
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
    const body = JSON.parse(text) as { task: TaskJson };
    assert.deepEqual(Object.keys(body), ['task']);
    assert.deepEqual(Object.keys(body.task), TASK_KEYS);
    assert.equal(body.task.id, 'poll');
    await settled();
  }

  // Author refresh supports force: its forced request is accepted and wakes its loop.
  const forcedAuthor = await runTaskWithBody(base, 'author-refresh', '{"force":true}');
  assert.equal(forcedAuthor.status, 202, await forcedAuthor.clone().text());
  await waitFor(async () => {
    const task = await taskOf(base, 'author-refresh');
    return !task.running && !task.pendingWake;
  }, 'the forced author-refresh pass to finish');

  const triggers = logger.entries.filter(
    (entry) => entry.level === 'info' && entry.message === 'task run requested',
  );
  assert.deepEqual(
    triggers.map((entry) => entry.data),
    [
      { taskId: 'discovery', force: true },
      ...accepted.map((variant) => ({ taskId: 'poll', force: variant.force })),
      { taskId: 'author-refresh', force: true },
    ],
    'the lifecycle log records the force flag of each accepted request',
  );
});

test('POST /admin/api/tasks/poll/run with force true polls a not-due account through the loop and writes normal cadence', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  const logger = new CollectingLogger();
  const siloUrl = 'https://silo.example/items';
  let siloCalls = 0;
  const fetchImpl: typeof globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === siloUrl) siloCalls += 1;
    return new Response('', { status: 200 });
  };
  const extension = fakeExtension({ id: 'fake', items: [], fetchedUrls: [siloUrl] });
  const service = await start({
    directory,
    clock,
    waitUntil: waits.waitUntil,
    fetch: fetchImpl,
    extension,
    logger,
  });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);

  const connected = await fetch(`${base}/admin/api/accounts`, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'fake', credential: 'silo-token' }),
  });
  assert.equal(connected.status, 200);
  await waitFor(async () => {
    const task = await taskOf(base, 'poll');
    return (
      !task.running &&
      !task.pendingWake &&
      (task.lastSummary ?? '').startsWith('1 polled') &&
      siloCalls === 1
    );
  }, 'the connect-triggered ordinary pass to poll once');

  const account = (await service.repository.listSiloAccounts())[0];
  assert.ok(account?.nextPollAt !== undefined);
  const firstNextPollAt = account.nextPollAt.toISOString();
  assert.ok(account.nextPollAt.getTime() > clock.now().getTime(), 'the account is not yet due');

  clock.advance(1_000);
  const response = await runTaskWithBody(base, 'poll', '{"force": true}');
  const text = await response.text();
  assert.equal(response.status, 202, text);
  const body = JSON.parse(text) as { task: TaskJson };
  assert.equal(body.task.id, 'poll');
  assert.ok(
    body.task.running || body.task.pendingWake,
    'the current state in the 202 body already reflects the accepted trigger',
  );

  await waitFor(async () => {
    const task = await taskOf(base, 'poll');
    return (
      !task.running &&
      !task.pendingWake &&
      task.nextCheckAt !== null &&
      task.lastStartedAt === clock.now().toISOString() &&
      task.lastSummary === '1 polled, 1 quiet' &&
      siloCalls === 2
    );
  }, 'the forced poll pass to poll the not-due account and finish');

  const after = await taskOf(base, 'poll');
  assert.equal(after.lastError, null);
  assert.equal(siloCalls, 2, 'the not-due account was polled again');
  assert.equal(after.pendingForce, false);

  const updated = (await service.repository.listSiloAccounts())[0];
  assert.ok(updated?.nextPollAt !== undefined && updated.pollIntervalMs !== undefined);
  assert.ok(updated.nextPollAt.getTime() > clock.now().getTime(), 'the forced pass wrote a future cadence');
  assert.notEqual(updated.nextPollAt.toISOString(), firstNextPollAt);
  assert.ok(updated.pollIntervalMs >= 60_000, 'the cadence stays inside the extension bounds');
  assert.equal(
    after.nextDueAt,
    updated.nextPollAt.toISOString(),
    'next due reports the cadence the forced pass wrote',
  );

  const triggers = logger.entries.filter(
    (entry) => entry.level === 'info' && entry.message === 'task run requested',
  );
  assert.deepEqual(
    triggers.map((entry) => entry.data),
    [{ taskId: 'poll', force: true }],
  );
  const serialized = JSON.stringify(triggers);
  assert.equal(serialized.includes(ADMIN_TOKEN), false);
  assert.equal(serialized.includes('silo-token'), false);

  // An ordinary trigger straight after the forced pass finds nothing due.
  const ordinary = await runTaskWithBody(base, 'poll', undefined);
  assert.equal(ordinary.status, 202);
  await waitFor(async () => {
    const task = await taskOf(base, 'poll');
    return !task.running && !task.pendingWake && task.lastSummary === '0 polled';
  }, 'the ordinary follow-up pass to leave the not-due account alone');
  assert.equal(siloCalls, 2, 'the ordinary follow-up made no silo request');
});

test('the poll row force checkbox posts a forced pass through the HTML form and is unchecked again on every render', async (t) => {
  const directory = newDirectory();
  const clock = new FakeClock(START);
  const waits = recordingWait();
  const logger = new CollectingLogger();
  const siloUrl = 'https://silo.example/items';
  let siloCalls = 0;
  const fetchImpl: typeof globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === siloUrl) siloCalls += 1;
    return new Response('', { status: 200 });
  };
  const extension = fakeExtension({ id: 'fake', items: [], fetchedUrls: [siloUrl] });
  const service = await start({
    directory,
    clock,
    waitUntil: waits.waitUntil,
    fetch: fetchImpl,
    extension,
    logger,
  });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);

  const connected = await fetch(`${base}/admin/api/accounts`, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'fake', credential: 'silo-token' }),
  });
  assert.equal(connected.status, 200);
  await waitFor(async () => {
    const task = await taskOf(base, 'poll');
    return (
      !task.running &&
      !task.pendingWake &&
      (task.lastSummary ?? '').startsWith('1 polled') &&
      siloCalls === 1
    );
  }, 'the connect-triggered ordinary pass to poll once');

  const pageHtml = async (): Promise<string> =>
    (await fetch(`${base}/admin/tasks`, { headers: authHeaders() })).text();
  const initial = await pageHtml();
  for (const id of ['poll', 'delivery', 'discovery', 'author-refresh']) {
    const initialRow = cell(taskRows(initial).get(id) ?? '', 'task-actions');
    assert.match(
      initialRow,
      new RegExp(`<form\\b[^>]*action="/admin/tasks/${id}/run"[^>]*>[\\s\\S]*<input\\b[^>]*type="checkbox"[^>]*name="force"[^>]*>[\\s\\S]*Force full run[\\s\\S]*</form>`),
      `${id} row has a force checkbox`,
    );
    assert.equal(/\bchecked\b/.test(initialRow), false, `${id}: the checkbox starts unchecked`);
  }

  const postForm = async (id: string, body: string): Promise<Response> =>
    fetch(`${base}/admin/tasks/${id}/run`, {
      method: 'POST',
      headers: { ...authHeaders(), 'content-type': 'application/x-www-form-urlencoded' },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(3_000),
    });
  const settled = async (startedAt: string): Promise<void> => {
    await waitFor(async () => {
      const task = await taskOf(base, 'poll');
      return (
        !task.running &&
        !task.pendingWake &&
        task.nextCheckAt !== null &&
        task.lastStartedAt === startedAt
      );
    }, 'the triggered poll pass to finish');
  };

  // An unchecked form (an empty body) stays ordinary and leaves the not-due account alone.
  clock.advance(1_000);
  const ordinary = await postForm('poll', '');
  assert.equal(ordinary.status, 303);
  assert.equal(ordinary.headers.get('location'), '/admin/tasks');
  await settled(clock.now().toISOString());
  assert.equal(siloCalls, 1, 'the ordinary form post did not poll the not-due account');
  assert.equal((await taskOf(base, 'poll')).lastSummary, '0 polled');

  // Each checked checkbox value recognised as true forces a pass on the not-due account.
  for (const value of ['on', 'true', '1']) {
    clock.advance(1_000);
    const forced = await postForm('poll', `force=${value}`);
    assert.equal(forced.status, 303, `force=${value} is accepted`);
    assert.equal(forced.headers.get('location'), '/admin/tasks');
    assert.equal(await forced.text(), '');
    await settled(clock.now().toISOString());
    const task = await taskOf(base, 'poll');
    assert.equal(task.lastError, null);
    assert.equal(task.lastSummary, '1 polled, 1 quiet', `force=${value} polled the not-due account`);
    const html = await pageHtml();
    const pollActions = cell(taskRows(html).get('poll') ?? '', 'task-actions');
    assert.match(pollActions, /name="force"/, 'the checkbox is rendered again after the redirect');
    assert.equal(/\bchecked\b/.test(pollActions), false, 'every render resets the checkbox to unchecked');
  }
  assert.equal(siloCalls, 4, 'the three forced form posts each polled the not-due account');

  // An explicit false value keeps the ordinary meaning.
  clock.advance(1_000);
  const falsePost = await postForm('poll', 'force=false');
  assert.equal(falsePost.status, 303);
  await settled(clock.now().toISOString());
  assert.equal(siloCalls, 4, 'force=false stays ordinary');
  assert.equal((await taskOf(base, 'poll')).lastSummary, '0 polled');

  // The author-refresh force checkbox posts and is accepted through the form route.
  clock.advance(1_000);
  const forcedAuthor = await postForm('author-refresh', 'force=on');
  assert.equal(forcedAuthor.status, 303);
  assert.equal(forcedAuthor.headers.get('location'), '/admin/tasks');
  await waitFor(async () => {
    const task = await taskOf(base, 'author-refresh');
    return !task.running && !task.pendingWake;
  }, 'the forced author-refresh form pass to finish');

  // Disabled and unknown ids answer the same error statuses on the form route.
  const disabled = await postForm('avatars', 'force=on');
  assert.equal(disabled.status, 409);
  const unknown = await postForm('no-such-task', 'force=on');
  assert.equal(unknown.status, 404);

  const triggers = logger.entries.filter(
    (entry) => entry.level === 'info' && entry.message === 'task run requested',
  );
  assert.deepEqual(
    triggers.map((entry) => entry.data),
    [
      { taskId: 'poll', force: false },
      { taskId: 'poll', force: true },
      { taskId: 'poll', force: true },
      { taskId: 'poll', force: true },
      { taskId: 'poll', force: false },
      { taskId: 'author-refresh', force: true },
    ],
    'every accepted HTML trigger is logged with its force flag, rejected ones are not',
  );
});

test('admin JSON and form bodies share the 1,000,000-byte limit and oversize bodies answer 413 without a trigger', async (t) => {
  const directory = newDirectory();
  const waits = recordingWait();
  const logger = new CollectingLogger();
  const service = await start({ directory, waitUntil: waits.waitUntil, logger });
  t.after(() => service.stop());
  removeDirectory(t, directory);
  await waitFor(() => waits.calls.length >= 4, 'startup passes to complete');
  const base = baseOf(service);

  const json = '{"force":false}';
  const jsonAtLimit = ' '.repeat(1_000_000 - Buffer.byteLength(json)) + json;
  assert.equal(Buffer.byteLength(jsonAtLimit), 1_000_000);
  const acceptedJson = await runTaskWithBody(base, 'avatars', jsonAtLimit);
  assert.equal(acceptedJson.status, 409, 'a JSON body of exactly the limit is read and parsed');

  const formPrefix = 'force=false&pad=';
  const formAtLimit = formPrefix + 'x'.repeat(1_000_000 - formPrefix.length);
  const acceptedForm = await fetch(`${base}/admin/tasks/avatars/run`, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/x-www-form-urlencoded' },
    body: formAtLimit,
  });
  assert.equal(acceptedForm.status, 409, 'a URL-encoded body of exactly the limit is read and parsed');

  const jsonOver = `${jsonAtLimit} `;
  assert.equal(Buffer.byteLength(jsonOver), 1_000_001);
  const overJson = await runTaskWithBody(base, 'avatars', jsonOver);
  assert.equal(overJson.status, 413);
  assert.deepEqual(await overJson.json(), { error: 'request body is too large' });

  const formOver = `${formAtLimit}x`;
  assert.equal(Buffer.byteLength(formOver), 1_000_001);
  const overForm = await fetch(`${base}/admin/tasks/avatars/run`, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/x-www-form-urlencoded' },
    body: formOver,
  });
  assert.equal(overForm.status, 413);
  assert.deepEqual(await overForm.json(), { error: 'request body is too large' });

  const triggers = logger.entries.filter(
    (entry) => entry.level === 'info' && entry.message === 'task run requested',
  );
  assert.deepEqual(triggers, [], 'no oversize or disabled-task body triggered a pass');
});
