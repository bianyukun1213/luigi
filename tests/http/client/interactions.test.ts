import { test } from 'node:test';
import assert from 'node:assert/strict';

import { FakeDocument, FakeElementNode } from '../../support/doubles/fake-dom.ts';
import {
  GONE_EXPLANATION,
  NO_TARGETS_EXPLANATION,
  mountInteractionDetailPage,
  mountInteractionsListPage,
  mountInteractionsPage,
} from '../../../src/http/client/interactions.js';

/**
 * Ticket 49: the Interactions native ES module. It speaks the admin JSON API
 * through the same-origin HttpOnly cookie, renders every interaction, examined
 * and target fact through DOM text APIs, offers the scope links and the
 * resend actions, and shows shared loading, error and session-expired notices.
 */

const PUBLISHED = '2026-02-03T04:05:06.000Z';
const LAST_ATTEMPT = '2026-02-03T04:10:00.000Z';
const NEXT_ATTEMPT = '2026-02-03T04:20:00.000Z';
const NAVIGATOR = (globalThis as { navigator?: { language?: string } }).navigator;
const TIME_FORMAT = new Intl.DateTimeFormat(NAVIGATOR?.language, {
  dateStyle: 'medium',
  timeStyle: 'medium',
});
const localTime = (iso: string): string => TIME_FORMAT.format(new Date(iso));

const ACCOUNT = {
  extensionId: 'fake',
  extensionName: 'Fake Application',
  accountId: '@alice@fake.example',
  displayName: 'Alice',
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function target(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'failed-1',
    sourcePageId: 'page-1',
    targetUrl: 'https://own.example/post/1',
    state: 'failed',
    attempts: 1,
    lastAttemptAt: LAST_ATTEMPT,
    nextAttemptAt: null,
    endpoint: 'https://own.example/webmention',
    statusCode: 404,
    statusUrl: null,
    lastReason: 'client-error',
    lastError: 'the endpoint answered 404',
    createdAt: PUBLISHED,
    updatedAt: LAST_ATTEMPT,
    reasonText: 'the destination rejected it (client error).',
    resendable: true,
    resendLabel: 'Resend',
    ...overrides,
  };
}

function summary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'interaction-1',
    type: 'like-of',
    authorIdentity: '@bob@fake.example',
    siloItemId: 'silo-item-1',
    body: 'A recorded interaction.',
    excerpt: 'A recorded interaction.',
    siloPermalink: 'https://fake.example/@bob/1',
    publishedAt: PUBLISHED,
    gone: false,
    goneAt: null,
    account: ACCOUNT,
    targets: [{ id: 'target-1', state: 'failed', lastReason: 'client-error' }],
    ...overrides,
  };
}

function detail(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...summary(),
    links: [
      { url: 'https://own.example/post/1', role: 'reply-to' },
      { url: 'https://own.example/post/2', role: 'mentioned' },
    ],
    sourcePage: {
      id: 'page-1',
      interactionId: 'interaction-1',
      opaqueId: 'opaque-1',
      state: 'live',
      localPath: '/i/opaque-1',
      publicUrl: 'https://public.example/i/opaque-1',
      createdAt: PUBLISHED,
      updatedAt: PUBLISHED,
    },
    targets: [target()],
    createdAt: PUBLISHED,
    updatedAt: PUBLISHED,
    ...overrides,
  };
}

function examined(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    siloAccountId: 'account-1',
    siloItemId: 'private-1',
    type: 'like-of',
    authorIdentity: '@carol@fake.example',
    channelScope: null,
    body: 'A refused observation.',
    excerpt: 'A refused observation.',
    reason: 'not public on the silo',
    examinedAt: PUBLISHED,
    account: ACCOUNT,
    ...overrides,
  };
}

interface RecordedRequest {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function recordingFetch(
  respond: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
): { readonly fetchImpl: typeof globalThis.fetch; readonly requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    return await respond(url, init);
  }) as typeof globalThis.fetch;
  return { fetchImpl, requests };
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
  return findAll(root, (element) =>
    element.className.split(/\s+/).includes(className),
  );
}

function oneByClass(root: FakeElementNode, className: string, what: string): FakeElementNode {
  const found = byClass(root, className)[0];
  assert.ok(found !== undefined, `the ${what} element is rendered`);
  return found;
}

function byTag(root: FakeElementNode, tagName: string): FakeElementNode[] {
  return findAll(root, (element) => element.tagName === tagName);
}

function rowWithAttr(
  root: FakeElementNode,
  tagName: string,
  attribute: string,
  value: string,
): FakeElementNode {
  const found = findAll(
    root,
    (element) => element.tagName === tagName && element.getAttribute(attribute) === value,
  )[0];
  assert.ok(found !== undefined, `the ${tagName} with ${attribute}=${value} is rendered`);
  return found;
}

function cellText(row: FakeElementNode, className: string): string {
  return oneByClass(row, className, `row ${className} cell`).textContent.replace(/\s+/g, ' ').trim();
}

function headersOf(table: FakeElementNode): string[] {
  return byTag(table, 'th').map((element) => element.textContent.trim());
}

function scopeLinks(container: FakeElementNode): { label: string; href: string; current: boolean }[] {
  const nav = oneByClass(container, 'interaction-scope', 'scope navigation');
  assert.equal(nav.tagName, 'nav');
  assert.equal(nav.getAttribute('aria-label'), 'Interaction scope');
  return byTag(nav, 'a').map((link) => ({
    label: link.textContent.trim(),
    href: link.getAttribute('href') ?? '',
    current: link.getAttribute('aria-current') === 'page',
  }));
}

function noticeOf(container: FakeElementNode): FakeElementNode | undefined {
  return byClass(container, 'notice')[0];
}

function pageFixture(): {
  readonly document: FakeDocument;
  readonly container: FakeElementNode;
} {
  const document = new FakeDocument();
  const container = document.createElement('div');
  return { document, container };
}

function asDom(document: FakeDocument, container: FakeElementNode): {
  readonly document: AdminDomDocument;
  readonly container: AdminDomElement;
} {
  return {
    document: document as unknown as AdminDomDocument,
    container: container as unknown as AdminDomElement,
  };
}

test('the interactions client shows loading, fetches the scoped list and examined collection, and renders every row safely', async () => {
  const { document, container } = pageFixture();
  const pending: { readonly url: string; readonly resolve: (response: Response) => void }[] = [];
  const requests: RecordedRequest[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    return new Promise<Response>((resolve) => {
      pending.push({ url, resolve });
    });
  }) as typeof globalThis.fetch;

  const promise = mountInteractionsPage({
    ...asDom(document, container),
    adminRoot: '/luigi/admin',
    fetch: fetchImpl,
    location: { search: '' },
  });

  assert.match(oneByClass(container, 'loading', 'loading placeholder').textContent, /Loading interactions/);
  assert.equal(oneByClass(container, 'loading', 'loading placeholder').getAttribute('role'), 'status');
  assert.deepEqual(scopeLinks(container), [
    { label: 'Own-site interactions', href: '/luigi/admin/interactions', current: true },
    { label: 'All interactions', href: '/luigi/admin/interactions?scope=all', current: false },
  ]);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.url, '/luigi/admin/api/interactions?scope=default');
  assert.equal(requests[1]?.url, '/luigi/admin/api/examined-interactions');
  for (const request of requests) {
    assert.equal(request.init?.method, 'GET');
    assert.equal(request.init?.credentials, 'same-origin');
    const headers = new Headers(request.init?.headers);
    assert.equal(headers.get('accept'), 'application/json');
    assert.equal(headers.get('authorization'), null);
    assert.equal(headers.get('cookie'), null);
  }

  const withTargets = summary({
    id: 'with-targets',
    type: 'like-of',
    authorIdentity: '@bob@fake.example',
    siloItemId: 'item-with-targets',
    body: 'Line one\n  line two',
    excerpt: 'Line one line two',
    targets: [
      { id: 'target-sent', state: 'sent', lastReason: null },
      { id: 'target-skipped', state: 'skipped', lastReason: 'no-endpoint' },
    ],
  });
  const gone = summary({
    id: 'gone',
    siloItemId: 'item-gone',
    body: 'Gone body',
    excerpt: 'Gone body',
    gone: true,
    goneAt: '2026-02-04T00:00:00.000Z',
    targets: [],
  });
  const waiting = summary({
    id: 'waiting',
    siloItemId: 'item-waiting',
    body: 'Waiting body',
    excerpt: 'Waiting body',
    account: null,
    targets: [],
  });

  for (const entry of pending) {
    if (entry.url.includes('/api/interactions?')) {
      entry.resolve(jsonResponse(200, { items: [withTargets, gone, waiting], scope: 'default' }));
    } else {
      const sparse = examined({
        siloItemId: 'sparse-1',
        type: 'mention-of',
        authorIdentity: null,
        body: null,
        excerpt: null,
        reason: 'unsupported item',
        account: null,
      });
      entry.resolve(jsonResponse(200, { items: [examined(), sparse] }));
    }
  }
  const result = await promise;
  assert.equal(result.ok, true);

  const table = oneByClass(container, 'interactions', 'interactions table');
  assert.equal(table.tagName, 'table');
  assert.deepEqual(headersOf(table), ['Interaction', 'Author', 'Account', 'Targets', 'Outcome']);
  const rows = findAll(table, (element) => element.tagName === 'tr' && element.className === 'interaction');
  assert.equal(rows.length, 3);

  const withTargetsRow = rowWithAttr(table, 'tr', 'data-interaction-id', 'with-targets');
  const link = byTag(withTargetsRow, 'a')[0];
  assert.ok(link !== undefined);
  assert.equal(link.getAttribute('href'), '/luigi/admin/interactions/with-targets');
  assert.equal(link.textContent.trim(), 'like-of');
  assert.match(link.textContent, /like-of/);
  assert.equal(withTargetsRow.textContent.includes('Line one line two'), true);
  assert.equal(cellText(withTargetsRow, 'author'), '@bob@fake.example');
  const withTargetsAccount = cellText(withTargetsRow, 'account');
  for (const part of ['Fake Application', 'fake', 'Alice', '@alice@fake.example']) {
    assert.ok(withTargetsAccount.includes(part), `the account label includes ${part}`);
  }
  assert.equal(
    byClass(withTargetsRow, 'silo-item-id')[0]?.textContent,
    'item-with-targets',
  );
  assert.deepEqual(
    byClass(withTargetsRow, 'delivery-state').map((element) => element.textContent.trim()),
    ['sent', 'skipped'],
  );
  assert.deepEqual(
    byClass(withTargetsRow, 'reason-code').map((element) => element.textContent),
    ['no-endpoint'],
  );
  assert.equal(cellText(withTargetsRow, 'outcome'), '2 targets');
  assert.equal(withTargetsRow.textContent.includes('Line one line two'), true);

  const goneRow = rowWithAttr(table, 'tr', 'data-interaction-id', 'gone');
  assert.equal(cellText(goneRow, 'targets'), 'gone');
  assert.equal(cellText(goneRow, 'outcome'), GONE_EXPLANATION);
  assert.equal(cellText(goneRow, 'outcome').includes(NO_TARGETS_EXPLANATION), false);
  assert.ok(byTag(goneRow, 'a').some((element) => element.getAttribute('href') === '/luigi/admin/interactions/gone'));

  const waitingRow = rowWithAttr(table, 'tr', 'data-interaction-id', 'waiting');
  assert.equal(cellText(waitingRow, 'targets'), 'no targets');
  assert.equal(cellText(waitingRow, 'outcome'), NO_TARGETS_EXPLANATION);
  assert.equal(cellText(waitingRow, 'account'), 'unknown account');

  const examinedTable = oneByClass(container, 'examined', 'examined table');
  assert.deepEqual(headersOf(examinedTable), ['Classification', 'Item', 'Author', 'Reason', 'Account']);
  const examinedRows = findAll(
    examinedTable,
    (element) => element.tagName === 'tr' && element.className === 'examined-item',
  );
  assert.equal(examinedRows.length, 2);
  const examinedRow = rowWithAttr(examinedTable, 'tr', 'data-silo-item-id', 'private-1');
  assert.equal(cellText(examinedRow, 'kind'), 'like-of');
  assert.match(cellText(examinedRow, 'item'), /private-1/);
  assert.match(cellText(examinedRow, 'item'), /A refused observation\./);
  assert.equal(cellText(examinedRow, 'author'), '@carol@fake.example');
  assert.equal(cellText(examinedRow, 'reason'), 'not public on the silo');
  const examinedAccount = cellText(examinedRow, 'account');
  assert.ok(examinedAccount.includes('Fake Application'));
  assert.ok(examinedAccount.includes('@alice@fake.example'));
  assert.ok(
    byTag(container, 'h2').some((heading) => heading.textContent.trim() === 'Examined without a Webmention'),
  );

  const sparseRow = rowWithAttr(examinedTable, 'tr', 'data-silo-item-id', 'sparse-1');
  assert.equal(cellText(sparseRow, 'author'), 'unknown');
  assert.equal(cellText(sparseRow, 'account'), 'unknown account');
  assert.equal(
    findAll(sparseRow, (element) => element.tagName === 'div' && element.className === 'body').length,
    0,
  );

  for (const tag of ['img', 'script', 'iframe', 'form', 'input', 'textarea', 'select']) {
    assert.equal(document.createdTags.includes(tag), false, `the client creates no ${tag} element`);
  }
});

test('the all scope reads ?scope=all from the page URL and marks the matching link current with scope-specific empty states', async () => {
  const { document, container } = pageFixture();
  const fetched = recordingFetch((url) => {
    if (url.includes('/api/interactions?')) {
      return jsonResponse(200, { items: [], scope: 'all' });
    }
    return jsonResponse(200, { items: [] });
  });

  const result = await mountInteractionsPage({
    ...asDom(document, container),
    adminRoot: '/admin',
    fetch: fetched.fetchImpl,
    location: { search: '?scope=all' },
  });
  assert.equal(result.ok, true);
  assert.equal(fetched.requests[0]?.url, '/admin/api/interactions?scope=all');
  assert.equal(fetched.requests[1]?.url, '/admin/api/examined-interactions');
  assert.deepEqual(scopeLinks(container), [
    { label: 'Own-site interactions', href: '/admin/interactions', current: false },
    { label: 'All interactions', href: '/admin/interactions?scope=all', current: true },
  ]);
  const allTable = oneByClass(container, 'interactions', 'interactions table');
  assert.match(allTable.textContent, /No interactions have been recorded yet\./);
  assert.equal(allTable.textContent.includes('No own-site interactions have been recorded yet.'), false);
  const examinedTable = oneByClass(container, 'examined', 'examined table');
  assert.match(examinedTable.textContent, /No examined items were refused or dropped\./);
  assert.ok(
    byTag(container, 'h2').some((heading) => heading.textContent.trim() === 'Examined without a Webmention'),
  );

  const defaultFixture = pageFixture();
  const defaultFetch = recordingFetch((url) => {
    if (url.includes('/api/interactions?')) {
      return jsonResponse(200, { items: [], scope: 'default' });
    }
    return jsonResponse(200, { items: [examined()] });
  });
  const defaultResult = await mountInteractionsPage({
    ...asDom(defaultFixture.document, defaultFixture.container),
    adminRoot: '/admin',
    fetch: defaultFetch.fetchImpl,
    location: { search: '?scope=ALL' },
  });
  assert.equal(defaultResult.ok, true);
  assert.equal(defaultFetch.requests[0]?.url, '/admin/api/interactions?scope=default');
  assert.deepEqual(scopeLinks(defaultFixture.container), [
    { label: 'Own-site interactions', href: '/admin/interactions', current: true },
    { label: 'All interactions', href: '/admin/interactions?scope=all', current: false },
  ]);
  const defaultTable = oneByClass(defaultFixture.container, 'interactions', 'interactions table');
  assert.match(defaultTable.textContent, /No own-site interactions have been recorded yet\./);
  assert.equal(defaultTable.textContent.includes('No interactions have been recorded yet.'), false);
  assert.ok(
    byTag(defaultFixture.container, 'tr').some((row) => row.getAttribute('data-silo-item-id') === 'private-1'),
  );
});

test('the interactions client reads the admin root from the mount and keeps hostile text as text nodes', async () => {
  const attack = '"><script>alert("x")</script><img src=x onerror=alert(1)>&\'</p>';
  const { document, container } = pageFixture();
  container.setAttribute('data-admin-root', '/prefixed/admin');
  const fetched = recordingFetch((url) => {
    if (url.includes('/api/interactions?')) {
      return jsonResponse(200, {
        scope: 'all',
        items: [
          summary({
            id: `id-${attack}`,
            type: `type-${attack}`,
            authorIdentity: `author-${attack}`,
            siloItemId: `item-${attack}`,
            body: `body-${attack}`,
            excerpt: `excerpt-${attack}`,
            siloPermalink: `permalink-${attack}`,
            account: {
              extensionId: `ext-${attack}`,
              extensionName: `name-${attack}`,
              accountId: `acct-${attack}`,
              displayName: `display-${attack}`,
            },
            targets: [{ id: `target-${attack}`, state: 'failed', lastReason: `reason-${attack}` }],
          }),
        ],
      });
    }
    return jsonResponse(200, {
      items: [
        examined({
          siloItemId: `examined-${attack}`,
          authorIdentity: `examined-author-${attack}`,
          body: `examined-body-${attack}`,
          excerpt: `examined-body-${attack}`,
          reason: `examined-reason-${attack}`,
          account: {
            extensionId: `ext-${attack}`,
            extensionName: `name-${attack}`,
            accountId: `acct-${attack}`,
            displayName: `display-${attack}`,
          },
        }),
      ],
    });
  });

  const result = await mountInteractionsPage({
    ...asDom(document, container),
    fetch: fetched.fetchImpl,
    location: { search: '?scope=all' },
  });
  assert.equal(result.ok, true);
  assert.equal(fetched.requests[0]?.url, '/prefixed/admin/api/interactions?scope=all');
  assert.equal(fetched.requests[1]?.url, '/prefixed/admin/api/examined-interactions');
  assert.deepEqual(scopeLinks(container), [
    { label: 'Own-site interactions', href: '/prefixed/admin/interactions', current: false },
    { label: 'All interactions', href: '/prefixed/admin/interactions?scope=all', current: true },
  ]);
  const row = rowWithAttr(container, 'tr', 'data-interaction-id', `id-${attack}`);
  assert.equal(
    byTag(row, 'a')[0]?.getAttribute('href'),
    `/prefixed/admin/interactions/${encodeURIComponent(`id-${attack}`)}`,
  );
  for (const value of [
    `author-${attack}`,
    `name-${attack}`,
    `acct-${attack}`,
    `item-${attack}`,
    `excerpt-${attack}`,
    `reason-${attack}`,
  ]) {
    assert.ok(row.textContent.includes(value), `hostile value stays literal text: ${value}`);
  }
  const examinedRow = rowWithAttr(container, 'tr', 'data-silo-item-id', `examined-${attack}`);
  for (const value of [
    `examined-author-${attack}`,
    `examined-reason-${attack}`,
    `examined-body-${attack}`,
    `name-${attack}`,
    `acct-${attack}`,
  ]) {
    assert.ok(examinedRow.textContent.includes(value), `hostile examined text stays literal: ${value}`);
  }
  for (const tag of ['img', 'script', 'iframe', 'form', 'input']) {
    assert.equal(document.createdTags.includes(tag), false, `hostile markup creates no ${tag} element`);
  }
});

test('the interactions client shows API errors, malformed responses, network failures and a 401 session notice while keeping scope links', async () => {
  const cases: readonly {
    readonly label: string;
    readonly fetchImpl: typeof globalThis.fetch;
    readonly expected: RegExp;
    readonly sessionExpired: boolean;
  }[] = [
    {
      label: 'API error',
      fetchImpl: (recordingFetch(() =>
        jsonResponse(500, {
          statusCode: 500,
          error: 'Internal Server Error',
          message: 'interactions are unavailable',
        }),
      )).fetchImpl,
      expected: /interactions are unavailable/,
      sessionExpired: false,
    },
    {
      label: '401',
      fetchImpl: (recordingFetch(() =>
        jsonResponse(401, { statusCode: 401, error: 'Unauthorized', message: 'unauthorized' }),
      )).fetchImpl,
      expected: /luigi link/,
      sessionExpired: true,
    },
    {
      label: 'malformed list',
      fetchImpl: (recordingFetch((url) =>
        url.includes('/api/interactions?')
          ? jsonResponse(200, { items: [{ id: 42 }] })
          : jsonResponse(200, { items: [] }),
      )).fetchImpl,
      expected: /invalid interactions list/i,
      sessionExpired: false,
    },
    {
      label: 'malformed examined collection',
      fetchImpl: (recordingFetch((url) =>
        url.includes('/api/interactions?')
          ? jsonResponse(200, { items: [] })
          : jsonResponse(200, { items: 'not-an-array' }),
      )).fetchImpl,
      expected: /invalid examined-interactions list/i,
      sessionExpired: false,
    },
    {
      label: 'network failure',
      fetchImpl: (async () => {
        throw new TypeError('connection reset');
      }) as typeof globalThis.fetch,
      expected: /connection reset/,
      sessionExpired: false,
    },
  ];

  for (const testCase of cases) {
    const { document, container } = pageFixture();
    const result = await mountInteractionsPage({
      ...asDom(document, container),
      adminRoot: '/admin',
      fetch: testCase.fetchImpl,
      location: { search: '' },
    });
    assert.equal(result.ok, false, testCase.label);
    const notice = noticeOf(container);
    assert.ok(notice !== undefined, testCase.label);
    assert.equal(notice.getAttribute('role'), 'alert', testCase.label);
    assert.match(notice.textContent, testCase.expected, testCase.label);
    assert.equal(byClass(container, 'interactions').length, 0, testCase.label);
    assert.equal(byClass(container, 'examined').length, 0, testCase.label);
    assert.equal(scopeLinks(container).length, 2, `${testCase.label} keeps the scope navigation`);
    if (testCase.sessionExpired) {
      assert.ok(byClass(notice, 'notice-session-expired').length > 0 || notice.className.includes('notice-session-expired'));
      assert.match(notice.textContent, /Session expired/i, testCase.label);
    } else {
      assert.match(notice.className, /notice-error/, testCase.label);
    }
  }
});

test('the interaction detail client shows loading, fetches by the URL id and renders meta, source page and every target state', async () => {
  const { document, container } = pageFixture();
  const targets = [
    target({
      id: 'unsent-1',
      state: 'unsent',
      attempts: 0,
      lastAttemptAt: null,
      nextAttemptAt: null,
      endpoint: null,
      statusCode: null,
      lastReason: null,
      lastError: null,
      reasonText: 'due for delivery; no attempt has finished yet.',
      resendable: false,
      resendLabel: null,
    }),
    target({
      id: 'sent-1',
      state: 'sent',
      attempts: 2,
      statusCode: 200,
      lastReason: null,
      lastError: null,
      reasonText: 'the destination accepted it (2xx).',
      resendable: true,
      resendLabel: 'Re-send anyway',
    }),
    target({ id: 'failed-1' }),
    target({
      id: 'error-1',
      state: 'error',
      attempts: 3,
      statusCode: 503,
      lastReason: 'server-error',
      lastError: 'the endpoint answered 503',
      nextAttemptAt: NEXT_ATTEMPT,
      reasonText: 'the destination was temporarily unreachable (server error).',
      resendable: true,
      resendLabel: 'Resend',
    }),
    target({
      id: 'skipped-1',
      state: 'skipped',
      attempts: 1,
      endpoint: null,
      statusCode: null,
      lastReason: 'no-endpoint',
      lastError: null,
      reasonText: 'no Webmention endpoint was found for this target.',
      resendable: false,
      resendLabel: null,
    }),
  ];
  const pending: { readonly resolve: (response: Response) => void }[] = [];
  const requests: RecordedRequest[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    return new Promise<Response>((resolve) => {
      pending.push({ resolve });
    });
  }) as typeof globalThis.fetch;

  const promise = mountInteractionDetailPage({
    ...asDom(document, container),
    adminRoot: '/luigi/admin',
    fetch: fetchImpl,
    location: { pathname: '/luigi/admin/interactions/interaction-1' },
  });

  assert.match(oneByClass(container, 'loading', 'loading placeholder').textContent, /Loading interaction/);
  assert.equal(oneByClass(container, 'loading', 'loading placeholder').getAttribute('role'), 'status');
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, '/luigi/admin/api/interactions/interaction-1');
  assert.equal(requests[0]?.init?.method, 'GET');
  assert.equal(requests[0]?.init?.credentials, 'same-origin');
  const headers = new Headers(requests[0]?.init?.headers);
  assert.equal(headers.get('accept'), 'application/json');
  assert.equal(headers.get('authorization'), null);
  assert.equal(headers.get('cookie'), null);

  pending[0]?.resolve(
    jsonResponse(
      200,
      detail({
        type: 'in-reply-to',
        authorIdentity: '@bob@fake.example',
        siloItemId: 'item-42',
        body: 'A body that stays plain text.',
        siloPermalink: 'https://fake.example/@bob/42',
        targets,
      }),
    ),
  );
  const result = await promise;
  assert.equal(result.ok, true);

  const meta = oneByClass(container, 'interaction-meta', 'interaction metadata list');
  assert.equal(meta.tagName, 'dl');
  const terms = byTag(meta, 'dt').map((element) => element.textContent.trim());
  const values = byTag(meta, 'dd').map((element) => element.textContent.replace(/\s+/g, ' ').trim());
  assert.deepEqual(terms, [
    'Type', 'Author', 'Account', 'Silo item', 'Published', 'Silo permalink', 'Body', 'Links',
  ]);
  assert.equal(values[0], 'in-reply-to');
  assert.equal(values[1], '@bob@fake.example');
  const accountValue = values[2] ?? '';
  for (const part of ['Fake Application', 'fake', 'Alice', '@alice@fake.example']) {
    assert.ok(accountValue.includes(part), `detail account shows ${part}`);
  }
  assert.equal(values[3], 'item-42');
  assert.equal(values[5], 'https://fake.example/@bob/42');
  assert.equal(values[6], 'A body that stays plain text.');
  assert.match(values[7] ?? '', /https:\/\/own\.example\/post\/1/);
  assert.match(values[7] ?? '', /\(reply-to\)/);
  assert.match(values[7] ?? '', /https:\/\/own\.example\/post\/2/);
  assert.match(values[7] ?? '', /\(mentioned\)/);
  const publishedTime = byTag(meta, 'time')[0];
  assert.ok(publishedTime !== undefined);
  assert.equal(publishedTime.getAttribute('datetime'), PUBLISHED);
  assert.equal(publishedTime.getAttribute('title'), PUBLISHED);
  assert.equal(publishedTime.textContent, localTime(PUBLISHED));

  const sourceLine = oneByClass(container, 'source-page', 'source page line');
  const sourceText = sourceLine.textContent.replace(/\s+/g, ' ').trim();
  assert.match(sourceText, /Source page:/);
  assert.match(sourceText, /\/i\/opaque-1/);
  assert.match(sourceText, /\(live\)/);
  assert.match(sourceText, /https:\/\/public\.example\/i\/opaque-1/);
  const sourceLink = byTag(sourceLine, 'a')[0];
  assert.equal(sourceLink?.getAttribute('href'), '/i/opaque-1');
  assert.equal(sourceLink?.textContent, '/i/opaque-1');
  assert.equal(oneByClass(sourceLine, 'source-state', 'source state').textContent.trim(), '(live)');

  const table = oneByClass(container, 'targets', 'targets table');
  assert.deepEqual(headersOf(table), [
    'Target', 'State', 'Attempts', 'Last reason or error', 'Status code', 'Endpoint',
    'Last attempt', 'Next attempt', 'Resend',
  ]);

  const unsentRow = rowWithAttr(table, 'tr', 'data-target-id', 'unsent-1');
  assert.equal(cellText(unsentRow, 'state'), 'unsent');
  assert.equal(cellText(unsentRow, 'attempts'), '0');
  assert.equal(cellText(unsentRow, 'status-code'), 'none');
  assert.equal(cellText(unsentRow, 'endpoint'), 'none');
  assert.equal(cellText(unsentRow, 'last-attempt'), 'never');
  assert.equal(cellText(unsentRow, 'next-attempt'), 'none');
  assert.equal(cellText(unsentRow, 'resend'), 'not resendable');
  assert.equal(byTag(unsentRow, 'button').length, 0);
  assert.match(cellText(unsentRow, 'reason'), /due for delivery; no attempt has finished yet\./);

  const sentRow = rowWithAttr(table, 'tr', 'data-target-id', 'sent-1');
  assert.equal(cellText(sentRow, 'state'), 'sent');
  assert.equal(cellText(sentRow, 'status-code'), '200');
  assert.match(cellText(sentRow, 'reason'), /the destination accepted it \(2xx\)\./);
  const sentButton = byTag(sentRow, 'button')[0];
  assert.ok(sentButton !== undefined);
  assert.equal(sentButton.textContent.trim(), 'Re-send anyway');
  assert.equal(sentButton.getAttribute('type'), 'submit');
  assert.equal(sentButton.getAttribute('disabled'), null);

  const failedRow = rowWithAttr(table, 'tr', 'data-target-id', 'failed-1');
  assert.equal(cellText(failedRow, 'state'), 'failed');
  assert.equal(cellText(failedRow, 'status-code'), '404');
  assert.equal(cellText(failedRow, 'endpoint'), 'https://own.example/webmention');
  assert.equal(byTag(failedRow, 'time')[0]?.getAttribute('datetime'), LAST_ATTEMPT);
  assert.equal(byTag(failedRow, 'time')[0]?.getAttribute('title'), LAST_ATTEMPT);
  assert.equal(byTag(failedRow, 'time')[0]?.textContent, localTime(LAST_ATTEMPT));
  assert.match(cellText(failedRow, 'reason'), /client-error/);
  assert.match(cellText(failedRow, 'reason'), /the destination rejected it \(client error\)\./);
  assert.match(cellText(failedRow, 'reason'), /the endpoint answered 404/);
  const failedButton = byTag(failedRow, 'button')[0];
  assert.ok(failedButton !== undefined);
  assert.equal(failedButton.textContent.trim(), 'Resend');

  const errorRow = rowWithAttr(table, 'tr', 'data-target-id', 'error-1');
  assert.equal(cellText(errorRow, 'state'), 'error');
  assert.equal(cellText(errorRow, 'attempts'), '3');
  assert.equal(cellText(errorRow, 'status-code'), '503');
  assert.equal(byTag(errorRow, 'time')[0]?.getAttribute('datetime'), LAST_ATTEMPT);
  assert.equal(byTag(errorRow, 'time')[1]?.getAttribute('datetime'), NEXT_ATTEMPT);
  assert.equal(byTag(errorRow, 'time')[0]?.textContent, localTime(LAST_ATTEMPT));
  assert.equal(byTag(errorRow, 'time')[1]?.textContent, localTime(NEXT_ATTEMPT));
  assert.match(cellText(errorRow, 'reason'), /temporarily unreachable \(server error\)\./);
  assert.equal(byTag(errorRow, 'button')[0]?.textContent.trim(), 'Resend');

  const skippedRow = rowWithAttr(table, 'tr', 'data-target-id', 'skipped-1');
  assert.equal(cellText(skippedRow, 'state'), 'skipped');
  assert.equal(cellText(skippedRow, 'resend'), 'not resendable');
  assert.equal(byTag(skippedRow, 'button').length, 0);
  assert.equal(cellText(skippedRow, 'status-code'), 'none');
  assert.equal(cellText(skippedRow, 'endpoint'), 'none');
  assert.match(cellText(skippedRow, 'reason'), /no-endpoint/);
  assert.match(cellText(skippedRow, 'reason'), /no Webmention endpoint was found/i);

  assert.equal(byClass(container, 'notice').length, 0);
  for (const tag of ['form', 'input', 'textarea', 'select']) {
    assert.equal(document.createdTags.includes(tag), false, `the detail creates no ${tag}`);
  }
});

test('page-less and gone details show the waiting or gone explanations, no source page link and no resend controls', async () => {
  for (const gone of [false, true]) {
    const { document, container } = pageFixture();
    const fetched = recordingFetch(() =>
      jsonResponse(
        200,
        detail({
          gone,
          goneAt: gone ? '2026-02-04T00:00:00.000Z' : null,
          links: [],
          sourcePage: null,
          targets: [],
        }),
      ),
    );
    const result = await mountInteractionDetailPage({
      ...asDom(document, container),
      adminRoot: '/admin',
      fetch: fetched.fetchImpl,
      location: { pathname: '/admin/interactions/interaction-1' },
    });
    assert.equal(result.ok, true);
    assert.ok(container.textContent.includes('No links were reported on the silo.'));
    assert.ok(container.textContent.includes('No source page has been minted for this item.'));
    assert.equal(container.textContent.includes('Source page:'), false);
    assert.equal(byTag(container, 'a').length, 0, 'no source link is rendered without a source page');
    assert.equal(byTag(container, 'button').length, 0, 'no resend or tombstone action is rendered');
    assert.equal(container.textContent.includes('Tombstone'), false);
    if (gone) {
      assert.ok(container.textContent.includes(GONE_EXPLANATION));
      assert.equal(container.textContent.includes(NO_TARGETS_EXPLANATION), false);
    } else {
      assert.ok(container.textContent.includes(NO_TARGETS_EXPLANATION));
      assert.equal(container.textContent.includes(GONE_EXPLANATION), false);
    }
    const table = oneByClass(container, 'targets', 'targets table');
    assert.ok(table.textContent.includes(gone ? GONE_EXPLANATION : NO_TARGETS_EXPLANATION));
  }
});

test('detail errors, malformed responses, 401 and a URL without an interaction id show notices', async () => {
  const cases: readonly {
    readonly label: string;
    readonly fetchImpl: typeof globalThis.fetch;
    readonly expected: RegExp;
    readonly sessionExpired: boolean;
    readonly pathname: string;
  }[] = [
    {
      label: 'API 404',
      fetchImpl: (recordingFetch(() =>
        jsonResponse(404, { statusCode: 404, error: 'Not Found', message: 'no such interaction: missing' }),
      )).fetchImpl,
      expected: /no such interaction: missing/,
      sessionExpired: false,
      pathname: '/admin/interactions/missing',
    },
    {
      label: '401',
      fetchImpl: (recordingFetch(() =>
        jsonResponse(401, { statusCode: 401, error: 'Unauthorized', message: 'unauthorized' }),
      )).fetchImpl,
      expected: /luigi link/,
      sessionExpired: true,
      pathname: '/admin/interactions/interaction-1',
    },
    {
      label: 'malformed detail',
      fetchImpl: (recordingFetch(() => jsonResponse(200, { id: 42, targets: 'nope' }))).fetchImpl,
      expected: /invalid interaction/i,
      sessionExpired: false,
      pathname: '/admin/interactions/interaction-1',
    },
    {
      label: 'network failure',
      fetchImpl: (async () => {
        throw new TypeError('connection reset');
      }) as typeof globalThis.fetch,
      expected: /connection reset/,
      sessionExpired: false,
      pathname: '/admin/interactions/interaction-1',
    },
  ];

  for (const testCase of cases) {
    const { document, container } = pageFixture();
    const result = await mountInteractionDetailPage({
      ...asDom(document, container),
      adminRoot: '/admin',
      fetch: testCase.fetchImpl,
      location: { pathname: testCase.pathname },
    });
    assert.equal(result.ok, false, testCase.label);
    const notice = noticeOf(container);
    assert.ok(notice !== undefined, testCase.label);
    assert.equal(notice.getAttribute('role'), 'alert', testCase.label);
    assert.match(notice.textContent, testCase.expected, testCase.label);
    assert.equal(byClass(container, 'targets').length, 0, testCase.label);
    assert.equal(byClass(container, 'loading').length, 0, `${testCase.label} clears the loading state`);
    if (testCase.sessionExpired) {
      assert.match(notice.className, /notice-session-expired/, testCase.label);
      assert.match(notice.textContent, /Session expired/i, testCase.label);
    } else {
      assert.match(notice.className, /notice-error/, testCase.label);
    }
  }

  const noId = pageFixture();
  let calls = 0;
  const noIdFetch = (async () => {
    calls += 1;
    return jsonResponse(200, detail());
  }) as typeof globalThis.fetch;
  const result = await mountInteractionDetailPage({
    ...asDom(noId.document, noId.container),
    adminRoot: '/admin',
    fetch: noIdFetch,
    location: { pathname: '/admin/elsewhere' },
  });
  assert.equal(result.ok, false);
  assert.equal(calls, 0);
  const notice = noticeOf(noId.container);
  assert.ok(notice !== undefined);
  assert.match(notice.textContent, /interaction id/i);
});

test('resending a target disables its button, posts to the resends subresource, refetches the detail and renders the new state without optimistic updates', async () => {
  const { document, container } = pageFixture();
  const requests: RecordedRequest[] = [];
  const postResponse = deferred<Response>();
  const secondDetail = deferred<Response>();
  let detailCalls = 0;
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    if (url === '/luigi/admin/api/interactions/interaction-1') {
      detailCalls += 1;
      if (detailCalls === 1) return Promise.resolve(jsonResponse(200, detail()));
      return secondDetail.promise;
    }
    if (url === '/luigi/admin/api/targets/failed-1/resends') {
      return postResponse.promise;
    }
    return Promise.reject(new Error(`unexpected request ${url}`));
  }) as typeof globalThis.fetch;

  const loaded = await mountInteractionDetailPage({
    ...asDom(document, container),
    adminRoot: '/luigi/admin',
    fetch: fetchImpl,
    location: { pathname: '/luigi/admin/interactions/interaction-1' },
  });
  assert.equal(loaded.ok, true);
  assert.equal(requests.length, 1);

  const failedRow = rowWithAttr(container, 'tr', 'data-target-id', 'failed-1');
  const button = byTag(failedRow, 'button')[0];
  assert.ok(button !== undefined);
  assert.equal(button.textContent.trim(), 'Resend');

  const clickPromise = button.click();
  assert.equal(requests.length, 2);
  const post = requests[1];
  assert.ok(post !== undefined);
  assert.equal(post.url, '/luigi/admin/api/targets/failed-1/resends');
  assert.equal(post.init?.method, 'POST');
  assert.equal(post.init?.credentials, 'same-origin');
  assert.equal(post.init?.body, undefined);
  const postHeaders = new Headers(post.init?.headers);
  assert.equal(postHeaders.get('accept'), 'application/json');
  assert.equal(postHeaders.get('content-type'), null);
  assert.equal(postHeaders.get('authorization'), null);
  assert.equal(postHeaders.get('cookie'), null);
  assert.notEqual(button.getAttribute('disabled'), null, 'the button is disabled during the request');

  postResponse.resolve(
    jsonResponse(
      200,
      target({
        state: 'sent',
        attempts: 2,
        statusCode: 200,
        lastAttemptAt: PUBLISHED,
        lastReason: null,
        lastError: null,
        reasonText: 'the destination accepted it (2xx).',
        resendLabel: 'Re-send anyway',
        updatedAt: PUBLISHED,
      }),
    ),
  );

  const deadline = Date.now() + 2000;
  while (requests.length < 3 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(requests.length, 3, 'the client refetches the interaction detail after the POST succeeds');
  assert.equal(requests[2]?.url, '/luigi/admin/api/interactions/interaction-1');
  assert.equal(
    cellText(rowWithAttr(container, 'tr', 'data-target-id', 'failed-1'), 'state'),
    'failed',
    'the POST response alone never renders optimistically before the detail refetch resolves',
  );
  assert.equal(button.getAttribute('disabled') !== null, true);

  secondDetail.resolve(
    jsonResponse(
      200,
      detail({
        targets: [
          target({
            state: 'sent',
            attempts: 2,
            statusCode: 200,
            lastAttemptAt: PUBLISHED,
            lastReason: null,
            lastError: null,
            reasonText: 'the destination accepted it (2xx).',
            resendLabel: 'Re-send anyway',
            updatedAt: PUBLISHED,
          }),
        ],
      }),
    ),
  );
  await clickPromise;

  const afterRow = rowWithAttr(container, 'tr', 'data-target-id', 'failed-1');
  assert.equal(cellText(afterRow, 'state'), 'sent');
  assert.equal(cellText(afterRow, 'attempts'), '2');
  assert.equal(cellText(afterRow, 'status-code'), '200');
  const afterButton = byTag(afterRow, 'button')[0];
  assert.ok(afterButton !== undefined);
  assert.equal(afterButton.textContent.trim(), 'Re-send anyway');
  assert.equal(afterButton.getAttribute('disabled'), null);
  assert.equal(byClass(container, 'notice').length, 0);
});

test('a rejected resend shows the API message or the session notice, re-enables the button and keeps the current detail', async () => {
  const cases: readonly {
    readonly label: string;
    readonly status: number;
    readonly body: unknown;
    readonly expected: RegExp;
    readonly sessionExpired: boolean;
  }[] = [
    {
      label: '409',
      status: 409,
      body: {
        statusCode: 409,
        error: 'Conflict',
        message: 'target failed-1 is skipped; only failed, errored, or sent targets can be resent',
      },
      expected: /only failed, errored, or sent targets can be resent/,
      sessionExpired: false,
    },
    {
      label: '404',
      status: 404,
      body: { statusCode: 404, error: 'Not Found', message: 'no such target: failed-1' },
      expected: /no such target: failed-1/,
      sessionExpired: false,
    },
    {
      label: '401',
      status: 401,
      body: { statusCode: 401, error: 'Unauthorized', message: 'unauthorized' },
      expected: /luigi link/,
      sessionExpired: true,
    },
  ];

  for (const testCase of cases) {
    const { document, container } = pageFixture();
    const requests: RecordedRequest[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ url, init });
      if (url.endsWith('/resends')) {
        return jsonResponse(testCase.status, testCase.body);
      }
      return jsonResponse(200, detail());
    }) as typeof globalThis.fetch;
    const loaded = await mountInteractionDetailPage({
      ...asDom(document, container),
      adminRoot: '/admin',
      fetch: fetchImpl,
      location: { pathname: '/admin/interactions/interaction-1' },
    });
    assert.equal(loaded.ok, true, testCase.label);
    const button = byTag(rowWithAttr(container, 'tr', 'data-target-id', 'failed-1'), 'button')[0];
    assert.ok(button !== undefined, testCase.label);
    await button.click();

    assert.equal(requests.length, 2, `${testCase.label} does not refetch after a failed resend`);
    assert.equal(requests[1]?.url, '/admin/api/targets/failed-1/resends', testCase.label);
    const notice = noticeOf(container);
    assert.ok(notice !== undefined, testCase.label);
    assert.equal(notice.getAttribute('role'), 'alert', testCase.label);
    assert.match(notice.textContent, testCase.expected, testCase.label);
    if (testCase.sessionExpired) {
      assert.match(notice.className, /notice-session-expired/, testCase.label);
      assert.match(notice.textContent, /Session expired/i, testCase.label);
    } else {
      assert.match(notice.className, /notice-error/, testCase.label);
    }
    const row = rowWithAttr(container, 'tr', 'data-target-id', 'failed-1');
    assert.equal(cellText(row, 'state'), 'failed', `${testCase.label} keeps the last rendered state`);
    const currentButton = byTag(row, 'button')[0];
    assert.ok(currentButton !== undefined, testCase.label);
    assert.equal(currentButton.getAttribute('disabled'), null, `${testCase.label} re-enables the button`);
    assert.equal(currentButton.textContent.trim(), 'Resend', testCase.label);
  }
});

function buttonWithText(root: FakeElementNode, label: string): FakeElementNode | undefined {
  return byTag(root, 'button').find((button) => button.textContent.trim() === label);
}

async function waitUntil(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function sourcePage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'page-1',
    interactionId: 'interaction-1',
    opaqueId: 'opaque-1',
    state: 'live',
    tombstoneCause: null,
    localPath: '/i/opaque-1',
    publicUrl: 'https://public.example/i/opaque-1',
    createdAt: PUBLISHED,
    updatedAt: PUBLISHED,
    ...overrides,
  };
}

test('the detail offers Tombstone source page only for a live source page and never for a tombstone or missing page', async () => {
  const cases: readonly {
    readonly label: string;
    readonly sourcePage: Record<string, unknown> | null;
    readonly offered: boolean;
  }[] = [
    { label: 'live', sourcePage: sourcePage(), offered: true },
    {
      label: 'automatic tombstone',
      sourcePage: sourcePage({ state: 'tombstone', tombstoneCause: 'silo-deleted' }),
      offered: false,
    },
    {
      label: 'operator tombstone',
      sourcePage: sourcePage({ state: 'tombstone', tombstoneCause: 'operator' }),
      offered: false,
    },
    { label: 'page-less', sourcePage: null, offered: false },
  ];
  for (const testCase of cases) {
    const { document, container } = pageFixture();
    const fetched = recordingFetch(() =>
      jsonResponse(
        200,
        detail({
          sourcePage: testCase.sourcePage,
          targets: testCase.sourcePage === null ? [] : [target({ state: 'sent', resendLabel: 'Re-send anyway' })],
        }),
      ),
    );
    const result = await mountInteractionDetailPage({
      ...asDom(document, container),
      adminRoot: '/admin',
      fetch: fetched.fetchImpl,
      location: { pathname: '/admin/interactions/interaction-1' },
    });
    assert.equal(result.ok, true, testCase.label);
    assert.equal(
      buttonWithText(container, 'Tombstone source page') !== undefined,
      testCase.offered,
      testCase.label,
    );
    assert.equal(
      container.textContent.includes('Tombstone source page'),
      testCase.offered,
      testCase.label,
    );
    if (testCase.sourcePage !== null) {
      assert.ok(
        buttonWithText(container, 'Re-send anyway') !== undefined,
        `${testCase.label}: target resend remains available`,
      );
      assert.equal(
        result.detail.sourcePage?.tombstoneCause,
        testCase.sourcePage['tombstoneCause'],
        `${testCase.label}: tombstoneCause is parsed read-only`,
      );
    }
  }
});

test('Tombstone source page shows an inline 410 confirmation with the historical target count, and Cancel returns to the trigger without a request', async () => {
  const { document, container } = pageFixture();
  const fetched = recordingFetch(() =>
    jsonResponse(
      200,
      detail({
        targets: [target({ id: 'failed-1' }), target({ id: 'sent-2', state: 'sent', resendLabel: 'Re-send anyway' })],
      }),
    ),
  );
  const loaded = await mountInteractionDetailPage({
    ...asDom(document, container),
    adminRoot: '/admin',
    fetch: fetched.fetchImpl,
    location: { pathname: '/admin/interactions/interaction-1' },
  });
  assert.equal(loaded.ok, true);
  assert.equal(fetched.requests.length, 1);
  const trigger = buttonWithText(container, 'Tombstone source page');
  assert.ok(trigger !== undefined);
  assert.ok(trigger.className.split(/\s+/).includes('button-danger'));

  await trigger.click();
  assert.equal(fetched.requests.length, 1, 'opening the confirmation issues no request');
  const actions = oneByClass(container, 'tombstone-actions', 'tombstone action area');
  const confirmation = actions.textContent.replace(/\s+/g, ' ').trim();
  assert.match(confirmation, /410/);
  assert.match(confirmation, /2 historical targets/);
  const confirm = buttonWithText(actions, 'Confirm');
  const cancel = buttonWithText(actions, 'Cancel');
  assert.ok(confirm !== undefined && cancel !== undefined);
  assert.ok(confirm.className.split(/\s+/).includes('button-danger'));
  assert.ok(cancel.className.split(/\s+/).includes('button-secondary'));
  assert.equal(confirm.getAttribute('type'), 'submit');
  assert.equal(cancel.getAttribute('type'), 'submit');
  assert.equal(buttonWithText(actions, 'Tombstone source page'), undefined);
  assert.equal(byClass(container, 'notice').length, 0);
  assert.match(oneByClass(container, 'source-state', 'source state').textContent, /\(live\)/);

  await cancel.click();
  assert.equal(fetched.requests.length, 1, 'cancelling issues no request');
  assert.equal(buttonWithText(container, 'Confirm'), undefined);
  assert.ok(buttonWithText(container, 'Tombstone source page') !== undefined);
  assert.equal(oneByClass(container, 'source-state', 'source state').textContent.trim(), '(live)');
});

test('Confirm disables itself, sends DELETE, refetches the detail and only then renders the tombstone with a success notice', async () => {
  const { document, container } = pageFixture();
  const requests: RecordedRequest[] = [];
  const deleteResponse = deferred<Response>();
  const refetchedDetail = deferred<Response>();
  let detailCalls = 0;
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    if (url === '/luigi/admin/api/interactions/interaction-1') {
      detailCalls += 1;
      return Promise.resolve(
        detailCalls === 1
          ? jsonResponse(200, detail({ targets: [target(), target({ id: 'sent-2', state: 'sent', resendLabel: 'Re-send anyway' })] }))
          : refetchedDetail.promise,
      );
    }
    if (url === '/luigi/admin/api/source-pages/page-1') return deleteResponse.promise;
    return Promise.reject(new Error(`unexpected request ${url}`));
  }) as typeof globalThis.fetch;

  const loaded = await mountInteractionDetailPage({
    ...asDom(document, container),
    adminRoot: '/luigi/admin',
    fetch: fetchImpl,
    location: { pathname: '/luigi/admin/interactions/interaction-1' },
  });
  assert.equal(loaded.ok, true);
  const trigger = buttonWithText(container, 'Tombstone source page');
  assert.ok(trigger !== undefined);
  await trigger.click();
  const confirm = buttonWithText(container, 'Confirm');
  const cancel = buttonWithText(container, 'Cancel');
  assert.ok(confirm !== undefined && cancel !== undefined);

  const clickPromise = confirm.click();
  await waitUntil(() => requests.length === 2, 'the DELETE request');
  const deletion = requests[1];
  assert.ok(deletion !== undefined);
  assert.equal(deletion.url, '/luigi/admin/api/source-pages/page-1');
  assert.equal(deletion.init?.method, 'DELETE');
  assert.equal(deletion.init?.credentials, 'same-origin');
  assert.equal(deletion.init?.body, undefined);
  const headers = new Headers(deletion.init?.headers);
  assert.equal(headers.get('accept'), 'application/json');
  assert.equal(headers.get('content-type'), null);
  assert.equal(headers.get('authorization'), null);
  assert.equal(headers.get('cookie'), null);
  assert.notEqual(confirm.getAttribute('disabled'), null, 'Confirm is disabled in flight');
  assert.notEqual(cancel.getAttribute('disabled'), null, 'Cancel is disabled in flight');
  const loading = oneByClass(container, 'loading', 'tombstone loading state');
  assert.equal(loading.getAttribute('role'), 'status');
  assert.match(loading.textContent, /Tombstoning source page/);
  assert.equal(oneByClass(container, 'source-state', 'source state').textContent.trim(), '(live)');

  deleteResponse.resolve(
    jsonResponse(
      200,
      sourcePage({
        state: 'tombstone',
        tombstoneCause: 'operator',
        updatedAt: '2026-02-03T04:30:00.000Z',
      }),
    ),
  );
  await waitUntil(() => requests.length === 3, 'the detail refetch after DELETE');
  assert.equal(requests[2]?.url, '/luigi/admin/api/interactions/interaction-1');
  assert.equal(requests[2]?.init?.method, 'GET');
  assert.equal(
    oneByClass(container, 'source-state', 'source state').textContent.trim(),
    '(live)',
    'the client never renders the tombstone optimistically before the refetch resolves',
  );
  assert.equal(buttonWithText(container, 'Tombstone source page') !== undefined, false);

  refetchedDetail.resolve(
    jsonResponse(
      200,
      detail({
        sourcePage: sourcePage({ state: 'tombstone', tombstoneCause: 'operator' }),
        targets: [
          target({ state: 'sent', attempts: 2, resendLabel: 'Re-send anyway' }),
          target({ id: 'sent-2', state: 'sent', attempts: 2, resendLabel: 'Re-send anyway' }),
        ],
      }),
    ),
  );
  await clickPromise;

  assert.equal(oneByClass(container, 'source-state', 'source state').textContent.trim(), '(tombstone)');
  assert.equal(buttonWithText(container, 'Tombstone source page'), undefined);
  assert.equal(buttonWithText(container, 'Confirm'), undefined);
  const notice = noticeOf(container);
  assert.ok(notice !== undefined);
  assert.match(notice.className, /notice-success/);
  assert.equal(notice.getAttribute('role'), 'alert');
  assert.match(notice.textContent, /Source page tombstoned/);
  assert.match(notice.textContent, /2 historical targets/);
  assert.match(notice.textContent, /410/);
  assert.equal(byTag(container, 'button').filter((button) => button.textContent.trim() === 'Re-send anyway').length, 2);
});

test('a rejected operator tombstone shows the API or session-expired message, re-enables Confirm and Cancel and keeps the live detail without refetching', async () => {
  const cases: readonly {
    readonly label: string;
    readonly status: number;
    readonly body: unknown;
    readonly expected: RegExp;
    readonly sessionExpired: boolean;
  }[] = [
    {
      label: '409 API error',
      status: 409,
      body: { statusCode: 409, error: 'Conflict', message: 'the page could not be tombstoned right now' },
      expected: /the page could not be tombstoned right now/,
      sessionExpired: false,
    },
    {
      label: '401',
      status: 401,
      body: { statusCode: 401, error: 'Unauthorized', message: 'unauthorized' },
      expected: /luigi link/,
      sessionExpired: true,
    },
  ];
  for (const testCase of cases) {
    const { document, container } = pageFixture();
    const requests: RecordedRequest[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ url, init });
      if (url === '/admin/api/source-pages/page-1') {
        return jsonResponse(testCase.status, testCase.body);
      }
      return jsonResponse(200, detail({ targets: [target(), target({ id: 'sent-2', state: 'sent' })] }));
    }) as typeof globalThis.fetch;
    const loaded = await mountInteractionDetailPage({
      ...asDom(document, container),
      adminRoot: '/admin',
      fetch: fetchImpl,
      location: { pathname: '/admin/interactions/interaction-1' },
    });
    assert.equal(loaded.ok, true, testCase.label);
    const trigger = buttonWithText(container, 'Tombstone source page');
    assert.ok(trigger !== undefined, testCase.label);
    await trigger.click();
    const confirm = buttonWithText(container, 'Confirm');
    const cancel = buttonWithText(container, 'Cancel');
    assert.ok(confirm !== undefined && cancel !== undefined, testCase.label);
    await confirm.click();

    assert.equal(requests.length, 2, `${testCase.label}: no refetch after a failed DELETE`);
    assert.equal(requests[1]?.url, '/admin/api/source-pages/page-1', testCase.label);
    assert.equal(requests[1]?.init?.method, 'DELETE', testCase.label);
    const notice = noticeOf(container);
    assert.ok(notice !== undefined, testCase.label);
    assert.equal(notice.getAttribute('role'), 'alert', testCase.label);
    assert.match(notice.textContent, testCase.expected, testCase.label);
    if (testCase.sessionExpired) {
      assert.match(notice.className, /notice-session-expired/, testCase.label);
      assert.match(notice.textContent, /Session expired/i, testCase.label);
    } else {
      assert.match(notice.className, /notice-error/, testCase.label);
    }
    const currentConfirm = buttonWithText(container, 'Confirm');
    const currentCancel = buttonWithText(container, 'Cancel');
    assert.ok(currentConfirm !== undefined && currentCancel !== undefined, testCase.label);
    assert.equal(currentConfirm.getAttribute('disabled'), null, `${testCase.label}: Confirm is re-enabled`);
    assert.equal(currentCancel.getAttribute('disabled'), null, `${testCase.label}: Cancel is re-enabled`);
    assert.equal(oneByClass(container, 'source-state', 'source state').textContent.trim(), '(live)', testCase.label);
    assert.equal(byClass(container, 'loading').length, 0, `${testCase.label}: loading is cleared`);
  }
});

test('the Interactions list client mounts only interactions and leaves an extension history import mount untouched', async () => {
  const { document, container } = pageFixture();
  container.setAttribute('data-interactions-root', '');
  document.body.appendChild(container);
  const importRoot = document.createElement('section');
  importRoot.setAttribute('data-history-import-root', '');
  importRoot.setAttribute('data-import-collection', 'telegram/imports');
  document.body.appendChild(importRoot);
  const requests: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push(url);
    if (url === '/admin/api/interactions?scope=default') {
      return jsonResponse(200, { items: [], scope: 'default' });
    }
    if (url === '/admin/api/examined-interactions') {
      return jsonResponse(200, { items: [] });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as typeof globalThis.fetch;

  const mounted = await mountInteractionsListPage({
    document: document as unknown as AdminDomDocument,
    fetch: fetchImpl,
    location: { search: '' },
  });
  assert.deepEqual(mounted, { ok: true });
  assert.deepEqual(requests, [
    '/admin/api/interactions?scope=default',
    '/admin/api/examined-interactions',
  ]);
  assert.equal(importRoot.children.length, 0, 'the core Interactions client leaves extension mounts alone');
  assert.equal(importRoot.textContent, '');
});
