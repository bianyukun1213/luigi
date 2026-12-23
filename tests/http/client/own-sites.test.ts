import { test } from 'node:test';
import assert from 'node:assert/strict';

import { FakeDocument } from '../../support/doubles/fake-dom.ts';
import { mountOwnSitesPage } from '../../../src/http/client/own-sites.js';

/**
 * Ticket 43: the Own sites native ES module. It shows a loading state, fetches
 * the admin JSON collection through the cookie and renders the domains safely;
 * failures show the API message and a 401 shows the luigi link recovery notice.
 */

const HOSTILE = '<img src=x onerror=alert(1)>';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function pageFixture(): {
  readonly document: FakeDocument;
  readonly container: ReturnType<FakeDocument['createElement']>;
} {
  const document = new FakeDocument();
  return { document, container: document.createElement('div') };
}

test('the own-sites module shows loading, fetches the admin API and renders literal domains', async () => {
  const { document, container } = pageFixture();
  let resolveResponse: ((response: Response) => void) | undefined;
  const response = new Promise<Response>((resolve) => {
    resolveResponse = resolve;
  });
  const requests: { readonly url: string; readonly init: RequestInit | undefined }[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init });
    return response;
  }) as typeof globalThis.fetch;

  const pending = mountOwnSitesPage({
    document: document as unknown as AdminDomDocument,
    container: container as unknown as AdminDomElement,
    adminRoot: '/luigi/admin',
    fetch: fetchImpl,
  });

  assert.match(container.textContent, /Loading own sites/);
  assert.equal(container.children[0]?.getAttribute('role'), 'status');
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, '/luigi/admin/api/own-sites');
  assert.equal(requests[0]?.init?.method, 'GET');
  assert.equal(requests[0]?.init?.credentials, 'same-origin');
  const headers = new Headers(requests[0]?.init?.headers);
  assert.equal(headers.get('accept'), 'application/json');
  assert.equal(headers.get('authorization'), null);
  assert.equal(headers.get('cookie'), null);

  resolveResponse?.(
    jsonResponse(200, { items: [{ domain: 'own.example' }, { domain: HOSTILE }] }),
  );
  const result = await pending;
  assert.equal(result.ok, true);
  const list = container.children[0];
  assert.ok(list !== undefined);
  assert.equal(list.tagName, 'ul');
  assert.equal(list.className, 'own-sites');
  assert.deepEqual(
    list.children.map((item) => item.textContent),
    ['own.example', HOSTILE],
  );
  assert.equal(
    list.children.every((item) => item.children.length === 0),
    true,
    'untrusted domains stay text nodes and create no markup',
  );
  for (const tag of ['img', 'script', 'a', 'form', 'input']) {
    assert.equal(document.createdTags.includes(tag), false, `no ${tag} element is created`);
  }
});

test('the own-sites module reads the admin root from the shell mount and shows an empty state', async () => {
  const { document, container } = pageFixture();
  container.setAttribute('data-admin-root', '/prefixed/admin');
  const requests: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    requests.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return jsonResponse(200, { items: [] });
  }) as typeof globalThis.fetch;

  const result = await mountOwnSitesPage({
    document: document as unknown as AdminDomDocument,
    container: container as unknown as AdminDomElement,
    fetch: fetchImpl,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(requests, ['/prefixed/admin/api/own-sites']);
  assert.equal(container.children[0]?.tagName, 'p');
  assert.equal(container.children[0]?.className, 'empty');
  assert.equal(container.textContent, 'No own sites are configured.');
});

test('a 401 from the own-sites API shows the session-expired notice pointing to luigi link', async () => {
  const { document, container } = pageFixture();
  const fetchImpl = (async () =>
    jsonResponse(401, { statusCode: 401, error: 'Unauthorized', message: 'unauthorized' })) as typeof globalThis.fetch;

  const result = await mountOwnSitesPage({
    document: document as unknown as AdminDomDocument,
    container: container as unknown as AdminDomElement,
    adminRoot: '/admin',
    fetch: fetchImpl,
  });

  assert.equal(result.ok, false);
  const notice = container.children[0];
  assert.ok(notice !== undefined);
  assert.equal(notice.tagName, 'div');
  assert.match(notice.className, /notice-session-expired/);
  assert.equal(notice.getAttribute('role'), 'alert');
  assert.match(container.textContent, /Session expired/i);
  assert.match(container.textContent, /luigi link/);
  assert.equal(container.querySelector('ul'), null);
});

test('other own-sites failures show the API message and malformed responses show an error notice', async () => {
  const cases: readonly {
    readonly label: string;
    readonly fetchImpl: typeof globalThis.fetch;
    readonly expected: RegExp;
  }[] = [
    {
      label: 'API error',
      fetchImpl: (async () =>
        jsonResponse(500, {
          statusCode: 500,
          error: 'Internal Server Error',
          message: 'own sites are unavailable',
        })) as typeof globalThis.fetch,
      expected: /own sites are unavailable/,
    },
    {
      label: 'malformed response',
      fetchImpl: (async () =>
        jsonResponse(200, { items: [{ domain: 42 }] })) as typeof globalThis.fetch,
      expected: /invalid own-sites list/i,
    },
    {
      label: 'network failure',
      fetchImpl: (async () => {
        throw new TypeError('connection reset');
      }) as typeof globalThis.fetch,
      expected: /connection reset/,
    },
  ];

  for (const testCase of cases) {
    const { document, container } = pageFixture();
    const result = await mountOwnSitesPage({
      document: document as unknown as AdminDomDocument,
      container: container as unknown as AdminDomElement,
      adminRoot: '/admin',
      fetch: testCase.fetchImpl,
    });
    assert.equal(result.ok, false, testCase.label);
    const notice = container.children[0];
    assert.ok(notice !== undefined, testCase.label);
    assert.equal(notice.className, 'notice notice-error', testCase.label);
    assert.equal(notice.getAttribute('role'), 'alert', testCase.label);
    assert.match(container.textContent, testCase.expected, testCase.label);
    assert.equal(container.textContent.includes('luigi link'), false, testCase.label);
  }
});
