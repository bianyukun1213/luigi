import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { TestContext } from 'node:test';

import type { CredentialFlow, SiloIdentity } from '../extension/interface.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import type { FakeExtension } from '../fixtures/fake-extension.ts';
import { walkthrough } from '../fixtures/harness.ts';
import type { Walkthrough } from '../fixtures/harness.ts';
import {
  attributeOf,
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
 * Ticket 44: the silo-account, extension and authorization-flow resources on
 * the RESTful Admin API, the data-free Accounts browser shell and the public
 * OAuth result page. The legacy account RPC routes and HTML form submissions
 * are gone with no compatibility alias.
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
  return {
    ...base,
    async deriveIdentity(_ctx, credential): Promise<SiloIdentity> {
      return { accountId: `@${credential}@fake.example`, displayName: credential };
    },
  };
}

test('extension resources are a RESTful collection and item behind admin auth', async (t) => {
  const paste = identityExtension({ id: 'paste' });
  const redirect = identityExtension({
    id: 'oauth',
    flow: {
      kind: 'redirect',
      startUrl: 'https://auth.example/authorize',
      scopes: ['read:accounts'],
    },
  });
  const fixture = await accountsFixture(t, { extension: paste, extraExtensions: [redirect] });
  const { origin, adminRoot } = fixture;
  const url = (path: string): string => `${origin}${adminRoot}${path}`;

  const anonymous = await fetch(url('/api/extensions'));
  assert.equal(anonymous.status, 401);
  const anonymousItem = await fetch(url('/api/extensions/paste'));
  assert.equal(anonymousItem.status, 401);

  const listed = await fetch(url('/api/extensions'), { headers: AUTH });
  assert.equal(listed.status, 200);
  assert.match(listed.headers.get('content-type') ?? '', /^application\/json/);
  assert.deepEqual(await listed.json(), {
    items: [
      {
        id: 'paste',
        displayName: 'Fake Application',
        credentialFlow: {
          kind: 'pasteToken',
          label: 'Paste the access token',
          hint: 'Find one under Settings > Access tokens.',
        },
      },
      {
        id: 'oauth',
        displayName: 'Fake Application',
        credentialFlow: {
          kind: 'redirect',
          startUrl: 'https://auth.example/authorize',
          scopes: ['read:accounts'],
        },
      },
    ],
  });

  const single = await fetch(url('/api/extensions/paste'), { headers: AUTH });
  assert.equal(single.status, 200);
  assert.deepEqual((await single.json() as { id: string }).id, 'paste');

  const missing = await fetch(url('/api/extensions/missing'), { headers: AUTH });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no extension registered: missing',
  });

  for (const [method, path] of [
    ['PUT', '/api/extensions'],
    ['DELETE', '/api/extensions/paste'],
    ['GET', '/api/extensions/paste/extra'],
    ['GET', '/api/accounts'],
    ['POST', '/api/accounts'],
    ['GET', '/api/connect/redirect/flow-1'],
    ['POST', '/api/connect/redirect'],
    ['DELETE', `/api/accounts/${encodeURIComponent(fixture.w.account.id)}`],
    ['POST', `/api/accounts/${encodeURIComponent(fixture.w.account.id)}/disconnect`],
  ] as const) {
    const gone = await fetch(url(path), {
      method,
      headers:
        method === 'POST'
          ? { ...AUTH, 'content-type': 'application/json' }
          : AUTH,
      ...(method === 'POST' ? { body: JSON.stringify({ extensionId: 'paste', credential: 'x' }) } : {}),
    });
    assert.equal(gone.status, 404, `${method} ${path} is removed`);
    const body = (await gone.json()) as Record<string, unknown>;
    assert.equal(body['statusCode'], 404);
    assert.equal(body['error'], 'Not Found');
    assert.equal(typeof body['message'], 'string');
  }
});

test('silo-account resources list, read, create with 201 and Location, reconnect with 200 and delete only the credential with 204', async (t) => {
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
  const fixture = await accountsFixture(t, {
    extension: identityExtension(),
    extraExtensions: [failing],
  });
  const { origin, adminRoot, w } = fixture;
  const url = (path: string): string => `${origin}${adminRoot}${path}`;
  const seeded = w.account;
  const wakesBefore = fixture.wakeCount();

  const listed = await fetch(url('/api/silo-accounts'), { headers: AUTH });
  assert.equal(listed.status, 200);
  const listedBody = (await listed.json()) as { items: Record<string, unknown>[] };
  assert.equal(listedBody.items.length, 1);
  assert.equal(listedBody.items[0]?.['id'], seeded.id);
  assert.equal(listedBody.items[0]?.['extensionId'], 'fake');
  assert.equal(
    (listedBody.items[0]?.['identity'] as { accountId: string }).accountId,
    seeded.identity.accountId,
  );
  assert.equal(listedBody.items[0]?.['connected'], true);
  assert.equal('accounts' in listedBody, false, 'the legacy wrapper is gone');

  const single = await fetch(url(`/api/silo-accounts/${encodeURIComponent(seeded.id)}`), {
    headers: AUTH,
  });
  assert.equal(single.status, 200);
  assert.deepEqual(await single.json(), listedBody.items[0]);

  // A new account answers 201 plus the item Location and the account resource.
  const connected = await fetch(url('/api/silo-accounts'), {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({
      extensionId: 'fake',
      credential: 'second-token',
      ignored: { nested: true },
    }),
  });
  assert.equal(connected.status, 201);
  assert.match(connected.headers.get('content-type') ?? '', /^application\/json/);
  const connectedBody = (await connected.json()) as {
    id: string;
    extensionId: string;
    connected: boolean;
    identity: { accountId: string };
  };
  assert.equal(connectedBody.extensionId, 'fake');
  assert.equal(connectedBody.connected, true);
  assert.equal(connectedBody.identity.accountId, '@second-token@fake.example');
  assert.notEqual(connectedBody.id, seeded.id);
  assert.equal(
    connected.headers.get('location'),
    `${adminRoot}/api/silo-accounts/${encodeURIComponent(connectedBody.id)}`,
  );
  assert.equal('account' in connectedBody, false, 'the body is the account resource');
  assert.equal(fixture.wakeCount(), wakesBefore + 1, 'connect wakes account work');
  const storedAfterConnect = await w.repo.getSiloAccount(connectedBody.id);
  assert.equal(w.credentialCipher.decrypt(storedAfterConnect?.credential ?? ''), 'second-token');

  // A reconnect keeps the account id and answers 200 without a Location.
  const reconnected = await fetch(url('/api/silo-accounts'), {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'fake', credential: 'second-token' }),
  });
  assert.equal(reconnected.status, 200);
  assert.equal(reconnected.headers.get('location'), null);
  const reconnectedBody = (await reconnected.json()) as { id: string };
  assert.equal(reconnectedBody.id, connectedBody.id);
  assert.equal(fixture.wakeCount(), wakesBefore + 2);

  for (const invalid of [
    { extensionId: 'fake' },
    { credential: 'x' },
    { extensionId: 5, credential: 'x' },
    { extensionId: 'fake', credential: true },
  ]) {
    const rejected = await fetch(url('/api/silo-accounts'), {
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

  const blankExtension = await fetch(url('/api/silo-accounts'), {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: '   ', credential: 'x' }),
  });
  assert.equal(blankExtension.status, 400);
  assert.equal(
    ((await blankExtension.json()) as { message: string }).message,
    'extensionId is required and must be a non-empty string',
  );
  const blankCredential = await fetch(url('/api/silo-accounts'), {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ extensionId: 'fake', credential: '   ' }),
  });
  assert.equal(blankCredential.status, 400);
  assert.equal(
    ((await blankCredential.json()) as { message: string }).message,
    'credential is required and must be a non-empty string',
  );

  const unknownExtension = await fetch(url('/api/silo-accounts'), {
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

  const upstreamFailure = await fetch(url('/api/silo-accounts'), {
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

  const missingAccount = await fetch(url('/api/silo-accounts/no-such-account'), {
    headers: AUTH,
  });
  assert.equal(missingAccount.status, 404);
  assert.deepEqual(await missingAccount.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such silo account: no-such-account',
  });

  // DELETE removes only the credential, keeps the record and wakes work.
  const disconnected = await fetch(
    url(`/api/silo-accounts/${encodeURIComponent(seeded.id)}/credential`),
    { method: 'DELETE', headers: AUTH },
  );
  assert.equal(disconnected.status, 204);
  assert.equal(await disconnected.text(), '');
  assert.equal(fixture.wakeCount(), wakesBefore + 3, 'disconnect wakes account work');
  const afterDisconnect = await w.repo.getSiloAccount(seeded.id);
  assert.equal(afterDisconnect?.credential, '');
  assert.ok(afterDisconnect?.disabledAt instanceof Date);
  const afterDisconnectView = await fetch(
    url(`/api/silo-accounts/${encodeURIComponent(seeded.id)}`),
    { headers: AUTH },
  );
  const afterBody = (await afterDisconnectView.json()) as {
    connected: boolean;
    disabledAt?: string;
  };
  assert.equal(afterBody.connected, false);
  assert.ok(typeof afterBody.disabledAt === 'string');

  const missingDisconnect = await fetch(url('/api/silo-accounts/no-such-account/credential'), {
    method: 'DELETE',
    headers: AUTH,
  });
  assert.equal(missingDisconnect.status, 404);
  assert.deepEqual(await missingDisconnect.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such silo account: no-such-account',
  });
});

test('authorization-flow resources start with 201 and Location and report pending, completed and failed states', async (t) => {
  const redirect = identityExtension({
    id: 'oauth',
    flow: {
      kind: 'redirect',
      startUrl: 'https://auth.example/authorize',
      scopes: ['read:accounts', 'read:statuses'],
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
    fetch(url('/api/authorization-flows'), {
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
  assert.equal(started.status, 201);
  assert.match(started.headers.get('content-type') ?? '', /^application\/json/);
  const start = (await started.json()) as {
    id: string;
    extensionId: string;
    status: string;
    state: string;
    redirectUri: string;
    authorizationUrl: string;
  };
  assert.equal(
    started.headers.get('location'),
    `${adminRoot}/api/authorization-flows/${encodeURIComponent(start.id)}`,
  );
  assert.equal(start.extensionId, 'oauth');
  assert.equal(start.status, 'pending');
  assert.equal(start.redirectUri, `${origin}${adminRoot}/oauth/callback`);
  assert.ok(start.state.length >= 24, 'the OAuth state is unguessable');
  assert.notEqual(start.state, start.id);
  const authorization = new URL(start.authorizationUrl);
  assert.equal(authorization.origin + authorization.pathname, 'https://auth.example/authorize');
  assert.equal(authorization.searchParams.get('response_type'), 'code');
  assert.equal(authorization.searchParams.get('redirect_uri'), start.redirectUri);
  assert.equal(authorization.searchParams.get('scope'), 'read:accounts read:statuses');
  assert.equal(authorization.searchParams.get('state'), start.state);

  const missingFlow = await fetch(url('/api/authorization-flows/no-such-flow'), { headers: AUTH });
  assert.equal(missingFlow.status, 404);
  assert.deepEqual(await missingFlow.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such authorization flow',
  });

  const status = await fetch(
    url(`/api/authorization-flows/${encodeURIComponent(start.id)}`),
    { headers: AUTH },
  );
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), start);
  const statusHead = await fetch(
    url(`/api/authorization-flows/${encodeURIComponent(start.id)}`),
    { method: 'HEAD', headers: AUTH },
  );
  assert.equal(statusHead.status, 200);
  assert.equal(statusHead.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(await statusHead.text(), '');

  // Denying the callback marks the flow failed with its public message.
  const deniedCallback = await fetch(
    url(
      `/oauth/callback?state=${encodeURIComponent(start.state)}&error=${encodeURIComponent('access_denied')}`,
    ),
  );
  assert.equal(deniedCallback.status, 400);
  const failed = (await (
    await fetch(url(`/api/authorization-flows/${encodeURIComponent(start.id)}`), { headers: AUTH })
  ).json()) as {
    id: string;
    extensionId: string;
    status: string;
    error?: string;
    account?: unknown;
    authorizationUrl: string;
  };
  assert.equal(failed.id, start.id);
  assert.equal(failed.extensionId, 'oauth');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'authorization failed: access_denied');
  assert.equal(failed.account, undefined);
  assert.equal(failed.authorizationUrl, start.authorizationUrl);

  // Completing a fresh flow marks it completed and embeds the account resource.
  const second = (await (await post({ extensionId: 'oauth' })).json()) as typeof start;
  const callback = await fetch(
    url(
      `/oauth/callback?state=${encodeURIComponent(second.state)}&code=${encodeURIComponent('code-1')}`,
    ),
  );
  assert.equal(callback.status, 200);
  assert.match(await callback.text(), /Account connected/);
  const completed = (await (
    await fetch(url(`/api/authorization-flows/${encodeURIComponent(second.id)}`), { headers: AUTH })
  ).json()) as {
    id: string;
    extensionId: string;
    status: string;
    account?: { extensionId: string; identity: { accountId: string } };
    error?: string;
  };
  assert.equal(completed.id, second.id);
  assert.equal(completed.extensionId, 'oauth');
  assert.equal(completed.status, 'completed');
  assert.equal(completed.error, undefined);
  assert.equal(completed.account?.extensionId, 'oauth');
  assert.equal(completed.account?.identity.accountId, '@code-1@fake.example');
});

for (const stage of ['exchange', 'connect'] as const) {
  test(`an unexpected OAuth ${stage} failure fails the flow safely and logs the full error once`, async (t) => {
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

    const started = await fetch(url('/api/authorization-flows'), {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ extensionId: 'oauth' }),
    });
    assert.equal(started.status, 201);
    const flow = (await started.json()) as { id: string; state: string };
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
      url(`/api/authorization-flows/${encodeURIComponent(flow.id)}`),
      { headers: AUTH },
    );
    assert.equal(statusResponse.status, 200);
    const statusText = await statusResponse.text();
    assert.equal(
      statusText.includes(internalMessage),
      false,
      'the flow resource keeps only the generic public failure',
    );
    const statusBody = JSON.parse(statusText) as Record<string, unknown>;
    assert.equal(statusBody['id'], flow.id);
    assert.equal(statusBody['status'], 'failed');
    assert.equal(statusBody['error'], OAUTH_COMPLETION_FAILED);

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
      id: string;
      state: string;
      redirectUri: string;
      authorizationUrl: string;
      status: string;
      extensionId: string;
    }> => {
      const response = await fetch(url('/api/authorization-flows'), {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ extensionId: 'oauth' }),
      });
      assert.equal(response.status, 201);
      return (await response.json()) as {
        id: string;
        state: string;
        redirectUri: string;
        authorizationUrl: string;
        status: string;
        extensionId: string;
      };
    };
    const flowStatus = async (
      flowId: string,
    ): Promise<{
      id: string;
      extensionId: string;
      status: string;
      account?: { identity: { accountId: string } };
      error?: string;
    }> => {
      const response = await fetch(
        url(`/api/authorization-flows/${encodeURIComponent(flowId)}`),
        { headers: AUTH },
      );
      assert.equal(response.status, 200);
      return (await response.json()) as {
        id: string;
        extensionId: string;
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
      assert.equal(elementsOfTag(html, 'script').length, 0, 'the result page carries no script');
      assert.equal(elementsOfTag(html, 'link').length, 0, 'the result page loads no external assets');
    };

    // The pending flow is inspected by the CLI/API while the public callback
    // without its matching state fails with the escaped result page.
    const errorFlow = await startFlow();
    assert.equal(errorFlow.redirectUri, `${origin}${adminRoot}/oauth/callback`);
    const pendingBody = await flowStatus(errorFlow.id);
    assert.equal(pendingBody.id, errorFlow.id);
    assert.equal(pendingBody.extensionId, 'oauth');
    assert.equal(pendingBody.status, 'pending');
    assert.equal(pendingBody.error, undefined);
    assert.equal(pendingBody.account, undefined);

    const unknownState = await fetch(callbackUrl('state=not-a-real-state'));
    assert.equal(unknownState.status, 400);
    assert.match(unknownState.headers.get('content-type') ?? '', /^text\/html; charset=utf-8$/);
    assertResultPage(await unknownState.text(), 'Authorization failed', 'unknown authorization state');

    // Anonymous callers never reach a parser or handler on protected routes.
    for (const [method, path, init] of [
      ['GET', '/api/extensions', {}],
      ['GET', '/api/extensions/oauth', {}],
      ['GET', '/api/silo-accounts', {}],
      ['GET', `/api/silo-accounts/${encodeURIComponent(w.account.id)}`, {}],
      ['POST', '/api/silo-accounts', { body: '{not json', contentType: 'application/json' }],
      ['POST', '/api/silo-accounts', { body: 'x'.repeat(1_048_577), contentType: 'application/json' }],
      ['DELETE', `/api/silo-accounts/${encodeURIComponent(w.account.id)}/credential`, {}],
      ['POST', '/api/authorization-flows', { body: '{not json', contentType: 'application/json' }],
      ['POST', '/api/authorization-flows', { body: 'x'.repeat(1_048_577), contentType: 'application/json' }],
      ['GET', `/api/authorization-flows/${encodeURIComponent(errorFlow.id)}`, {}],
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
      ['PUT', '/api/silo-accounts'],
      ['GET', '/api/silo-accounts/extra/path'],
      ['GET', '/api/authorization-flows/flow-1/extra'],
      ['GET', '/api/accounts'],
      ['POST', '/api/accounts'],
      ['POST', '/api/connect/redirect'],
      ['GET', `/api/connect/redirect/${encodeURIComponent(errorFlow.id)}`],
    ] as const) {
      const missing = await fetch(`${origin}${adminRoot}${path}`, { method });
      assert.equal(missing.status, 404, `${method} ${path} is a 404 miss`);
      const body = (await missing.json()) as Record<string, unknown>;
      assert.equal(body['statusCode'], 404);
      assert.equal(body['error'], 'Not Found');
      assert.equal(typeof body['message'], 'string');
    }
    if (basePath !== undefined) {
      assert.equal((await fetch(`${origin}/admin/api/silo-accounts`, { headers: AUTH })).status, 404);
      assert.equal((await fetch(`${origin}/admin/api/extensions`, { headers: AUTH })).status, 404);
      assert.equal((await fetch(`${origin}/admin/oauth/callback?state=x`)).status, 404);
    }

    // The authorization server's error parameter reaches the escaped Eta page,
    // and the flow resource reports failed with the public message.
    const denied = await fetch(
      callbackUrl(
        `state=${encodeURIComponent(errorFlow.state)}&error=${encodeURIComponent('access_denied')}`,
      ),
    );
    assert.equal(denied.status, 400);
    assert.match(denied.headers.get('content-type') ?? '', /^text\/html/);
    assertResultPage(await denied.text(), 'Authorization failed', 'authorization failed: access_denied');
    const deniedStatus = await flowStatus(errorFlow.id);
    assert.equal(deniedStatus.status, 'failed');
    assert.equal(deniedStatus.error, 'authorization failed: access_denied');
    assert.equal(deniedStatus.account, undefined);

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
    const noCodeStatus = await flowStatus(noCodeFlow.id);
    assert.equal(noCodeStatus.status, 'failed');
    assert.equal(noCodeStatus.error, 'the authorization callback carried no code');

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
    assert.equal(elementsOfTag(hostileHtml, 'script').length, 0, 'the result page carries no script');
    for (const element of elementsOf(hostileHtml)) {
      for (const attribute of element.attrs) {
        assert.equal(attribute.name.startsWith('on'), false, `no event handler ${attribute.name}`);
      }
    }
    const hostileDetail = elementsWithClass(hostileHtml, 'oauth-detail')[0];
    assert.ok(hostileDetail !== undefined);
    assert.equal(textOf(hostileDetail), `authorization failed: ${attack}`);
    assert.deepEqual(
      {
        status: (await flowStatus(hostileFlow.id)).status,
        error: (await flowStatus(hostileFlow.id)).error,
      },
      { status: 'failed', error: `authorization failed: ${attack}` },
    );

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
    const completed = await flowStatus(successFlow.id);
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
    assert.equal((await flowStatus(singleFlow.id)).status, 'completed');

    const first = await startFlow();
    const second = await startFlow();
    const ambiguous = await fetch(callbackUrl('code=ambiguous'));
    assert.equal(ambiguous.status, 400);
    assertResultPage(
      await ambiguous.text(),
      'Authorization failed',
      'the callback did not carry a state',
    );
    assert.equal((await flowStatus(first.id)).status, 'pending');
    assert.equal((await flowStatus(second.id)).status, 'pending');

    // Complete both pending flows so the no-state refusal sees none pending.
    for (const flow of [first, second]) {
      const finish = await fetch(
        callbackUrl(`state=${encodeURIComponent(flow.state)}&code=code-${flow.id}`),
      );
      assert.equal(finish.status, 200);
    }
    const noPending = await fetch(callbackUrl(''));
    assert.equal(noPending.status, 401);
    assert.equal(await noPending.text(), 'unauthorized');
  });
}

for (const basePath of [undefined, '/luigi'] as const) {
  const deployment = basePath === undefined ? 'root deployment' : 'prefixed deployment';
  test(`the Accounts page is an Eta shell whose native module is served behind admin auth in the ${deployment}`, async (t) => {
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
    assert.equal(titleOf(page), 'luigi admin — Accounts');
    assert.deepEqual(
      elementsOfTag(page, 'h1').map((element) => textOf(element)),
      ['Silo accounts'],
    );
    assert.match(visibleBodyTextOf(page), /luigi CLI/);
    assert.equal(page.includes(w.account.identity.accountId), false, 'the shell carries no account data');
    assert.equal(page.includes('@alice@fake.example'), false);
    assert.equal(page.includes('Fake Application'), false, 'the shell carries no extension data');
    for (const tag of ['form', 'input', 'button', 'table', 'textarea', 'select']) {
      assert.equal(elementsOfTag(page, tag).length, 0, `the shell carries no server ${tag}`);
    }
    assert.equal(page.includes('/api/accounts'), false, 'no legacy account action is rendered');
    const mounts = elementsOf(page).filter(
      (element) => attributeOf(element, 'data-accounts-root') !== undefined,
    );
    assert.equal(mounts.length, 1, 'one client mount is present');
    const mount = mounts[0] as HtmlElement;
    assert.equal(textOf(mount), '', 'the mount starts empty');
    const moduleScripts = elementsOfTag(page, 'script').filter(
      (element) => attributeOf(element, 'src') !== undefined,
    );
    assert.equal(moduleScripts.length, 1);
    assert.equal(attributeOf(moduleScripts[0] as HtmlElement, 'type'), 'module');
    assert.equal(
      attributeOf(moduleScripts[0] as HtmlElement, 'src'),
      `${adminRoot}/client/accounts.js`,
    );
    assert.equal(page.includes(TOKEN), false);

    // The authenticated module source uses the new resources and keeps the
    // management token out of client storage or headers.
    const anonymousModule = await fetch(`${origin}${adminRoot}/client/accounts.js`);
    assert.equal(anonymousModule.status, 401);
    const moduleResponse = await fetch(`${origin}${adminRoot}/client/accounts.js`, {
      headers: { cookie },
    });
    assert.equal(moduleResponse.status, 200);
    assert.equal(moduleResponse.headers.get('content-type'), 'text/javascript; charset=utf-8');
    const source = await moduleResponse.text();
    assert.match(source, /from '\.\/shared\.js'/);
    assert.match(source, /\/api\/silo-accounts/);
    assert.match(source, /\/api\/extensions/);
    assert.match(source, /\/api\/authorization-flows/);
    assert.match(source, /\/credential/);
    assert.equal(source.includes('/api/accounts'), false);
    assert.equal(source.includes('/api/connect/redirect'), false);
    assert.equal(source.includes('localStorage'), false);
    assert.equal(source.includes('sessionStorage'), false);
    assert.equal(source.includes('document.cookie'), false);
    assert.equal(source.includes('innerHTML'), false);
    assert.equal(source.includes(TOKEN), false);
    const diskSource = readFileSync(new URL('./client/accounts.js', import.meta.url), 'utf8');
    assert.equal(diskSource.includes('localStorage'), false);

    // The authenticated cookie reaches the new account and extension resources.
    const accounts = await fetch(`${origin}${adminRoot}/api/silo-accounts`, {
      headers: { cookie },
    });
    assert.equal(accounts.status, 200);
    assert.equal(
      ((await accounts.json()) as { items: { id: string }[] }).items[0]?.id,
      w.account.id,
    );
    const extensions = await fetch(`${origin}${adminRoot}/api/extensions`, {
      headers: { cookie },
    });
    assert.equal(extensions.status, 200);
    assert.deepEqual(
      ((await extensions.json()) as { items: { id: string }[] }).items.map((item) => item.id),
      ['fake', 'oauth'],
    );

    // The removed HTML form action, URL-encoded and JSON, has no route.
    for (const path of ['/api/accounts', '/api/connect/redirect']) {
      const legacyForm = await fetch(`${origin}${adminRoot}${path}`, {
        method: 'POST',
        headers: { cookie },
        body: new URLSearchParams({ extensionId: 'fake', credential: 'token' }),
        redirect: 'manual',
      });
      assert.equal(legacyForm.status, 404, `${path} no longer accepts HTML form posts`);
    }
    if (basePath !== undefined) {
      const unprefixed = await fetch(`${origin}/admin/api/accounts`, {
        method: 'POST',
        headers: { cookie },
        body: new URLSearchParams({ extensionId: 'fake', credential: 'nope' }),
        redirect: 'manual',
      });
      assert.equal(unprefixed.status, 404, 'unprefixed account routes stay absent');
      const unprefixedPage = await fetch(`${origin}/admin`, { headers: { cookie } });
      assert.equal(unprefixedPage.status, 404);
    }
  });
}
