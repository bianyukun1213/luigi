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
import {
  CollectingLogger,
  FakeClock,
  ScriptedTransport,
} from '../fixtures/test-doubles.ts';
import { startService } from '../service/service.ts';
import type { ConfiguredService } from '../service/service.ts';
import { ADMIN_COOKIE_NAME } from './admin.ts';

/**
 * Ticket 02's authors listing on the existing authenticated local admin API:
 * current profile values only, optional extension filter, and a record that
 * survives all of its source pages becoming tombstones.
 */

const ADMIN_TOKEN = 'management-secret';

function configuration(dataDirectory: string): Configuration {
  return parseConfiguration(
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      adminToken: ADMIN_TOKEN,
    }),
  );
}

interface Started {
  readonly service: ConfiguredService;
  readonly fake: FakeExtension;
  readonly chat: FakeExtension;
  readonly base: string;
}

async function startedService(t: TestContext): Promise<Started> {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-authors-api-'));
  const dataDirectory = join(directory, 'data');
  const services: ConfiguredService[] = [];
  t.after(async () => {
    for (const service of services) await service.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  const fake = fakeExtension({ id: 'fake' });
  const chat = fakeExtension({ id: 'chat' });
  const registry = new ExtensionRegistry();
  registry.register(fake);
  registry.register(chat);
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const service = await startService({
    config: configuration(dataDirectory),
    credentialCipher: testCredentialCipher(),
    registry,
    transport: new ScriptedTransport(),
    clock,
    logger: new CollectingLogger(),
    deliveryIntervalMs: 60_000,
    random: () => 0.5,
  });
  services.push(service);
  return { service, fake, chat, base: `http://127.0.0.1:${service.address.port}` };
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${ADMIN_TOKEN}`, ...extra };
}

interface AuthorJson {
  readonly id: string;
  readonly extensionId: string;
  readonly authorNativeId: string;
  readonly authorIdentity: string;
  readonly displayName: string | null;
  readonly handle: string | null;
  readonly profileUrl: string | null;
  readonly avatarUrl: string | null;
  readonly avatarVersion: number;
  readonly refresh: {
    readonly state: string;
    readonly lastAttemptAt: string | null;
    readonly lastSuccessAt: string | null;
    readonly nextDueAt: string | null;
    readonly consecutiveFailures: number;
    readonly lastError: string | null;
    readonly unavailableAt: string | null;
  };
  readonly createdAt: string;
  readonly updatedAt: string;
}

async function listAuthors(
  base: string,
  query = '',
): Promise<{ status: number; body: { count: number; authors: AuthorJson[] } }> {
  const response = await fetch(`${base}/admin/api/authors${query}`, { headers: authHeaders() });
  return { status: response.status, body: (await response.json()) as { count: number; authors: AuthorJson[] } };
}

test('the authors API is guarded by the existing admin authentication', async (t) => {
  const { base } = await startedService(t);

  const unauthenticated = await fetch(`${base}/admin/api/authors`);
  assert.equal(unauthenticated.status, 401);
  assert.deepEqual(await unauthenticated.json(), { error: 'unauthorized' });

  const wrongToken = await fetch(`${base}/admin/api/authors`, {
    headers: { authorization: 'Bearer not-the-token' },
  });
  assert.equal(wrongToken.status, 401);
  assert.deepEqual(await wrongToken.json(), { error: 'unauthorized' });

  const entry = await fetch(`${base}/admin?token=${encodeURIComponent(ADMIN_TOKEN)}`, {
    redirect: 'manual',
  });
  assert.equal(entry.status, 302);
  const cookie = `${ADMIN_COOKIE_NAME}=${encodeURIComponent(ADMIN_TOKEN)}`;
  const withCookie = await fetch(`${base}/admin/api/authors`, { headers: { cookie } });
  assert.equal(withCookie.status, 200);
  assert.deepEqual(await withCookie.json(), { count: 0, authors: [] });

  const wrongMethod = await fetch(`${base}/admin/api/authors`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: '{}',
  });
  assert.equal(wrongMethod.status, 405);
  assert.match(wrongMethod.headers.get('allow') ?? '', /GET/);
  assert.match(wrongMethod.headers.get('allow') ?? '', /HEAD/);
});

test('the authors API lists current profiles, filters by extension and survives all pages being tombstoned', async (t) => {
  const { service, fake, chat, base } = await startedService(t);
  const fakeAccount = await service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'fake-credential',
  });
  const chatAccount = await service.pipeline.connectAccount({
    extensionId: 'chat',
    credential: 'chat-credential',
  });

  fake.setItems([
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      nativeId: 'bob-native',
      author: 'fake:bob',
      links: [link('https://own.example/post/1')],
      profile: {
        displayName: 'Bob B.',
        handle: '@bob@fake.example',
        profileUrl: 'https://fake.example/@bob',
      },
    }),
    item({
      id: 'like-2',
      classified: 'like-of',
      nativeId: 'carol-native',
      author: 'fake:carol',
      links: [link('https://own.example/post/2')],
      profile: { displayName: 'Carol' },
    }),
  ]);
  chat.setItems([
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      nativeId: '501',
      author: 'chat:501',
      links: [link('https://own.example/post/3')],
      profile: { displayName: 'Dana', handle: '@dana', profileUrl: 'https://t.me/dana' },
    }),
  ]);
  await service.pipeline.recordPoll(fakeAccount.id);
  await service.pipeline.recordPoll(chatAccount.id);

  const all = await listAuthors(base);
  assert.equal(all.status, 200);
  assert.equal(all.body.count, 3);
  assert.deepEqual(
    all.body.authors.map((author) => `${author.extensionId} ${author.authorNativeId}`),
    ['chat 501', 'fake bob-native', 'fake carol-native'],
    'deterministic extension id then native id order',
  );

  const [chatAuthor, bob, carol] = all.body.authors;
  assert.ok(chatAuthor !== undefined && bob !== undefined && carol !== undefined);
  const storedBob = await service.repository.findAuthorByNativeId('fake', 'bob-native');
  const storedCarol = await service.repository.findAuthorByNativeId('fake', 'carol-native');
  assert.ok(storedBob !== undefined && storedCarol !== undefined);

  assert.deepEqual(Object.keys(bob).sort(), [
    'authorIdentity',
    'authorNativeId',
    'avatarUrl',
    'avatarVersion',
    'createdAt',
    'displayName',
    'extensionId',
    'handle',
    'id',
    'profileUrl',
    'refresh',
    'updatedAt',
  ]);
  assert.deepEqual(bob, {
    id: storedBob.id,
    extensionId: 'fake',
    authorNativeId: 'bob-native',
    authorIdentity: 'fake:bob',
    displayName: 'Bob B.',
    handle: '@bob@fake.example',
    profileUrl: 'https://fake.example/@bob',
    avatarUrl: null,
    avatarVersion: 0,
    refresh: {
      state: 'scheduled',
      lastAttemptAt: null,
      lastSuccessAt: null,
      nextDueAt: '2026-01-02T00:00:00.000Z',
      consecutiveFailures: 0,
      lastError: null,
      unavailableAt: null,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.deepEqual(carol, {
    id: storedCarol.id,
    extensionId: 'fake',
    authorNativeId: 'carol-native',
    authorIdentity: 'fake:carol',
    displayName: 'Carol',
    handle: null,
    profileUrl: null,
    avatarUrl: null,
    avatarVersion: 0,
    refresh: {
      state: 'scheduled',
      lastAttemptAt: null,
      lastSuccessAt: null,
      nextDueAt: '2026-01-02T00:00:00.000Z',
      consecutiveFailures: 0,
      lastError: null,
      unavailableAt: null,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(chatAuthor.authorIdentity, 'chat:501');
  assert.equal(chatAuthor.displayName, 'Dana');

  const fakeOnly = await listAuthors(base, '?extension=fake');
  assert.equal(fakeOnly.status, 200);
  assert.equal(fakeOnly.body.count, 2);
  assert.deepEqual(
    fakeOnly.body.authors.map((author) => author.authorNativeId),
    ['bob-native', 'carol-native'],
  );
  const chatOnly = await listAuthors(base, '?extension=chat');
  assert.equal(chatOnly.status, 200);
  assert.deepEqual(
    chatOnly.body.authors.map((author) => author.authorIdentity),
    ['chat:501'],
  );
  const none = await listAuthors(base, '?extension=missing');
  assert.deepEqual(none.body, { count: 0, authors: [] });

  // A later observation replaces the current profile values; the listing
  // exposes only those current values, never the old name or handle.
  fake.setItems([
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      nativeId: 'bob-native',
      author: 'fake:bob',
      links: [link('https://own.example/post/1')],
      profile: {
        displayName: 'Bobby',
        handle: '@bobby@fake.example',
        profileUrl: 'https://fake.example/@bobby',
      },
    }),
    item({
      id: 'like-2',
      classified: 'like-of',
      nativeId: 'carol-native',
      author: 'fake:carol',
      links: [link('https://own.example/post/2')],
      profile: { displayName: 'Carol' },
    }),
  ]);
  await service.pipeline.recordPoll(fakeAccount.id);
  const afterRename = await listAuthors(base, '?extension=fake');
  const renamedBob = afterRename.body.authors[0];
  assert.ok(renamedBob !== undefined);
  assert.equal(renamedBob.displayName, 'Bobby');
  assert.equal(renamedBob.handle, '@bobby@fake.example');
  assert.equal(renamedBob.profileUrl, 'https://fake.example/@bobby');
  assert.equal(renamedBob.authorIdentity, 'fake:bob');
  const renamedJson = JSON.stringify(renamedBob);
  assert.equal(renamedJson.includes('Bob B.'), false);
  assert.equal(renamedJson.includes('@bob@fake.example'), false);
  assert.equal('aliases' in renamedBob, false);

  // Tombstone every source page of every author: the records are retained.
  fake.setItems([]);
  chat.setItems([]);
  for (const account of [fakeAccount, chatAccount]) {
    for (const interaction of await service.repository.listInteractions(account.id)) {
      const page = await service.repository.findSourcePageByInteraction(interaction.id);
      assert.ok(page !== undefined);
      const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
      assert.equal(rendered?.statusCode, 410);
    }
  }
  const afterTombstones = await listAuthors(base);
  assert.equal(afterTombstones.status, 200);
  assert.equal(afterTombstones.body.count, 3);
  assert.deepEqual(
    afterTombstones.body.authors.map((author) => author.authorIdentity),
    ['chat:501', 'fake:bob', 'fake:carol'],
  );

  // No new web admin view exists on any existing page.
  for (const path of ['/admin', '/admin/interactions', '/admin/mappings', '/admin/own-sites']) {
    const response = await fetch(`${base}${path}`, { headers: authHeaders() });
    assert.equal(response.status, 200, path);
    const html = await response.text();
    assert.equal(html.includes('api/authors'), false, path);
    assert.equal(html.includes('/admin/authors'), false, path);
  }
});
