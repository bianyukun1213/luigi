import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { item, link } from '../support/harness/harness.ts';
import { ADMIN_TOKEN, authHeaders, runningService } from '../support/harness/running-service.ts';
import type { HtmlElement } from '../support/assertions/html-dom.ts';
import {
  attributeOf,
  descendantElements,
  elementsOf,
  elementsOfTag,
  textOf,
} from '../support/assertions/html-dom.ts';

/**
 * The browser Blocklist tab over the running service: the page is an Eta
 * shell loading a native ES module, the module and resources sit behind the
 * existing admin authentication and prefix, legacy form/RPC routes are gone,
 * and blocklist writes stay prospective.
 */

const BOB = '@bob@fake.example';
const ALICE = '@alice@fake.example';

function runningBlocklistUiService(
  t: TestContext,
  options: { readonly publicUrl?: string } = {},
) {
  return runningService(t, {
    prefix: 'luigi-blocklist-ui-',
    ...(options.publicUrl === undefined ? {} : { publicUrl: options.publicUrl }),
    service: { deliveryIntervalMs: 60_000 },
    extensions: ({ items }) => ({
      extension: fakeExtension({ id: 'fake', items }),
      chat: fakeExtension({ id: 'chat', supportsExtensionWideBlocklist: true }),
      social: fakeExtension({ id: 'social' }),
      'social-work': fakeExtension({ id: 'social-work' }),
    }),
  });
}

type Started = Awaited<ReturnType<ReturnType<typeof runningBlocklistUiService>['start']>>;

async function page(
  started: Started,
  path: string,
  headers: Record<string, string> = { cookie: started.cookie },
): Promise<{ status: number; contentType: string; html: string; location: string | null }> {
  const response = await fetch(`${started.base}${path}`, { headers, redirect: 'manual' });
  return {
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    html: await response.text(),
    location: response.headers.get('location'),
  };
}

function activeTab(html: string): string {
  const nav = elementsOf(html).find(
    (element) =>
      element.tagName === 'nav' && attributeOf(element, 'aria-label') === 'Admin views',
  );
  assert.ok(nav !== undefined);
  const active = descendantElements(nav).filter(
    (element) => attributeOf(element, 'aria-current') === 'page',
  );
  assert.equal(active.length, 1);
  return textOf(active[0] as HtmlElement).trim();
}

test('the Blocklist page is an authenticated Eta shell whose client module is served under the admin root', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const result = await page(started, '/admin/blocklist');
  assert.equal(result.status, 200);
  assert.match(result.contentType, /^text\/html/);
  assert.equal(textOf(elementsOfTag(result.html, 'h1')[0] as HtmlElement), 'Account blocklist');
  assert.equal(activeTab(result.html), 'Blocklist');
  assert.ok(result.html.includes('data-blocklist-root'));
  assert.ok(result.html.includes('src="/admin/client/blocklist.js"'));
  assert.equal(result.html.includes('<form'), false, 'no server-rendered form');
  assert.equal(result.html.includes('blocklist-entry'), false, 'no server-rendered row');
  assert.equal(/\/api\/blocklist/.test(result.html), false, 'no data API path is baked into the shell');
  assert.equal(result.html.includes(ADMIN_TOKEN), false);

  // The shell accepts any query string and always leaves filtering to the client.
  for (const path of ['/admin/blocklist?scope=chat', `/admin/blocklist?scope=${encodeURIComponent('chat:channel:-1001111')}`]) {
    const shell = await page(started, path);
    assert.equal(shell.status, 200, path);
    assert.ok(shell.html.includes('data-blocklist-root'));
  }

  const module = await fetch(`${started.base}/admin/client/blocklist.js`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(module.status, 200);
  assert.match(module.headers.get('content-type') ?? '', /^text\/javascript/);
  const source = await module.text();
  assert.match(source, /blocklist-entries/);
  assert.match(source, /createBlocklistPage/);
  assert.equal(source.includes(ADMIN_TOKEN), false);
  const withHeader = await fetch(`${started.base}/admin/client/blocklist.js`, {
    headers: authHeaders(),
  });
  assert.equal(withHeader.status, 200);

  // Every protected route answers the standard 401 before serving anything.
  for (const path of ['/admin/blocklist', '/admin/client/blocklist.js', '/admin/api/blocklist-entries']) {
    const anonymous = await fetch(`${started.base}${path}`);
    assert.equal(anonymous.status, 401, path);
    assert.match(anonymous.headers.get('content-type') ?? '', /^application\/json/);
    assert.deepEqual(await anonymous.json(), {
      statusCode: 401,
      error: 'Unauthorized',
      message: 'unauthorized',
    });
  }
  const wrongToken = await fetch(`${started.base}/admin/blocklist`, {
    headers: { authorization: 'Bearer not-the-token' },
  });
  assert.equal(wrongToken.status, 401);

  const head = await fetch(`${started.base}/admin/blocklist`, {
    method: 'HEAD',
    headers: authHeaders(),
  });
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type') ?? '', /^text\/html/);
  assert.equal(await head.text(), '');
});

test('removed Blocklist form and RPC routes are standard 404s and perform no write', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const cases: readonly (readonly [string, string, string?, Record<string, string>?])[] = [
    ['POST', '/admin/blocklist', 'scope=chat%3Achannel%3A-1001111&authorIdentity=chat%3A520334623', { 'content-type': 'application/x-www-form-urlencoded' }],
    ['POST', '/admin/blocklist/remove', 'scope=chat%3Achannel%3A-1001111&authorIdentity=chat%3A520334623', { 'content-type': 'application/x-www-form-urlencoded' }],
    ['GET', '/admin/blocklist/remove'],
    ['PUT', '/admin/blocklist'],
    ['GET', '/admin/api/blocklist'],
    ['GET', '/admin/api/blocklist?scope=chat%3Achannel%3A-1001111'],
    ['POST', '/admin/api/blocklist', '{"scope":"chat:channel:-1001111","authorIdentity":"chat:520334623"}', { 'content-type': 'application/json' }],
    ['DELETE', '/admin/api/blocklist?scope=chat%3Achannel%3A-1001111&authorIdentity=chat%3A520334623'],
  ];
  for (const [method, path, body, headers] of cases) {
    const response = await fetch(`${started.base}${path}`, {
      method,
      headers: { cookie: started.cookie, ...(headers ?? {}) },
      ...(body === undefined ? {} : { body }),
      redirect: 'manual',
    });
    assert.equal(response.status, 404, `${method} ${path}`);
    assert.equal(response.headers.get('allow'), null, `${method} ${path} has no Allow header`);
    const payload = (await response.json()) as {
      statusCode: number;
      error: string;
      message: string;
    };
    assert.equal(payload.statusCode, 404);
    assert.equal(payload.error, 'Not Found');
    assert.match(payload.message, /not found/i);
  }
  const unauthenticatedPut = await fetch(`${started.base}/admin/blocklist`, { method: 'PUT' });
  assert.equal(unauthenticatedPut.status, 404, 'an unsupported method is a route miss before auth');
  assert.deepEqual(await started.service.repository.listBlocklistEntries(), []);
});

test('a cookie-authenticated API add is prospective: existing interactions, pages and targets stay untouched and only later observations are refused', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  const scope = `fake:${ALICE}`;
  const first = item({
    id: 'existing-like',
    author: BOB,
    links: [link('https://own.example/post/1')],
  });
  started.extension.setItems([first]);
  const initialPoll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(initialPoll.created, 1);
  const minted = initialPoll.sourcePagesMinted[0];
  assert.ok(minted !== undefined);
  const interactionsBefore = await started.service.repository.listInteractions(account.id);
  const pageBefore = await started.service.pipeline.renderSourcePage(minted.opaqueId);
  assert.ok(pageBefore !== undefined);
  const targetsBefore = interactionsBefore[0] === undefined
    ? []
    : await started.service.repository.listTargets(interactionsBefore[0].id);
  const requestsBefore = started.transport.requests.length;

  const added = await fetch(`${started.base}/admin/api/blocklist-entries`, {
    method: 'POST',
    headers: { cookie: started.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ scope, authorIdentity: BOB }),
  });
  assert.equal(added.status, 201);
  const addedEntry = (await added.json()) as {
    scope: string;
    authorIdentity: string;
    extensionId: string;
    channelKey: string;
  };
  assert.equal(addedEntry.scope, scope);
  assert.equal(addedEntry.authorIdentity, BOB);
  const location = added.headers.get('location') ?? '';
  assert.equal(
    location,
    `/admin/api/blocklist-entries/fake/${encodeURIComponent(ALICE)}/${encodeURIComponent(BOB)}`,
  );

  // Adding the entry changes nothing that already exists.
  assert.deepEqual(await started.service.repository.listInteractions(account.id), interactionsBefore);
  assert.deepEqual(
    interactionsBefore[0] === undefined
      ? []
      : await started.service.repository.listTargets(interactionsBefore[0].id),
    targetsBefore,
  );
  const pageAfter = await started.service.pipeline.renderSourcePage(minted.opaqueId);
  assert.equal(pageAfter?.etag, pageBefore.etag);
  assert.equal(pageAfter?.html, pageBefore.html);
  assert.equal(started.transport.requests.length, requestsBefore, 'no delivery is staged by an add');

  // A later observation by the blocked author is refused before any write.
  started.extension.setItems([
    first,
    item({
      id: 'later-blocked-like',
      author: BOB,
      links: [link('https://own.example/post/2')],
    }),
  ]);
  const blocked = await started.service.pipeline.recordPoll(account.id);
  assert.equal(blocked.suppressed, 1);
  assert.equal(blocked.created, 0);
  assert.deepEqual(blocked.sourcePagesMinted, []);
  assert.equal(started.transport.requests.length, requestsBefore);
  assert.equal((await started.service.repository.listInteractions(account.id)).length, 1);
  assert.ok(
    started.service.pipeline
      .examinedWithoutWebmention()
      .some(
        (examined) =>
          examined.siloItemId === 'later-blocked-like' &&
          examined.channelScope === scope &&
          /blocklist/i.test(examined.reason),
      ),
  );

  // Deleting the natural item URL re-admits the next observation.
  const removed = await fetch(`${started.base}${location}`, {
    method: 'DELETE',
    headers: { cookie: started.cookie },
  });
  assert.equal(removed.status, 204);
  const removedAgain = await fetch(`${started.base}${location}`, {
    method: 'DELETE',
    headers: { cookie: started.cookie },
  });
  assert.equal(removedAgain.status, 404);
  started.extension.setItems([
    first,
    item({
      id: 'later-allowed-like',
      author: BOB,
      links: [link('https://own.example/post/3')],
    }),
  ]);
  const allowed = await started.service.pipeline.recordPoll(account.id);
  assert.equal(allowed.suppressed, 0);
  assert.equal(allowed.created, 1);
  assert.equal(started.transport.requests.length, requestsBefore + 1);
});

test('a wildcard entry managed through the cookie API keeps the extension-wide semantics', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const author = 'chat:501';

  const added = await fetch(`${started.base}/admin/api/blocklist-entries`, {
    method: 'POST',
    headers: { cookie: started.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ scope: 'chat:*', authorIdentity: author }),
  });
  assert.equal(added.status, 201);
  assert.equal(added.headers.get('location'), '/admin/api/blocklist-entries/chat/*/chat%3A501');
  assert.deepEqual(await added.json(), {
    scope: 'chat:*',
    extensionId: 'chat',
    channelKey: '*',
    authorIdentity: author,
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const filtered = await page(
    started,
    `/admin/api/blocklist-entries?scope=${encodeURIComponent('chat:*')}`,
  );
  assert.equal(filtered.status, 200);
  const listed = JSON.parse(filtered.html) as { items: { scope: string; authorIdentity: string }[] };
  assert.deepEqual(
    listed.items.map((entry) => `${entry.scope} ${entry.authorIdentity}`),
    [`chat:* ${author}`],
  );

  const rejected = await fetch(`${started.base}/admin/api/blocklist-entries`, {
    method: 'POST',
    headers: { cookie: started.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ scope: 'social:*', authorIdentity: '@bob@example.social' }),
  });
  assert.equal(rejected.status, 400);
  const rejectedBody = (await rejected.json()) as { statusCode: number; message: string };
  assert.equal(rejectedBody.statusCode, 400);
  assert.match(rejectedBody.message, /extension-wide/i);
  assert.deepEqual(
    (await started.service.repository.listBlocklistEntries()).map(
      (entry) => `${entry.scope.extensionId}:${entry.scope.channelKey} ${entry.authorIdentity}`,
    ),
    [`chat:* ${author}`],
  );

  const removed = await fetch(
    `${started.base}/admin/api/blocklist-entries/chat/*/${encodeURIComponent(author)}`,
    { method: 'DELETE', headers: { cookie: started.cookie } },
  );
  assert.equal(removed.status, 204);
  assert.deepEqual(await started.service.repository.listBlocklistEntries(), []);
});

test('a publicUrl subdirectory prefixes the Blocklist shell, module, links and resources', async (t) => {
  const started = await (
    runningBlocklistUiService(t, { publicUrl: 'https://public.example/luigi/' })
  ).start();

  const entry = await fetch(`${started.base}/luigi/admin?token=${encodeURIComponent(ADMIN_TOKEN)}`, {
    redirect: 'manual',
  });
  assert.equal(entry.status, 302);
  assert.equal(entry.headers.get('location'), '/luigi/admin');
  const setCookie = entry.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /Path=\/luigi\/admin(?:;|$)/i);
  const cookie = setCookie.split(';')[0] ?? '';

  const shell = await page(started, '/luigi/admin/blocklist', { cookie });
  assert.equal(shell.status, 200);
  assert.ok(shell.html.includes('src="/luigi/admin/client/blocklist.js"'));
  for (const tab of ['', '/interactions', '/blocklist', '/mappings', '/tasks', '/own-sites']) {
    assert.ok(shell.html.includes(`href="/luigi/admin${tab}"`), `the prefixed tab link /luigi/admin${tab} is rendered`);
  }
  for (const element of elementsOf(shell.html)) {
    for (const name of ['href', 'src']) {
      const value = attributeOf(element, name);
      if (value === undefined) continue;
      assert.equal(
        value === '/admin' || value.startsWith('/admin/'),
        false,
        `${name} keeps the prefix: ${value}`,
      );
    }
  }
  assert.equal(shell.html.includes(ADMIN_TOKEN), false);

  const module = await fetch(`${started.base}/luigi/admin/client/blocklist.js`, {
    headers: { cookie },
  });
  assert.equal(module.status, 200);
  assert.match(module.headers.get('content-type') ?? '', /^text\/javascript/);

  const added = await fetch(`${started.base}/luigi/admin/api/blocklist-entries`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' }),
  });
  assert.equal(added.status, 201);
  assert.equal(
    added.headers.get('location'),
    '/luigi/admin/api/blocklist-entries/chat/channel%3A-1001111/chat%3A520334623',
  );
  const listed = await fetch(`${started.base}/luigi/admin/api/blocklist-entries`, {
    headers: { cookie },
  });
  assert.equal(listed.status, 200);
  const body = (await listed.json()) as { items: { scope: string; authorIdentity: string }[] };
  assert.deepEqual(
    body.items.map((item) => `${item.scope} ${item.authorIdentity}`),
    ['chat:channel:-1001111 chat:520334623'],
  );

  assert.equal((await fetch(`${started.base}/admin/blocklist`)).status, 404, 'no unprefixed alias');
  assert.equal(
    (await fetch(`${started.base}/admin/api/blocklist-entries`, { headers: { cookie } })).status,
    404,
  );
});
