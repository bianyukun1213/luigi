import { test } from 'node:test';
import assert from 'node:assert/strict';

import { FakeDocument, FakeElementNode } from '../../support/doubles/fake-dom.ts';
import { SESSION_EXPIRED_MESSAGE } from '../../../src/http/client/shared.js';
import {
  emptyHistoryImportMessage,
  historyImportHeading,
  historyImportSuccessMessage,
  mountHistoryImport,
} from '../../../src/http/client/history-import.js';
import { mountInteractionsListPage } from '../../../src/http/client/interactions.js';

/**
 * Ticket 59: the bundle history import area rendered at the top of the
 * Interactions list page. The native module reads the connected accounts and
 * the import resource through the same-origin cookie, renders the preview
 * summary through DOM text APIs, commits only after an explicit confirmation
 * and refreshes the interaction collections only after a successful commit.
 */

const EXTENSION_ID = 'fake-ext';
const OTHER_EXTENSION_ID = 'other-ext';
const LABEL = 'Bundle App';
const COLLECTION = 'fake/imports';
const COMMAND = 'bundle-app';
const ADMIN_ROOT = '/luigi/admin';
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

interface FakeFile {
  readonly name: string;
  arrayBuffer(): Promise<ArrayBuffer>;
}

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

async function waitFor(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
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
  return findAll(root, (element) => element.className.split(/\s+/).includes(className));
}

function oneByClass(root: FakeElementNode, className: string, what: string): FakeElementNode {
  const found = byClass(root, className)[0];
  assert.ok(found !== undefined, `the ${what} element is rendered`);
  return found;
}

function byTag(root: FakeElementNode, tagName: string): FakeElementNode[] {
  return findAll(root, (element) => element.tagName === tagName);
}

function byAttr(root: FakeElementNode, attribute: string, value: string): FakeElementNode[] {
  return findAll(root, (element) => element.getAttribute(attribute) === value);
}

function definitions(container: FakeElementNode, className: string): Record<string, string> {
  const list = oneByClass(container, className, `${className} definitions`);
  const children = list.children;
  assert.equal(children.length % 2, 0, `${className} keeps dt/dd pairs`);
  const result: Record<string, string> = {};
  for (let index = 0; index < children.length; index += 2) {
    const term = children[index];
    const value = children[index + 1];
    assert.ok(term !== undefined && value !== undefined);
    assert.equal(term.tagName, 'dt');
    assert.equal(value.tagName, 'dd');
    result[term.textContent] = value.textContent;
  }
  return result;
}

function account(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'acct-1',
    extensionId: EXTENSION_ID,
    extensionName: LABEL,
    identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    connected: true,
    ...overrides,
  };
}

function previewResource(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'preview-1',
    accountId: 'acct-1',
    status: 'previewed',
    expiresAt: '2026-01-01T00:10:00.000Z',
    summary: {
      messages: 11,
      threads: 3,
      recognizedPosts: 4,
      directComments: 5,
      automaticForwardRoots: 2,
      nestedReplies: 1,
      ignored: 6,
      skippedExisting: 7,
      blocked: 8,
      sourcePagesToCreate: 9,
      targetsToCreate: 10,
      rangeCoverage: {
        requested: {
          since: 1_700_000_000,
          until: 1_700_086_400,
          minPostId: 12,
          maxPostId: 34,
        },
        coverage: {
          complete: true,
          oldestPostId: 13,
          newestPostId: 33,
          oldestPostAt: 1_700_001_234,
          newestPostAt: 1_700_080_000,
        },
      },
      avatarAvailability: { available: 3, none: 2, unavailable: 1, files: 2 },
    },
    ...overrides,
  };
}

function committedResource(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'preview-1',
    accountId: 'acct-1',
    status: 'committed',
    summary: {
      created: 3,
      skippedExisting: 4,
      blocked: 5,
      ignored: 6,
      sourcePagesCreated: 2,
      targetsQueued: 7,
    },
    ...overrides,
  };
}

function areaFixture(): { readonly document: FakeDocument; readonly container: FakeElementNode } {
  const document = new FakeDocument();
  const container = document.createElement('section');
  container.setAttribute('data-history-import-root', '');
  container.setAttribute('data-import-collection', COLLECTION);
  container.setAttribute('data-import-extension-id', EXTENSION_ID);
  container.setAttribute('data-import-label', LABEL);
  container.setAttribute('data-import-command', COMMAND);
  container.setAttribute('data-admin-root', ADMIN_ROOT);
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

function selectFile(fileInput: FakeElementNode, file: FakeFile): void {
  (fileInput as unknown as { files: ArrayLike<FakeFile> }).files = [file];
  fileInput.dispatchEvent('change');
}

function fakeFile(name: string, bytes: readonly number[]): FakeFile & { readonly bytes: Uint8Array } {
  const array = Uint8Array.from(bytes);
  const buffer = array.buffer.slice(array.byteOffset, array.byteOffset + array.byteLength);
  return {
    name,
    bytes: array,
    arrayBuffer: async () => buffer,
  };
}

interface AreaState {
  previewStatus: number;
  previewBody: unknown;
  commitStatus: number;
  commitBody: unknown;
}

function areaFetch(
  state: AreaState,
  options: {
    readonly accounts?: readonly Record<string, unknown>[];
    readonly requests?: RecordedRequest[];
  } = {},
): typeof globalThis.fetch {
  const accounts = options.accounts ?? [account()];
  const requests = options.requests ?? [];
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    if (url === `${ADMIN_ROOT}/api/silo-accounts`) {
      return jsonResponse(200, { items: accounts });
    }
    if (url.startsWith(`${ADMIN_ROOT}/api/${COLLECTION}?`)) {
      return jsonResponse(state.previewStatus, state.previewBody);
    }
    if (url === `${ADMIN_ROOT}/api/${COLLECTION}/preview-1/commits`) {
      return jsonResponse(state.commitStatus, state.commitBody);
    }
    return jsonResponse(500, { statusCode: 500, error: 'Unexpected', message: `unexpected ${url}` });
  }) as typeof globalThis.fetch;
}

async function mountArea(options: {
  readonly accounts?: readonly Record<string, unknown>[];
  readonly state?: Partial<AreaState>;
  readonly requests?: RecordedRequest[];
  readonly onCommitted?: (committed: unknown) => Promise<unknown> | unknown;
} = {}): Promise<{
  readonly document: FakeDocument;
  readonly container: FakeElementNode;
  readonly requests: RecordedRequest[];
  readonly state: AreaState;
  readonly result: { readonly ok: boolean; readonly error?: unknown };
}> {
  const fixture = areaFixture();
  const state: AreaState = {
    previewStatus: 201,
    previewBody: previewResource(),
    commitStatus: 200,
    commitBody: committedResource(),
    ...options.state,
  };
  const requests = options.requests ?? [];
  const fetchImpl = areaFetch(state, {
    ...(options.accounts === undefined ? {} : { accounts: options.accounts }),
    requests,
  });
  const result = await mountHistoryImport({
    ...asDom(fixture.document, fixture.container),
    fetch: fetchImpl,
    ...(options.onCommitted === undefined ? {} : { onCommitted: options.onCommitted }),
  });
  return { ...fixture, requests, state, result };
}

async function previewOnce(container: FakeElementNode, requests: RecordedRequest[]): Promise<void> {
  const fileInput = oneByClass(container, 'history-import-file', 'file input');
  selectFile(fileInput, fakeFile('bundle.zip', [0x50, 0x4b, 0x03, 0x04, 1, 2, 3]));
  const before = requests.length;
  await oneByClass(container, 'history-import-preview-button', 'preview button').click();
  assert.equal(requests.length, before + 1, 'one preview request was sent');
  assert.equal(byClass(container, 'history-import-summary').length, 1, 'a preview summary is rendered');
}

test('the history import area shows the empty state and no upload controls when no connected account of its extension exists', async () => {
  const fixture = areaFixture();
  const fetched = recordingFetch(() =>
    jsonResponse(200, {
      items: [
        account({
          id: 'other-1',
          extensionId: OTHER_EXTENSION_ID,
          identity: { accountId: '@other@fake.example', displayName: 'Other' },
        }),
        account({ id: 'disconnected-1', connected: false }),
      ],
    }),
  );
  const result = await mountHistoryImport({
    ...asDom(fixture.document, fixture.container),
    fetch: fetched.fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(fetched.requests.length, 1);
  const request = fetched.requests[0];
  assert.ok(request !== undefined);
  assert.equal(request.url, `${ADMIN_ROOT}/api/silo-accounts`);
  assert.equal(request.init?.method, 'GET');
  assert.equal(request.init?.credentials, 'same-origin');
  const headers = new Headers(request.init?.headers);
  assert.equal(headers.get('accept'), 'application/json');
  assert.equal(headers.get('authorization'), null);
  assert.equal(headers.get('cookie'), null);

  assert.equal(
    byTag(fixture.container, 'h2')[0]?.textContent,
    historyImportHeading(LABEL),
    'the heading names the import extension from its shell metadata',
  );
  const empty = oneByClass(fixture.container, 'history-import-empty', 'empty-state message');
  assert.equal(empty.textContent, emptyHistoryImportMessage(LABEL, COMMAND));
  assert.match(empty.textContent, /No connected Bundle App account/);
  assert.ok(empty.textContent.includes('luigi connect bundle-app'));
  assert.equal(fixture.container.textContent.includes('Other'), false, 'other extensions are not offered');
  assert.equal(fixture.container.textContent.includes('@alice@fake.example'), false);
  assert.equal(byTag(fixture.container, 'select').length, 0, 'no account selector without a connected account');
  assert.equal(byTag(fixture.container, 'input').length, 0, 'no file input without a connected account');
  assert.equal(byTag(fixture.container, 'button').length, 0, 'no upload button without a connected account');
  assert.equal(fixture.document.createdTags.includes('select'), false);
  assert.equal(fixture.document.createdTags.includes('input'), false);
  assert.equal(fixture.document.createdTags.includes('button'), false);
});

test('the history import area shows loading while accounts load and defaults the single connected account of its extension', async () => {
  const fixture = areaFixture();
  const pending = deferred<Response>();
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return await pending.promise;
  }) as typeof globalThis.fetch;
  const promise = mountHistoryImport({
    ...asDom(fixture.document, fixture.container),
    fetch: fetchImpl,
  });
  const loading = oneByClass(fixture.container, 'loading', 'accounts loading placeholder');
  assert.match(loading.textContent, /Loading/);
  assert.equal(loading.getAttribute('role'), 'status');
  assert.equal(calls, 1);

  pending.resolve(
    jsonResponse(200, {
      items: [
        account(),
        account({
          id: 'other-1',
          extensionId: OTHER_EXTENSION_ID,
          identity: { accountId: '@other@fake.example', displayName: 'Other' },
        }),
        account({ id: 'off-1', connected: false }),
      ],
    }),
  );
  const result = await promise;
  assert.equal(result.ok, true);

  const select = oneByClass(fixture.container, 'history-import-account', 'account selector');
  assert.equal(select.tagName, 'select');
  assert.equal(select.value, 'acct-1', 'a single connected account is selected by default');
  assert.equal(byClass(fixture.container, 'history-import-empty').length, 0);
  const options = byTag(select, 'option');
  assert.deepEqual(
    options.map((option) => option.value),
    ['acct-1'],
    'other extensions and disconnected accounts are excluded',
  );
  const firstOption = options[0];
  assert.ok(firstOption !== undefined);
  assert.equal(firstOption.children.length, 0, 'the option label is a text node');
  assert.ok(firstOption.textContent.includes('Alice'));
  assert.ok(firstOption.textContent.includes('@alice@fake.example'));

  const fileInput = oneByClass(fixture.container, 'history-import-file', 'file input');
  assert.equal(fileInput.getAttribute('type'), 'file');
  assert.match(fileInput.getAttribute('accept') ?? '', /\.zip/);
  const previewButton = oneByClass(fixture.container, 'history-import-preview-button', 'preview button');
  assert.notEqual(previewButton.getAttribute('disabled'), null, 'Preview waits for a bundle file');
  assert.equal(select.getAttribute('disabled'), null);

  selectFile(fileInput, fakeFile('snapshot.zip', [1, 2, 3]));
  assert.equal(previewButton.getAttribute('disabled'), null, 'the account and file enable Preview');
  assert.equal(
    oneByClass(fixture.container, 'history-import-file-name', 'selected file name').textContent,
    'snapshot.zip',
  );
});

test('multiple connected accounts require an explicit selection and untrusted account and file text stays literal', async () => {
  const attack = '"><img src=x onerror=alert(1)><script>alert(2)</script>';
  const fixture = areaFixture();
  const fetched = recordingFetch(() =>
    jsonResponse(200, {
      items: [
        account({
          id: 'acct-1',
          identity: { accountId: `id-${attack}`, displayName: `name-${attack}` },
        }),
        account({
          id: 'acct-2',
          identity: { accountId: '@carol@fake.example', displayName: 'Carol' },
        }),
      ],
    }),
  );
  const result = await mountHistoryImport({
    ...asDom(fixture.document, fixture.container),
    fetch: fetched.fetchImpl,
  });
  assert.equal(result.ok, true);

  const select = oneByClass(fixture.container, 'history-import-account', 'account selector');
  assert.equal(select.value, '', 'multiple accounts start without a selection');
  const options = byTag(select, 'option');
  assert.equal(options.length, 3, 'a placeholder precedes the two connected accounts');
  assert.equal(options[0]?.value, '');
  assert.match(options[0]?.textContent ?? '', /Select an account/i);

  const hostileOption = options.find((option) => option.value === 'acct-1');
  assert.ok(hostileOption !== undefined);
  assert.ok(hostileOption.textContent.includes(`name-${attack}`));
  assert.ok(hostileOption.textContent.includes(`id-${attack}`));
  assert.equal(hostileOption.children.length, 0, 'hostile account text creates no elements');

  const fileInput = oneByClass(fixture.container, 'history-import-file', 'file input');
  const previewButton = oneByClass(fixture.container, 'history-import-preview-button', 'preview button');
  selectFile(fileInput, fakeFile(`file-${attack}.zip`, [9, 8, 7]));
  assert.notEqual(
    previewButton.getAttribute('disabled'),
    null,
    'a bundle file alone cannot preview until an account is chosen',
  );
  const fileName = oneByClass(fixture.container, 'history-import-file-name', 'selected file name');
  assert.equal(fileName.textContent, `file-${attack}.zip`);
  assert.equal(fileName.children.length, 0, 'the file name is a text node');

  select.value = 'acct-2';
  select.dispatchEvent('change');
  assert.equal(previewButton.getAttribute('disabled'), null, 'an explicit account enables Preview');

  select.value = 'acct-1';
  select.dispatchEvent('change');
  assert.equal(previewButton.getAttribute('disabled'), null, 'switching accounts keeps Preview available');
  assert.equal(fixture.document.createdTags.includes('img'), false, 'hostile text creates no image element');
  assert.equal(fixture.document.createdTags.includes('script'), false, 'hostile text creates no script element');
  assert.equal(byTag(fixture.container, 'img').length, 0);
  assert.equal(byTag(fixture.container, 'script').length, 0);
});

test('Preview uploads the raw zip with the same-origin cookie and renders the full truthful summary', async () => {
  const fixture = areaFixture();
  const requests: RecordedRequest[] = [];
  const previewResponse = deferred<Response>();
  let accountsCalls = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    if (url === `${ADMIN_ROOT}/api/silo-accounts`) {
      accountsCalls += 1;
      return jsonResponse(200, { items: [account()] });
    }
    if (url.startsWith(`${ADMIN_ROOT}/api/${COLLECTION}?`)) {
      return await previewResponse.promise;
    }
    return jsonResponse(500, { message: `unexpected ${url}` });
  }) as typeof globalThis.fetch;

  const result = await mountHistoryImport({
    ...asDom(fixture.document, fixture.container),
    fetch: fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(accountsCalls, 1);

  const select = oneByClass(fixture.container, 'history-import-account', 'account selector');
  const fileInput = oneByClass(fixture.container, 'history-import-file', 'file input');
  const previewButton = oneByClass(fixture.container, 'history-import-preview-button', 'preview button');
  const file = fakeFile('bundle.zip', [0x50, 0x4b, 0x03, 0x04, 0, 1, 2, 250]);
  selectFile(fileInput, file);
  assert.equal(select.value, 'acct-1');

  const clickPromise = previewButton.click();
  await waitFor(() => requests.length === 2, 'the preview upload request');
  const upload = requests[1];
  assert.ok(upload !== undefined);
  assert.equal(upload.url, `${ADMIN_ROOT}/api/${COLLECTION}?accountId=acct-1`);
  assert.equal(upload.init?.method, 'POST');
  assert.equal(upload.init?.credentials, 'same-origin');
  const headers = new Headers(upload.init?.headers);
  assert.equal(headers.get('accept'), 'application/json');
  assert.equal(headers.get('content-type'), 'application/zip');
  assert.equal(headers.get('authorization'), null);
  assert.equal(headers.get('cookie'), null);
  const body = upload.init?.body;
  assert.ok(body instanceof ArrayBuffer, 'the raw request body is the file bytes');
  assert.deepEqual(Array.from(new Uint8Array(body)), Array.from(file.bytes));

  assert.notEqual(previewButton.getAttribute('disabled'), null, 'Preview is disabled during the upload');
  assert.notEqual(select.getAttribute('disabled'), null, 'the account selector is locked during the upload');
  assert.notEqual(fileInput.getAttribute('disabled'), null, 'the file input is locked during the upload');
  const status = oneByClass(fixture.container, 'history-import-status', 'request status');
  const loadingText = oneByClass(status, 'loading', 'upload loading placeholder');
  assert.equal(loadingText.getAttribute('role'), 'status');
  assert.match(loadingText.textContent, /preview|upload/i);
  assert.equal(byClass(fixture.container, 'history-import-summary').length, 0, 'no preview before the response');
  assert.equal(byClass(fixture.container, 'history-import-confirm').length, 0);

  previewResponse.resolve(jsonResponse(201, previewResource()));
  await clickPromise;

  assert.equal(requests.length, 2, 'preview sends no other request');
  assert.deepEqual(definitions(fixture.container, 'history-import-summary'), {
    Messages: '11',
    Threads: '3',
    'Recognised channel posts': '4',
    'Direct comments': '5',
    'Automatic forward roots': '2',
    'Nested replies': '1',
    'Skipped existing': '7',
    Ignored: '6',
    Blocked: '8',
    'Source pages to create': '9',
    'Targets to create': '10',
  });

  const range = definitions(fixture.container, 'history-import-range');
  const sinceIso = new Date(1_700_000_000 * 1000).toISOString();
  const untilIso = new Date(1_700_086_400 * 1000).toISOString();
  assert.equal(range['Since'], `1700000000 (${localTime(sinceIso)})`);
  assert.equal(range['Until'], `1700086400 (${localTime(untilIso)})`);
  assert.equal(range['Min post id'], '12');
  assert.equal(range['Max post id'], '34');
  const rangeTimes = byTag(
    oneByClass(fixture.container, 'history-import-range', 'requested range definitions'),
    'time',
  );
  const sinceTime = rangeTimes.find((element) => element.getAttribute('datetime') === sinceIso);
  assert.ok(sinceTime !== undefined, 'the requested start is a truthful time element');
  assert.equal(sinceTime.getAttribute('title'), sinceIso);

  const coverage = definitions(fixture.container, 'history-import-coverage');
  assert.equal(coverage['Complete'], 'yes');
  assert.equal(coverage['Oldest post id'], '13');
  assert.equal(coverage['Newest post id'], '33');
  assert.equal(
    coverage['Oldest post at'],
    `1700001234 (${localTime(new Date(1_700_001_234 * 1000).toISOString())})`,
  );
  assert.equal(
    coverage['Newest post at'],
    `1700080000 (${localTime(new Date(1_700_080_000 * 1000).toISOString())})`,
  );

  assert.deepEqual(definitions(fixture.container, 'history-import-avatars'), {
    Available: '3',
    None: '2',
    Unavailable: '1',
    Files: '2',
  });

  const meta = oneByClass(fixture.container, 'history-import-preview-meta', 'preview metadata');
  assert.ok(meta.textContent.includes('preview-1'));
  assert.ok(meta.textContent.includes('Alice'));
  assert.ok(meta.textContent.includes('@alice@fake.example'));
  const expires = byTag(meta, 'time').find(
    (element) => element.getAttribute('datetime') === '2026-01-01T00:10:00.000Z',
  );
  assert.ok(expires !== undefined, 'the preview expiry is rendered as a time element');
  assert.equal(expires.getAttribute('title'), '2026-01-01T00:10:00.000Z');
  assert.equal(expires.textContent, localTime('2026-01-01T00:10:00.000Z'));

  const confirm = oneByClass(fixture.container, 'history-import-confirm', 'confirm button');
  const cancel = oneByClass(fixture.container, 'history-import-cancel', 'cancel button');
  assert.equal(confirm.getAttribute('disabled'), null);
  assert.equal(cancel.getAttribute('disabled'), null);
  assert.equal(previewButton.getAttribute('disabled'), null);
  assert.equal(select.getAttribute('disabled'), null);
  assert.equal(fileInput.getAttribute('disabled'), null);
  assert.equal(byClass(status, 'loading').length, 0, 'the loading state is cleared');
  assert.ok(confirm.textContent.trim().length > 0);
  assert.equal(cancel.textContent.trim(), 'Cancel');
});

test('preview metadata from the service is rendered through DOM text APIs even when hostile', async () => {
  const attack = '"><img src=x onerror=alert(1)><script>alert(2)</script>';
  const fixture = areaFixture();
  const preview = previewResource({
    id: `preview-${attack}`,
    expiresAt: `expiry-${attack}`,
  });
  const fetched = recordingFetch((url) => {
    if (url === `${ADMIN_ROOT}/api/silo-accounts`) {
      return jsonResponse(200, {
        items: [
          account({
            identity: { accountId: `acct-id-${attack}`, displayName: `Display-${attack}` },
          }),
        ],
      });
    }
    return jsonResponse(201, preview);
  });
  const result = await mountHistoryImport({
    ...asDom(fixture.document, fixture.container),
    fetch: fetched.fetchImpl,
  });
  assert.equal(result.ok, true);
  selectFile(
    oneByClass(fixture.container, 'history-import-file', 'file input'),
    fakeFile(`file-${attack}.zip`, [1, 2, 3]),
  );
  await oneByClass(fixture.container, 'history-import-preview-button', 'preview button').click();

  assert.ok(fixture.container.textContent.includes(`preview-${attack}`), 'the hostile preview id stays literal');
  assert.ok(fixture.container.textContent.includes(`expiry-${attack}`), 'the hostile expiry stays literal');
  assert.ok(fixture.container.textContent.includes(`Display-${attack}`), 'the hostile display name stays literal');
  assert.ok(fixture.container.textContent.includes(`acct-id-${attack}`), 'the hostile identity stays literal');
  assert.ok(fixture.container.textContent.includes(`file-${attack}.zip`), 'the hostile file name stays literal');
  const metaCode = byTag(fixture.container, 'code').find((element) => element.textContent.includes('onerror'));
  assert.ok(metaCode !== undefined, 'the hostile preview id is a code text node');
  assert.equal(metaCode.children.length, 0);
  const metaTime = byTag(fixture.container, 'time').find((element) => element.textContent.includes('onerror'));
  assert.ok(metaTime !== undefined, 'the hostile expiry is a time text node');
  assert.equal(metaTime.children.length, 0);
  assert.equal(byTag(fixture.container, 'img').length, 0, 'hostile markup creates no image element');
  assert.equal(byTag(fixture.container, 'script').length, 0, 'hostile markup creates no script element');
  assert.equal(fixture.document.createdTags.includes('img'), false);
  assert.equal(fixture.document.createdTags.includes('script'), false);
  assert.equal(
    definitions(fixture.container, 'history-import-summary')['Messages'],
    '11',
    'the numeric summary stays truthful alongside hostile text',
  );
});

test('Confirm commits the preview, awaits the interactions refresh and only then shows the queued-target success notice', async () => {
  const commitResponse = deferred<Response>();
  const refresh = deferred<void>();
  let committedCalls = 0;
  let receivedCommitted: unknown;
  const fixture = areaFixture();
  const state: AreaState = {
    previewStatus: 201,
    previewBody: previewResource(),
    commitStatus: 200,
    commitBody: committedResource(),
  };
  const requests: RecordedRequest[] = [];
  const baseFetch = areaFetch(state, { requests });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === `${ADMIN_ROOT}/api/${COLLECTION}/preview-1/commits`) {
      requests.push({ url, init });
      return await commitResponse.promise;
    }
    return await baseFetch(input, init);
  }) as typeof globalThis.fetch;
  const mounted = await mountHistoryImport({
    ...asDom(fixture.document, fixture.container),
    fetch: fetchImpl,
    onCommitted: (committed) => {
      committedCalls += 1;
      receivedCommitted = committed;
      return refresh.promise;
    },
  });
  assert.equal(mounted.ok, true);
  const area = fixture.container;
  const fileInput = oneByClass(area, 'history-import-file', 'file input');
  selectFile(fileInput, fakeFile('bundle.zip', [0x50, 0x4b, 0x03, 0x04]));
  const previewButton = oneByClass(area, 'history-import-preview-button', 'preview button');
  await previewButton.click();
  assert.equal(byClass(area, 'history-import-summary').length, 1);

  const confirm = oneByClass(area, 'history-import-confirm', 'confirm button');
  const cancel = oneByClass(area, 'history-import-cancel', 'cancel button');
  const select = oneByClass(area, 'history-import-account', 'account selector');

  const confirmClick = confirm.click();
  await waitFor(() => requests.length === 3, 'the commit request');
  const commitRequest = requests[2];
  assert.ok(commitRequest !== undefined);
  assert.equal(commitRequest.url, `${ADMIN_ROOT}/api/${COLLECTION}/preview-1/commits`);
  assert.equal(commitRequest.init?.method, 'POST');
  assert.equal(commitRequest.init?.credentials, 'same-origin');
  const commitHeaders = new Headers(commitRequest.init?.headers);
  assert.equal(commitHeaders.get('accept'), 'application/json');
  assert.equal(commitHeaders.get('content-type'), null);
  assert.equal(commitHeaders.get('authorization'), null);
  assert.equal(commitHeaders.get('cookie'), null);
  assert.equal(commitRequest.init?.body, undefined);

  assert.notEqual(confirm.getAttribute('disabled'), null, 'Confirm is disabled while committing');
  assert.notEqual(cancel.getAttribute('disabled'), null, 'Cancel is disabled while committing');
  assert.notEqual(previewButton.getAttribute('disabled'), null, 'Preview is disabled while committing');
  assert.notEqual(select.getAttribute('disabled'), null);
  assert.notEqual(fileInput.getAttribute('disabled'), null);
  const status = oneByClass(area, 'history-import-status', 'request status');
  const loading = oneByClass(status, 'loading', 'commit loading placeholder');
  assert.equal(loading.getAttribute('role'), 'status');
  assert.match(loading.textContent, /commit/i);
  assert.equal(committedCalls, 0, 'the interactions refresh waits for the commit response');
  assert.equal(byClass(area, 'history-import-summary').length, 1, 'no optimistic preview removal');
  assert.equal(byClass(area, 'notice-success').length, 0);

  commitResponse.resolve(jsonResponse(200, committedResource()));
  await waitFor(() => committedCalls === 1, 'the interactions refresh callback');
  assert.equal(byClass(area, 'notice-success').length, 0, 'the success notice waits for the refresh');
  const refreshing = oneByClass(status, 'loading', 'refresh loading placeholder');
  assert.match(refreshing.textContent, /refresh/i);

  refresh.resolve();
  await confirmClick;

  assert.equal(committedCalls, 1);
  const committedSummary = (receivedCommitted as { summary?: Record<string, unknown> } | undefined)
    ?.summary;
  assert.deepEqual(committedSummary, {
    created: 3,
    skippedExisting: 4,
    blocked: 5,
    ignored: 6,
    sourcePagesCreated: 2,
    targetsQueued: 7,
  });
  assert.equal(byClass(area, 'history-import-summary').length, 0, 'the consumed preview is removed');
  assert.equal(byClass(area, 'history-import-confirm').length, 0);
  assert.equal(byClass(area, 'history-import-cancel').length, 0);
  const notice = oneByClass(area, 'notice-success', 'success notice');
  assert.equal(notice.getAttribute('role'), 'alert');
  assert.match(notice.textContent, /Import committed/);
  assert.ok(notice.textContent.includes(historyImportSuccessMessage({
    created: 3,
    skippedExisting: 4,
    blocked: 5,
    ignored: 6,
    sourcePagesCreated: 2,
    targetsQueued: 7,
  })));
  assert.match(notice.textContent, /queued 7 target\(s\)/);
  assert.match(notice.textContent, /Created 3 interaction/);
  assert.match(notice.textContent, /skipped 4 existing/);
  assert.match(notice.textContent, /blocked 5/);
  assert.match(notice.textContent, /ignored 6/);
  assert.match(notice.textContent, /created 2 source page/);
  assert.equal(previewButton.getAttribute('disabled'), null, 'Preview is usable again');
  assert.equal(select.getAttribute('disabled'), null);
  assert.equal(fileInput.getAttribute('disabled'), null);
  assert.equal(select.value, 'acct-1', 'the selected account is preserved');
  assert.equal(
    oneByClass(area, 'history-import-file-name', 'selected file name').textContent,
    'bundle.zip',
    'the selected file is preserved',
  );
  assert.equal(byClass(status, 'loading').length, 0, 'the loading state is cleared');
});

test('Cancel discards the preview in the UI without sending a commit and preserves the selection', async () => {
  const fixture = await mountArea();
  await previewOnce(fixture.container, fixture.requests);
  const before = fixture.requests.length;
  const select = oneByClass(fixture.container, 'history-import-account', 'account selector');
  await oneByClass(fixture.container, 'history-import-cancel', 'cancel button').click();
  assert.equal(fixture.requests.length, before, 'Cancel sends no request');
  assert.equal(byClass(fixture.container, 'history-import-summary').length, 0, 'the preview is discarded');
  assert.equal(byClass(fixture.container, 'history-import-confirm').length, 0);
  assert.equal(byClass(fixture.container, 'notice').length, 0);
  assert.equal(select.value, 'acct-1', 'the account stays selected');
  assert.equal(
    oneByClass(fixture.container, 'history-import-file-name', 'selected file name').textContent,
    'bundle.zip',
    'the file stays selected',
  );
  const previewButton = oneByClass(fixture.container, 'history-import-preview-button', 'preview button');
  assert.equal(previewButton.getAttribute('disabled'), null);

  fixture.state.previewStatus = 201;
  fixture.state.previewBody = previewResource({ id: 'preview-2' });
  await previewButton.click();
  assert.equal(fixture.requests.length, before + 1, 'a fresh Preview upload works after Cancel');
  assert.equal(byClass(fixture.container, 'history-import-summary').length, 1);
  assert.equal(byClass(fixture.container, 'history-import-confirm').length, 1);
});

test('a rejected preview shows the API message and keeps the selected account and file for a retry', async () => {
  const fixture = await mountArea();
  const previewButton = oneByClass(fixture.container, 'history-import-preview-button', 'preview button');
  const fileInput = oneByClass(fixture.container, 'history-import-file', 'file input');
  const select = oneByClass(fixture.container, 'history-import-account', 'account selector');
  selectFile(fileInput, fakeFile('bundle.zip', [1, 2, 3]));
  fixture.state.previewStatus = 400;
  fixture.state.previewBody = {
    statusCode: 400,
    error: 'Bad Request',
    message: 'the bundle manifest is malformed: unsupported version',
  };
  await previewButton.click();

  assert.equal(fixture.requests.length, 2);
  const notice = oneByClass(fixture.container, 'notice-error', 'preview error notice');
  assert.equal(notice.getAttribute('role'), 'alert');
  assert.ok(notice.textContent.includes('the bundle manifest is malformed: unsupported version'));
  assert.equal(byClass(fixture.container, 'history-import-summary').length, 0);
  assert.equal(byClass(fixture.container, 'history-import-confirm').length, 0);
  assert.equal(select.value, 'acct-1');
  assert.equal(select.getAttribute('disabled'), null);
  assert.equal(fileInput.getAttribute('disabled'), null);
  assert.equal(previewButton.getAttribute('disabled'), null, 'Preview is available for a retry');
  assert.equal(
    oneByClass(fixture.container, 'history-import-file-name', 'selected file name').textContent,
    'bundle.zip',
  );
  assert.equal(byClass(oneByClass(fixture.container, 'history-import-status', 'status'), 'loading').length, 0);

  fixture.state.previewStatus = 201;
  fixture.state.previewBody = previewResource();
  await previewButton.click();
  assert.equal(fixture.requests.length, 3);
  assert.equal(byClass(fixture.container, 'history-import-summary').length, 1);
  assert.equal(byClass(fixture.container, 'notice-error').length, 0, 'the old error notice is cleared');
  const last = fixture.requests[2];
  assert.ok(last !== undefined);
  assert.equal(last.url, `${ADMIN_ROOT}/api/${COLLECTION}?accountId=acct-1`);
});

test('a malformed preview resource shows an error message and restores the controls', async () => {
  const fixture = await mountArea();
  fixture.state.previewStatus = 201;
  fixture.state.previewBody = { id: 42, summary: 'not-an-object' };
  const previewButton = oneByClass(fixture.container, 'history-import-preview-button', 'preview button');
  selectFile(oneByClass(fixture.container, 'history-import-file', 'file input'), fakeFile('bundle.zip', [1]));
  await previewButton.click();
  const notice = oneByClass(fixture.container, 'notice-error', 'error notice');
  assert.match(notice.textContent, /invalid history import preview/);
  assert.equal(byClass(fixture.container, 'history-import-summary').length, 0);
  assert.equal(previewButton.getAttribute('disabled'), null);
  assert.equal(fixture.state.commitStatus, 200);
});

test('commit conflicts and expired previews show the API message and allow a fresh preview with the preserved selection', async () => {
  const cases: readonly { readonly label: string; readonly status: number; readonly message: string }[] = [
    {
      label: '409 already committed',
      status: 409,
      message: 'bundle import preview-1 was already committed',
    },
    {
      label: '404 expired preview',
      status: 404,
      message: 'bundle import preview-1 expired; upload the bundle again to preview it',
    },
  ];
  for (const testCase of cases) {
    let committedCalls = 0;
    const fixture = await mountArea({
      onCommitted: () => {
        committedCalls += 1;
      },
    });
    assert.equal(fixture.result.ok, true, testCase.label);
    const area = fixture.container;
    const select = oneByClass(area, 'history-import-account', 'account selector');
    const fileInput = oneByClass(area, 'history-import-file', 'file input');
    const previewButton = oneByClass(area, 'history-import-preview-button', 'preview button');
    selectFile(fileInput, fakeFile('bundle.zip', [0x50, 0x4b, 0x03, 0x04]));
    await previewButton.click();
    assert.equal(byClass(area, 'history-import-summary').length, 1, testCase.label);
    const previewRequestsBefore = fixture.requests.filter((request) =>
      request.url.startsWith(`${ADMIN_ROOT}/api/${COLLECTION}?`),
    ).length;
    assert.equal(previewRequestsBefore, 1, testCase.label);

    fixture.state.commitStatus = testCase.status;
    fixture.state.commitBody = {
      statusCode: testCase.status,
      error: 'Error',
      message: testCase.message,
    };
    await oneByClass(area, 'history-import-confirm', 'confirm button').click();
    assert.equal(committedCalls, 0, `${testCase.label}: no interactions refresh is requested`);
    assert.equal(
      fixture.requests.at(-1)?.url,
      `${ADMIN_ROOT}/api/${COLLECTION}/preview-1/commits`,
      testCase.label,
    );
    const notice = oneByClass(area, 'notice-error', 'commit error notice');
    assert.equal(notice.getAttribute('role'), 'alert');
    assert.ok(notice.textContent.includes(testCase.message), testCase.label);
    assert.equal(byClass(area, 'history-import-summary').length, 0, `${testCase.label}: stale preview is dropped`);
    assert.equal(byClass(area, 'history-import-confirm').length, 0, testCase.label);
    assert.equal(previewButton.getAttribute('disabled'), null, `${testCase.label}: Preview is available`);
    assert.equal(select.value, 'acct-1', `${testCase.label}: account preserved`);
    assert.equal(select.getAttribute('disabled'), null);
    assert.equal(fileInput.getAttribute('disabled'), null);
    assert.equal(
      oneByClass(area, 'history-import-file-name', 'selected file name').textContent,
      'bundle.zip',
      `${testCase.label}: file preserved`,
    );

    await previewButton.click();
    assert.equal(byClass(area, 'history-import-summary').length, 1, testCase.label);
    assert.equal(byClass(area, 'history-import-confirm').length, 1, testCase.label);
  }
});

test('401 responses at the accounts, preview and commit steps show the shared session-expired notice', async () => {
  const unauthorized = () =>
    jsonResponse(401, { statusCode: 401, error: 'Unauthorized', message: 'unauthorized' });

  const accountsFixture = areaFixture();
  const accountsFetch = recordingFetch(() => unauthorized());
  const accountsResult = await mountHistoryImport({
    ...asDom(accountsFixture.document, accountsFixture.container),
    fetch: accountsFetch.fetchImpl,
  });
  assert.equal(accountsResult.ok, false);
  const accountsNotice = oneByClass(
    accountsFixture.container,
    'notice-session-expired',
    'session notice',
  );
  assert.equal(accountsNotice.getAttribute('role'), 'alert');
  assert.equal(accountsNotice.textContent.includes(SESSION_EXPIRED_MESSAGE), true);
  assert.match(accountsNotice.textContent, /luigi link/);
  assert.equal(byTag(accountsFixture.container, 'select').length, 0);

  const previewFixture = areaFixture();
  const previewFetch = recordingFetch((url) =>
    url === `${ADMIN_ROOT}/api/silo-accounts`
      ? jsonResponse(200, { items: [account()] })
      : unauthorized(),
  );
  const previewResult = await mountHistoryImport({
    ...asDom(previewFixture.document, previewFixture.container),
    fetch: previewFetch.fetchImpl,
  });
  assert.equal(previewResult.ok, true);
  const previewSelect = oneByClass(previewFixture.container, 'history-import-account', 'account selector');
  const previewFile = oneByClass(previewFixture.container, 'history-import-file', 'file input');
  const previewButton = oneByClass(previewFixture.container, 'history-import-preview-button', 'preview button');
  selectFile(previewFile, fakeFile('bundle.zip', [1, 2, 3]));
  await previewButton.click();
  const previewNotice = oneByClass(previewFixture.container, 'notice-session-expired', 'session notice');
  assert.equal(previewNotice.textContent.includes(SESSION_EXPIRED_MESSAGE), true);
  assert.match(previewNotice.textContent, /luigi link/);
  assert.equal(previewSelect.value, 'acct-1');
  assert.equal(previewSelect.getAttribute('disabled'), null);
  assert.equal(previewFile.getAttribute('disabled'), null);
  assert.equal(
    oneByClass(previewFixture.container, 'history-import-file-name', 'selected file name').textContent,
    'bundle.zip',
  );
  assert.equal(byClass(previewFixture.container, 'history-import-summary').length, 0);

  const commitFixture = await mountArea();
  await previewOnce(commitFixture.container, commitFixture.requests);
  commitFixture.state.commitStatus = 401;
  commitFixture.state.commitBody = {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  };
  await oneByClass(commitFixture.container, 'history-import-confirm', 'confirm button').click();
  const commitNotice = oneByClass(commitFixture.container, 'notice-session-expired', 'session notice');
  assert.equal(commitNotice.textContent.includes(SESSION_EXPIRED_MESSAGE), true);
  assert.match(commitNotice.textContent, /luigi link/);
  assert.equal(byClass(commitFixture.container, 'notice-success').length, 0);
  assert.equal(
    byClass(commitFixture.container, 'history-import-summary').length,
    1,
    'a recoverable preview stays after a 401 commit',
  );
  assert.equal(
    oneByClass(commitFixture.container, 'history-import-confirm', 'confirm button').getAttribute('disabled'),
    null,
  );
  assert.equal(
    oneByClass(commitFixture.container, 'history-import-account', 'account selector').value,
    'acct-1',
  );
});

function listPageFixture(document: FakeDocument): {
  readonly main: FakeElementNode;
  readonly importRoot: FakeElementNode;
  readonly listRoot: FakeElementNode;
} {
  const main = document.createElement('main');
  main.setAttribute('data-admin-root', ADMIN_ROOT);
  document.body.appendChild(main);
  const importRoot = document.createElement('section');
  importRoot.setAttribute('data-history-import-root', '');
  importRoot.setAttribute('data-import-collection', COLLECTION);
  importRoot.setAttribute('data-import-extension-id', EXTENSION_ID);
  importRoot.setAttribute('data-import-label', LABEL);
  importRoot.setAttribute('data-import-command', COMMAND);
  main.appendChild(importRoot);
  const listRoot = document.createElement('div');
  listRoot.setAttribute('data-interactions-root', '');
  main.appendChild(listRoot);
  return { main, importRoot, listRoot };
}

test('a 401 while refetching interactions after a commit shows the session-expired notice and no success notice', async () => {
  const document = new FakeDocument();
  const { importRoot, listRoot } = listPageFixture(document);
  let interactionsCalls = 0;
  let examinedCalls = 0;
  let committed = false;
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === `${ADMIN_ROOT}/api/silo-accounts`) {
      return jsonResponse(200, { items: [account()] });
    }
    if (url === `${ADMIN_ROOT}/api/interactions?scope=default`) {
      interactionsCalls += 1;
      if (committed) {
        return jsonResponse(401, {
          statusCode: 401,
          error: 'Unauthorized',
          message: 'unauthorized',
        });
      }
      return jsonResponse(200, { items: [], scope: 'default' });
    }
    if (url === `${ADMIN_ROOT}/api/examined-interactions`) {
      examinedCalls += 1;
      return jsonResponse(200, { items: [] });
    }
    if (url.startsWith(`${ADMIN_ROOT}/api/${COLLECTION}?`)) {
      return jsonResponse(201, previewResource());
    }
    if (url === `${ADMIN_ROOT}/api/${COLLECTION}/preview-1/commits`) {
      committed = true;
      return jsonResponse(200, committedResource());
    }
    return jsonResponse(500, { message: `unexpected ${url}` });
  }) as typeof globalThis.fetch;

  const mounted = await mountInteractionsListPage({
    document: document as unknown as AdminDomDocument,
    fetch: fetchImpl,
    location: { search: '' },
  });
  assert.equal(mounted.ok, true);
  assert.equal(interactionsCalls, 1);
  assert.equal(examinedCalls, 1);

  selectFile(
    oneByClass(importRoot, 'history-import-file', 'file input'),
    fakeFile('bundle.zip', [0x50, 0x4b]),
  );
  await oneByClass(importRoot, 'history-import-preview-button', 'preview button').click();
  assert.equal(byClass(importRoot, 'history-import-summary').length, 1);
  await oneByClass(importRoot, 'history-import-confirm', 'confirm button').click();

  assert.equal(interactionsCalls, 2, 'the interactions collection is refetched after the commit');
  assert.equal(committed, true, 'the commit was accepted once');
  const sessionNotice = oneByClass(importRoot, 'notice-session-expired', 'session notice');
  assert.equal(sessionNotice.getAttribute('role'), 'alert');
  assert.equal(sessionNotice.textContent.includes(SESSION_EXPIRED_MESSAGE), true);
  assert.match(sessionNotice.textContent, /luigi link/);
  assert.equal(byClass(importRoot, 'notice-success').length, 0, 'a failed refresh never claims success');
  assert.equal(byClass(importRoot, 'history-import-summary').length, 0, 'the consumed preview is removed');
  assert.equal(byClass(listRoot, 'interactions').length, 0, 'no stale interaction table is shown');
  const listNotice = oneByClass(listRoot, 'notice-session-expired', 'list session notice');
  assert.equal(listNotice.textContent.includes(SESSION_EXPIRED_MESSAGE), true);
  assert.equal(
    oneByClass(importRoot, 'history-import-preview-button', 'preview button').getAttribute('disabled'),
    null,
  );
  assert.equal(oneByClass(importRoot, 'history-import-account', 'account selector').value, 'acct-1');
  assert.equal(
    oneByClass(importRoot, 'history-import-file-name', 'selected file name').textContent,
    'bundle.zip',
  );
});

test('a successful commit through the mounted list page re-fetches and renders the refreshed interactions beside the import area', async () => {
  const document = new FakeDocument();
  const { main, importRoot, listRoot } = listPageFixture(document);
  const requests: RecordedRequest[] = [];
  let interactionsCalls = 0;
  let examinedCalls = 0;
  let committed = false;
  const summaryItem = {
    id: 'new-interaction',
    type: 'in-reply-to',
    authorIdentity: '@dave@fake.example',
    siloItemId: 'silo-new-1',
    body: 'Imported comment body',
    excerpt: 'Imported comment body',
    siloPermalink: 'https://fake.example/@dave/1',
    publishedAt: '2026-01-01T00:00:00.000Z',
    gone: false,
    goneAt: null,
    account: {
      extensionId: EXTENSION_ID,
      extensionName: LABEL,
      accountId: '@alice@fake.example',
      displayName: 'Alice',
    },
    targets: [{ id: 'new-target', state: 'unsent', lastReason: null }],
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    if (url === `${ADMIN_ROOT}/api/silo-accounts`) {
      return jsonResponse(200, { items: [account()] });
    }
    if (url === `${ADMIN_ROOT}/api/interactions?scope=default`) {
      interactionsCalls += 1;
      return jsonResponse(200, { scope: 'default', items: committed ? [summaryItem] : [] });
    }
    if (url === `${ADMIN_ROOT}/api/examined-interactions`) {
      examinedCalls += 1;
      return jsonResponse(200, {
        items: committed
          ? [
              {
                siloAccountId: 'acct-1',
                siloItemId: 'silo-new-1',
                type: 'in-reply-to',
                authorIdentity: '@dave@fake.example',
                channelScope: null,
                body: 'Imported comment body',
                excerpt: 'Imported comment body',
                reason: 'not public',
                examinedAt: '2026-01-01T00:00:00.000Z',
                account: summaryItem.account,
              },
            ]
          : [],
      });
    }
    if (url.startsWith(`${ADMIN_ROOT}/api/${COLLECTION}?`)) {
      return jsonResponse(201, previewResource());
    }
    if (url === `${ADMIN_ROOT}/api/${COLLECTION}/preview-1/commits`) {
      committed = true;
      return jsonResponse(200, committedResource());
    }
    return jsonResponse(500, { message: `unexpected ${url}` });
  }) as typeof globalThis.fetch;

  const mounted = await mountInteractionsListPage({
    document: document as unknown as AdminDomDocument,
    fetch: fetchImpl,
    location: { search: '' },
  });
  assert.equal(mounted.ok, true);
  assert.equal(interactionsCalls, 1);
  assert.equal(examinedCalls, 1);
  assert.equal(byClass(listRoot, 'interaction').length, 0);
  assert.equal(importRoot.parentNode, main, 'the import area starts above the list');

  selectFile(
    oneByClass(importRoot, 'history-import-file', 'file input'),
    fakeFile('bundle.zip', [0x50, 0x4b, 0x03, 0x04]),
  );
  await oneByClass(importRoot, 'history-import-preview-button', 'preview button').click();
  assert.equal(byClass(importRoot, 'history-import-summary').length, 1);
  await oneByClass(importRoot, 'history-import-confirm', 'confirm button').click();

  assert.equal(interactionsCalls, 2, 'the interactions collection is refetched');
  assert.equal(examinedCalls, 2, 'the examined collection is refetched');
  assert.equal(byAttr(listRoot, 'data-interaction-id', 'new-interaction').length, 1);
  assert.ok(listRoot.textContent.includes('Imported comment body'));
  assert.equal(byAttr(listRoot, 'data-silo-item-id', 'silo-new-1').length, 1);

  const commitIndex = requests.findIndex((request) =>
    request.url.endsWith(`/${COLLECTION}/preview-1/commits`),
  );
  assert.ok(commitIndex !== -1);
  const secondInteractionsIndex = requests.findIndex(
    (request, index) =>
      index > commitIndex && request.url === `${ADMIN_ROOT}/api/interactions?scope=default`,
  );
  const secondExaminedIndex = requests.findIndex(
    (request, index) =>
      index > commitIndex && request.url === `${ADMIN_ROOT}/api/examined-interactions`,
  );
  assert.ok(secondInteractionsIndex > commitIndex, 'the refetch follows the successful commit');
  assert.ok(secondExaminedIndex > commitIndex);

  const notice = oneByClass(importRoot, 'notice-success', 'success notice');
  assert.match(notice.textContent, /Import committed/);
  assert.match(notice.textContent, /queued 7 target\(s\)/);
  assert.equal(byClass(importRoot, 'history-import-summary').length, 0);
  assert.equal(byClass(importRoot, 'history-import-confirm').length, 0);
  assert.equal(importRoot.parentNode, main, 'the import area survives the interactions refresh');
  assert.equal(
    oneByClass(importRoot, 'history-import-preview-button', 'preview button').getAttribute('disabled'),
    null,
  );
  assert.equal(oneByClass(importRoot, 'history-import-account', 'account selector').value, 'acct-1');
});
