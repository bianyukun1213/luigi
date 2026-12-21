import { test } from 'node:test';
import assert from 'node:assert/strict';

import { FakeDocument, FakeElementNode } from '../../fixtures/fake-dom.ts';
import {
  AdminApiError,
  SESSION_EXPIRED_MESSAGE,
  adminResourceUrl,
  createTextElement,
  fetchAdminJson,
  noticeForError,
  renderList,
  showLoading,
  showNotice,
} from './shared.js';

/**
 * Ticket 43: the shared Admin browser-client helpers. They speak the admin
 * JSON API through the same-origin HttpOnly cookie, never attach a token, map
 * failures to notices and render untrusted text through DOM text APIs.
 */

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

test('adminResourceUrl joins the configured admin root and an API path', () => {
  assert.equal(adminResourceUrl('/admin', '/api/own-sites'), '/admin/api/own-sites');
  assert.equal(adminResourceUrl('/luigi/admin/', 'api/own-sites'), '/luigi/admin/api/own-sites');
  assert.equal(adminResourceUrl('/admin', 'api/own-sites'), '/admin/api/own-sites');
});

test('fetchAdminJson sends a cookie-credentialed same-origin JSON request without a token header', async () => {
  const get = recordingFetch(() => jsonResponse(200, { items: [{ domain: 'own.example' }] }));
  const payload = await fetchAdminJson(get.fetchImpl, '/luigi/admin/api/own-sites');
  assert.deepEqual(payload, { items: [{ domain: 'own.example' }] });
  const getRequest = get.requests[0];
  assert.ok(getRequest !== undefined);
  assert.equal(getRequest.url, '/luigi/admin/api/own-sites');
  assert.equal(getRequest.init?.method, 'GET');
  assert.equal(getRequest.init?.credentials, 'same-origin');
  assert.equal(getRequest.init?.body, undefined);
  const getHeaders = new Headers(getRequest.init?.headers);
  assert.equal(getHeaders.get('accept'), 'application/json');
  assert.equal(getHeaders.get('content-type'), null);
  assert.equal(getHeaders.get('authorization'), null);

  const post = recordingFetch(() => jsonResponse(200, { status: 'ok' }));
  const result = await fetchAdminJson(post.fetchImpl, '/admin/api/example', {
    method: 'POST',
    body: { value: 1 },
  });
  assert.deepEqual(result, { status: 'ok' });
  const postRequest = post.requests[0];
  assert.ok(postRequest !== undefined);
  assert.equal(postRequest.init?.method, 'POST');
  assert.equal(postRequest.init?.credentials, 'same-origin');
  assert.equal(postRequest.init?.body, JSON.stringify({ value: 1 }));
  const postHeaders = new Headers(postRequest.init?.headers);
  assert.equal(postHeaders.get('content-type'), 'application/json');
  assert.equal(postHeaders.get('accept'), 'application/json');
  assert.equal(postHeaders.get('authorization'), null);
  assert.equal(postHeaders.get('cookie'), null);
});

test('fetchAdminJson reports the standard API error status and message', async () => {
  const badRequest = recordingFetch(() =>
    jsonResponse(400, {
      statusCode: 400,
      error: 'Bad Request',
      message: 'own site domain is invalid',
    }),
  );
  await assert.rejects(
    fetchAdminJson(badRequest.fetchImpl, '/admin/api/own-sites'),
    (error: unknown) => {
      assert.ok(error instanceof AdminApiError);
      assert.equal(error.name, 'AdminApiError');
      assert.equal(error.status, 400);
      assert.equal(error.message, 'own site domain is invalid');
      return true;
    },
  );

  const textOnly = recordingFetch(
    () => new Response('upstream unavailable', { status: 503 }),
  );
  await assert.rejects(
    fetchAdminJson(textOnly.fetchImpl, '/admin/api/own-sites'),
    (error: unknown) =>
      error instanceof AdminApiError &&
      error.status === 503 &&
      error.message === 'HTTP 503',
  );

  const offline = (async () => {
    throw new TypeError('network down');
  }) as typeof globalThis.fetch;
  await assert.rejects(
    fetchAdminJson(offline, '/admin/api/own-sites'),
    (error: unknown) =>
      error instanceof AdminApiError &&
      error.status === 0 &&
      error.message === 'network down',
  );
});

test('noticeForError maps a 401 to the session-expired notice pointing to luigi link', () => {
  const expired = noticeForError(new AdminApiError(401, 'unauthorized'));
  assert.equal(expired.kind, 'session-expired');
  assert.match(expired.title, /Session expired/i);
  assert.equal(expired.message, SESSION_EXPIRED_MESSAGE);
  assert.match(expired.message, /luigi link/);

  const failed = noticeForError(new AdminApiError(409, 'the own site is already configured'));
  assert.equal(failed.kind, 'error');
  assert.equal(failed.message, 'the own site is already configured');
  assert.equal(noticeForError(new Error('connection reset')).message, 'connection reset');
});

test('DOM helpers render loading, notices and lists through text APIs and never innerHTML', () => {
  const document = new FakeDocument();
  const dom = document as unknown as AdminDomDocument;
  const container = document.createElement('div');
  const target = container as unknown as AdminDomElement;
  const hostile = '<img src=x onerror=alert(1)>';

  const element = createTextElement(dom, 'p', hostile, {
    className: 'notice-message',
    attributes: { role: 'alert' },
  }) as unknown as FakeElementNode;
  assert.equal(element.textContent, hostile);
  assert.equal(element.className, 'notice-message');
  assert.equal(element.getAttribute('role'), 'alert');
  assert.equal(element.children.length, 0, 'markup-like text creates no child elements');

  showLoading(dom, target);
  assert.equal(container.children.length, 1);
  const loading = container.children[0]!;
  assert.equal(loading.tagName, 'p');
  assert.equal(loading.getAttribute('role'), 'status');
  assert.match(container.textContent, /Loading/);

  showNotice(dom, target, { kind: 'error', title: 'Request failed', message: hostile });
  const notice = container.children[0]!;
  assert.equal(notice.className, 'notice notice-error');
  assert.equal(notice.getAttribute('role'), 'alert');
  assert.equal(notice.textContent, `Request failed${hostile}`);

  renderList(dom, target, {
    items: ['own.example', hostile],
    itemText: (domain) => domain,
    className: 'own-sites',
    emptyMessage: 'No own sites are configured.',
  });
  const list = container.children[0]!;
  assert.equal(list.tagName, 'ul');
  assert.equal(list.className, 'own-sites');
  assert.deepEqual(
    list.children.map((item) => item.textContent),
    ['own.example', hostile],
  );
  assert.equal(
    list.children.every((item) => item.children.length === 0),
    true,
    'each list value is a text node',
  );
  assert.equal(document.createdTags.includes('img'), false);
  assert.equal(document.createdTags.includes('script'), false);

  renderList(dom, target, {
    items: [],
    itemText: (item: string) => item,
    emptyMessage: 'No own sites are configured.',
  });
  assert.equal(container.children[0]?.tagName, 'p');
  assert.equal(container.textContent, 'No own sites are configured.');
});
