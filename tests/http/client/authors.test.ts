import { test } from 'node:test';
import assert from 'node:assert/strict';

import { FakeDocument } from '../../support/doubles/fake-dom.ts';
import type { FakeElementNode } from '../../support/doubles/fake-dom.ts';
import { mountAuthorsPage } from '../../../src/http/client/authors.js';

/**
 * Ticket 45: the Authors native ES module. It loads the admin JSON collection
 * through the cookie, sorts deterministically, derives an extension filter from
 * the recorded authors plus All, renders all profile/refresh fields with
 * localized times, refreshes every row by resource id and renders the full
 * result notice (including ok:false reasons) with the shared loading, error and
 * 401 behavior.
 */

const HOSTILE = '<img src=x onerror=alert(1)>';
const LOCALE = 'en-US';
const TIME_FORMAT = new Intl.DateTimeFormat(LOCALE, { dateStyle: 'medium', timeStyle: 'medium' });
const localTime = (iso: string): string => TIME_FORMAT.format(new Date(iso));

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function pageFixture(): {
  readonly document: FakeDocument;
  readonly container: FakeElementNode;
} {
  const document = new FakeDocument();
  return { document, container: document.createElement('div') };
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface AuthorFixture {
  id: string;
  extensionId: string;
  authorNativeId: string;
  authorIdentity: string;
  displayName: string | null;
  handle: string | null;
  profileUrl: string | null;
  avatarUrl: string | null;
  avatarVersion: number;
  refresh: {
    state: string;
    lastAttemptAt: string | null;
    lastSuccessAt: string | null;
    nextDueAt: string | null;
    consecutiveFailures: number;
    lastError: string | null;
    unavailableAt: string | null;
  };
  createdAt: string;
  updatedAt: string;
}

const BOB_LAST_SUCCESS = '2026-01-01T00:30:00.000Z';
const BOB_NEXT_DUE = '2026-01-02T00:30:00.000Z';
const CAROL_LAST_ATTEMPT = '2026-01-01T03:00:00.000Z';
const CAROL_NEXT_DUE = '2026-01-01T03:01:00.000Z';
const DANA_UNAVAILABLE_AT = '2026-01-01T04:00:00.000Z';

function bob(overrides: Partial<AuthorFixture> = {}): AuthorFixture {
  return {
    id: 'author-bob',
    extensionId: 'fake',
    authorNativeId: 'bob-native',
    authorIdentity: 'fake:bob',
    displayName: 'Bob B.',
    handle: '@bob@fake.example',
    profileUrl: 'https://fake.example/@bob',
    avatarUrl: 'https://avatars.example/bob.png',
    avatarVersion: 2,
    refresh: {
      state: 'scheduled',
      lastAttemptAt: '2026-01-01T00:29:00.000Z',
      lastSuccessAt: BOB_LAST_SUCCESS,
      nextDueAt: BOB_NEXT_DUE,
      consecutiveFailures: 0,
      lastError: null,
      unavailableAt: null,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:30:00.000Z',
    ...overrides,
  };
}

function carol(overrides: Partial<AuthorFixture> = {}): AuthorFixture {
  return {
    id: 'author-carol',
    extensionId: 'fake',
    authorNativeId: 'carol-native',
    authorIdentity: 'fake:carol',
    displayName: 'Carol C.',
    handle: '@carol@fake.example',
    profileUrl: 'https://fake.example/@carol',
    avatarUrl: null,
    avatarVersion: 0,
    refresh: {
      state: 'retrying',
      lastAttemptAt: CAROL_LAST_ATTEMPT,
      lastSuccessAt: null,
      nextDueAt: CAROL_NEXT_DUE,
      consecutiveFailures: 1,
      lastError: 'silo answered 503',
      unavailableAt: null,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function dana(overrides: Partial<AuthorFixture> = {}): AuthorFixture {
  return {
    id: 'author-dana',
    extensionId: 'chat',
    authorNativeId: '501',
    authorIdentity: 'chat:501',
    displayName: 'Dana',
    handle: '@dana',
    profileUrl: 'https://t.me/dana',
    avatarUrl: 'https://avatars.example/dana.png',
    avatarVersion: 1,
    refresh: {
      state: 'unavailable',
      lastAttemptAt: DANA_UNAVAILABLE_AT,
      lastSuccessAt: null,
      nextDueAt: null,
      consecutiveFailures: 0,
      lastError: null,
      unavailableAt: DANA_UNAVAILABLE_AT,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function rows(container: FakeElementNode): FakeElementNode[] {
  return container.querySelectorAll('tr').filter((row) => row.getAttribute('data-author-id') !== null);
}

function column(row: FakeElementNode, name: string): FakeElementNode {
  const cell = row.querySelector(`td[data-column="${name}"]`);
  assert.ok(cell !== null, `row has a ${name} column`);
  return cell;
}

function notice(container: FakeElementNode): FakeElementNode {
  const region = container.querySelector('[data-authors-notice]');
  assert.ok(region !== null, 'the notice region exists');
  const child = region.children[0];
  assert.ok(child !== undefined, 'the notice region shows one notice');
  return child;
}

function refreshButton(container: FakeElementNode, authorId: string): FakeElementNode {
  const button = container
    .querySelectorAll('button')
    .find(
      (candidate) =>
        candidate.getAttribute('data-refresh-author') !== null &&
        candidate.getAttribute('data-author-id') === authorId,
    );
  assert.ok(button !== undefined, `a refresh button exists for ${authorId}`);
  return button;
}

function refreshResult(author: AuthorFixture, overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    outcome: 'updated',
    trigger: 'manual',
    extensionId: author.extensionId,
    authorId: author.id,
    authorNativeId: author.authorNativeId,
    authorIdentity: author.authorIdentity,
    updatedPages: 2,
    profileChanged: true,
    avatar: { outcome: 'enqueued', mode: 'upload', version: 3 },
    reason: null,
    author,
    ...overrides,
  };
}

test('the authors module shows loading, fetches the collection once and renders sorted rows with localized times and the derived filter', async () => {
  const { document, container } = pageFixture();
  const pending = deferred<Response>();
  const requests: { readonly url: string; readonly init: RequestInit | undefined }[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    requests.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      init,
    });
    return pending.promise;
  }) as typeof globalThis.fetch;

  const mounted = mountAuthorsPage({
    document: document as unknown as AdminDomDocument,
    container: container as unknown as AdminDomElement,
    adminRoot: '/luigi/admin',
    fetch: fetchImpl,
    location: { pathname: '/luigi/admin/authors', search: '', hash: '' },
    locale: LOCALE,
  });

  assert.match(container.textContent, /Loading authors/);
  assert.equal(container.children[0]?.getAttribute('role'), 'status');
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, '/luigi/admin/api/authors');
  assert.equal(requests[0]?.init?.method, 'GET');
  assert.equal(requests[0]?.init?.credentials, 'same-origin');
  assert.equal(requests[0]?.init?.body, undefined);
  const headers = new Headers(requests[0]?.init?.headers);
  assert.equal(headers.get('accept'), 'application/json');
  assert.equal(headers.get('authorization'), null);
  assert.equal(headers.get('cookie'), null);

  // Deliberately unsorted input: the client renders (extensionId, nativeId) order.
  pending.resolve(jsonResponse(200, { items: [carol(), dana(), bob()] }));
  const result = await mounted;
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(
    result.authors.map((author) => author.id),
    ['author-dana', 'author-bob', 'author-carol'],
  );
  assert.equal(result.filter, '');
  assert.equal(requests.length, 1, 'one unfiltered request feeds both options and rows');

  const table = container.querySelector('table[data-authors-table]');
  assert.ok(table !== null);
  assert.deepEqual(
    table.querySelectorAll('th').map((cell) => cell.textContent),
    [
      'Extension',
      'Native id',
      'Identity',
      'Display name',
      'Handle',
      'Profile URL',
      'Avatar',
      'Refresh state',
      'Last success',
      'Next due',
      'Last error',
      'Actions',
    ],
  );

  const rendered = rows(container);
  assert.deepEqual(
    rendered.map((row) => row.getAttribute('data-author-id')),
    ['author-dana', 'author-bob', 'author-carol'],
  );

  const bobRow = rendered[1]!;
  assert.equal(column(bobRow, 'extension').textContent, 'fake');
  assert.equal(column(bobRow, 'nativeId').textContent, 'bob-native');
  assert.equal(column(bobRow, 'identity').textContent, 'fake:bob');
  assert.equal(column(bobRow, 'displayName').textContent, 'Bob B.');
  assert.equal(column(bobRow, 'handle').textContent, '@bob@fake.example');
  assert.equal(column(bobRow, 'profileUrl').textContent, 'https://fake.example/@bob');
  assert.match(column(bobRow, 'avatar').textContent, /https:\/\/avatars\.example\/bob\.png/);
  assert.match(column(bobRow, 'avatar').textContent, /2/);
  assert.equal(column(bobRow, 'refreshState').textContent, 'scheduled');
  assert.equal(column(bobRow, 'lastError').textContent, '—');

  const successTime = column(bobRow, 'lastSuccess').querySelector('time');
  assert.ok(successTime !== null);
  assert.equal(successTime.tagName, 'time');
  assert.equal(successTime.getAttribute('datetime'), BOB_LAST_SUCCESS);
  assert.equal(successTime.textContent, localTime(BOB_LAST_SUCCESS));
  const dueTime = column(bobRow, 'nextDue').querySelector('time');
  assert.ok(dueTime !== null);
  assert.equal(dueTime.getAttribute('datetime'), BOB_NEXT_DUE);
  assert.equal(dueTime.textContent, localTime(BOB_NEXT_DUE));

  const carolRow = rendered[2]!;
  assert.equal(column(carolRow, 'refreshState').textContent, 'retrying');
  assert.equal(column(carolRow, 'lastError').textContent, 'silo answered 503');
  assert.equal(column(carolRow, 'lastSuccess').textContent, 'never');
  const carolDue = column(carolRow, 'nextDue').querySelector('time');
  assert.ok(carolDue !== null);
  assert.equal(carolDue.getAttribute('datetime'), CAROL_NEXT_DUE);
  assert.equal(carolDue.textContent, localTime(CAROL_NEXT_DUE));

  const danaRow = rendered[0]!;
  assert.equal(column(danaRow, 'refreshState').textContent, 'unavailable');
  assert.equal(column(danaRow, 'lastSuccess').textContent, 'never');
  assert.equal(column(danaRow, 'nextDue').textContent, 'never');

  const select = container.querySelector('select');
  assert.ok(select !== null);
  assert.deepEqual(
    select.children.map((option) => option.textContent),
    ['All', 'chat', 'fake'],
  );
  assert.deepEqual(
    select.children.map((option) => option.value),
    ['', 'chat', 'fake'],
  );
  assert.equal(select.value, '');

  // No pagination and no search input; every row has a Refresh button.
  assert.equal(container.querySelector('input[type="search"]'), null);
  assert.equal(container.querySelectorAll('input').length, 0);
  assert.equal(container.querySelectorAll('button').length, 3);
  assert.deepEqual(
    rendered.map((row) => row.querySelector('button')?.textContent),
    ['Refresh', 'Refresh', 'Refresh'],
  );
  assert.equal(refreshButton(container, 'author-dana').getAttribute('data-author-id'), 'author-dana');
  assert.equal(container.querySelectorAll('a').length, 0);

  for (const tag of ['img', 'script', 'form']) {
    assert.equal(document.createdTags.includes(tag), false, `no ${tag} element is created`);
  }
});

test('the authors module filters by the recorded extensions, reads and preserves the extensionId query parameter and safely renders hostile text', async () => {
  const { document, container } = pageFixture();
  const hostile = bob({
    displayName: HOSTILE,
    handle: HOSTILE,
    profileUrl: HOSTILE,
    avatarUrl: HOSTILE,
    refresh: { ...bob().refresh, lastError: HOSTILE },
  });
  const fetchImpl = (async () =>
    jsonResponse(200, { items: [carol(), hostile, dana()] })) as typeof globalThis.fetch;
  const replaced: string[] = [];
  const history = {
    replaceState(_state: unknown, _title: string, url?: string | URL | null) {
      replaced.push(typeof url === 'string' ? url : url instanceof URL ? url.href : '');
    },
  };

  const result = await mountAuthorsPage({
    document: document as unknown as AdminDomDocument,
    container: container as unknown as AdminDomElement,
    adminRoot: '/admin',
    fetch: fetchImpl,
    location: { pathname: '/admin/authors', search: '?extensionId=fake&keep=1', hash: '#rows' },
    history,
    locale: LOCALE,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.filter, 'fake');
  assert.deepEqual(
    rows(container).map((row) => row.getAttribute('data-author-id')),
    ['author-bob', 'author-carol'],
  );
  let select = container.querySelector('select');
  assert.ok(select !== null);
  assert.equal(select.value, 'fake');

  // Hostile text stays literal DOM text; no markup element is created.
  assert.ok(container.textContent.includes(HOSTILE));
  assert.equal(document.createdTags.includes('img'), false);
  assert.equal(document.createdTags.includes('script'), false);

  // The filter choices still come from every recorded author, not just the
  // visible filtered subset.
  assert.deepEqual(
    select.children.map((option) => option.value),
    ['', 'chat', 'fake'],
  );

  // Changing the filter filters rows, keeps All options and updates the URL
  // query parameter while preserving unrelated parameters.
  const fakeSelect = select;
  fakeSelect.value = 'chat';
  fakeSelect.dispatchEvent('change');
  assert.deepEqual(
    rows(container).map((row) => row.getAttribute('data-author-id')),
    ['author-dana'],
  );
  select = container.querySelector('select');
  assert.ok(select !== null);
  assert.equal(select.value, 'chat');
  assert.equal(replaced.length, 1);
  const changedUrl = new URL(replaced[0]!, 'https://public.example');
  assert.equal(changedUrl.pathname, '/admin/authors');
  assert.equal(changedUrl.searchParams.get('extensionId'), 'chat');
  assert.equal(changedUrl.searchParams.get('keep'), '1');
  assert.equal(changedUrl.hash, '#rows');

  const selected = select.children.find((option) => option.value === 'chat');
  assert.ok(selected !== undefined);
  assert.notEqual(selected.getAttribute('selected'), null);
  const all = select.children.find((option) => option.value === '');
  assert.ok(all !== undefined);
  assert.equal(all.getAttribute('selected'), null);

  select.value = '';
  select.dispatchEvent('change');
  assert.equal(rows(container).length, 3);
  const allUrl = new URL(replaced[1]!, 'https://public.example');
  assert.equal(allUrl.searchParams.get('extensionId'), null);
  assert.equal(allUrl.searchParams.get('keep'), '1');
  assert.equal(allUrl.hash, '#rows');
});

test('a stale extension filter keeps its query selection, shows no rows and still offers the recorded extensions', async () => {
  const { document, container } = pageFixture();
  const fetchImpl = (async () =>
    jsonResponse(200, { items: [bob(), dana()] })) as typeof globalThis.fetch;
  const result = await mountAuthorsPage({
    document: document as unknown as AdminDomDocument,
    container: container as unknown as AdminDomElement,
    adminRoot: '/admin',
    fetch: fetchImpl,
    location: { pathname: '/admin/authors', search: '?extensionId=missing', hash: '' },
    locale: LOCALE,
  });
  assert.equal(result.ok, true);
  assert.equal(rows(container).length, 0);
  const list = container.querySelector('[data-authors-list]');
  assert.ok(list !== null);
  assert.match(list.textContent, /No authors match this extension filter/);
  const select = container.querySelector('select');
  assert.ok(select !== null);
  assert.equal(select.value, 'missing');
  assert.deepEqual(
    select.children.map((option) => option.value),
    ['', 'chat', 'fake', 'missing'],
  );
});

test('refreshing a row disables its button, POSTs the empty-body refreshes subresource, re-fetches the list, keeps the filter and renders the full success summary', async () => {
  const { document, container } = pageFixture();
  const updatedBob = bob({
    displayName: 'Bobby',
    handle: '@bobby@fake.example',
    profileUrl: 'https://fake.example/@bobby',
    avatarUrl: 'https://avatars.example/bob-v3.png',
    avatarVersion: 3,
    refresh: {
      state: 'scheduled',
      lastAttemptAt: BOB_LAST_SUCCESS,
      lastSuccessAt: BOB_LAST_SUCCESS,
      nextDueAt: BOB_NEXT_DUE,
      consecutiveFailures: 0,
      lastError: null,
      unavailableAt: null,
    },
  });
  const requests: { readonly url: string; readonly init: RequestInit | undefined }[] = [];
  const refreshResponse = deferred<Response>();
  let listCalls = 0;
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    if (init?.method === 'POST') return refreshResponse.promise;
    listCalls += 1;
    return Promise.resolve(
      jsonResponse(200, { items: listCalls === 1 ? [carol(), bob(), dana()] : [carol(), updatedBob, dana()] }),
    );
  }) as typeof globalThis.fetch;

  const mounted = await mountAuthorsPage({
    document: document as unknown as AdminDomDocument,
    container: container as unknown as AdminDomElement,
    adminRoot: '/luigi/admin',
    fetch: fetchImpl,
    location: { pathname: '/luigi/admin/authors', search: '?extensionId=fake', hash: '' },
    locale: LOCALE,
  });
  assert.equal(mounted.ok, true);
  assert.equal(requests.length, 1);
  assert.equal(rows(container).length, 2);

  const button = refreshButton(container, 'author-bob');
  button.click();
  assert.equal(button.disabled, true, 'the refresh button is disabled during the request');
  assert.equal(button.textContent, 'Refreshing…');
  assert.match(container.querySelector('[data-authors-notice]')?.textContent ?? '', /Refreshing author/);
  assert.equal(requests.length, 2);
  const post = requests[1]!;
  assert.equal(post.url, '/luigi/admin/api/authors/author-bob/refreshes');
  assert.equal(post.init?.method, 'POST');
  assert.equal(post.init?.credentials, 'same-origin');
  assert.equal(post.init?.body, undefined, 'the refresh request has an empty body');
  const postHeaders = new Headers(post.init?.headers);
  assert.equal(postHeaders.get('accept'), 'application/json');
  assert.equal(postHeaders.get('content-type'), null);
  assert.equal(postHeaders.get('authorization'), null);
  assert.equal(postHeaders.get('cookie'), null);

  refreshResponse.resolve(jsonResponse(200, refreshResult(updatedBob)));
  // Wait for the POST resolution and the follow-up list GET.
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(requests.length, 3);
  assert.equal(requests[2]!.url, '/luigi/admin/api/authors');
  assert.equal(requests[2]!.init?.method, 'GET');

  // The active filter is preserved across the refresh and the updated author
  // is rendered from the re-fetched collection.
  const select = container.querySelector('select');
  assert.ok(select !== null);
  assert.equal(select.value, 'fake');
  assert.deepEqual(
    rows(container).map((row) => row.getAttribute('data-author-id')),
    ['author-bob', 'author-carol'],
  );
  const bobRow = rows(container)[0]!;
  assert.equal(column(bobRow, 'displayName').textContent, 'Bobby');
  assert.equal(column(bobRow, 'handle').textContent, '@bobby@fake.example');
  assert.match(column(bobRow, 'avatar').textContent, /bob-v3\.png/);
  assert.match(column(bobRow, 'avatar').textContent, /3/);
  assert.equal(refreshButton(container, 'author-bob').disabled, false);

  const summary = notice(container);
  assert.match(summary.className, /notice-refresh/);
  assert.match(summary.className, /notice-refresh-ok/);
  assert.equal(summary.getAttribute('role'), 'status');
  const text = summary.textContent;
  assert.match(text, /ok: true/);
  assert.match(text, /outcome: updated/);
  assert.match(text, /updatedPages: 2/);
  assert.match(text, /profileChanged: true/);
  assert.match(text, /avatar: outcome=enqueued mode=upload version=3/);
  assert.match(text, /reason: —/);
  // The notice carries the updated author and localized times.
  assert.match(text, /Bobby/);
  assert.match(text, /@bobby@fake\.example/);
  assert.match(text, /https:\/\/fake\.example\/@bobby/);
  assert.match(text, /https:\/\/avatars\.example\/bob-v3\.png/);
  assert.match(text, /version 3/);
  assert.match(text, /scheduled/);
  assert.ok(text.includes(localTime(BOB_LAST_SUCCESS)));
  assert.ok(text.includes(localTime(BOB_NEXT_DUE)));
});

test('an ok:false refresh result renders its outcome, reason, avatar fields and updated unavailable author as a notice', async () => {
  const { document, container } = pageFixture();
  const unavailableAuthor = dana();
  const requests: { readonly url: string; readonly init: RequestInit | undefined }[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    if (init?.method === 'POST') {
      return Promise.resolve(
        jsonResponse(200, {
          ...refreshResult(unavailableAuthor, {
            ok: false,
            outcome: 'rejected',
            updatedPages: 0,
            profileChanged: false,
            avatar: { outcome: 'skipped' },
            reason: 'author 501 has no live source page to refresh',
          }),
        }),
      );
    }
    return Promise.resolve(jsonResponse(200, { items: [unavailableAuthor] }));
  }) as typeof globalThis.fetch;

  const mounted = await mountAuthorsPage({
    document: document as unknown as AdminDomDocument,
    container: container as unknown as AdminDomElement,
    adminRoot: '/admin',
    fetch: fetchImpl,
    location: { pathname: '/admin/authors', search: '', hash: '' },
    locale: LOCALE,
  });
  assert.equal(mounted.ok, true);
  const button = refreshButton(container, 'author-dana');
  assert.equal(button.disabled, false, 'unavailable authors still have an active Refresh button');
  button.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(requests.length, 3);

  const summary = notice(container);
  assert.match(summary.className, /notice-refresh/);
  assert.match(summary.className, /notice-refresh-failed/);
  const text = summary.textContent;
  assert.match(text, /ok: false/);
  assert.match(text, /outcome: rejected/);
  assert.match(text, /updatedPages: 0/);
  assert.match(text, /profileChanged: false/);
  assert.match(text, /avatar: outcome=skipped/);
  assert.match(text, /reason: author 501 has no live source page to refresh/);
  assert.match(text, /chat/);
  assert.match(text, /501/);
  assert.match(text, /chat:501/);
  assert.match(text, /Dana/);
  assert.match(text, /unavailable/);
  assert.ok(text.includes(localTime(DANA_UNAVAILABLE_AT)));
  assert.equal(refreshButton(container, 'author-dana').disabled, false);
});

test('a refresh API failure or 401 shows the shared error notice, preserves the rows and re-enables the button', async () => {
  for (const scenario of [
    {
      label: 'API error',
      status: 500,
      body: { statusCode: 500, error: 'Internal Server Error', message: 'author refresh exploded' },
      className: /notice-error/,
      expected: /author refresh exploded/,
    },
    {
      label: '401',
      status: 401,
      body: { statusCode: 401, error: 'Unauthorized', message: 'unauthorized' },
      className: /notice-session-expired/,
      expected: /luigi link/,
    },
  ] as const) {
    const { document, container } = pageFixture();
    let listCalls = 0;
    const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return Promise.resolve(jsonResponse(scenario.status, scenario.body));
      }
      listCalls += 1;
      return Promise.resolve(jsonResponse(200, { items: [bob()] }));
    }) as typeof globalThis.fetch;

    const mounted = await mountAuthorsPage({
      document: document as unknown as AdminDomDocument,
      container: container as unknown as AdminDomElement,
      adminRoot: '/admin',
      fetch: fetchImpl,
      location: { pathname: '/admin/authors', search: '', hash: '' },
      locale: LOCALE,
    });
    assert.equal(mounted.ok, true);
    const button = refreshButton(container, 'author-bob');
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(listCalls, 1, `${scenario.label}: no list re-fetch after a failed refresh`);
    const summary = notice(container);
    assert.match(summary.className, scenario.className, scenario.label);
    assert.match(summary.textContent, scenario.expected, scenario.label);
    if (scenario.status === 401) {
      assert.match(summary.textContent, /Session expired/i);
    }
    assert.equal(rows(container).length, 1, `${scenario.label}: the current rows remain visible`);
    assert.equal(button.disabled, false, `${scenario.label}: the button is re-enabled`);
    assert.equal(button.textContent, 'Refresh');
  }
});

test('initial load failures show the shared API message and 401 session-expired notices, and malformed payloads are errors', async () => {
  for (const scenario of [
    {
      label: 'API error',
      response: () => jsonResponse(500, { statusCode: 500, error: 'Internal Server Error', message: 'authors are unavailable' }),
      className: /notice-error/,
      expected: /authors are unavailable/,
    },
    {
      label: '401',
      response: () => jsonResponse(401, { statusCode: 401, error: 'Unauthorized', message: 'unauthorized' }),
      className: /notice-session-expired/,
      expected: /luigi link/,
    },
    {
      label: 'malformed list',
      response: () => jsonResponse(200, { items: [{ id: 42 }] }),
      className: /notice-error/,
      expected: /invalid authors list/i,
    },
    {
      label: 'legacy shape',
      response: () => jsonResponse(200, { count: 1, authors: [bob()] }),
      className: /notice-error/,
      expected: /invalid authors list/i,
    },
    {
      label: 'malformed refresh result',
      response: () => jsonResponse(200, { items: [bob()] }),
      className: /notice-error/,
      expected: /invalid refresh result/i,
      clickRefresh: true,
      refreshResponse: { ok: true },
    },
  ] as const) {
    const { document, container } = pageFixture();
    const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) => {
      if (scenario.clickRefresh === true && init?.method === 'POST') {
        return Promise.resolve(jsonResponse(200, scenario.refreshResponse));
      }
      return Promise.resolve(scenario.response());
    }) as typeof globalThis.fetch;

    const mounted = await mountAuthorsPage({
      document: document as unknown as AdminDomDocument,
      container: container as unknown as AdminDomElement,
      adminRoot: '/admin',
      fetch: fetchImpl,
      location: { pathname: '/admin/authors', search: '', hash: '' },
      locale: LOCALE,
    });
    let shown: FakeElementNode;
    if (scenario.clickRefresh === true) {
      assert.equal(mounted.ok, true);
      refreshButton(container, 'author-bob').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      shown = notice(container);
    } else {
      assert.equal(mounted.ok, false, scenario.label);
      const first = container.children[0];
      assert.ok(first !== undefined, `${scenario.label}: a failure notice is rendered`);
      shown = first;
    }
    assert.match(shown.className, scenario.className, scenario.label);
    assert.match(shown.textContent, scenario.expected, scenario.label);
    if (scenario.className.source.includes('session-expired')) {
      assert.match(shown.textContent, /luigi link/, scenario.label);
    }
  }
});

test('an empty collection renders its filter and an explicit empty state, and the mount admin root is read from the shell', async () => {
  const { document, container } = pageFixture();
  container.setAttribute('data-admin-root', '/prefixed/admin');
  const requests: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    requests.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return jsonResponse(200, { items: [] });
  }) as typeof globalThis.fetch;
  const result = await mountAuthorsPage({
    document: document as unknown as AdminDomDocument,
    container: container as unknown as AdminDomElement,
    fetch: fetchImpl,
    location: { pathname: '/prefixed/admin/authors', search: '', hash: '' },
    locale: LOCALE,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(requests, ['/prefixed/admin/api/authors']);
  const list = container.querySelector('[data-authors-list]');
  assert.ok(list !== null);
  assert.equal(list.children[0]?.className, 'empty');
  assert.equal(list.textContent, 'No recorded authors.');
  const select = container.querySelector('select');
  assert.ok(select !== null);
  assert.deepEqual(
    select.children.map((option) => option.textContent),
    ['All'],
  );
  assert.equal(rows(container).length, 0);
  assert.equal(container.querySelectorAll('button').length, 0);
  assert.equal(document.createdTags.includes('input'), false);
});
