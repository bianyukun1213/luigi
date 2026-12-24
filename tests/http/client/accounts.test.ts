import { test } from 'node:test';
import assert from 'node:assert/strict';

import { FakeDocument, FakeDomEvent, FakeElementNode } from '../../support/doubles/fake-dom.ts';
import { loadAccountsPage, mountAccountsPage } from '../../../src/http/client/accounts.js';

/**
 * Ticket 44: the Accounts native ES module. It reads the silo-account and
 * extension resources through the admin cookie, renders every account field
 * and state, connects pasted and bot credentials, starts redirect flows,
 * disconnects through the credential resource and reports loading, disabled,
 * success, error and session-expired feedback without storing any token.
 */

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

function elements(root: FakeElementNode): FakeElementNode[] {
  const found: FakeElementNode[] = [];
  for (const child of root.children) {
    found.push(child, ...elements(child));
  }
  return found;
}

function hasClass(element: FakeElementNode, name: string): boolean {
  return element.className.split(/\s+/).includes(name);
}

function byClass(root: FakeElementNode, name: string): FakeElementNode[] {
  return elements(root).filter((element) => hasClass(element, name));
}

async function waitFor(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1));
  }
}

function account(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'rec-1',
    extensionId: 'fake',
    identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    lastPolledAt: '2026-01-01T00:00:00.000Z',
    lastDeliveryAt: '2026-01-01T00:05:00.000Z',
    lastDeliveryState: 'sent',
    pollIntervalMs: 300_000,
    createdAt: '2026-01-01T00:00:00.000Z',
    connected: true,
    ...overrides,
  };
}

function disabledAccount(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return account({
    id: 'rec-disabled',
    extensionId: 'bot',
    identity: { accountId: '@bob@bot.example', displayName: '' },
    lastPolledAt: undefined,
    lastDeliveryAt: undefined,
    lastDeliveryState: undefined,
    pollIntervalMs: undefined,
    disabledAt: '2026-01-02T00:00:00.000Z',
    disabledReason: 'disconnected from the CLI',
    credentialError: 'the token was revoked',
    lossWindows: [
      {
        from: '2026-01-03T00:00:00.000Z',
        to: '2026-01-04T00:00:00.000Z',
        reason: 'the silo was unreachable',
      },
    ],
    connected: false,
    ...overrides,
  });
}

const EXTENSIONS = [
  {
    id: 'fake',
    displayName: 'Fake Application',
    credentialFlow: {
      kind: 'pasteToken',
      label: 'Paste the access token',
      hint: 'Find one under Settings > Access tokens.',
    },
  },
  {
    id: 'bot',
    displayName: 'Bot Application',
    credentialFlow: {
      kind: 'pasteBotToken',
      label: 'Bot token',
      hint: 'Make the bot an administrator of your channel.',
      registrationUrl: 'https://t.me/BotFather',
    },
  },
  {
    id: 'masto',
    displayName: 'Redirect Application',
    credentialFlow: {
      kind: 'redirect',
      startUrl: 'https://masto.example/oauth/authorize',
      scopes: ['read:accounts'],
    },
  },
];

function fixture(): {
  readonly document: FakeDocument;
  readonly container: FakeElementNode;
  readonly dom: AdminDomDocument;
  readonly target: AdminDomElement;
} {
  const document = new FakeDocument();
  const container = document.createElement('div');
  return {
    document,
    container,
    dom: document as unknown as AdminDomDocument,
    target: container as unknown as AdminDomElement,
  };
}

test('the accounts module shows loading, fetches accounts and extensions, and renders every field and state', async () => {
  const { document, container, dom, target } = fixture();
  let resolveAccounts: ((response: Response) => void) | undefined;
  let resolveExtensions: ((response: Response) => void) | undefined;
  const accountsResponse = new Promise<Response>((resolve) => {
    resolveAccounts = resolve;
  });
  const extensionsResponse = new Promise<Response>((resolve) => {
    resolveExtensions = resolve;
  });
  const { fetchImpl, requests } = recordingFetch((url) =>
    url.endsWith('/api/silo-accounts') ? accountsResponse : extensionsResponse,
  );

  const pending = loadAccountsPage({
    document: dom,
    fetch: fetchImpl,
    adminRoot: '/luigi/admin',
    container: target,
  });

  assert.match(container.textContent, /Loading silo accounts/);
  assert.equal(container.children[0]?.getAttribute('role'), 'status');
  assert.equal(requests.length, 2);
  assert.deepEqual(
    requests.map((request) => request.url).sort(),
    ['/luigi/admin/api/extensions', '/luigi/admin/api/silo-accounts'],
  );
  for (const request of requests) {
    assert.equal(request.init?.method, 'GET');
    assert.equal(request.init?.credentials, 'same-origin');
    const headers = new Headers(request.init?.headers);
    assert.equal(headers.get('accept'), 'application/json');
    assert.equal(headers.get('authorization'), null);
    assert.equal(headers.get('cookie'), null);
  }

  resolveAccounts?.(
    jsonResponse(200, {
      items: [account(), disabledAccount()],
    }),
  );
  resolveExtensions?.(jsonResponse(200, { items: EXTENSIONS }));
  const result = await pending;
  assert.equal(result.ok, true);

  const table = container.querySelector('table');
  assert.ok(table !== null, 'the accounts table is rendered');
  assert.ok(hasClass(table, 'accounts'));
  assert.deepEqual(
    table.querySelectorAll('th').map((element) => element.textContent.trim()),
    [
      'Extension',
      'Identity',
      'Last successful poll',
      'Last delivery',
      'Current interval',
      'State',
      'Actions',
    ],
  );
  const rows = byClass(container, 'account');
  assert.equal(rows.length, 2);

  const first = rows[0] as FakeElementNode;
  assert.equal(first.getAttribute('data-account-id'), 'rec-1');
  assert.match(first.textContent, /Fake Application/);
  assert.match(first.textContent, /fake/);
  assert.match(first.textContent, /Alice/);
  assert.match(first.textContent, /@alice@fake\.example/);
  assert.match(first.textContent, /Connected/);
  assert.match(first.textContent, /sent/);
  assert.match(first.textContent, /5 min \(300000 ms\)/);
  const times = elements(first).filter((element) => element.tagName === 'time');
  assert.deepEqual(
    times.map((element) => ({
      datetime: element.getAttribute('datetime'),
      title: element.getAttribute('title'),
      text: element.textContent,
    })),
    [
      {
        datetime: '2026-01-01T00:00:00.000Z',
        title: '2026-01-01T00:00:00.000Z',
        text: localTime('2026-01-01T00:00:00.000Z'),
      },
      {
        datetime: '2026-01-01T00:05:00.000Z',
        title: '2026-01-01T00:05:00.000Z',
        text: localTime('2026-01-01T00:05:00.000Z'),
      },
    ],
  );
  assert.equal(byClass(first, 'state-connected').length, 1);
  const disconnectButton = first.querySelector('button');
  assert.ok(disconnectButton !== null);
  assert.equal(disconnectButton.textContent.trim(), 'Disconnect');
  assert.ok(
    disconnectButton.getAttribute('class')?.split(/\s+/).includes('button-danger'),
    'disconnect uses the destructive button style',
  );
  assert.equal(
    disconnectButton.getAttribute('aria-label'),
    'Disconnect @alice@fake.example',
  );

  const second = rows[1] as FakeElementNode;
  assert.equal(second.getAttribute('data-account-id'), 'rec-disabled');
  assert.match(second.textContent, /Bot Application/);
  assert.match(second.textContent, /Disabled/);
  assert.match(second.textContent, /disconnected from the CLI/);
  assert.match(second.textContent, /Needs its credential entered again/);
  assert.match(second.textContent, /the token was revoked/);
  assert.match(second.textContent, /Loss window/);
  assert.ok(second.textContent.includes(localTime('2026-01-03T00:00:00.000Z')));
  assert.ok(second.textContent.includes(localTime('2026-01-04T00:00:00.000Z')));
  assert.equal(
    second.textContent.includes('2026-01-03T00:00:00.000Z'),
    false,
    'loss-window times show the localized label',
  );
  assert.match(second.textContent, /the silo was unreachable/);
  assert.match(second.textContent, /never/);
  assert.match(second.textContent, /not set yet/);
  assert.equal(byClass(second, 'state-connected').length, 0);
  assert.equal(byClass(second, 'state-disabled').length, 1);
  assert.equal(byClass(second, 'state-credential-error').length, 1);
  assert.equal(byClass(second, 'loss-window').length, 1);

  const connect = byClass(container, 'connect')[0];
  assert.ok(connect !== undefined, 'the connect section is rendered');
  assert.match(connect.textContent, /Connect an account/);
  const sections = byClass(connect, 'connect-extension');
  assert.equal(sections.length, 3);
  assert.deepEqual(
    sections.map((section) => section.getAttribute('data-extension-id')),
    ['fake', 'bot', 'masto'],
  );

  const pasteForm = sections[0]?.querySelector('form') as FakeElementNode;
  const pasteInput = pasteForm.querySelector('input');
  assert.ok(pasteInput !== null);
  assert.equal(pasteInput.getAttribute('name'), 'credential');
  assert.equal(pasteInput.getAttribute('type'), 'password');
  assert.equal(pasteInput.getAttribute('autocomplete'), 'off');
  const pasteLabel = pasteForm.querySelector('label');
  assert.ok(pasteLabel !== null);
  assert.equal(pasteLabel.getAttribute('for'), pasteInput.getAttribute('id'));
  assert.match(pasteLabel.textContent, /Paste the access token/);
  assert.match(pasteForm.textContent, /Find one under Settings > Access tokens\./);
  const pasteButton = pasteForm.querySelector('button');
  assert.ok(pasteButton !== null);
  assert.equal(pasteButton.getAttribute('type'), 'submit');
  assert.equal(pasteButton.textContent.trim(), 'Connect');

  const botForm = sections[1]?.querySelector('form') as FakeElementNode;
  const registration = botForm.querySelector('a');
  assert.ok(registration !== null);
  assert.equal(registration.getAttribute('href'), 'https://t.me/BotFather');
  assert.equal(registration.textContent, 'https://t.me/BotFather');
  assert.match(botForm.textContent, /Make the bot an administrator of your channel\./);

  const redirectForm = sections[2]?.querySelector('form') as FakeElementNode;
  assert.equal(redirectForm.querySelector('input'), null);
  assert.equal(redirectForm.textContent.trim().endsWith('Connect'), true);
  assert.equal(document.createdTags.includes('img'), false);
  assert.equal(document.createdTags.includes('script'), false);
});

test('a paste-token connect posts the account resource, disables its button while pending, refetches and shows a success notice', async () => {
  const { container, dom, target } = fixture();
  let accounts = [account()];
  let postBody: unknown;
  let resolvePost: ((response: Response) => void) | undefined;
  const postResponse = new Promise<Response>((resolve) => {
    resolvePost = resolve;
  });
  const { fetchImpl, requests } = recordingFetch((url, init) => {
    if (url.endsWith('/api/extensions')) {
      return jsonResponse(200, { items: EXTENSIONS });
    }
    if (url.endsWith('/api/silo-accounts') && init?.method === 'POST') {
      postBody = JSON.parse(String(init.body)) as unknown;
      return postResponse;
    }
    return jsonResponse(200, { items: accounts });
  });

  const mounted = await loadAccountsPage({
    document: dom,
    fetch: fetchImpl,
    adminRoot: '/luigi/admin',
    container: target,
  });
  assert.equal(mounted.ok, true);
  const form = container.querySelector('form[data-extension-id="fake"]') as FakeElementNode;
  const input = form.querySelector('input[name="credential"]') as FakeElementNode;
  const button = form.querySelector('button') as FakeElementNode;
  assert.equal(button.getAttribute('disabled'), null);
  input.value = 'second-token';
  assert.equal(form.dispatchEvent(new FakeDomEvent('submit')), false, 'the submit is intercepted');

  await waitFor(() => requests.length >= 3, 'the connect request');
  assert.equal(byClass(container, 'notice').length, 0, 'no optimistic notice or removal');
  assert.equal(button.getAttribute('disabled'), '', 'the submit button is disabled while pending');
  assert.equal(input.value, 'second-token', 'the form input stays in place while pending');
  assert.equal(requests[2]?.url, '/luigi/admin/api/silo-accounts');
  assert.equal(requests[2]?.init?.method, 'POST');
  assert.equal(requests[2]?.init?.credentials, 'same-origin');
  assert.equal(requests[2]?.init?.body, JSON.stringify({ extensionId: 'fake', credential: 'second-token' }));
  const headers = new Headers(requests[2]?.init?.headers);
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(headers.get('authorization'), null);
  assert.deepEqual(postBody, { extensionId: 'fake', credential: 'second-token' });

  accounts = [
    account(),
    account({
      id: 'rec-2',
      identity: { accountId: '@second-token@fake.example', displayName: 'second-token' },
    }),
  ];
  resolvePost?.(
    jsonResponse(201, account({
      id: 'rec-2',
      identity: { accountId: '@second-token@fake.example', displayName: 'second-token' },
    })),
  );
  await waitFor(() => byClass(container, 'notice-success').length > 0, 'the refreshed page notice');

  assert.deepEqual(
    requests.map((request) => `${request.init?.method ?? 'GET'} ${request.url}`),
    [
      'GET /luigi/admin/api/silo-accounts',
      'GET /luigi/admin/api/extensions',
      'POST /luigi/admin/api/silo-accounts',
      'GET /luigi/admin/api/silo-accounts',
      'GET /luigi/admin/api/extensions',
    ],
  );
  const success = byClass(container, 'notice-success')[0] as FakeElementNode;
  assert.equal(success.getAttribute('role'), 'status');
  assert.match(success.textContent, /Connected fake @second-token@fake\.example\./);
  assert.match(container.textContent, /@second-token@fake\.example/);
  const freshForm = container.querySelector('form[data-extension-id="fake"]') as FakeElementNode;
  const freshInput = freshForm.querySelector('input[name="credential"]') as FakeElementNode;
  assert.equal(freshInput.value, '', 'a successful connect renders a fresh empty credential field');
});

test('a failed connect keeps the credential input, re-enables the button and shows the API message or the session-expired notice', async () => {
  const { container, dom, target } = fixture();
  let fail: () => Response = () =>
    jsonResponse(502, { statusCode: 502, error: 'Bad Gateway', message: 'the silo refused the token' });
  const { fetchImpl, requests } = recordingFetch((url, init) => {
    if (url.endsWith('/api/extensions')) return jsonResponse(200, { items: EXTENSIONS });
    if (init?.method === 'POST') return fail();
    return jsonResponse(200, { items: [account()] });
  });

  await loadAccountsPage({
    document: dom,
    fetch: fetchImpl,
    adminRoot: '/admin',
    container: target,
  });
  const form = container.querySelector('form[data-extension-id="fake"]') as FakeElementNode;
  const input = form.querySelector('input[name="credential"]') as FakeElementNode;
  const button = form.querySelector('button') as FakeElementNode;
  input.value = 'bad-token';
  form.dispatchEvent(new FakeDomEvent('submit'));
  await waitFor(() => byClass(container, 'notice-error').length > 0, 'the error notice');

  const error = byClass(container, 'notice-error')[0] as FakeElementNode;
  assert.equal(error.getAttribute('role'), 'alert');
  assert.match(error.textContent, /the silo refused the token/);
  assert.equal(button.getAttribute('disabled'), null, 'the submit button is enabled again');
  assert.equal(input.value, 'bad-token', 'the submitted credential stays in the form');
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  assert.equal(requests.length, 3, 'a failed connect does not refetch');

  fail = () =>
    jsonResponse(401, { statusCode: 401, error: 'Unauthorized', message: 'unauthorized' });
  form.dispatchEvent(new FakeDomEvent('submit'));
  await waitFor(() => byClass(container, 'notice-session-expired').length > 0, 'the session notice');
  const expired = byClass(container, 'notice-session-expired')[0] as FakeElementNode;
  assert.match(expired.textContent, /Session expired/i);
  assert.match(expired.textContent, /luigi link/);
  assert.equal(input.value, 'bad-token');
  assert.equal(button.getAttribute('disabled'), null);
});

test('the redirect connect form posts the authorization flow resource and navigates to its authorizationUrl', async () => {
  const { container, dom, target } = fixture();
  const navigated: string[] = [];
  const flow = {
    id: 'flow-1',
    extensionId: 'masto',
    status: 'pending',
    authorizationUrl: 'https://masto.example/oauth/authorize?state=state-1',
    redirectUri: 'http://127.0.0.1/admin/oauth/callback',
    state: 'state-1',
  };
  let flowStatus = 201;
  let flowBody: unknown = flow;
  let resolveFlow: ((response: Response) => void) | undefined;
  let pendingFlow: Promise<Response> | undefined;
  const { fetchImpl, requests } = recordingFetch((url, init) => {
    if (url.endsWith('/api/extensions')) return jsonResponse(200, { items: EXTENSIONS });
    if (url.endsWith('/api/authorization-flows') && init?.method === 'POST') {
      return (
        pendingFlow ??
        jsonResponse(flowStatus, flowBody)
      );
    }
    return jsonResponse(200, { items: [] });
  });

  await loadAccountsPage({
    document: dom,
    fetch: fetchImpl,
    adminRoot: '/admin',
    container: target,
    navigate: (url) => navigated.push(url),
  });
  const form = container.querySelector('form[data-extension-id="masto"]') as FakeElementNode;
  const button = form.querySelector('button') as FakeElementNode;
  pendingFlow = new Promise<Response>((resolve) => {
    resolveFlow = resolve;
  });
  form.dispatchEvent(new FakeDomEvent('submit'));
  await waitFor(() => requests.length >= 3, 'the flow start request');
  assert.equal(button.getAttribute('disabled'), '');
  assert.equal(requests[2]?.url, '/admin/api/authorization-flows');
  assert.equal(requests[2]?.init?.method, 'POST');
  assert.equal(requests[2]?.init?.body, JSON.stringify({ extensionId: 'masto' }));
  const headers = new Headers(requests[2]?.init?.headers);
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(headers.get('authorization'), null);
  assert.deepEqual(navigated, [], 'navigation starts only after the flow resource answers');

  resolveFlow?.(jsonResponse(201, flow));
  await waitFor(() => navigated.length === 1, 'the authorization navigation');
  assert.deepEqual(navigated, [flow.authorizationUrl]);
  assert.equal(requests.length, 3, 'starting a redirect flow does not refetch the page');
  assert.equal(button.getAttribute('disabled'), null);

  pendingFlow = undefined;
  flowStatus = 400;
  flowBody = {
    statusCode: 400,
    error: 'Bad Request',
    message: 'extension masto does not use a redirect credential flow',
  };
  form.dispatchEvent(new FakeDomEvent('submit'));
  await waitFor(() => byClass(container, 'notice-error').length > 0, 'the redirect error notice');
  assert.match(container.textContent, /does not use a redirect credential flow/);
  assert.equal(navigated.length, 1, 'a failed flow start does not navigate');
  assert.equal(button.getAttribute('disabled'), null);
});

test('disconnect deletes the credential resource, disables its button, refetches and shows the disconnected account', async () => {
  const { container, dom, target } = fixture();
  let accounts = [account()];
  let resolveDelete: ((response: Response) => void) | undefined;
  const deleteResponse = new Promise<Response>((resolve) => {
    resolveDelete = resolve;
  });
  const { fetchImpl, requests } = recordingFetch((url, init) => {
    if (url.endsWith('/api/extensions')) return jsonResponse(200, { items: EXTENSIONS });
    if (init?.method === 'DELETE') return deleteResponse;
    return jsonResponse(200, { items: accounts });
  });

  await loadAccountsPage({
    document: dom,
    fetch: fetchImpl,
    adminRoot: '/luigi/admin',
    container: target,
  });
  const button = container.querySelector('button[data-disconnect-account-id="rec-1"]') as FakeElementNode;
  assert.equal(button.getAttribute('disabled'), null);
  button.dispatchEvent(new FakeDomEvent('click'));
  await waitFor(() => requests.length >= 3, 'the DELETE request');
  assert.equal(button.getAttribute('disabled'), '', 'the disconnect button is disabled while pending');
  assert.equal(requests[2]?.url, '/luigi/admin/api/silo-accounts/rec-1/credential');
  assert.equal(requests[2]?.init?.method, 'DELETE');
  assert.equal(requests[2]?.init?.body, undefined);
  assert.equal(requests[2]?.init?.credentials, 'same-origin');
  const headers = new Headers(requests[2]?.init?.headers);
  assert.equal(headers.get('accept'), 'application/json');
  assert.equal(headers.get('authorization'), null);

  accounts = [
    account({
      connected: false,
      disabledAt: '2026-01-02T00:00:00.000Z',
      disabledReason: 'the account was disconnected from the CLI',
      lastDeliveryAt: undefined,
      lastDeliveryState: undefined,
      pollIntervalMs: undefined,
    }),
  ];
  resolveDelete?.(new Response(null, { status: 204 }));
  await waitFor(() => byClass(container, 'notice-success').length > 0, 'the disconnect success notice');

  assert.deepEqual(
    requests.map((request) => `${request.init?.method ?? 'GET'} ${request.url}`),
    [
      'GET /luigi/admin/api/silo-accounts',
      'GET /luigi/admin/api/extensions',
      'DELETE /luigi/admin/api/silo-accounts/rec-1/credential',
      'GET /luigi/admin/api/silo-accounts',
      'GET /luigi/admin/api/extensions',
    ],
  );
  const success = byClass(container, 'notice-success')[0] as FakeElementNode;
  assert.match(success.textContent, /Disconnected @alice@fake\.example\./);
  const row = byClass(container, 'account')[0] as FakeElementNode;
  assert.match(row.textContent, /Disabled/);
  assert.match(row.textContent, /the account was disconnected from the CLI/);
  assert.equal(byClass(row, 'state-connected').length, 0);
});

test('a failed disconnect keeps the account row, re-enables the button and shows the API message', async () => {
  const { container, dom, target } = fixture();
  let failStatus = 409;
  let failMessage = 'the account could not be disconnected';
  const { fetchImpl, requests } = recordingFetch((url, init) => {
    if (url.endsWith('/api/extensions')) return jsonResponse(200, { items: EXTENSIONS });
    if (init?.method === 'DELETE') {
      return jsonResponse(failStatus, { statusCode: failStatus, error: 'Conflict', message: failMessage });
    }
    return jsonResponse(200, { items: [account()] });
  });

  await loadAccountsPage({
    document: dom,
    fetch: fetchImpl,
    adminRoot: '/admin',
    container: target,
  });
  const button = container.querySelector('button[data-disconnect-account-id="rec-1"]') as FakeElementNode;
  button.dispatchEvent(new FakeDomEvent('click'));
  await waitFor(() => byClass(container, 'notice-error').length > 0, 'the disconnect error notice');
  assert.match(container.textContent, /the account could not be disconnected/);
  assert.equal(button.getAttribute('disabled'), null);
  assert.equal(requests.length, 3, 'a failed disconnect does not refetch');
  assert.equal(byClass(container, 'account').length, 1);

  failStatus = 401;
  failMessage = 'unauthorized';
  button.dispatchEvent(new FakeDomEvent('click'));
  await waitFor(() => byClass(container, 'notice-session-expired').length > 0, 'the session notice');
  assert.match(container.textContent, /luigi link/);
  assert.equal(button.getAttribute('disabled'), null);
});

test('initial accounts failures show API or session-expired notices, malformed resources are rejected, and empty lists show empty states', async () => {
  {
    const { container, dom, target } = fixture();
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse(401, { statusCode: 401, error: 'Unauthorized', message: 'unauthorized' }),
    );
    const result = await loadAccountsPage({
      document: dom,
      fetch: fetchImpl,
      adminRoot: '/admin',
      container: target,
    });
    assert.equal(result.ok, false);
    assert.equal(byClass(container, 'notice-session-expired').length, 1);
    assert.match(container.textContent, /luigi link/);
  }
  {
    const { container, dom, target } = fixture();
    const { fetchImpl } = recordingFetch((url) =>
      url.endsWith('/api/silo-accounts')
        ? jsonResponse(200, { items: [{ id: 42 }] })
        : jsonResponse(200, { items: EXTENSIONS }),
    );
    const result = await loadAccountsPage({
      document: dom,
      fetch: fetchImpl,
      adminRoot: '/admin',
      container: target,
    });
    assert.equal(result.ok, false);
    assert.match(container.textContent, /invalid silo-accounts list/i);
    assert.equal(byClass(container, 'notice-error').length, 1);
  }
  {
    const { container, dom, target } = fixture();
    const { fetchImpl } = recordingFetch((url) =>
      url.endsWith('/api/silo-accounts')
        ? jsonResponse(200, { items: [account()] })
        : jsonResponse(200, { items: [{ id: 'fake' }] }),
    );
    const result = await loadAccountsPage({
      document: dom,
      fetch: fetchImpl,
      adminRoot: '/admin',
      container: target,
    });
    assert.equal(result.ok, false);
    assert.match(container.textContent, /invalid extensions list/i);
  }
  {
    const { container, dom, target } = fixture();
    const { fetchImpl } = recordingFetch((url) =>
      url.endsWith('/api/silo-accounts')
        ? jsonResponse(200, { items: [] })
        : jsonResponse(200, { items: [] }),
    );
    const result = await loadAccountsPage({
      document: dom,
      fetch: fetchImpl,
      adminRoot: '/admin',
      container: target,
    });
    assert.equal(result.ok, true);
    assert.match(container.textContent, /No silo accounts have been connected yet\./);
    assert.match(container.textContent, /No extensions are registered, so there is nothing to connect\./);
  }
});

test('hostile account and extension text stays text and the module resolves the admin root from the shell mount', async () => {
  const { document, dom } = fixture();
  const attack = `"><img src=x onerror=alert(1)><script>alert(2)</script>`;
  const hostileAccount = disabledAccount({
    id: `id-${attack}`,
    extensionId: 'fake',
    identity: { accountId: `acct-${attack}`, displayName: `display-${attack}` },
    disabledReason: `reason-${attack}`,
    credentialError: `credential-${attack}`,
    lossWindows: [
      {
        from: '2026-01-03T00:00:00.000Z',
        to: '2026-01-04T00:00:00.000Z',
        reason: `window-${attack}`,
      },
    ],
  });
  const hostileExtensions = [
    {
      id: 'fake',
      displayName: `name-${attack}`,
      credentialFlow: {
        kind: 'pasteToken',
        label: `label-${attack}`,
        hint: `hint-${attack}`,
      },
    },
  ];
  const main = document.createElement('main');
  main.setAttribute('data-admin-root', '/prefixed/admin');
  const mount = document.createElement('div');
  mount.setAttribute('data-accounts-root', '');
  main.appendChild(mount);
  document.body.appendChild(main);
  const requests: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push(url);
    return url.endsWith('/api/silo-accounts')
      ? jsonResponse(200, { items: [hostileAccount] })
      : jsonResponse(200, { items: hostileExtensions });
  }) as typeof globalThis.fetch;

  const result = await mountAccountsPage({
    document: dom,
    fetch: fetchImpl,
    container: mount as unknown as AdminDomElement,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(requests, [
    '/prefixed/admin/api/silo-accounts',
    '/prefixed/admin/api/extensions',
  ]);
  assert.equal(document.createdTags.includes('img'), false);
  assert.equal(document.createdTags.includes('script'), false);
  assert.equal(containerIncludesText(mount, `reason-${attack}`), true);
  assert.equal(containerIncludesText(mount, `window-${attack}`), true);
  assert.equal(containerIncludesText(mount, `label-${attack}`), true);
  assert.equal(containerIncludesText(mount, `hint-${attack}`), true);
  for (const element of elements(mount)) {
    for (const name of element.attributes.keys()) {
      assert.equal(name.startsWith('on'), false, `no event handler attribute ${name}`);
    }
  }
});

function containerIncludesText(container: FakeElementNode, text: string): boolean {
  return container.textContent.includes(text);
}
