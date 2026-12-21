import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { parseConfiguration } from '../config/configuration.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import { REQUIRED_EXTENSIONS } from '../extensions/command-message-fixtures.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { adminEnvironment, testCredentialCipher } from '../fixtures/harness.ts';
import type { HtmlElement } from '../fixtures/html-dom.ts';
import {
  attributeOf,
  descendantElements,
  elementsOfTag,
  elementsWithClass,
  textOf,
} from '../fixtures/html-dom.ts';
import { startServer } from '../fixtures/local-server.ts';
import { ScriptedTransport } from '../fixtures/test-doubles.ts';
import { startService } from './service.ts';
import type { ConfiguredService } from './service.ts';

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
  const site = await startServer((request, response) => {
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
  t.after(() => site.close());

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
    rmSync(directory, { recursive: true, force: true });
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
  const headings = elementsOfTag(mappingsHtml, 'h1');
  assert.equal(headings.length, 1);
  assert.equal(textOf(headings[0] as HtmlElement), 'Syndication mappings');
  assert.equal(textOf(elementsWithClass(mappingsHtml, 'mapping-count')[0] as HtmlElement).trim(), '1');
  assert.equal(
    textOf(elementsWithClass(mappingsHtml, 'active-mapping-count')[0] as HtmlElement).trim(),
    '1',
  );
  const rows = elementsWithClass(mappingsHtml, 'mapping');
  assert.equal(rows.length, 1);
  const row = rows[0] as HtmlElement;
  assert.equal(attributeOf(row, 'data-active'), 'true');
  const rowText = textOf(row);
  assert.ok(rowText.includes(OWN_POST), 'the discovered own-site post is shown');
  assert.ok(rowText.includes(COPY), 'the discovered silo copy is shown');
  const summary = elementsWithClass(mappingsHtml, 'mappings-summary')[0];
  assert.ok(summary !== undefined, 'the mappings summary is present');
  const discoveryTime = descendantElements(summary).find((element) => element.tagName === 'time');
  assert.ok(discoveryTime !== undefined, 'the last discovery time is rendered as time');
  assert.equal(attributeOf(discoveryTime, 'datetime'), latest.lastRunAt.toISOString());
  assert.equal(textOf(discoveryTime), latest.lastRunAt.toISOString());
  assert.equal((await fetch(`${base}/admin/mappings`)).status, 401);
});
