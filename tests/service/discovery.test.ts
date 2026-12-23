import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { parseConfiguration } from '../../src/config/configuration.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { REQUIRED_EXTENSIONS } from '../support/fixtures/command-message-fixtures.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { adminEnvironment, testCredentialCipher } from '../support/harness/harness.ts';
import { startServer } from '../support/harness/local-server.ts';
import { ScriptedTransport } from '../support/doubles/test-doubles.ts';
import { startService } from '../../src/service/service.ts';
import type { ConfiguredService } from '../../src/service/service.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

/**
 * Ticket 11's process seam: discovery runs on its own schedule in the one
 * service process, records its last run, and its mapping count and last-run
 * time are visible on the loopback admin surface.
 */

const ADMIN_TOKEN = 'management-secret';
const COPY = 'https://silo.example/copy/service';
const OWN_POST = 'https://own.example/posts/service';

function configuration(dataDirectory: string) {
  return parseConfiguration(
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      extensions: REQUIRED_EXTENSIONS,
    }),
    { env: adminEnvironment(ADMIN_TOKEN) },
  );
}

interface Waiter {
  readonly promise: Promise<void>;
  cancel(): void;
}

function waitFor(
  predicate: () => Promise<boolean> | boolean,
  what: string,
  timeoutMs = 8_000,
): Waiter {
  let cancelled = false;
  const promise = (async () => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (cancelled) return;
      if (await predicate()) return;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await delay(15);
    }
  })();
  return { promise, cancel: () => (cancelled = true) };
}

test('the running service runs discovery on its own schedule and reports mapping count and last run in the admin UI', async (t: TestContext) => {
  const pages = new Map<string, string>([
    [
      '/',
      '<!doctype html><html><head><link rel="feed" href="/feed"></head><body></body></html>',
    ],
    [
      '/feed',
      '<!doctype html><html><body><div class="h-feed">' +
        '<article class="h-entry">' +
        `<a class="u-url" href="${OWN_POST}">post</a>` +
        `<a class="u-syndication" href="${COPY}">copy</a>` +
        '</article></div></body></html>',
    ],
  ]);
  const site = await startServer(t, (request, response) => {
    const path = new URL(request.path, 'http://localhost').pathname;
    const body = pages.get(path);
    if (body === undefined) {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('not found');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(body);
  });
  // The crawler asks for the configured own site over HTTPS; the test moves
  // those requests to the local page server without changing their URLs.
  const localFetch: typeof globalThis.fetch = (input, init) => {
    const raw =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;
    const url = new URL(raw);
    if (url.hostname === 'own.example') {
      return globalThis.fetch(`${site.origin}${url.pathname}${url.search}`, init);
    }
    return globalThis.fetch(input, init);
  };

  const directory = mkdtempSync(join(tmpdir(), 'luigi-discovery-service-'));
  const dataDirectory = join(directory, 'data');
  const registry = new ExtensionRegistry();
  registry.register(fakeExtension({ id: 'fake', items: [] }));
  const service: ConfiguredService = await startService({
    config: configuration(dataDirectory),
    credentialCipher: testCredentialCipher(),
    registry,
    transport: new ScriptedTransport(),
    fetch: localFetch,
    discoveryIntervalMs: 60,
    deliveryIntervalMs: 1_000,
    idleSleepMs: 1_000,
  });
  t.after(async () => {
    await service.stop();
    await removeScratchDirectory(directory);
  });

  const firstRun = waitFor(async () => {
    const mappings = await service.repository.listSyndicationMappings({ activeOnly: true });
    const state = await service.repository.getDiscoveryState();
    return (
      mappings.length === 1 &&
      mappings[0]?.siloCopyUrl === COPY &&
      mappings[0]?.ownSiteUrl === OWN_POST &&
      state.lastRunAt !== undefined
    );
  }, 'the scheduled discovery run to store the mapping');
  t.after(() => firstRun.cancel());
  await firstRun.promise;

  const firstState = await service.repository.getDiscoveryState();
  assert.ok(firstState.lastRunAt !== undefined);
  const firstRunAt = firstState.lastRunAt;
  assert.equal(site.seen('GET', '/feed').length >= 1, true);

  // No manual crawl call: the next run arrives on the schedule, and the
  // recorded time advances with it.
  const secondRun = waitFor(async () => {
    const state = await service.repository.getDiscoveryState();
    return (
      site.seen('GET', '/feed').length >= 2 &&
      state.lastRunAt !== undefined &&
      state.lastRunAt.getTime() > firstRunAt.getTime()
    );
  }, 'the second scheduled discovery run');
  t.after(() => secondRun.cancel());
  await secondRun.promise;

  const base = `http://127.0.0.1:${service.address.port}`;
  const auth = { authorization: `Bearer ${ADMIN_TOKEN}` };
  const landing = await fetch(`${base}/admin`, { headers: auth });
  assert.equal(landing.status, 200);
  const landingHtml = await landing.text();
  assert.equal(
    landingHtml.includes('mapping-count'),
    false,
    'the Accounts landing page carries no mappings summary',
  );
  assert.equal(landingHtml.includes('Last discovery run'), false);
  const latest = await service.repository.getDiscoveryState();
  assert.ok(latest.lastRunAt !== undefined);

  const mappingsPage = await fetch(`${base}/admin/mappings`, { headers: auth });
  assert.equal(mappingsPage.status, 200);
  const mappingsHtml = await mappingsPage.text();
  assert.ok(mappingsHtml.includes('<h1>Syndication mappings</h1>'), 'the shell heading is present');
  assert.ok(mappingsHtml.includes('data-mappings-root'), 'the client mount is present');
  assert.equal(mappingsHtml.includes(OWN_POST), false, 'the shell carries no mapping data');
  const mappingsApi = await fetch(`${base}/admin/api/syndication-mappings`, { headers: auth });
  assert.equal(mappingsApi.status, 200);
  const collection = (await mappingsApi.json()) as {
    items: Array<Record<string, unknown>>;
    activeCount: number;
    lastDiscoveryAt: string | null;
  };
  assert.equal(collection.items.length, 1);
  assert.equal(collection.activeCount, 1);
  assert.equal(collection.items[0]?.['active'], true);
  assert.equal(collection.items[0]?.['ownSiteUrl'], OWN_POST);
  assert.equal(collection.items[0]?.['siloCopyUrl'], COPY);
  assert.equal(collection.lastDiscoveryAt, latest.lastRunAt.toISOString());
  assert.equal((await fetch(`${base}/admin/mappings`)).status, 401);
});
