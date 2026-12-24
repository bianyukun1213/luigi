import { test } from 'node:test';
import assert from 'node:assert/strict';

import { FakeDocument, FakeElementNode } from '../../support/doubles/fake-dom.ts';
import {
  BLOCKLIST_NOTICE_TEXT,
  blocklistEntryScope,
  blocklistEntryUrl,
  createBlocklistPage,
  mountBlocklistPage,
} from '../../../src/http/client/blocklist.js';

/**
 * The Blocklist native ES module: it lists and filters entries, adds and
 * removes them through the RESTful resources, shows notices and validation
 * errors, preserves submitted values, disables controls while busy and maps a
 * 401 to the session-expired recovery notice.
 */

const NAVIGATOR = (globalThis as { navigator?: { language?: string } }).navigator;
const TIME_FORMAT = new Intl.DateTimeFormat(NAVIGATOR?.language, {
  dateStyle: 'medium',
  timeStyle: 'medium',
});
const localTime = (iso: string): string => TIME_FORMAT.format(new Date(iso));

interface Entry {
  readonly scope: string;
  readonly extensionId: string;
  readonly channelKey: string;
  readonly authorIdentity: string;
  readonly createdAt: string;
}

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly init: RequestInit | undefined;
  readonly body: unknown;
}

function entry(
  extensionId: string,
  channelKey: string,
  authorIdentity: string,
  createdAt = '2026-01-01T00:00:00.000Z',
): Entry {
  return {
    scope: `${extensionId}:${channelKey}`,
    extensionId,
    channelKey,
    authorIdentity,
    createdAt,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function errorResponse(status: number, message: string, extra: Record<string, unknown> = {}): Response {
  return jsonResponse(status, {
    statusCode: status,
    error: status === 401 ? 'Unauthorized' : status === 404 ? 'Not Found' : 'Bad Request',
    message,
    ...extra,
  });
}

function fakeApi(initial: readonly Entry[], adminRoot = '/luigi/admin') {
  const entries = initial.map((item) => ({ ...item }));
  const requests: RecordedRequest[] = [];
  let createdCount = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined;
    requests.push({ method, url, init, body });
    const prefix = `${adminRoot}/api/blocklist-entries`;
    if (method === 'GET' && url.startsWith(prefix)) {
      const query = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
      const scope = new URLSearchParams(query).get('scope');
      if (scope !== null && !scope.includes(':')) {
        return errorResponse(
          400,
          'scope must be "<extensionId>:<channelKey>", for example "chat:channel:-1001111"',
        );
      }
      const items = scope === null ? entries : entries.filter((item) => item.scope === scope);
      return jsonResponse(200, { items });
    }
    if (method === 'POST' && url === prefix) {
      const payload = body as { scope: string; authorIdentity: string };
      if (!payload.scope.includes(':') || payload.scope.trim() === '') {
        return errorResponse(400, 'scope must be "<extensionId>:<channelKey>", for example "chat:channel:-1001111"');
      }
      const trimmed = payload.authorIdentity.trim();
      if (trimmed === '') {
        return errorResponse(400, 'authorIdentity is required and must be a non-empty string');
      }
      const existing = entries.find(
        (item) => item.scope === payload.scope && item.authorIdentity === trimmed,
      );
      if (existing !== undefined) return jsonResponse(200, existing);
      const colon = payload.scope.indexOf(':');
      createdCount += 1;
      const created: Entry = {
        scope: payload.scope,
        extensionId: payload.scope.slice(0, colon),
        channelKey: payload.scope.slice(colon + 1),
        authorIdentity: trimmed,
        createdAt: `2026-01-02T00:00:0${createdCount}.000Z`,
      };
      entries.push(created);
      return new Response(JSON.stringify(created), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (method === 'DELETE' && url.startsWith(`${prefix}/`)) {
      const segments = url.slice(prefix.length + 1).split('/').map((part) => decodeURIComponent(part));
      if (segments.length !== 3) return errorResponse(404, 'not found');
      const [extensionId, channelKey, authorIdentity] = segments as [string, string, string];
      const index = entries.findIndex(
        (item) =>
          item.extensionId === extensionId &&
          item.channelKey === channelKey &&
          item.authorIdentity === authorIdentity,
      );
      if (index === -1) {
        return errorResponse(404, `no blocklist entry for ${extensionId}:${channelKey} ${authorIdentity}`);
      }
      entries.splice(index, 1);
      return new Response(null, { status: 204 });
    }
    return errorResponse(404, `Route ${method}:${url} not found`);
  }) as typeof globalThis.fetch;
  return { entries, requests, fetchImpl };
}

interface Fixture {
  readonly document: FakeDocument;
  readonly container: FakeElementNode;
  readonly domDocument: AdminDomDocument;
  readonly domContainer: AdminDomElement;
}

function fixture(): Fixture {
  const document = new FakeDocument();
  const container = document.createElement('div');
  return {
    document,
    container,
    domDocument: document as unknown as AdminDomDocument,
    domContainer: container as unknown as AdminDomElement,
  };
}

function descendants(node: FakeElementNode): FakeElementNode[] {
  const found: FakeElementNode[] = [];
  for (const child of node.children) {
    found.push(child, ...descendants(child));
  }
  return found;
}

function byClass(root: FakeElementNode, name: string): FakeElementNode[] {
  return descendants(root).filter((node) => node.className.split(/\s+/).includes(name));
}

function byTag(root: FakeElementNode, tagName: string): FakeElementNode[] {
  return descendants(root).filter((node) => node.tagName === tagName);
}

function inputNamed(root: FakeElementNode, name: string): FakeElementNode {
  const input = descendants(root).find(
    (node) =>
      (node.tagName === 'input' || node.tagName === 'textarea') &&
      node.getAttribute('name') === name,
  );
  assert.ok(input !== undefined, `an input named ${name} is rendered`);
  return input;
}

function noticeText(container: FakeElementNode): string {
  const notice = descendants(container).find((node) => node.getAttribute('role') === 'status');
  return notice?.textContent ?? '';
}

function alertText(container: FakeElementNode): string {
  const alert = descendants(container).find((node) => node.getAttribute('role') === 'alert');
  return alert?.textContent ?? '';
}

const EXAMPLES = {
  scope: 'chat:channel:-1001111',
  author: 'chat:520334623',
  extensionWide: 'chat:*',
};

function page(fetchImpl: typeof globalThis.fetch, search = '') {
  const f = fixture();
  const controller = createBlocklistPage({
    document: f.domDocument,
    container: f.domContainer,
    fetch: fetchImpl,
    adminRoot: '/luigi/admin',
    examples: EXAMPLES,
    search,
  });
  return { ...f, controller };
}

test('blocklist entry URLs encode every composite-key path segment', () => {
  assert.equal(
    blocklistEntryUrl('/luigi/admin', entry('chat', 'channel/a b', 'author/x?y#z%')),
    '/luigi/admin/api/blocklist-entries/chat/channel%2Fa%20b/author%2Fx%3Fy%23z%25',
  );
  assert.equal(blocklistEntryScope(entry('chat', '*', 'chat:501')), 'chat:*');
  assert.equal(JSON.stringify(BLOCKLIST_NOTICE_TEXT).includes('blocklist entry'), true);
});

test('the Blocklist module shows loading, lists entries with creation times, filters and datalist suggestions', async () => {
  const api = fakeApi([
    entry('chat', 'channel:-1001111', 'chat:520334623', '2026-01-01T00:00:00.000Z'),
    entry('chat', '*', 'chat:501', '2026-01-01T00:01:00.000Z'),
    entry('social', '@alice@instance', '@bob@example.social', '2026-01-01T00:02:00.000Z'),
  ]);
  const { document, container, controller } = page(api.fetchImpl);

  const pending = controller.load();
  assert.match(container.textContent, /Loading blocklist/);
  assert.equal(container.children[0]?.getAttribute('role'), 'status');

  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(api.requests.length, 1);
  const request = api.requests[0];
  assert.ok(request !== undefined);
  assert.equal(request.method, 'GET');
  assert.equal(request.url, '/luigi/admin/api/blocklist-entries');
  assert.equal(request.init?.credentials, 'same-origin');
  const headers = new Headers(request.init?.headers);
  assert.equal(headers.get('accept'), 'application/json');
  assert.equal(headers.get('authorization'), null);
  assert.equal(headers.get('cookie'), null);

  const rows = byClass(container, 'blocklist-entry');
  assert.equal(rows.length, 3);
  const removeButtons = rows
    .flatMap((row) => byClass(row, 'remove-entry'))
    .flatMap((form) => byTag(form, 'button'));
  assert.equal(removeButtons.length, 3);
  assert.ok(
    removeButtons.every((button) => button.className.split(/\s+/).includes('button-danger')),
    'removing blocklist entries uses the destructive button style',
  );
  assert.deepEqual(
    rows.map((row) => {
      const scope = descendants(row).find((node) => node.className === 'blocklist-scope');
      const author = descendants(row).find((node) => node.className === 'blocklist-author');
      return `${scope?.textContent} ${author?.textContent}`;
    }),
    [
      'chat:channel:-1001111 chat:520334623',
      'chat:* chat:501',
      'social:@alice@instance @bob@example.social',
    ],
  );
  assert.deepEqual(
    rows.map((row) => {
      const time = byTag(row, 'time')[0];
      return {
        datetime: time?.getAttribute('datetime'),
        title: time?.getAttribute('title'),
        text: time?.textContent,
      };
    }),
    [
      {
        datetime: '2026-01-01T00:00:00.000Z',
        title: '2026-01-01T00:00:00.000Z',
        text: localTime('2026-01-01T00:00:00.000Z'),
      },
      {
        datetime: '2026-01-01T00:01:00.000Z',
        title: '2026-01-01T00:01:00.000Z',
        text: localTime('2026-01-01T00:01:00.000Z'),
      },
      {
        datetime: '2026-01-01T00:02:00.000Z',
        title: '2026-01-01T00:02:00.000Z',
        text: localTime('2026-01-01T00:02:00.000Z'),
      },
    ],
  );
  assert.equal(byClass(container, 'blocklist-empty').length, 0);

  const nav = descendants(container).find(
    (node) => node.tagName === 'nav' && node.getAttribute('aria-label') === 'Blocklist scope filters',
  );
  assert.ok(nav !== undefined, 'the scope filter navigation is rendered');
  const links = byTag(nav, 'a');
  assert.deepEqual(
    links.map((link) => ({
      label: link.textContent,
      href: link.getAttribute('href'),
      active: link.className.split(/\s+/).includes('active'),
      current: link.getAttribute('aria-current'),
    })),
    [
      { label: 'All', href: '/luigi/admin/blocklist', active: true, current: 'page' },
      {
        label: 'chat:channel:-1001111',
        href: `/luigi/admin/blocklist?scope=${encodeURIComponent('chat:channel:-1001111')}`,
        active: false,
        current: null,
      },
      {
        label: 'chat:*',
        href: `/luigi/admin/blocklist?scope=${encodeURIComponent('chat:*')}`,
        active: false,
        current: null,
      },
      {
        label: 'social:@alice@instance',
        href: `/luigi/admin/blocklist?scope=${encodeURIComponent('social:@alice@instance')}`,
        active: false,
        current: null,
      },
    ],
  );
  assert.equal(
    byClass(container, 'active-filter')[0]?.textContent,
    'Showing all blocklist entries.',
  );

  const form = byClass(container, 'add-entry')[0];
  assert.ok(form !== undefined);
  assert.equal(form.getAttribute('action'), null, 'the client form has no server action');
  assert.equal(form.getAttribute('method'), null);
  const scopeLabel = byTag(form, 'label').find((label) => label.getAttribute('for') === 'blocklist-scope');
  assert.equal(scopeLabel?.textContent, 'Channel scope');
  const authorLabel = byTag(form, 'label').find((label) => label.getAttribute('for') === 'blocklist-author');
  assert.equal(authorLabel?.textContent, 'Author identity');
  assert.equal(byTag(form, 'br').length, 0, 'labels sit above their controls without extra line breaks');
  const scopeInput = inputNamed(form, 'scope');
  assert.equal(scopeInput.getAttribute('type'), 'text');
  assert.equal(scopeInput.getAttribute('list'), 'blocklist-scopes');
  assert.equal(scopeInput.getAttribute('placeholder'), EXAMPLES.scope);
  assert.equal(scopeInput.value, '');
  const authorInput = inputNamed(form, 'authorIdentity');
  assert.equal(authorInput.getAttribute('placeholder'), EXAMPLES.author);
  assert.equal(authorInput.value, '');
  const datalist = byTag(form, 'datalist')[0];
  assert.equal(datalist?.getAttribute('id'), 'blocklist-scopes');
  assert.deepEqual(
    byTag(datalist as FakeElementNode, 'option').map((option) => option.getAttribute('value')),
    ['chat:channel:-1001111', 'chat:*', 'social:@alice@instance'],
    'datalist suggestions are the distinct stored scopes in repository order',
  );
  const addButton = byTag(form, 'button')[0];
  assert.equal(addButton?.textContent, 'Add entry');
  assert.equal(addButton?.getAttribute('type'), 'submit');
  assert.equal(addButton?.disabled, false);
  assert.equal(document.createdTags.includes('img'), false);
  assert.equal(document.createdTags.includes('script'), false);
});

test('the module filters by the URL scope, handles an empty filtered list and falls back on an invalid filter', async () => {
  const scope = 'chat:channel:-1001111';
  const api = fakeApi([
    entry('chat', 'channel:-1001111', 'chat:520334623'),
    entry('chat', 'channel:-1002222', 'chat:520334623'),
  ]);
  const filtered = page(api.fetchImpl, `?scope=${encodeURIComponent(scope)}`);
  const result = await filtered.controller.load();
  assert.equal(result.ok, true);
  assert.deepEqual(
    api.requests.map((request) => request.url),
    [
      '/luigi/admin/api/blocklist-entries',
      `/luigi/admin/api/blocklist-entries?${new URLSearchParams({ scope }).toString()}`,
    ],
    'the full list supplies suggestions and the filtered resource supplies the rows',
  );
  assert.deepEqual(
    byClass(filtered.container, 'blocklist-entry').map((row) => row.textContent.includes(scope)),
    [true],
  );
  assert.equal(
    byClass(filtered.container, 'active-filter')[0]?.textContent,
    `Showing entries for channel scope ${scope}.`,
  );
  const activeLink = byTag(filtered.container, 'a').filter(
    (link) => link.getAttribute('aria-current') === 'page',
  );
  assert.equal(activeLink[0]?.textContent, scope);
  assert.equal(activeLink[0]?.className.includes('active'), true);

  const emptyScope = 'chat:channel:-9999999';
  const empty = page(fakeApi([entry('chat', 'channel:-1001111', 'chat:520334623')]).fetchImpl, `?scope=${encodeURIComponent(emptyScope)}`);
  const emptyResult = await empty.controller.load();
  assert.equal(emptyResult.ok, true);
  const emptyRow = byClass(empty.container, 'blocklist-filtered-empty')[0];
  assert.ok(emptyRow !== undefined);
  assert.match(emptyRow.textContent, /No blocklist entries match channel scope/);
  assert.ok(emptyRow.textContent.includes(emptyScope));
  assert.equal(byClass(empty.container, 'blocklist-empty').length, 0);

  const invalidApi = fakeApi([entry('chat', 'channel:-1001111', 'chat:520334623')]);
  const invalid = page(invalidApi.fetchImpl, '?scope=chat');
  const invalidResult = await invalid.controller.load();
  assert.equal(invalidResult.ok, true, 'the all-entry list still loads');
  assert.match(alertText(invalid.container), /scope must be/);
  assert.equal(byClass(invalid.container, 'blocklist-entry').length, 1);
  assert.equal(byClass(invalid.container, 'blocklist-filters')[0]?.querySelectorAll('a')[0]?.getAttribute('aria-current'), 'page');
});

test('adding creates 201 with a notice, clears the form, re-fetches and supports extension-wide entries and duplicates', async () => {
  const api = fakeApi([entry('social', '@alice@instance', '@bob@example.social')]);
  const { container, controller } = page(api.fetchImpl);
  await controller.load();

  const pending = controller.addEntry('chat:channel:-1002222', '  chat:520334624  ');
  // The busy render disables both submit controls while keeping the submitted values.
  assert.equal(byTag(byClass(container, 'add-entry')[0] as FakeElementNode, 'button')[0]?.disabled, true);
  assert.equal(inputNamed(byClass(container, 'add-entry')[0] as FakeElementNode, 'scope').value, 'chat:channel:-1002222');
  assert.equal(inputNamed(byClass(container, 'add-entry')[0] as FakeElementNode, 'authorIdentity').value, '  chat:520334624  ');
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.created, true, 'the trimmed service value is inserted');
  const post = api.requests.find((request) => request.method === 'POST');
  assert.ok(post !== undefined);
  assert.equal(post.url, '/luigi/admin/api/blocklist-entries');
  assert.deepEqual(post.body, {
    scope: 'chat:channel:-1002222',
    authorIdentity: '  chat:520334624  ',
  });
  assert.equal(post.init?.credentials, 'same-origin');
  assert.equal(new Headers(post.init?.headers).get('content-type'), 'application/json');
  assert.equal(new Headers(post.init?.headers).get('authorization'), null);
  assert.equal(noticeText(container), BLOCKLIST_NOTICE_TEXT.added);
  assert.equal(byClass(container, 'notice-added').length, 1);
  assert.equal(byClass(container, 'blocklist-entry').length, 2);
  const form = byClass(container, 'add-entry')[0] as FakeElementNode;
  assert.equal(inputNamed(form, 'scope').value, '');
  assert.equal(inputNamed(form, 'authorIdentity').value, '');
  assert.equal(byTag(form, 'button')[0]?.disabled, false);
  assert.ok(
    byTag(form, 'datalist')[0] !== undefined &&
      byTag(byTag(form, 'datalist')[0] as FakeElementNode, 'option').some((option) => option.getAttribute('value') === 'chat:channel:-1002222'),
    'the new scope joins the datalist suggestions',
  );
  assert.ok(
    api.requests.filter((request) => request.method === 'GET').length >= 2,
    'a successful add re-fetches the affected resource',
  );

  const duplicate = await controller.addEntry('chat:channel:-1002222', 'chat:520334624');
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.created, false);
  assert.equal(noticeText(container), BLOCKLIST_NOTICE_TEXT.exists);
  assert.equal(byClass(container, 'blocklist-entry').length, 2);
  assert.equal(
    byClass(container, 'blocklist-entry').some((row) =>
      row.textContent.includes(localTime('2026-01-02T00:00:01.000Z')),
    ),
    true,
    'the original creation time is preserved',
  );

  const wildcard = await controller.addEntry('chat:*', 'chat:501');
  assert.equal(wildcard.ok, true);
  assert.equal(noticeText(container), BLOCKLIST_NOTICE_TEXT.added);
  assert.equal(
    byClass(container, 'blocklist-entry').some(
      (row) => byClass(row, 'blocklist-scope')[0]?.textContent === 'chat:*',
    ),
    true,
    'an extension-wide entry is listed and managed like any other entry',
  );
});

test('a 400 validation error preserves the submitted values and shows the API message safely', async () => {
  const api = fakeApi([entry('chat', 'channel:-1001111', 'chat:520334623')]);
  const { document, controller } = page(api.fetchImpl);
  await controller.load();

  const hostile = '<img src=x onerror=alert(1)>';
  const customFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if ((init?.method ?? 'GET') === 'POST' && url === '/luigi/admin/api/blocklist-entries') {
      return errorResponse(400, hostile);
    }
    return api.fetchImpl(input, init);
  }) as typeof globalThis.fetch;
  const second = page(customFetch);
  await second.controller.load();
  const result = await second.controller.addEntry('social:*', '  @bob@example.social  ');
  assert.equal(result.ok, false);
  const alert = descendants(second.container).find((node) => node.getAttribute('role') === 'alert');
  assert.ok(alert !== undefined);
  assert.equal(alert.textContent.includes(hostile), true, 'the API message is rendered as text');
  assert.equal(alert.className, 'notice notice-error');
  assert.equal(second.document.createdTags.includes('img'), false, 'hostile message creates no markup');
  const form = byClass(second.container, 'add-entry')[0] as FakeElementNode;
  assert.equal(inputNamed(form, 'scope').value, 'social:*');
  assert.equal(inputNamed(form, 'authorIdentity').value, '  @bob@example.social  ');
  assert.equal(byTag(form, 'button')[0]?.disabled, false);
  assert.equal(byClass(second.container, 'notice-added').length, 0);
  assert.equal(byClass(second.container, 'blocklist-entry').length, 1);
  assert.equal(document.createdTags.includes('script'), false);
});

test('removing deletes the encoded composite-key URL, reports removed and absent notices and keeps errors visible', async () => {
  const special = entry('chat', 'channel/a b', 'author/x?y#z%');
  const wildcard = entry('chat', '*', 'chat:501');
  const api = fakeApi([special, wildcard]);
  const { container, controller } = page(api.fetchImpl);
  await controller.load();

  const pending = controller.removeEntry(special);
  const removeButtons = byClass(container, 'remove-entry').flatMap((form) => byTag(form, 'button'));
  assert.equal(removeButtons.every((button) => button.disabled), true, 'all action buttons are disabled while busy');
  const removed = await pending;
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, true);
  const deleteRequest = api.requests.find((request) => request.method === 'DELETE');
  assert.ok(deleteRequest !== undefined);
  assert.equal(
    deleteRequest.url,
    '/luigi/admin/api/blocklist-entries/chat/channel%2Fa%20b/author%2Fx%3Fy%23z%25',
  );
  assert.equal(deleteRequest.init?.credentials, 'same-origin');
  assert.equal(deleteRequest.body, undefined);
  assert.equal(noticeText(container), BLOCKLIST_NOTICE_TEXT.removed);
  assert.equal(byClass(container, 'blocklist-entry').length, 1);
  assert.equal(byClass(container, 'remove-entry').every((form) => byTag(form, 'button')[0]?.disabled === false), true);

  const absent = await controller.removeEntry(special);
  assert.equal(absent.ok, true);
  assert.equal(absent.removed, false);
  assert.equal(noticeText(container), BLOCKLIST_NOTICE_TEXT.absent);
  assert.equal(byClass(container, 'blocklist-entry').length, 1);

  const wildcardRemoved = await controller.removeEntry(wildcard);
  assert.equal(wildcardRemoved.ok, true);
  assert.equal(wildcardRemoved.removed, true);
  assert.equal(
    api.requests.filter((request) => request.method === 'DELETE').at(-1)?.url,
    '/luigi/admin/api/blocklist-entries/chat/*/chat%3A501',
  );
  assert.equal(byClass(container, 'blocklist-empty').length, 1);

  const failing = page(async (_input, init) => {
    if ((init?.method ?? 'GET') === 'DELETE') return errorResponse(500, 'repository is unavailable');
    return jsonResponse(200, { items: [entry('chat', 'one', 'anchor')] });
  });
  await failing.controller.load();
  const failed = await failing.controller.removeEntry(entry('chat', 'one', 'anchor'));
  assert.equal(failed.ok, false);
  assert.match(alertText(failing.container), /repository is unavailable/);
  assert.equal(byClass(failing.container, 'blocklist-entry').length, 1, 'the list is not optimistically changed');
});

test('a 401 on load or on an action shows the session-expired notice pointing to luigi link', async () => {
  const expired = (async () =>
    errorResponse(401, 'unauthorized')) as typeof globalThis.fetch;
  const loadPage = page(expired);
  const result = await loadPage.controller.load();
  assert.equal(result.ok, false);
  const notice = loadPage.container.children[0];
  assert.ok(notice !== undefined);
  assert.equal(notice.className, 'notice notice-session-expired');
  assert.equal(notice.getAttribute('role'), 'alert');
  assert.match(loadPage.container.textContent, /Session expired/i);
  assert.match(loadPage.container.textContent, /luigi link/);
  assert.equal(byClass(loadPage.container, 'blocklist-entry').length, 0);

  const api = fakeApi([entry('chat', 'one', 'anchor')]);
  const actionFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if ((init?.method ?? 'GET') === 'POST') return errorResponse(401, 'unauthorized');
    return api.fetchImpl(input, init);
  }) as typeof globalThis.fetch;
  const action = page(actionFetch);
  await action.controller.load();
  const added = await action.controller.addEntry('chat:two', 'author');
  assert.equal(added.ok, false);
  assert.match(action.container.textContent, /Session expired/i);
  assert.match(action.container.textContent, /luigi link/);
  assert.equal(byClass(action.container, 'notice-session-expired').length, 1);
  assert.equal(inputNamed(byClass(action.container, 'add-entry')[0] as FakeElementNode, 'scope').value, 'chat:two');
});

test('a malformed list or entry response is reported as an error notice without rendering data', async () => {
  for (const payload of [
    { wrong: [] },
    { items: [{ domain: 42 }] },
    { items: 'not-an-array' },
  ]) {
    const fetchImpl = (async () => jsonResponse(200, payload)) as typeof globalThis.fetch;
    const { document, container, controller } = page(fetchImpl);
    const result = await controller.load();
    assert.equal(result.ok, false, JSON.stringify(payload));
    const notice = container.children[0];
    assert.ok(notice !== undefined);
    assert.equal(notice.className, 'notice notice-error');
    assert.match(container.textContent, /invalid blocklist/i);
    assert.equal(byClass(container, 'blocklist-entry').length, 0);
    assert.equal(document.createdTags.includes('table'), false);
  }
});

test('the client renders hostile entry values as literal text and creates no markup', async () => {
  const attack = `"><img src=x onerror=alert(1)><script>alert(1)</script>`;
  const api = fakeApi([entry(`ext-${attack}`, `channel-${attack}`, `author-${attack}`)]);
  const { document, container, controller } = page(api.fetchImpl);
  await controller.load();
  assert.equal(document.createdTags.includes('img'), false);
  assert.equal(document.createdTags.includes('script'), false);
  const row = byClass(container, 'blocklist-entry')[0];
  assert.ok(row !== undefined);
  assert.equal(
    byClass(row, 'blocklist-scope')[0]?.textContent,
    `ext-${attack}:channel-${attack}`,
  );
  assert.equal(byClass(row, 'blocklist-author')[0]?.textContent, `author-${attack}`);
  for (const node of descendants(container)) {
    for (const name of node.attributes.keys()) {
      assert.equal(name.startsWith('on'), false, `no event-handler attribute ${name}`);
    }
  }
});

test('mountBlocklistPage reads the admin root and examples from the shell mount and wires the forms', async () => {
  const api = fakeApi([entry('chat', 'one', 'anchor')], '/prefixed/admin');
  const document = new FakeDocument();
  const container = document.createElement('div');
  container.setAttribute('data-blocklist-root', '');
  container.setAttribute('data-admin-root', '/prefixed/admin');
  container.setAttribute('data-scope-example', 'example:channel:1');
  container.setAttribute('data-author-example', 'example:42');
  container.setAttribute('data-extension-wide-example', 'example:*');
  document.body.appendChild(container);

  const pending = mountBlocklistPage({
    document: document as unknown as AdminDomDocument,
    container: container as unknown as AdminDomElement,
    fetch: api.fetchImpl,
    search: '?scope=chat%3Aone',
  });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.deepEqual(
    api.requests.slice(0, 2).map((request) => request.url),
    [
      '/prefixed/admin/api/blocklist-entries',
      '/prefixed/admin/api/blocklist-entries?scope=chat%3Aone',
    ],
  );
  const form = byClass(container, 'add-entry')[0];
  assert.ok(form !== undefined);
  assert.equal(inputNamed(form, 'scope').getAttribute('placeholder'), 'example:channel:1');
  assert.equal(inputNamed(form, 'authorIdentity').getAttribute('placeholder'), 'example:42');

  inputNamed(form, 'scope').value = 'chat:two';
  inputNamed(form, 'authorIdentity').value = 'new-author';
  form.dispatchEvent({ type: 'submit' });
  const deadline = Date.now() + 1_000;
  while (!api.requests.some((request) => request.method === 'POST') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  while (
    !descendants(container).some((node) => node.getAttribute('role') === 'status') &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.deepEqual(
    api.requests.find((request) => request.method === 'POST')?.body,
    { scope: 'chat:two', authorIdentity: 'new-author' },
  );
  assert.equal(noticeText(container), BLOCKLIST_NOTICE_TEXT.added);
  assert.equal(api.entries.length, 2);
  assert.equal(byClass(container, 'blocklist-entry').length, 1, 'the active chat:one filter still narrows the rows');
});
