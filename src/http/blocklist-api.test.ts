import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfiguration } from '../config/configuration.ts';
import type { Configuration } from '../config/configuration.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import type { FakeExtension } from '../fixtures/fake-extension.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { item, link, testCredentialCipher } from '../fixtures/harness.ts';
import type { FakeItem } from '../fixtures/fake-extension.ts';
import {
  CollectingLogger,
  FakeClock,
  ScriptedTransport,
} from '../fixtures/test-doubles.ts';
import { startService } from '../service/service.ts';
import type { ConfiguredService } from '../service/service.ts';
import { ADMIN_COOKIE_NAME } from './admin.ts';

/**
 * Ticket 01's management seam: the authenticated admin JSON API for the
 * per-channel account blocklist, driven over a real loopback listener against
 * the wired service. Also proves the dynamic-load promise: a write through the
 * API changes the very next poll with no restart, and survives a restart.
 */

const ADMIN_TOKEN = 'management-secret';
const OWN_SITES = ['own.example'];
const BOB = '@bob@fake.example';
const ALICE = '@alice@fake.example';

function configuration(dataDirectory: string): Configuration {
  return parseConfiguration(
    JSON.stringify({
      ownSites: OWN_SITES,
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      adminToken: ADMIN_TOKEN,
    }),
  );
}

interface Started {
  readonly service: ConfiguredService;
  readonly extension: FakeExtension;
  readonly transport: ScriptedTransport;
  readonly logger: CollectingLogger;
  readonly clock: FakeClock;
  readonly base: string;
}

interface RunningService {
  /** Start another process over the same data directory. */
  start(options?: { items?: readonly FakeItem[]; logger?: CollectingLogger }): Promise<Started>;
}

async function runningService(t: TestContext): Promise<RunningService> {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-blocklist-api-'));
  const dataDirectory = join(directory, 'data');
  const services: ConfiguredService[] = [];
  t.after(async () => {
    for (const service of services) await service.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    async start(options = {}): Promise<Started> {
      const clock = new FakeClock('2026-01-01T00:00:00.000Z');
      const logger = options.logger ?? new CollectingLogger();
      const transport = new ScriptedTransport();
      const extension = fakeExtension({ id: 'fake', items: options.items ?? [] });
      const registry = new ExtensionRegistry();
      registry.register(extension);
      registry.register(fakeExtension({ id: 'chat' }));
      registry.register(fakeExtension({ id: 'social' }));
      registry.register(fakeExtension({ id: 'social-work' }));
      const service = await startService({
        config: configuration(dataDirectory),
        credentialCipher: testCredentialCipher(),
        registry,
        transport,
        clock,
        logger,
        deliveryIntervalMs: 60_000,
      });
      services.push(service);
      return {
        service,
        extension,
        transport,
        logger,
        clock,
        base: `http://127.0.0.1:${service.address.port}`,
      };
    },
  };
}

interface EntryJson {
  readonly scope: string;
  readonly extensionId: string;
  readonly channelKey: string;
  readonly authorIdentity: string;
  readonly createdAt: string;
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${ADMIN_TOKEN}`, ...extra };
}

async function list(base: string, query = ''): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}/admin/api/blocklist${query}`, { headers: authHeaders() });
  return { status: response.status, body: await response.json() };
}

async function post(
  base: string,
  payload: unknown,
): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}/admin/api/blocklist`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}

async function remove(
  base: string,
  scope: string,
  authorIdentity: string,
): Promise<{ status: number; body: any }> {
  const params = new URLSearchParams({ scope, authorIdentity });
  const response = await fetch(`${base}/admin/api/blocklist?${params.toString()}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  return { status: response.status, body: await response.json() };
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('condition did not become true in time');
}

test('the admin blocklist API lists, adds, filters and removes entries through the shared service', async (t) => {
  const { service, base } = await (await runningService(t)).start();

  const empty = await list(base);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { count: 0, entries: [] });

  const added = await post(base, {
    scope: 'chat:channel:-1001111',
    authorIdentity: '  chat:520334623  ',
  });
  assert.equal(added.status, 200);
  const entry: EntryJson = {
    scope: 'chat:channel:-1001111',
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
    authorIdentity: 'chat:520334623',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  assert.deepEqual(added.body, { entry });

  // The duplicate add is idempotent: same stored entry and still one row.
  const again = await post(base, {
    scope: 'chat:channel:-1001111',
    authorIdentity: 'chat:520334623',
  });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, { entry });
  assert.equal((await service.repository.listBlocklistEntries()).length, 1);
  assert.deepEqual(
    (await service.pipeline.blocklist.list('chat:channel:-1001111')).map(
      (stored) => stored.authorIdentity,
    ),
    ['chat:520334623'],
  );

  await post(base, { scope: 'chat:channel:-1002222', authorIdentity: 'chat:520334623' });
  await post(base, { scope: 'social:@alice@instance', authorIdentity: '@bob@example.social' });
  await post(base, { scope: 'social-work:@alice@instance', authorIdentity: '@bob@example.social' });

  const all = await list(base);
  assert.equal(all.status, 200);
  assert.equal(all.body.count, 4);
  assert.deepEqual(
    all.body.entries.map((listed: EntryJson) => `${listed.scope} ${listed.authorIdentity}`),
    [
      'chat:channel:-1001111 chat:520334623',
      'chat:channel:-1002222 chat:520334623',
      'social:@alice@instance @bob@example.social',
      'social-work:@alice@instance @bob@example.social',
    ],
    'listing is deterministic and carries the canonical scope spelling',
  );
  for (const listed of all.body.entries as EntryJson[]) {
    assert.equal(listed.scope, `${listed.extensionId}:${listed.channelKey}`);
    assert.equal(typeof listed.createdAt, 'string');
  }

  const filtered = await list(
    base,
    `?${new URLSearchParams({ scope: 'chat:channel:-1001111' }).toString()}`,
  );
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.count, 1);
  assert.deepEqual(
    filtered.body.entries.map((listed: EntryJson) => listed.authorIdentity),
    ['chat:520334623'],
  );

  const removed = await remove(base, 'chat:channel:-1001111', 'chat:520334623');
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body, { removed: true });
  const removedAgain = await remove(base, 'chat:channel:-1001111', 'chat:520334623');
  assert.equal(removedAgain.status, 200);
  assert.deepEqual(removedAgain.body, { removed: false }, 'a missing removal is idempotent');
  const afterRemove = await list(base);
  assert.equal(afterRemove.body.count, 3);
  assert.equal(
    (afterRemove.body.entries as EntryJson[]).some(
      (listed) => listed.scope === 'chat:channel:-1001111',
    ),
    false,
  );
});

test('the blocklist API is guarded by the existing admin authentication', async (t) => {
  const { service, base } = await (await runningService(t)).start();
  const valid = JSON.stringify({ scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' });

  const unauthenticatedList = await fetch(`${base}/admin/api/blocklist`);
  assert.equal(unauthenticatedList.status, 401);
  assert.deepEqual(await unauthenticatedList.json(), { error: 'unauthorized' });
  const unauthenticatedAdd = await fetch(`${base}/admin/api/blocklist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: valid,
  });
  assert.equal(unauthenticatedAdd.status, 401);
  assert.deepEqual(await unauthenticatedAdd.json(), { error: 'unauthorized' });
  const unauthenticatedRemove = await fetch(
    `${base}/admin/api/blocklist?${new URLSearchParams({ scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' }).toString()}`,
    { method: 'DELETE' },
  );
  assert.equal(unauthenticatedRemove.status, 401);
  assert.deepEqual(await unauthenticatedRemove.json(), { error: 'unauthorized' });

  const wrongToken = await fetch(`${base}/admin/api/blocklist`, {
    headers: { authorization: 'Bearer not-the-token' },
  });
  assert.equal(wrongToken.status, 401);
  assert.equal((await service.repository.listBlocklistEntries()).length, 0);
  assert.deepEqual(service.pipeline.examinedWithoutWebmention(), []);

  // The browser cookie set by the management link works for the API as well.
  const entry = await fetch(`${base}/admin?token=${encodeURIComponent(ADMIN_TOKEN)}`, {
    redirect: 'manual',
  });
  assert.equal(entry.status, 302);
  const cookie = `${ADMIN_COOKIE_NAME}=${encodeURIComponent(ADMIN_TOKEN)}`;
  const cookieList = await fetch(`${base}/admin/api/blocklist`, { headers: { cookie } });
  assert.equal(cookieList.status, 200);
  assert.deepEqual(await cookieList.json(), { count: 0, entries: [] });
  const cookieAdd = await fetch(`${base}/admin/api/blocklist`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: valid,
  });
  assert.equal(cookieAdd.status, 200);
  assert.equal((await service.repository.listBlocklistEntries()).length, 1);
});

test('invalid blocklist input is rejected with a 400 naming the problem and stores nothing', async (t) => {
  const { service, base } = await (await runningService(t)).start();

  const malformedJson = await post(base, '{ nope');
  assert.equal(malformedJson.status, 400);
  assert.match(malformedJson.body.error, /JSON/i);

  const notAnObject = await post(base, '[1,2,3]');
  assert.equal(notAnObject.status, 400);
  assert.match(notAnObject.body.error, /JSON object/i);

  const cases: { payload: unknown; pattern: RegExp }[] = [
    { payload: { authorIdentity: 'chat:520334623' }, pattern: /scope/ },
    { payload: { scope: 'chat:channel:-1001111' }, pattern: /authorIdentity/ },
    {
      payload: { scope: 'chat:channel:-1001111', authorIdentity: '   ' },
      pattern: /authorIdentity/,
    },
    {
      payload: { scope: 'chat:channel:-1001111', authorIdentity: 42 },
      pattern: /authorIdentity/,
    },
    { payload: { scope: 'chat', authorIdentity: 'chat:520334623' }, pattern: /scope/ },
    { payload: { scope: 'chat:', authorIdentity: 'chat:520334623' }, pattern: /scope/ },
    { payload: { scope: 'chat:   ', authorIdentity: 'chat:520334623' }, pattern: /scope/ },
    { payload: { scope: ':channel:-1001111', authorIdentity: 'chat:520334623' }, pattern: /scope/ },
    {
      payload: { scope: 'unknown:channel:-1001111', authorIdentity: 'chat:520334623' },
      pattern: /unknown/,
    },
  ];
  for (const { payload, pattern } of cases) {
    const response = await post(base, payload);
    assert.equal(response.status, 400, JSON.stringify(payload));
    assert.match(
      String(response.body.error),
      pattern,
      `error names the problem for ${JSON.stringify(payload)}`,
    );
  }

  // Bad list filter and bad delete input are 400s as well.
  const badFilter = await fetch(`${base}/admin/api/blocklist?scope=chat`, {
    headers: authHeaders(),
  });
  assert.equal(badFilter.status, 400);
  assert.match(String(((await badFilter.json()) as { error: string }).error), /scope/);

  const missingDeleteFields = await fetch(`${base}/admin/api/blocklist`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  assert.equal(missingDeleteFields.status, 400);
  assert.match(
    String(((await missingDeleteFields.json()) as { error: string }).error),
    /scope|authorIdentity/,
  );
  const blankDeleteAuthor = await fetch(
    `${base}/admin/api/blocklist?${new URLSearchParams({ scope: 'chat:channel:-1001111', authorIdentity: '  ' }).toString()}`,
    { method: 'DELETE', headers: authHeaders() },
  );
  assert.equal(blankDeleteAuthor.status, 400);
  assert.match(String(((await blankDeleteAuthor.json()) as { error: string }).error), /authorIdentity/);

  // Unsupported methods keep the existing 405 JSON behaviour.
  for (const method of ['PUT', 'PATCH']) {
    const response = await fetch(`${base}/admin/api/blocklist`, {
      method,
      headers: authHeaders(),
    });
    assert.equal(response.status, 405, method);
    assert.deepEqual(await response.json(), { error: 'method not allowed' });
    assert.match(response.headers.get('allow') ?? '', /GET/);
    assert.match(response.headers.get('allow') ?? '', /POST/);
    assert.match(response.headers.get('allow') ?? '', /DELETE/);
  }

  assert.equal(
    (await service.repository.listBlocklistEntries()).length,
    0,
    'no invalid request performed a partial write',
  );
});

test('add and remove emit sanitized lifecycle logs and only the Blocklist tab carries management controls', async (t) => {
  const logger = new CollectingLogger();
  const { base } = await (await runningService(t)).start({ logger });

  await post(base, { scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' });
  const added = logger.entries.filter((entry) => entry.message === 'account blocklist entry added');
  assert.equal(added.length, 1);
  assert.equal(added[0]?.level, 'info');
  assert.deepEqual(added[0]?.data, {
    channelScope: 'chat:channel:-1001111',
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
    authorIdentity: 'chat:520334623',
  });
  assert.equal(JSON.stringify(logger.entries).includes(ADMIN_TOKEN), false);

  // Duplicate adds and missing removals are no-ops that emit no lifecycle event.
  await post(base, { scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' });
  assert.equal(
    logger.entries.filter((entry) => entry.message === 'account blocklist entry added').length,
    1,
    'a duplicate API add emits no lifecycle event',
  );

  await remove(base, 'chat:channel:-1001111', 'chat:520334623');
  const removed = logger.entries.filter((entry) => entry.message === 'account blocklist entry removed');
  assert.equal(removed.length, 1);
  assert.equal(removed[0]?.level, 'info');
  assert.deepEqual(removed[0]?.data, {
    channelScope: 'chat:channel:-1001111',
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
    authorIdentity: 'chat:520334623',
    removed: true,
  });
  assert.equal(JSON.stringify(logger.entries).includes(ADMIN_TOKEN), false);

  await remove(base, 'chat:channel:-1001111', 'chat:520334623');
  assert.equal(
    logger.entries.filter((entry) => entry.message === 'account blocklist entry removed').length,
    1,
    'a missing API removal emits no lifecycle event',
  );

  // Each existing read-only admin page still renders with entries stored. Its
  // shared tab header links to the Blocklist tab, while the add form and the
  // per-row Remove forms live on the Blocklist tab alone.
  await post(base, { scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' });
  for (const path of ['/admin', '/admin/interactions', '/admin/mappings', '/admin/own-sites']) {
    const response = await fetch(`${base}${path}`, { headers: authHeaders() });
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type') ?? '', /^text\/html/, path);
    const html = await response.text();
    assert.equal(html.includes('api/blocklist'), false, `${path} carries no blocklist API call`);
    assert.ok(html.includes('href="/admin/blocklist"'), `${path} links to the Blocklist tab`);
    assert.equal(
      /blocklist-entry|add-entry|blocklist\/remove/.test(html),
      false,
      `${path} carries no blocklist management control`,
    );
  }
  const blocklistTab = await fetch(`${base}/admin/blocklist`, { headers: authHeaders() });
  assert.equal(blocklistTab.status, 200);
  const blocklistHtml = await blocklistTab.text();
  assert.ok(blocklistHtml.includes('add-entry'), 'the add form lives on the Blocklist tab');
  assert.ok(blocklistHtml.includes('blocklist/remove'), 'the Remove forms live on the Blocklist tab');
});

test('a block written through the API suppresses the very next poll without restart, and the state survives a service restart', async (t) => {
  const running = await runningService(t);
  const first = await running.start();
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });

  const added = await post(first.base, { scope: `fake:${ALICE}`, authorIdentity: BOB });
  assert.equal(added.status, 200);
  first.extension.setItems([
    item({ id: 'like-blocked', author: BOB, links: [link('https://own.example/post/1')] }),
  ]);
  const blocked = await first.service.pipeline.recordPoll(account.id);
  assert.equal(blocked.suppressed, 1);
  assert.equal(blocked.created, 0);
  assert.equal(first.transport.requests.length, 0);
  assert.deepEqual(await first.service.repository.listInteractions(account.id), []);
  assert.ok(
    first.service.pipeline
      .examinedWithoutWebmention()
      .some((examined) => examined.channelScope === `fake:${ALICE}` && /blocklist/i.test(examined.reason)),
  );

  const removed = await remove(first.base, `fake:${ALICE}`, BOB);
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body, { removed: true });
  const allowed = await first.service.pipeline.recordPoll(account.id);
  assert.equal(allowed.suppressed, 0);
  assert.equal(allowed.created, 1);
  assert.equal(first.transport.requests.length, 1);

  // Park an entry for a channel-scoped interaction, then stop the service.
  const persisted = await post(first.base, {
    scope: 'fake:channel:ops',
    authorIdentity: BOB,
  });
  assert.equal(persisted.status, 200);
  await first.service.stop();

  // A new process over the same real SQLite data directory still has the entry
  // and enforces it on its next poll.
  const second = await running.start();
  // Let the restarted scheduler's first automatic (empty) poll settle, so the
  // account is scheduled ahead and this test's explicit poll is the only one.
  await waitFor(async () => {
    const current = await second.service.repository.getSiloAccount(account.id);
    return current?.nextPollAt !== undefined;
  });
  second.extension.setItems([
    item({
      id: 'like-after-restart',
      author: BOB,
      channelKey: 'channel:ops',
      links: [link('https://own.example/post/2')],
    }),
  ]);
  const listed = await fetch(`${second.base}/admin/api/blocklist`, { headers: authHeaders() });
  assert.equal(listed.status, 200);
  const listedBody = (await listed.json()) as { count: number; entries: EntryJson[] };
  assert.equal(listedBody.count, 1);
  assert.equal(listedBody.entries[0]?.scope, 'fake:channel:ops');
  assert.equal(listedBody.entries[0]?.authorIdentity, BOB);

  const afterRestart = await second.service.pipeline.recordPoll(account.id);
  assert.equal(afterRestart.suppressed, 1);
  assert.equal(afterRestart.created, 0);
  assert.equal(second.transport.requests.length, 0);
});
