import { test } from 'node:test';
import assert from 'node:assert/strict';

import { FakeDocument } from '../../support/doubles/fake-dom.ts';
import type { FakeElementNode } from '../../support/doubles/fake-dom.ts';
import { createMappingsPage, mountMappingsPage } from '../../../src/http/client/mappings.js';

/**
 * Ticket 47: the Syndication mappings native ES module. It reads the mapping
 * collection through the admin cookie, renders the read-only summary and rows
 * through DOM text APIs, accepts pasted JSON or one local .json file in the
 * same textarea, submits explicitly, preserves the textarea on failures, shows
 * notices including the zero-import success and the 401 session-expired notice.
 */

const DISCOVERY = '2026-02-03T04:05:06.000Z';
const UPDATED = '2026-01-02T00:00:00.000Z';
const HOSTILE = '<img src=x onerror=alert(1)>';
const NAVIGATOR = (globalThis as { navigator?: { language?: string } }).navigator;
const TIME_FORMAT = new Intl.DateTimeFormat(NAVIGATOR?.language, {
  dateStyle: 'medium',
  timeStyle: 'medium',
});
const localTime = (iso: string): string => TIME_FORMAT.format(new Date(iso));

interface RecordedRequest {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function mapping(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'mapping-1',
    siloCopyUrl: 'https://fake.example/@bob/1',
    ownSiteUrl: 'https://own.example/post/1',
    manual: true,
    discovered: false,
    active: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: UPDATED,
    ...overrides,
  };
}

function collection(
  items: readonly Record<string, unknown>[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    items,
    activeCount: items.filter((item) => item['active'] === true).length,
    lastDiscoveryAt: DISCOVERY,
    ...overrides,
  };
}

function createPage(
  fetchImpl: typeof globalThis.fetch,
  adminRoot = '/admin',
): {
  readonly document: FakeDocument;
  readonly container: FakeElementNode;
  readonly page: ReturnType<typeof createMappingsPage>;
} {
  const document = new FakeDocument();
  const container = document.createElement('div');
  const page = createMappingsPage({
    document: document as unknown as AdminDomDocument,
    container: container as unknown as AdminDomElement,
    adminRoot,
    fetch: fetchImpl,
  });
  return { document, container, page };
}

function byClass(root: FakeElementNode, className: string): FakeElementNode[] {
  const found: FakeElementNode[] = [];
  const pending: FakeElementNode[] = [...root.children];
  while (pending.length > 0) {
    const element = pending.pop();
    if (element === undefined) continue;
    if (element.className.split(/\s+/).includes(className)) found.push(element);
    pending.push(...element.children);
  }
  return found;
}

async function waitFor(
  predicate: () => boolean,
  what: string,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

test('the mappings module shows loading, fetches the admin collection and renders rows and times literally', async () => {
  let resolveResponse: ((response: Response) => void) | undefined;
  const response = new Promise<Response>((resolve) => {
    resolveResponse = resolve;
  });
  const requests: RecordedRequest[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    requests.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      init,
    });
    return response;
  }) as typeof globalThis.fetch;
  const { document, container, page } = createPage(fetchImpl, '/luigi/admin');

  const pending = page.load();
  assert.match(container.textContent, /Loading syndication mappings/);
  assert.equal(container.querySelector('[role="status"]')?.getAttribute('role'), 'status');
  assert.equal(page.elements.submitButton.disabled, true, 'submit is disabled while loading');
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, '/luigi/admin/api/syndication-mappings');
  assert.equal(requests[0]?.init?.method, 'GET');
  assert.equal(requests[0]?.init?.credentials, 'same-origin');
  const headers = new Headers(requests[0]?.init?.headers);
  assert.equal(headers.get('accept'), 'application/json');
  assert.equal(headers.get('authorization'), null);
  assert.equal(headers.get('cookie'), null);

  resolveResponse?.(
    jsonResponse(
      200,
      collection([
        mapping({ id: 'active-both', manual: true, discovered: true, active: true }),
        mapping({
          id: 'inactive-hostile',
          ownSiteUrl: `https://own.example/post/${HOSTILE}`,
          siloCopyUrl: `https://fake.example/copy/${HOSTILE}`,
          manual: false,
          discovered: false,
          active: false,
          updatedAt: '2026-01-03T00:00:00.000Z',
        }),
      ]),
    ),
  );
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(page.elements.submitButton.disabled, false);

  const summary = container.querySelector('[data-mappings-summary]');
  assert.ok(summary !== null, 'the summary is present');
  assert.equal(
    summary.textContent,
    `Mappings: 2 total, 1 active. Last discovery run: ${localTime(DISCOVERY)}.`,
  );
  const summaryTime = summary.querySelector('time');
  assert.ok(summaryTime !== null, 'the last discovery time is a time element');
  assert.equal(summaryTime.getAttribute('datetime'), DISCOVERY);
  assert.equal(summaryTime.getAttribute('title'), DISCOVERY);
  assert.equal(summaryTime.textContent, localTime(DISCOVERY));

  const rows = container.querySelectorAll('[data-mapping-id]');
  assert.equal(rows.length, 2);
  const active = rows[0] as FakeElementNode;
  assert.equal(active.getAttribute('data-mapping-id'), 'active-both');
  assert.equal(active.getAttribute('data-active'), 'true');
  assert.equal(byClass(active, 'own-site-url')[0]?.textContent, 'https://own.example/post/1');
  assert.equal(byClass(active, 'silo-copy-url')[0]?.textContent, 'https://fake.example/@bob/1');
  assert.equal(byClass(active, 'mapping-state')[0]?.textContent, 'active');
  assert.equal(byClass(active, 'manual-claim')[0]?.textContent, 'yes');
  assert.equal(byClass(active, 'discovered-claim')[0]?.textContent, 'yes');
  assert.equal(byClass(active, 'own-site-url')[0]?.children[0]?.tagName, 'code');
  const activeTime = active.querySelector('time');
  assert.ok(activeTime !== null);
  assert.equal(activeTime.getAttribute('datetime'), UPDATED);
  assert.equal(activeTime.getAttribute('title'), UPDATED);
  assert.equal(activeTime.textContent, localTime(UPDATED));

  const inactive = rows[1] as FakeElementNode;
  assert.equal(inactive.getAttribute('data-active'), 'false');
  assert.equal(byClass(inactive, 'mapping-state')[0]?.textContent, 'inactive');
  assert.equal(byClass(inactive, 'manual-claim')[0]?.textContent, 'no');
  assert.equal(byClass(inactive, 'discovered-claim')[0]?.textContent, 'no');
  assert.ok(inactive.textContent.includes(`https://own.example/post/${HOSTILE}`));
  assert.ok(inactive.textContent.includes(`https://fake.example/copy/${HOSTILE}`));
  assert.equal(inactive.querySelector('img'), null, 'untrusted text creates no image element');
  assert.equal(document.createdTags.includes('img'), false);
  assert.equal(document.createdTags.includes('script'), false);
});

test('an empty mappings collection renders zero counts, the never fallback and the empty state', async () => {
  const fetchImpl = (async () =>
    jsonResponse(200, collection([], { lastDiscoveryAt: null }))) as typeof globalThis.fetch;
  const { container, page } = createPage(fetchImpl);

  const result = await page.load();
  assert.equal(result.ok, true);
  assert.equal(page.elements.submitButton.disabled, false);
  assert.match(
    container.textContent,
    /Mappings: 0 total, 0 active\. Last discovery run: never\./,
  );
  assert.match(container.textContent, /No syndication mappings have been discovered or imported yet\./);
  assert.equal(container.querySelector('[data-mappings-table]'), null, 'no empty table is rendered');
  assert.equal(container.querySelectorAll('tr').length, 0);
  const never = container.querySelector('[data-mappings-summary] time');
  assert.equal(never, null, 'no time element is invented for a missing discovery run');
});

test('choosing a local .json file fills the same textarea, does not auto-submit, and [] imports zero', async () => {
  const requests: RecordedRequest[] = [];
  let resolveImport: ((response: Response) => void) | undefined;
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    if (init?.method === 'POST') {
      return new Promise<Response>((resolve) => {
        resolveImport = resolve;
      });
    }
    return Promise.resolve(
      jsonResponse(200, collection([mapping()])),
    );
  }) as typeof globalThis.fetch;
  const { container, page } = createPage(fetchImpl, '/luigi/admin');

  const initial = await page.load();
  assert.equal(initial.ok, true);
  assert.equal(requests.length, 1);
  assert.match(page.elements.fileInput.getAttribute('accept') ?? '', /\.json/);
  assert.equal(page.elements.fileInput.getAttribute('type'), 'file');
  assert.match(page.elements.textarea.getAttribute('placeholder') ?? '', /siloCopyUrl/);
  assert.match(page.elements.textarea.getAttribute('placeholder') ?? '', /ownSiteUrl/);
  assert.equal(page.elements.submitButton.getAttribute('type'), 'submit');
  assert.equal(page.elements.submitButton.textContent, 'Import mappings');

  page.elements.textarea.value = '{"mappings":[{"old":"value"}]}';
  const file = {
    name: 'mappings.json',
    text: async () => '[]',
  };
  const fileResult = await page.chooseFile(file);
  assert.equal(fileResult.ok, true);
  assert.equal(page.elements.textarea.value, '[]', 'the chosen file replaces the textarea text');
  assert.equal(requests.length, 1, 'loading a file never submits by itself');

  const pending = page.submit();
  assert.equal(page.elements.submitButton.disabled, true, 'submit is disabled during the import');
  assert.equal(requests.length, 2);
  const post = requests[1];
  assert.ok(post !== undefined);
  assert.equal(post.url, '/luigi/admin/api/syndication-mappings/imports');
  assert.equal(post.init?.method, 'POST');
  assert.equal(post.init?.credentials, 'same-origin');
  assert.equal(post.init?.body, '[]');
  const postHeaders = new Headers(post.init?.headers);
  assert.equal(postHeaders.get('content-type'), 'application/json');
  assert.equal(postHeaders.get('accept'), 'application/json');
  assert.equal(postHeaders.get('authorization'), null);

  resolveImport?.(jsonResponse(200, { imported: 0, items: [] }));
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(page.elements.submitButton.disabled, false);
  assert.equal(requests.length, 3, 'success re-fetches the affected collection');
  assert.equal(requests[2]?.url, '/luigi/admin/api/syndication-mappings');
  assert.equal(requests[2]?.init?.method, 'GET');

  const notice = page.elements.notice.children[0];
  assert.ok(notice !== undefined, 'a success notice is shown');
  assert.equal(notice.className, 'notice notice-success');
  assert.equal(notice.getAttribute('role'), 'alert');
  assert.match(notice.textContent, /Imported 0 mapping\(s\)/);
  assert.equal(page.elements.textarea.value, '[]', 'the textarea stays as submitted');
  assert.equal(container.querySelectorAll('[data-mapping-id]').length, 1, 'the refreshed list stays rendered');
});

test('a non-empty import posts the parsed document, shows Imported N mapping(s), and re-fetches the list', async () => {
  const requests: RecordedRequest[] = [];
  const initialItems = [mapping()];
  const importedItems = [
    mapping({ id: 'imported-a', siloCopyUrl: 'https://fake.example/@alice/a', ownSiteUrl: 'https://own.example/post/a' }),
    mapping({ id: 'imported-b', siloCopyUrl: 'https://fake.example/@alice/b', ownSiteUrl: 'https://own.example/post/b' }),
  ];
  let list = initialItems;
  let importStatus = 200;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    if (init?.method === 'POST') {
      if (importStatus !== 200) {
        return jsonResponse(importStatus, {
          statusCode: importStatus,
          error: 'Bad Request',
          message: 'mapping 1: ownSiteUrl must be an absolute http(s) URL: "not a url"',
        });
      }
      return jsonResponse(200, { imported: importedItems.length, items: importedItems });
    }
    return jsonResponse(200, collection(list));
  }) as typeof globalThis.fetch;
  const { container, page } = createPage(fetchImpl);
  await page.load();

  const documentBody = [{ siloCopyUrl: 'https://fake.example/@alice/a', ownSiteUrl: 'https://own.example/post/a' }];
  page.elements.textarea.value = JSON.stringify(documentBody, null, 2);
  list = [...initialItems, ...importedItems];
  const result = await page.submit();
  assert.equal(result.ok, true);
  assert.equal(result.imported, 2);
  const post = requests.find((request) => request.init?.method === 'POST');
  assert.ok(post !== undefined);
  assert.deepEqual(JSON.parse(String(post.init?.body)), documentBody);
  const notice = page.elements.notice.children[0];
  assert.ok(notice !== undefined);
  assert.equal(notice.className, 'notice notice-success');
  assert.match(notice.textContent, /Imported 2 mapping\(s\)/);
  assert.equal(container.querySelectorAll('[data-mapping-id]').length, 3);
  assert.ok(container.textContent.includes('https://own.example/post/b'));
  assert.equal(page.elements.submitButton.disabled, false);
});

test('a 400 response shows the API message literally and preserves the textarea input', async () => {
  const requests: RecordedRequest[] = [];
  const apiMessage = `mapping 2: ownSiteUrl ${HOSTILE} must be an absolute http(s) URL`;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    if (init?.method === 'POST') {
      return jsonResponse(400, { statusCode: 400, error: 'Bad Request', message: apiMessage });
    }
    return jsonResponse(200, collection([mapping()]));
  }) as typeof globalThis.fetch;
  const { document, page } = createPage(fetchImpl);
  await page.load();
  const submitted = '{\n  "mappings": [ { "siloCopyUrl": "x", "ownSiteUrl": "y" } ]\n}\n';
  page.elements.textarea.value = submitted;

  const result = await page.submit();
  assert.equal(result.ok, false);
  assert.equal(page.elements.textarea.value, submitted, 'the submitted textarea text is preserved');
  assert.equal(page.elements.submitButton.disabled, false);
  const notice = page.elements.notice.children[0];
  assert.ok(notice !== undefined);
  assert.equal(notice.className, 'notice notice-error');
  assert.equal(notice.getAttribute('role'), 'alert');
  assert.ok(notice.textContent.includes(apiMessage), 'the API message stays literal text');
  assert.equal(page.elements.notice.querySelector('img'), null);
  assert.equal(document.createdTags.includes('img'), false);
  assert.equal(
    requests.filter((request) => request.init?.method === 'POST').length,
    1,
  );
  assert.equal(requests.length, 2, 'a failed import does not refresh the list');
});

test('invalid JSON is reported locally with the textarea preserved and no POST request', async () => {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    return jsonResponse(200, collection([]));
  }) as typeof globalThis.fetch;
  const { page } = createPage(fetchImpl);
  await page.load();
  page.elements.textarea.value = '{ nope';

  const result = await page.submit();
  assert.equal(result.ok, false);
  assert.equal(requests.length, 1, 'invalid JSON is rejected before any request');
  assert.equal(page.elements.textarea.value, '{ nope');
  assert.equal(page.elements.submitButton.disabled, false);
  const notice = page.elements.notice.children[0];
  assert.ok(notice !== undefined);
  assert.equal(notice.className, 'notice notice-error');
  assert.match(notice.textContent, /not valid JSON/i);
});

test('a 401 on load or import shows the session-expired notice pointing to luigi link', async () => {
  const unauthorized = (): Response =>
    jsonResponse(401, { statusCode: 401, error: 'Unauthorized', message: 'unauthorized' });

  {
    const fetchImpl = (async () => unauthorized()) as typeof globalThis.fetch;
    const { container, page } = createPage(fetchImpl);
    const result = await page.load();
    assert.equal(result.ok, false);
    const notice = container.querySelector('[role="alert"]');
    assert.ok(notice !== null);
    assert.match(notice.className, /notice-session-expired/);
    assert.match(notice.textContent, /Session expired/);
    assert.match(notice.textContent, /luigi link/);
    assert.equal(page.elements.submitButton.disabled, false);
  }

  {
    let posts = 0;
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posts += 1;
        return unauthorized();
      }
      return jsonResponse(200, collection([mapping()]));
    }) as typeof globalThis.fetch;
    const { page } = createPage(fetchImpl);
    await page.load();
    page.elements.textarea.value = '[]';
    const result = await page.submit();
    assert.equal(result.ok, false);
    assert.equal(posts, 1);
    assert.equal(page.elements.textarea.value, '[]');
    assert.equal(page.elements.submitButton.disabled, false);
    const notice = page.elements.notice.children[0];
    assert.ok(notice !== undefined);
    assert.match(notice.className, /notice-session-expired/);
    assert.match(notice.textContent, /Session expired/);
    assert.match(notice.textContent, /luigi link/);
  }
});

test('malformed collections and network failures show error notices and re-enable submit', async () => {
  const malformed = (async () =>
    jsonResponse(200, { items: [{ id: 42 }], activeCount: 1, lastDiscoveryAt: null })) as typeof globalThis.fetch;
  {
    const { container, page } = createPage(malformed);
    const result = await page.load();
    assert.equal(result.ok, false);
    const notice = container.querySelector('[role="alert"]');
    assert.ok(notice !== null);
    assert.match(notice.textContent, /invalid syndication mapping list/i);
    assert.equal(page.elements.submitButton.disabled, false);
  }
  {
    const offline = (async () => {
      throw new TypeError('connection reset');
    }) as typeof globalThis.fetch;
    const { container, page } = createPage(offline);
    const result = await page.load();
    assert.equal(result.ok, false);
    assert.match(container.textContent, /connection reset/);
    assert.equal(page.elements.submitButton.disabled, false);
  }
});

test('mountMappingsPage resolves the admin root from the shell mount and loads the collection', async () => {
  const document = new FakeDocument();
  const main = document.createElement('main');
  main.setAttribute('data-admin-root', '/prefixed/admin');
  const container = document.createElement('div');
  container.setAttribute('data-mappings-root', '');
  main.appendChild(container);
  document.body.appendChild(main);
  const requests: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    requests.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return jsonResponse(200, collection([]));
  }) as typeof globalThis.fetch;

  const result = await mountMappingsPage({
    document: document as unknown as AdminDomDocument,
    fetch: fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(requests, ['/prefixed/admin/api/syndication-mappings']);
  assert.match(container.textContent, /Mappings: 0 total, 0 active\./);
});

test('the mounted page wires file changes into the textarea and explicit submit into the import request', async () => {
  let resolveImport: ((response: Response) => void) | undefined;
  const requests: RecordedRequest[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    if (init?.method === 'POST') {
      return new Promise<Response>((resolve) => {
        resolveImport = resolve;
      });
    }
    return Promise.resolve(jsonResponse(200, collection([])));
  }) as typeof globalThis.fetch;
  const { document, container, page } = createPage(fetchImpl);
  await page.load();

  const fileInput = container.querySelector('input');
  assert.ok(fileInput !== null);
  (fileInput as unknown as { files: ArrayLike<{ name: string; text(): Promise<string> }> }).files = [
    { name: 'batch.json', text: async () => '[]' },
  ];
  fileInput.dispatchEvent({ type: 'change' });
  await waitFor(() => page.elements.textarea.value === '[]', 'the file text to reach the textarea');
  assert.equal(requests.length, 1, 'file selection never submits');

  const form = container.querySelector('form');
  assert.ok(form !== null);
  let prevented = false;
  form.dispatchEvent({
    type: 'submit',
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, true, 'the wired submit handler cancels the browser navigation');
  await waitFor(
    () => requests.some((request) => request.init?.method === 'POST'),
    'the explicit submit to post the import',
  );
  assert.equal(page.elements.submitButton.disabled, true);
  resolveImport?.(jsonResponse(200, { imported: 0, items: [] }));
  await waitFor(
    () => page.elements.notice.children.length > 0 && page.elements.submitButton.disabled === false,
    'the import success notice and re-enabled button',
  );
  assert.match(page.elements.notice.textContent, /Imported 0 mapping\(s\)/);
  assert.equal(document.createdTags.includes('img'), false);
});
