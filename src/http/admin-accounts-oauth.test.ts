import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import type { CredentialFlow, SiloIdentity } from '../extension/interface.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import type { FakeExtension } from '../fixtures/fake-extension.ts';
import { walkthrough } from '../fixtures/harness.ts';
import type { Walkthrough } from '../fixtures/harness.ts';
import {
  attributeOf,
  descendantElements,
  elementsOf,
  elementsOfTag,
  elementsWithClass,
  textOf,
  titleOf,
  visibleBodyTextOf,
} from '../fixtures/html-dom.ts';
import type { HtmlElement } from '../fixtures/html-dom.ts';
import { AdminSurface } from './admin.ts';
import { LuigiHttpServer } from './http-server.ts';
import type { SiloAccountRecord } from '../repository/interface.ts';

/**
 * Ticket 35: the silo-account and OAuth journey over the real loopback
 * listener. The JSON API keeps its strict schemas and envelope, the accounts
 * page's Eta forms reach the same routes with URL-encoded bodies, and the
 * public OAuth callback renders through Eta while every protected route stays
 * behind Luigi's token check.
 */

const TOKEN = 'management-secret';
const AUTH = { authorization: `Bearer ${TOKEN}` };
const OAUTH_COMPLETION_FAILED = 'the authorization flow could not be completed';

interface AccountsFixture {
  readonly w: Walkthrough;
  readonly admin: AdminSurface;
  readonly origin: string;
  readonly adminRoot: string;
  readonly adminBase: string;
  readonly wakeCount: () => number;
  readonly collectAccounts: () => Promise<SiloAccountRecord[]>;
}

async function accountsFixture(
  t: TestContext,
  options: {
    readonly basePath?: string;
    readonly extension?: FakeExtension;
    readonly extraExtensions?: readonly FakeExtension[];
  } = {},
): Promise<AccountsFixture> {
  const w = await walkthrough(
    options.extension === undefined ? {} : { extension: options.extension },
  );
  for (const extension of options.extraExtensions ?? []) {
    w.registry.register(extension);
  }
  let localBaseUrl = '';
  let wakes = 0;
  const admin = new AdminSurface({
    pipeline: w.pipeline,
    repository: w.repo,
    registry: w.registry,
    token: TOKEN,
    ownSites: ['own.example'],
    localBaseUrl: () => localBaseUrl,
    logger: w.logger,
    ...(options.basePath === undefined ? {} : { basePath: options.basePath }),
    onAccountsChanged: () => {
      wakes += 1;
    },
  });
  const server = new LuigiHttpServer({
    pipeline: w.pipeline,
    host: '127.0.0.1',
    port: 0,
    admin,
    logger: w.logger,
    ...(options.basePath === undefined ? {} : { basePath: options.basePath }),
  });
  t.after(() => server.close());
  const bound = await server.start();
  localBaseUrl = `http://127.0.0.1:${bound.port}`;
  const adminRoot = `${options.basePath ?? ''}/admin`;
  return {
    w,
    admin,
    origin: localBaseUrl,
    adminRoot,
    adminBase: `${localBaseUrl}${adminRoot}`,
    wakeCount: () => wakes,
    collectAccounts: async () => w.repo.listSiloAccounts(),
  };
}

/** A fake extension whose identity follows the credential it was given. */
function identityExtension(options: {
  readonly id?: string;
  readonly flow?: CredentialFlow;
  readonly registrationUrl?: string;
} = {}): FakeExtension {
  const base = fakeExtension({
    id: options.id ?? 'fake',
    credentialFlow:
      options.flow ?? {
        kind: 'pasteToken',
        label: 'Paste the access token',
        hint: 'Find one under Settings > Access tokens.',
      },
  });
  const extension: FakeExtension = {
    ...base,
    async deriveIdentity(_ctx, credential): Promise<SiloIdentity> {
      return { accountId: `@${credential}@fake.example`, displayName: credential };
    },
  };
  return options.registrationUrl === undefined
    ? extension
    : {
        ...extension,
        credentialFlow: {
          kind: 'pasteBotToken',
          label: 'Bot token',
          hint: 'Make the bot an administrator of your channel.',
          registrationUrl: options.registrationUrl,
        },
      };
}

test('JSON account connect and disconnect routes validate strictly, return the account view and wake account work', async (t) => {
  const failingBase = fakeExtension({
    id: 'failing',
    credentialFlow: { kind: 'pasteToken', label: 'Token' },
  });
  const failing: FakeExtension = {
    ...failingBase,
    async deriveIdentity() {
      throw new Error('the silo refused the token');
    },
  };
  const fixture = await accountsFixture(t, { extraExtensions: [failing] });
  const { origin, adminRoot, w } = fixture;
  const url = (path: string): string => `${origin}${adminRoot}${path}`;
  const seeded = w.account;
  const wakesBefore = fixture.wakeCount();

  // Extra JSON fields stay accepted and ignored; successful connect wakes work.
  const connected = await fetch(url('/api/accounts'), {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({
      extensionId: 'fake',
      credential: 'second-token',
      ignored: { nested: true },
    }),
  });
  assert.equal(connected.status, 200);
  assert.match(connected.headers.get('content-type') ?? '', /^application\/json/);
  const connectedBody = (await connected.json()) as {
    account: { id: string; extensionId: string; connected: boolean; identity: { accountId: string } };
  };
  assert.equal(connectedBody.account.id, seeded.id);
  assert.equal(connectedBody.account.extensionId, 'fake');
  assert.equal(connectedBody.account.connected, true);
  assert.equal(connectedBody.account.identity.accountId, '@alice@fake.example');
  assert.equal(fixture.wakeCount(), wakesBefore + 1, 'connect wakes account work');
  const storedAfterConnect = await w.repo.getSiloAccount(seeded.id);
  assert.equal(w.credentialCipher.decrypt(storedAfterConnect?.credential ?? ''), 'second-token');

  for (const invalid of [
    { extensionId: 'fake' },
    { credential: 'x' },
    { extensionId: 5, credential: 'x' },
    { extensionId: 'fake', credential: true },
  ]) {
    const rejected = await fetch(url('/api/accounts'), {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify(invalid),
    });
    assert.equal(rejected.status, 400, `${JSON.stringify(invalid)} is rejected`);
    const body = (await rejected.json()) as {
      statusCode: number;
      code: string;
      error: string;
      message: string;
      validation?: unknown[];
    };
    assert.equal(body.statusCode, 400);
    assert.equal(body.code, 'FST_ERR_VALIDATION');
    assert.equal(body.error, 'Bad Request');
    assert.ok(Array.isArray(body.validation) && body.validation.length > 0);
  }

  // Blank strings pass the schema and fail the application check with Luigi's message.
  const blankExtension = await fetch(url('/api/accounts'), {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: '   ', credential: 'x' }),
  });
  assert.equal(blankExtension.status, 400);
  assert.equal(((await blankExtension.json()) as { message: string }).message, 'extensionId is required and must be a non-empty string');
  const blankCredential = await fetch(url('/api/accounts'), {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'fake', credential: '   ' }),
  });
  assert.equal(blankCredential.status, 400);
  assert.equal(((await blankCredential.json()) as { message: string }).message, 'credential is required and must be a non-empty string');

  const unknownExtension = await fetch(url('/api/accounts'), {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'missing', credential: 'x' }),
  });
  assert.equal(unknownExtension.status, 404);
  assert.deepEqual(await unknownExtension.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no extension registered: missing',
  });

  const upstreamFailure = await fetch(url('/api/accounts'), {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'failing', credential: 'x' }),
  });
  assert.equal(upstreamFailure.status, 502);
  assert.deepEqual(await upstreamFailure.json(), {
    statusCode: 502,
    error: 'Bad Gateway',
    message: 'the silo refused the token',
  });

  // Canonical disconnect, reconnect, and the POST alias all update the view.
  const disconnected = await fetch(url(`/api/accounts/${encodeURIComponent(seeded.id)}`), {
    method: 'DELETE',
    headers: AUTH,
  });
  assert.equal(disconnected.status, 200);
  const disconnectedBody = (await disconnected.json()) as {
    account: { connected: boolean; disabledAt?: string };
  };
  assert.equal(disconnectedBody.account.connected, false);
  assert.ok(disconnectedBody.account.disabledAt !== undefined);
  assert.equal(fixture.wakeCount(), wakesBefore + 2, 'disconnect wakes account work');
  assert.equal((await w.repo.getSiloAccount(seeded.id))?.credential, '');

  const reconnected = await fetch(url('/api/accounts'), {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'fake', credential: 'third-token' }),
  });
  assert.equal(reconnected.status, 200);
  const alias = await fetch(
    url(`/api/accounts/${encodeURIComponent(seeded.id)}/disconnect`),
    {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: '{}',
    },
  );
  assert.equal(alias.status, 200);
  assert.equal(((await alias.json()) as { account: { connected: boolean } }).account.connected, false);
  assert.equal(fixture.wakeCount(), wakesBefore + 4);

  for (const [method, path] of [
    ['DELETE', '/api/accounts/no-such-account'],
    ['POST', '/api/accounts/no-such-account/disconnect'],
  ] as const) {
    const missing = await fetch(url(path), { method, headers: AUTH });
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), {
      statusCode: 404,
      error: 'Not Found',
      message: 'no such silo account: no-such-account',
    });
  }
});

test('OAuth redirect JSON routes validate strictly and keep Luigi public messages and the explicit 502', async (t) => {
  const redirect = identityExtension({
    id: 'oauth',
    flow: {
      kind: 'redirect',
      startUrl: 'https://auth.example/authorize',
      scopes: ['read:accounts'],
    },
  });
  const paste = identityExtension({ id: 'paste' });
  const invalidStartUrl = identityExtension({
    id: 'broken',
    flow: { kind: 'redirect', startUrl: 'not a url', scopes: [] },
  });
  const fixture = await accountsFixture(t, {
    extension: redirect,
    extraExtensions: [paste, invalidStartUrl],
  });
  const { origin, adminRoot, w } = fixture;
  const url = (path: string): string => `${origin}${adminRoot}${path}`;
  const post = (body: unknown): Promise<Response> =>
    fetch(url('/api/connect/redirect'), {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  for (const invalid of [{}, { extensionId: 5 }, { extensionId: null }]) {
    const rejected = await post(invalid);
    assert.equal(rejected.status, 400, `${JSON.stringify(invalid)} is rejected`);
    const responseBody = (await rejected.json()) as {
      statusCode: number;
      code: string;
      error: string;
      validation?: unknown[];
    };
    assert.equal(responseBody.statusCode, 400);
    assert.equal(responseBody.code, 'FST_ERR_VALIDATION');
    assert.equal(responseBody.error, 'Bad Request');
    assert.ok(Array.isArray(responseBody.validation));
  }

  const blank = await post({ extensionId: '   ' });
  assert.equal(blank.status, 400);
  assert.deepEqual(await blank.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: 'extensionId is required and must be a non-empty string',
  });
  const unknown = await post({ extensionId: 'missing' });
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no extension registered: missing',
  });
  const notRedirect = await post({ extensionId: 'paste' });
  assert.equal(notRedirect.status, 400);
  assert.deepEqual(await notRedirect.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: 'extension paste does not use a redirect credential flow',
  });

  // An invalid start URL is an unexpected server failure: the client sees the
  // generic 500 envelope and the full error reaches the log.
  const broken = await post({ extensionId: 'broken' });
  assert.equal(broken.status, 500);
  assert.deepEqual(await broken.json(), {
    statusCode: 500,
    error: 'Internal Server Error',
    message: 'internal server error',
  });
  const failures = w.logger.entries.filter((entry) => entry.message === 'http request failed');
  assert.equal(failures.length, 1, 'the unexpected start failure is logged once');
  assert.match(JSON.stringify(failures[0] ?? {}), /invalid startUrl/);

  const started = await post({ extensionId: 'oauth' });
  assert.equal(started.status, 200);
  const start = (await started.json()) as {
    flowId: string;
    state: string;
    redirectUri: string;
    authorizationUrl: string;
  };
  assert.equal(start.redirectUri, `${origin}${adminRoot}/oauth/callback`);
  assert.ok(start.state.length >= 24, 'the OAuth state is unguessable');
  assert.notEqual(start.state, start.flowId);
  const authorization = new URL(start.authorizationUrl);
  assert.equal(authorization.origin + authorization.pathname, 'https://auth.example/authorize');
  assert.equal(authorization.searchParams.get('response_type'), 'code');
  assert.equal(authorization.searchParams.get('redirect_uri'), start.redirectUri);
  assert.equal(authorization.searchParams.get('scope'), 'read:accounts');
  assert.equal(authorization.searchParams.get('state'), start.state);

  const missingFlow = await fetch(url('/api/connect/redirect/no-such-flow'), { headers: AUTH });
  assert.equal(missingFlow.status, 404);
  assert.deepEqual(await missingFlow.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such authorization flow',
  });

  const status = await fetch(url(`/api/connect/redirect/${encodeURIComponent(start.flowId)}`), {
    headers: AUTH,
  });
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { flowId: start.flowId, status: 'pending' });
  const statusHead = await fetch(url(`/api/connect/redirect/${encodeURIComponent(start.flowId)}`), {
    method: 'HEAD',
    headers: AUTH,
  });
  assert.equal(statusHead.status, 200);
  assert.equal(statusHead.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(await statusHead.text(), '');
});

for (const stage of ['exchange', 'connect'] as const) {
  test(`an unexpected OAuth ${stage} failure returns a generic 500, fails the flow safely and logs the full error once`, async (t) => {
    const internalMessage = `${stage} failed: internal upstream detail with a secret-looking value`;
    const redirect = identityExtension({
      id: 'oauth',
      flow: {
        kind: 'redirect',
        startUrl: 'https://auth.example/authorize',
        scopes: ['read:accounts'],
      },
    });
    const failing: FakeExtension =
      stage === 'exchange'
        ? {
            ...redirect,
            async exchangeAuthorizationCode() {
              throw new Error(internalMessage);
            },
          }
        : {
            ...redirect,
            async deriveIdentity() {
              // A thrown object carrying a 4xx statusCode is still an
              // unexpected completion failure and must not choose the public
              // error policy or reveal its message.
              throw Object.assign(new Error(internalMessage), { statusCode: 403 });
            },
          };
    const fixture = await accountsFixture(t, { extraExtensions: [failing] });
    const { origin, adminRoot, w } = fixture;
    const url = (path: string): string => `${origin}${adminRoot}${path}`;

    const started = await fetch(url('/api/connect/redirect'), {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ extensionId: 'oauth' }),
    });
    assert.equal(started.status, 200);
    const flow = (await started.json()) as { flowId: string; state: string };
    const wakesBefore = fixture.wakeCount();

    const callback = await fetch(
      url(`/oauth/callback?state=${encodeURIComponent(flow.state)}&code=callback-code`),
    );
    assert.equal(callback.status, 500);
    assert.match(callback.headers.get('content-type') ?? '', /^application\/json/);
    const callbackText = await callback.text();
    assert.equal(
      callbackText.includes(internalMessage),
      false,
      'the public callback response does not reveal the internal failure',
    );
    assert.deepEqual(JSON.parse(callbackText), {
      statusCode: 500,
      error: 'Internal Server Error',
      message: 'internal server error',
    });

    const statusResponse = await fetch(
      url(`/api/connect/redirect/${encodeURIComponent(flow.flowId)}`),
      { headers: AUTH },
    );
    assert.equal(statusResponse.status, 200);
    const statusText = await statusResponse.text();
    assert.equal(
      statusText.includes(internalMessage),
      false,
      'the flow status keeps only the generic public failure',
    );
    assert.deepEqual(JSON.parse(statusText), {
      flowId: flow.flowId,
      status: 'failed',
      error: OAUTH_COMPLETION_FAILED,
    });

    const failureLogs = w.logger.entries.filter(
      (entry) => entry.message === 'http request failed',
    );
    assert.equal(failureLogs.length, 1, 'the central handler logs the unexpected failure once');
    assert.equal(failureLogs[0]?.level, 'error');
    assert.ok(
      JSON.stringify(failureLogs[0]).includes(internalMessage),
      'the one error log carries the full failure',
    );
    assert.equal(
      w.logger.entries.filter((entry) =>
        JSON.stringify(entry).includes(internalMessage),
      ).length,
      1,
      'no second warning logs the internal failure',
    );
    assert.equal(fixture.wakeCount(), wakesBefore, 'a failed completion wakes no account work');
  });
}

for (const basePath of [undefined, '/luigi'] as const) {
  const deployment = basePath === undefined ? 'root deployment' : 'prefixed deployment';
  test(`OAuth pending, success and failure paths render Eta result pages publicly while protected routes stay guarded in the ${deployment}`, async (t) => {
    const redirect = identityExtension({
      id: 'oauth',
      flow: {
        kind: 'redirect',
        startUrl: 'https://auth.example/authorize',
        scopes: ['read:accounts', 'read:statuses'],
      },
    });
    const fixture = await accountsFixture(t, {
      extension: redirect,
      ...(basePath === undefined ? {} : { basePath }),
    });
    const { origin, adminRoot, w } = fixture;
    const url = (path: string): string => `${origin}${adminRoot}${path}`;
    const callbackUrl = (query: string): string =>
      `${origin}${adminRoot}/oauth/callback${query === '' ? '' : `?${query}`}`;
    const startFlow = async (): Promise<{
      flowId: string;
      state: string;
      redirectUri: string;
      authorizationUrl: string;
    }> => {
      const response = await fetch(url('/api/connect/redirect'), {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ extensionId: 'oauth' }),
      });
      assert.equal(response.status, 200);
      return (await response.json()) as {
        flowId: string;
        state: string;
        redirectUri: string;
        authorizationUrl: string;
      };
    };
    const flowStatus = async (
      flowId: string,
    ): Promise<{ flowId: string; status: string; account?: { identity: { accountId: string } }; error?: string }> => {
      const response = await fetch(url(`/api/connect/redirect/${encodeURIComponent(flowId)}`), {
        headers: AUTH,
      });
      assert.equal(response.status, 200);
      return (await response.json()) as {
        flowId: string;
        status: string;
        account?: { identity: { accountId: string } };
        error?: string;
      };
    };
    const assertResultPage = (
      html: string,
      title: string,
      detail: string,
    ): void => {
      assert.equal(titleOf(html), `luigi admin — ${title}`);
      assert.equal(elementsOfTag(html, 'h1').map((element) => textOf(element)).join(''), title);
      const detailElement = elementsWithClass(html, 'oauth-detail')[0];
      assert.ok(detailElement !== undefined, 'the result detail is present');
      assert.equal(textOf(detailElement), detail);
      assert.equal(elementsOfTag(html, 'style').length, 1, 'the shared inline style is rendered');
      assert.equal(elementsOfTag(html, 'script').length, 1, 'the shared inline script is rendered');
      assert.equal(elementsOfTag(html, 'link').length, 0, 'the result page loads no external assets');
    };

    // The pending flow is inspected by the CLI/API while the public callback
    // without its matching state fails with the escaped result page.
    const errorFlow = await startFlow();
    assert.equal(errorFlow.redirectUri, `${origin}${adminRoot}/oauth/callback`);
    assert.deepEqual(await flowStatus(errorFlow.flowId), {
      flowId: errorFlow.flowId,
      status: 'pending',
    });

    const unknownState = await fetch(callbackUrl('state=not-a-real-state'));
    assert.equal(unknownState.status, 400);
    assert.match(unknownState.headers.get('content-type') ?? '', /^text\/html; charset=utf-8$/);
    assertResultPage(await unknownState.text(), 'Authorization failed', 'unknown authorization state');

    // Anonymous callers never reach a parser or handler on protected routes.
    for (const [method, path, init] of [
      ['GET', '/api/accounts', {}],
      ['POST', '/api/accounts', { body: '{not json', contentType: 'application/json' }],
      ['POST', '/api/accounts', { body: 'x'.repeat(1_048_577), contentType: 'application/json' }],
      ['GET', `/api/connect/redirect/${encodeURIComponent(errorFlow.flowId)}`, {}],
      ['POST', '/api/connect/redirect', { body: '{not json', contentType: 'application/json' }],
      ['DELETE', `/api/accounts/${encodeURIComponent(w.account.id)}`, {}],
      ['POST', `/api/accounts/${encodeURIComponent(w.account.id)}/disconnect`, {}],
      ['GET', '', {}],
    ] as const) {
      const initWithBody = 'body' in init && init.body !== undefined
        ? { method, headers: { 'content-type': init.contentType }, body: init.body }
        : { method };
      const refused = await fetch(`${origin}${adminRoot}${path}`, initWithBody);
      assert.equal(refused.status, 401, `${method} ${path} requires a credential before parsing`);
      assert.deepEqual(await refused.json(), {
        statusCode: 401,
        error: 'Unauthorized',
        message: 'unauthorized',
      });
    }

    // A miss and an unsupported method are ordinary Fastify 404s even without
    // credentials; the public callback is the one registered public route.
    for (const [method, path] of [
      ['GET', '/not-registered'],
      ['POST', '/oauth/callback'],
      ['PUT', '/api/accounts'],
      ['GET', '/api/accounts/extra/path'],
    ] as const) {
      const missing = await fetch(`${origin}${adminRoot}${path}`, { method });
      assert.equal(missing.status, 404, `${method} ${path} is a 404 miss`);
      const body = (await missing.json()) as Record<string, unknown>;
      assert.equal(body['statusCode'], 404);
      assert.equal(body['error'], 'Not Found');
      assert.equal(typeof body['message'], 'string');
    }
    if (basePath !== undefined) {
      assert.equal((await fetch(`${origin}/admin/api/accounts`, { headers: AUTH })).status, 404);
      assert.equal((await fetch(`${origin}/admin/oauth/callback?state=x`)).status, 404);
    }

    // The authorization server's error parameter reaches the escaped Eta page,
    // and the flow's status reports failed with the public message.
    const denied = await fetch(
      callbackUrl(
        `state=${encodeURIComponent(errorFlow.state)}&error=${encodeURIComponent('access_denied')}`,
      ),
    );
    assert.equal(denied.status, 400);
    assert.match(denied.headers.get('content-type') ?? '', /^text\/html/);
    assertResultPage(await denied.text(), 'Authorization failed', 'authorization failed: access_denied');
    assert.deepEqual(await flowStatus(errorFlow.flowId), {
      flowId: errorFlow.flowId,
      status: 'failed',
      error: 'authorization failed: access_denied',
    });

    // A consumed state is no longer accepted.
    const replay = await fetch(
      callbackUrl(`state=${encodeURIComponent(errorFlow.state)}&code=late`),
    );
    assert.equal(replay.status, 400);
    assertResultPage(
      await replay.text(),
      'Authorization failed',
      'unknown authorization state',
    );

    // A state-bearing callback with no code fails the flow.
    const noCodeFlow = await startFlow();
    const noCode = await fetch(
      callbackUrl(`state=${encodeURIComponent(noCodeFlow.state)}`),
    );
    assert.equal(noCode.status, 400);
    assertResultPage(
      await noCode.text(),
      'Authorization failed',
      'the authorization callback carried no code',
    );
    assert.deepEqual(await flowStatus(noCodeFlow.flowId), {
      flowId: noCodeFlow.flowId,
      status: 'failed',
      error: 'the authorization callback carried no code',
    });

    // Hostile authorization-server error text stays text in title content,
    // body content and attributes.
    const attack = `"><script>alert("oauth")</script><img src=x onerror=alert(1)>&'`;
    const hostileFlow = await startFlow();
    const hostile = await fetch(
      callbackUrl(
        `state=${encodeURIComponent(hostileFlow.state)}&error=${encodeURIComponent(attack)}`,
      ),
    );
    assert.equal(hostile.status, 400);
    const hostileHtml = await hostile.text();
    assert.equal(hostileHtml.includes('<img'), false, 'hostile detail creates no image element');
    assert.equal(hostileHtml.includes('<script>alert'), false, 'hostile detail creates no script');
    assert.equal(elementsOfTag(hostileHtml, 'img').length, 0);
    assert.equal(elementsOfTag(hostileHtml, 'script').length, 1, 'only the shared script exists');
    for (const element of elementsOf(hostileHtml)) {
      for (const attribute of element.attrs) {
        assert.equal(attribute.name.startsWith('on'), false, `no event handler ${attribute.name}`);
      }
    }
    const hostileDetail = elementsWithClass(hostileHtml, 'oauth-detail')[0];
    assert.ok(hostileDetail !== undefined);
    assert.equal(textOf(hostileDetail), `authorization failed: ${attack}`);
    assert.deepEqual(await flowStatus(hostileFlow.flowId), {
      flowId: hostileFlow.flowId,
      status: 'failed',
      error: `authorization failed: ${attack}`,
    });

    // Success through the public callback creates the account, wakes work,
    // completes the flow and renders the escaped Eta result page.
    const wakesBefore = fixture.wakeCount();
    const successFlow = await startFlow();
    const callback = await fetch(
      callbackUrl(`state=${encodeURIComponent(successFlow.state)}&code=code-1`),
    );
    assert.equal(callback.status, 200);
    assert.match(callback.headers.get('content-type') ?? '', /^text\/html; charset=utf-8$/);
    assertResultPage(
      await callback.text(),
      'Account connected',
      'Connected oauth @code-1@fake.example. You can return to the terminal.',
    );
    assert.equal(fixture.wakeCount(), wakesBefore + 1, 'completing the callback wakes account work');
    const completed = await flowStatus(successFlow.flowId);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.account?.identity.accountId, '@code-1@fake.example');
    assert.equal(completed.error, undefined);
    const accounts = await fixture.collectAccounts();
    const connected = accounts.find((account) => account.identity.accountId === '@code-1@fake.example');
    assert.ok(connected !== undefined);
    assert.equal(connected.extensionId, 'oauth');
    assert.equal(w.credentialCipher.decrypt(connected.credential), 'code-1');

    // A minimal redirect server may echo only the code. Exactly one pending
    // flow binds to it; two pending flows are refused as ambiguous.
    const singleFlow = await startFlow();
    const codeOnly = await fetch(callbackUrl('code=code-2'));
    assert.equal(codeOnly.status, 200);
    assertResultPage(
      await codeOnly.text(),
      'Account connected',
      'Connected oauth @code-2@fake.example. You can return to the terminal.',
    );
    assert.equal((await flowStatus(singleFlow.flowId)).status, 'completed');

    const first = await startFlow();
    const second = await startFlow();
    const ambiguous = await fetch(callbackUrl('code=ambiguous'));
    assert.equal(ambiguous.status, 400);
    assertResultPage(
      await ambiguous.text(),
      'Authorization failed',
      'the callback did not carry a state',
    );
    assert.equal((await flowStatus(first.flowId)).status, 'pending');
    assert.equal((await flowStatus(second.flowId)).status, 'pending');

    // Complete both pending flows so the no-state refusal sees none pending.
    for (const flow of [first, second]) {
      const finish = await fetch(
        callbackUrl(`state=${encodeURIComponent(flow.state)}&code=code-${flow.flowId}`),
      );
      assert.equal(finish.status, 200);
    }
    const noPending = await fetch(callbackUrl(''));
    assert.equal(noPending.status, 401);
    assert.equal(await noPending.text(), 'unauthorized');
  });
}

function findConnectForm(
  html: string,
  action: string,
  extensionId: string,
): HtmlElement {
  const form = elementsOfTag(html, 'form').find(
    (candidate) =>
      attributeOf(candidate, 'action') === action &&
      descendantElements(candidate).some(
        (element) =>
          element.tagName === 'input' &&
          attributeOf(element, 'name') === 'extensionId' &&
          attributeOf(element, 'value') === extensionId,
      ),
  );
  assert.ok(form !== undefined, `the connect form for ${extensionId} posts to ${action}`);
  return form;
}

function disconnectFormFor(html: string, accountId: string, adminRoot: string): HtmlElement {
  const action = `${adminRoot}/api/accounts/${encodeURIComponent(accountId)}/disconnect`;
  const form = elementsOfTag(html, 'form').find(
    (candidate) => attributeOf(candidate, 'action') === action,
  );
  assert.ok(form !== undefined, `the disconnect form for ${accountId} is present`);
  return form;
}

for (const basePath of [undefined, '/luigi'] as const) {
  const deployment = basePath === undefined ? 'root deployment' : 'prefixed deployment';
  test(`the Eta accounts forms connect, start OAuth and disconnect through the existing routes in the ${deployment}`, async (t) => {
    const paste = identityExtension();
    const redirect = identityExtension({
      id: 'oauth',
      flow: {
        kind: 'redirect',
        startUrl: 'https://auth.example/authorize',
        scopes: ['read:accounts'],
      },
    });
    const fixture = await accountsFixture(t, {
      extension: paste,
      extraExtensions: [redirect],
      ...(basePath === undefined ? {} : { basePath }),
    });
    const { origin, adminRoot, w } = fixture;

    const entry = await fetch(`${origin}${adminRoot}?token=${encodeURIComponent(TOKEN)}`, {
      redirect: 'manual',
    });
    assert.equal(entry.status, 302);
    assert.equal(entry.headers.get('location'), adminRoot);
    const cookie = (entry.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    assert.match(cookie, new RegExp(`^luigi_admin=`));

    const pageResponse = await fetch(`${origin}${adminRoot}`, { headers: { cookie } });
    assert.equal(pageResponse.status, 200);
    assert.match(pageResponse.headers.get('content-type') ?? '', /^text\/html; charset=utf-8$/);
    const page = await pageResponse.text();
    for (const form of elementsOfTag(page, 'form')) {
      assert.equal(attributeOf(form, 'method')?.toLowerCase(), 'post');
      const action = attributeOf(form, 'action') ?? '';
      assert.equal(
        action.startsWith(`${adminRoot}/api/`),
        true,
        `form action keeps the configured root: ${action}`,
      );
    }
    const pasteForm = findConnectForm(page, `${adminRoot}/api/accounts`, 'fake');
    assert.match(textOf(pasteForm), /Paste the access token/);
    assert.match(textOf(pasteForm), /Find one under Settings > Access tokens\./);
    const redirectForm = findConnectForm(
      page,
      `${adminRoot}/api/connect/redirect`,
      'oauth',
    );
    assert.ok(redirectForm !== undefined);

    // Blank credential: 400 HTML, validation feedback, the submitted extension
    // choice kept and a credential value never echoed.
    const invalid = await fetch(`${origin}${adminRoot}/api/accounts`, {
      method: 'POST',
      headers: { cookie },
      body: new URLSearchParams({ extensionId: 'fake', credential: '   ' }),
      redirect: 'manual',
    });
    assert.equal(invalid.status, 400);
    assert.match(invalid.headers.get('content-type') ?? '', /^text\/html; charset=utf-8$/);
    const invalidHtml = await invalid.text();
    const formError = elementsWithClass(invalidHtml, 'form-error')[0];
    assert.ok(formError !== undefined, 'the validation error is rendered');
    assert.equal(attributeOf(formError, 'role'), 'alert');
    assert.match(textOf(formError), /credential is required and must be a non-empty string/);
    const rejectedPaste = findConnectForm(invalidHtml, `${adminRoot}/api/accounts`, 'fake');
    const rejectedInput = descendantElements(rejectedPaste).find(
      (element) => element.tagName === 'input' && attributeOf(element, 'name') === 'credential',
    );
    assert.ok(rejectedInput !== undefined);
    assert.equal(attributeOf(rejectedInput, 'aria-invalid'), 'true');
    assert.match(visibleBodyTextOf(invalidHtml), /@a-credential@fake\.example/);

    // Missing extension: 400 HTML with its own feedback; the submitted
    // credential stays out of the page.
    const missingExtension = await fetch(`${origin}${adminRoot}/api/accounts`, {
      method: 'POST',
      headers: { cookie },
      body: new URLSearchParams({ credential: 'do-not-echo-this' }),
      redirect: 'manual',
    });
    assert.equal(missingExtension.status, 400);
    const missingHtml = await missingExtension.text();
    assert.match(
      textOf(elementsWithClass(missingHtml, 'form-error')[0] as HtmlElement),
      /extensionId is required and must be a non-empty string/,
    );
    assert.equal(missingHtml.includes('do-not-echo-this'), false);

    // Repeated fields keep their first value.
    const repeated = await fetch(`${origin}${adminRoot}/api/accounts`, {
      method: 'POST',
      headers: { cookie },
      body: new URLSearchParams([
        ['extensionId', 'fake'],
        ['extensionId', 'oauth'],
        ['credential', 'first-secret'],
        ['credential', 'second-secret'],
      ]),
      redirect: 'manual',
    });
    assert.equal(repeated.status, 303);
    assert.equal(repeated.headers.get('location'), adminRoot);
    const firstStored = (await fixture.collectAccounts()).find(
      (account) => account.identity.accountId === '@first-secret@fake.example',
    );
    assert.ok(firstStored !== undefined, 'the first extension and credential values were used');
    assert.equal(w.credentialCipher.decrypt(firstStored.credential), 'first-secret');

    // A valid browser connect answers 303 to the accounts page and wakes work.
    const wakesBeforeConnect = fixture.wakeCount();
    const connected = await fetch(`${origin}${adminRoot}/api/accounts`, {
      method: 'POST',
      headers: { cookie },
      body: new URLSearchParams({ extensionId: 'fake', credential: 'form-token' }),
      redirect: 'manual',
    });
    assert.equal(connected.status, 303);
    assert.equal(connected.headers.get('location'), adminRoot);
    assert.equal(await connected.text(), '');
    assert.equal(fixture.wakeCount(), wakesBeforeConnect + 1);
    const formAccount = (await fixture.collectAccounts()).find(
      (account) => account.identity.accountId === '@form-token@fake.example',
    );
    assert.ok(formAccount !== undefined);
    assert.equal(w.credentialCipher.decrypt(formAccount.credential), 'form-token');
    const afterConnect = await (await fetch(`${origin}${adminRoot}`, { headers: { cookie } })).text();
    assert.ok(afterConnect.includes('@form-token@fake.example'));

    // The disconnect form uses the POST alias of the account route and 303s.
    const disconnectForm = disconnectFormFor(afterConnect, formAccount.id, adminRoot);
    assert.equal(attributeOf(disconnectForm, 'method')?.toLowerCase(), 'post');
    const wakesBeforeDisconnect = fixture.wakeCount();
    const disconnected = await fetch(
      `${origin}${attributeOf(disconnectForm, 'action') ?? ''}`,
      {
        method: 'POST',
        headers: { cookie },
        body: new URLSearchParams(),
        redirect: 'manual',
      },
    );
    assert.equal(disconnected.status, 303);
    assert.equal(disconnected.headers.get('location'), adminRoot);
    assert.equal(fixture.wakeCount(), wakesBeforeDisconnect + 1);
    const afterDisconnect = (await fixture.collectAccounts()).find(
      (account) => account.id === formAccount.id,
    );
    assert.equal(afterDisconnect?.credential, '');
    assert.ok(afterDisconnect?.disabledAt instanceof Date);
    const disconnectedPage = await (await fetch(`${origin}${adminRoot}`, { headers: { cookie } })).text();
    assert.ok(disconnectedPage.includes('@form-token@fake.example'));
    assert.match(visibleBodyTextOf(disconnectedPage), /Disabled/);

    // Unknown disconnect targets keep Luigi's 404 message as a 404 HTML page
    // for browser submissions and as the standard envelope for JSON callers.
    const unknownDisconnect = await fetch(
      `${origin}${adminRoot}/api/accounts/no-such-account/disconnect`,
      {
        method: 'POST',
        headers: { cookie },
        body: new URLSearchParams(),
        redirect: 'manual',
      },
    );
    assert.equal(unknownDisconnect.status, 404);
    assert.match(unknownDisconnect.headers.get('content-type') ?? '', /^text\/html/);
    assert.match(
      textOf(elementsWithClass(await unknownDisconnect.text(), 'form-error')[0] as HtmlElement),
      /no such silo account: no-such-account/,
    );

    // Starting an OAuth flow from the browser form 303s to the authorization
    // server, whose redirect back to the public callback completes the flow.
    const wakesBeforeOAuth = fixture.wakeCount();
    const started = await fetch(`${origin}${adminRoot}/api/connect/redirect`, {
      method: 'POST',
      headers: { cookie },
      body: new URLSearchParams({ extensionId: 'oauth' }),
      redirect: 'manual',
    });
    assert.equal(started.status, 303);
    const authorizationLocation = started.headers.get('location');
    assert.ok(authorizationLocation !== null);
    const authorizationUrl = new URL(authorizationLocation);
    assert.equal(authorizationUrl.origin + authorizationUrl.pathname, 'https://auth.example/authorize');
    assert.equal(authorizationUrl.searchParams.get('response_type'), 'code');
    assert.equal(
      authorizationUrl.searchParams.get('redirect_uri'),
      `${origin}${adminRoot}/oauth/callback`,
    );
    assert.equal(authorizationUrl.searchParams.get('scope'), 'read:accounts');
    const state = authorizationUrl.searchParams.get('state');
    assert.ok(state !== null && state.length >= 24);
    const returnUrl = new URL(authorizationUrl.searchParams.get('redirect_uri') ?? '');
    returnUrl.searchParams.set('code', 'browser-code');
    returnUrl.searchParams.set('state', state);
    const completed = await fetch(returnUrl, { redirect: 'manual' });
    assert.equal(completed.status, 200);
    assert.match(await completed.text(), /Account connected/);
    assert.equal(fixture.wakeCount(), wakesBeforeOAuth + 1);
    const browserAccount = (await fixture.collectAccounts()).find(
      (account) => account.identity.accountId === '@browser-code@fake.example',
    );
    assert.ok(browserAccount !== undefined);
    assert.equal(w.credentialCipher.decrypt(browserAccount.credential), 'browser-code');
    const oauthPage = await (await fetch(`${origin}${adminRoot}`, { headers: { cookie } })).text();
    assert.ok(oauthPage.includes('@browser-code@fake.example'));

    // Invalid redirect-start forms render 400 HTML feedback; unknown
    // extensions keep their 404 status and public message.
    const blankRedirect = await fetch(`${origin}${adminRoot}/api/connect/redirect`, {
      method: 'POST',
      headers: { cookie },
      body: new URLSearchParams({ extensionId: '   ' }),
      redirect: 'manual',
    });
    assert.equal(blankRedirect.status, 400);
    assert.match(blankRedirect.headers.get('content-type') ?? '', /^text\/html/);
    assert.match(
      textOf(elementsWithClass(await blankRedirect.text(), 'form-error')[0] as HtmlElement),
      /extensionId is required and must be a non-empty string/,
    );
    const wrongFlow = await fetch(`${origin}${adminRoot}/api/connect/redirect`, {
      method: 'POST',
      headers: { cookie },
      body: new URLSearchParams({ extensionId: 'fake' }),
      redirect: 'manual',
    });
    assert.equal(wrongFlow.status, 400);
    assert.match(
      textOf(elementsWithClass(await wrongFlow.text(), 'form-error')[0] as HtmlElement),
      /extension fake does not use a redirect credential flow/,
    );
    const missingRedirect = await fetch(`${origin}${adminRoot}/api/connect/redirect`, {
      method: 'POST',
      headers: { cookie },
      body: new URLSearchParams({ extensionId: 'missing' }),
      redirect: 'manual',
    });
    assert.equal(missingRedirect.status, 404);
    assert.match(
      textOf(elementsWithClass(await missingRedirect.text(), 'form-error')[0] as HtmlElement),
      /no extension registered: missing/,
    );

    // JSON stays JSON even when the client asks for HTML: only the explicit
    // URL-encoded media type selects the browser-form branch.
    const json = await fetch(`${origin}${adminRoot}/api/accounts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        accept: 'text/html',
      },
      body: JSON.stringify({ extensionId: 'fake', credential: 'json-token' }),
      redirect: 'manual',
    });
    assert.equal(json.status, 200);
    assert.match(json.headers.get('content-type') ?? '', /^application\/json/);
    assert.equal(json.headers.get('location'), null);
    assert.equal(
      ((await json.json()) as { account: { connected: boolean } }).account.connected,
      true,
    );

    if (basePath !== undefined) {
      const unprefixed = await fetch(`${origin}/admin/api/accounts`, {
        method: 'POST',
        headers: { cookie },
        body: new URLSearchParams({ extensionId: 'fake', credential: 'nope' }),
        redirect: 'manual',
      });
      assert.equal(unprefixed.status, 404, 'unprefixed account routes stay absent');
    }
  });
}
