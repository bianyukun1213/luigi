import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import type { FastifyInstance } from 'fastify';

import { Pipeline } from '../../src/core/pipeline.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import type { Repository } from '../../src/repository/interface.ts';
import {
  BASE_URL,
  countingIds,
  testCredentialCipher,
} from '../support/harness/harness.ts';
import { FakeDocument, FakeElementNode } from '../support/doubles/fake-dom.ts';
import {
  CollectingLogger,
  FakeClock,
  ScriptedTransport,
} from '../support/doubles/test-doubles.ts';
import { renderSourcePageHtml } from '../../src/http/source-page-renderer.ts';
import { AdminSurface, ADMIN_COOKIE_NAME } from '../../src/http/admin.ts';
import { buildHttpApp } from '../../src/http/app.ts';
import { mountInteractionsListPage } from '../../src/http/client/interactions.js';
import { REQUIRED_COMMAND_MESSAGES } from '../support/fixtures/command-message-fixtures.ts';
import {
  HISTORY_IMPORT_COLLECTION,
  HISTORY_IMPORT_COMMAND,
  HISTORY_IMPORT_EXTENSION_ID,
  HISTORY_IMPORT_LABEL,
} from '../../src/extensions/history-import-names.ts';
import { TELEGRAM_EXTENSION_ID, telegramExtension } from '../../src/extensions/telegram.ts';

/**
 * Ticket 59 end to end: the real browser modules run against the real
 * Fastify import resource, AdminSurface, Pipeline and repository. The fake
 * fetch routes same-origin cookie requests through app.inject exactly as the
 * browser would, and the bundle bytes come from the shared contract fixture.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT_DIR = join(HERE, '../../contracts/telegram-history-bundle/v2');
const TOKEN = 'management-secret';
const BOT_TOKEN = '123456:SYNTHETIC-BOT-TOKEN';
const OWN_SITE = 'example.test';

const getMeFetch: typeof globalThis.fetch = async (input) => {
  const url = String(input);
  if (url.endsWith('/getMe')) {
    return Response.json({
      ok: true,
      result: {
        id: 900_000_000,
        is_bot: true,
        first_name: 'Luigi',
        username: 'luigi_test_bot',
      },
    });
  }
  return Response.json(
    { ok: false, error_code: 400, description: `unexpected Bot API call ${url}` },
    { status: 400 },
  );
};

interface UiFixture {
  readonly app: FastifyInstance;
  readonly repo: Repository;
  readonly accountId: string;
}

async function fixture(t: TestContext): Promise<UiFixture> {
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(telegramExtension({ commandMessages: REQUIRED_COMMAND_MESSAGES }));
  const transport = new ScriptedTransport();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    baseUrl: BASE_URL,
    ownSites: [OWN_SITE],
    clock,
    logger: new CollectingLogger(),
    mintOpaqueId: countingIds('opaque'),
    fetch: getMeFetch,
    credentialCipher: testCredentialCipher(),
    sourcePageRenderer: renderSourcePageHtml,
  });
  const account = await pipeline.connectAccount({
    extensionId: TELEGRAM_EXTENSION_ID,
    credential: BOT_TOKEN,
  });
  const admin = new AdminSurface({
    pipeline,
    repository: repo,
    registry,
    token: TOKEN,
    ownSites: [OWN_SITE],
    localBaseUrl: () => 'http://127.0.0.1:9999',
    logger: new CollectingLogger(),
    now: () => clock.now(),
  });
  const app = buildHttpApp({ pipeline, admin });
  t.after(() => app.close());
  return { app, repo, accountId: account.id };
}

function findAll(
  root: FakeElementNode,
  predicate: (element: FakeElementNode) => boolean,
): FakeElementNode[] {
  const found: FakeElementNode[] = [];
  const pending = [...root.children].reverse();
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined) continue;
    if (predicate(node)) found.push(node);
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      const child = node.children[index];
      if (child !== undefined) pending.push(child);
    }
  }
  return found;
}

function byClass(root: FakeElementNode, className: string): FakeElementNode[] {
  return findAll(root, (element) => element.className.split(/\s+/).includes(className));
}

function oneByClass(root: FakeElementNode, className: string): FakeElementNode {
  const found = byClass(root, className)[0];
  assert.ok(found !== undefined, `the ${className} element is rendered`);
  return found;
}

function definitions(container: FakeElementNode, className: string): Record<string, string> {
  const list = oneByClass(container, className);
  const children = list.children;
  const result: Record<string, string> = {};
  for (let index = 0; index < children.length; index += 2) {
    const term = children[index];
    const value = children[index + 1];
    assert.ok(term !== undefined && value !== undefined);
    result[term.textContent] = value.textContent;
  }
  return result;
}

test('the real import resource previews and commits a contract bundle through the mounted client', async (t) => {
  const f = await fixture(t);
  const cookie = `${ADMIN_COOKIE_NAME}=${encodeURIComponent(TOKEN)}`;
  const document = new FakeDocument();
  const main = document.createElement('main');
  main.setAttribute('data-admin-root', '/admin');
  document.body.appendChild(main);
  const importRoot = document.createElement('section');
  importRoot.setAttribute('data-history-import-root', '');
  importRoot.setAttribute('data-import-collection', HISTORY_IMPORT_COLLECTION);
  importRoot.setAttribute('data-import-extension-id', HISTORY_IMPORT_EXTENSION_ID);
  importRoot.setAttribute('data-import-label', HISTORY_IMPORT_LABEL);
  importRoot.setAttribute('data-import-command', HISTORY_IMPORT_COMMAND);
  main.appendChild(importRoot);
  const listRoot = document.createElement('div');
  listRoot.setAttribute('data-interactions-root', '');
  main.appendChild(listRoot);

  const seenRequests: { readonly url: string; readonly authorization: string | null }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const supplied = new Headers(init?.headers);
    assert.equal(supplied.get('cookie'), null, 'the client leaves the cookie to the browser');
    seenRequests.push({ url, authorization: supplied.get('authorization') });
    const headers: Record<string, string> = {};
    supplied.forEach((value, key) => {
      headers[key] = value;
    });
    headers['cookie'] = cookie;
    const body = init?.body;
    const payload =
      body === undefined || body === null
        ? undefined
        : body instanceof ArrayBuffer
          ? Buffer.from(body)
          : typeof body === 'string'
            ? body
            : undefined;
    const response = await f.app.inject({
      method: init?.method ?? 'GET',
      url,
      headers,
      ...(payload === undefined ? {} : { payload }),
    });
    const contentType = response.headers['content-type'];
    return new Response(response.body, {
      status: response.statusCode,
      headers: {
        'content-type': typeof contentType === 'string' ? contentType : 'application/json',
      },
    });
  }) as typeof globalThis.fetch;

  const mounted = await mountInteractionsListPage({
    document: document as unknown as AdminDomDocument,
    fetch: fetchImpl,
    location: { search: '' },
  });
  assert.equal(mounted.ok, true);
  assert.equal(
    oneByClass(importRoot, 'history-import-account').value,
    f.accountId,
    'the single connected account is selected by default',
  );
  assert.equal(byClass(listRoot, 'interaction').length, 0, 'the fresh repository has no interactions');

  const bundle = readFileSync(join(CONTRACT_DIR, 'valid', 'bounded-private-channel', 'bundle.zip'));
  const fileBytes = bundle.buffer.slice(
    bundle.byteOffset,
    bundle.byteOffset + bundle.byteLength,
  ) as ArrayBuffer;
  const fileInput = oneByClass(importRoot, 'history-import-file');
  (fileInput as unknown as { files: ArrayLike<{ name: string; arrayBuffer(): Promise<ArrayBuffer> }> }).files = [
    { name: 'history.zip', arrayBuffer: async () => fileBytes },
  ];
  fileInput.dispatchEvent('change');

  await oneByClass(importRoot, 'history-import-preview-button').click();
  assert.deepEqual(definitions(importRoot, 'history-import-summary'), {
    Messages: '2',
    Threads: '1',
    'Recognised channel posts': '1',
    'Direct comments': '1',
    'Automatic forward roots': '1',
    'Nested replies': '0',
    'Skipped existing': '0',
    Ignored: '1',
    Blocked: '0',
    'Source pages to create': '1',
    'Targets to create': '2',
  });
  assert.deepEqual(definitions(importRoot, 'history-import-avatars'), {
    Available: '0',
    None: '1',
    Unavailable: '1',
    Files: '0',
  });
  assert.equal(
    (await f.repo.listInteractions(f.accountId)).length,
    0,
    'preview writes no interaction',
  );

  await oneByClass(importRoot, 'history-import-confirm').click();
  const interactions = await f.repo.listInteractions(f.accountId);
  assert.equal(interactions.length, 1, 'the commit records the direct comment');
  const renderedRows = findAll(
    listRoot,
    (element) => element.getAttribute('data-interaction-id') !== null,
  );
  assert.equal(
    renderedRows.length,
    1,
    'the interaction list is re-fetched and shows the imported interaction',
  );
  const imported = interactions[0];
  assert.ok(imported !== undefined);
  assert.equal(renderedRows[0]?.getAttribute('data-interaction-id'), imported.id);
  const notice = oneByClass(importRoot, 'notice-success');
  assert.match(notice.textContent, /Import committed/);
  assert.match(notice.textContent, /Created 1 interaction/);
  assert.match(notice.textContent, /queued 2 target\(s\)/);
  assert.equal(byClass(importRoot, 'history-import-summary').length, 0, 'the consumed preview is gone');
  assert.equal(byClass(importRoot, 'history-import-confirm').length, 0);
  for (const request of seenRequests) {
    assert.equal(request.authorization, null, 'the browser client never sends a management token');
  }
  const commitIndex = seenRequests.findIndex((request) => request.url.endsWith('/commits'));
  assert.ok(commitIndex !== -1);
  assert.ok(
    seenRequests.slice(commitIndex + 1).some((request) => request.url.includes('/api/interactions')),
    'the interaction collection is re-fetched after the commit',
  );
});
