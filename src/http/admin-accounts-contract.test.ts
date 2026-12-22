import { test } from 'node:test';
import assert from 'node:assert/strict';

import { stubAdminSurface } from '../fixtures/admin-surface.ts';
import { CollectingLogger } from '../fixtures/test-doubles.ts';
import { AdminHttpError } from './admin/errors.ts';
import type { AdminAccountView } from './admin/accounts.ts';
import type { AdminAuthorizationFlow } from './admin/surface.ts';
import { buildHttpApp } from './app.ts';
import type { SourcePageRenderer } from './app.ts';

/**
 * Ticket 74: the silo-account and authorization-flow route schemas own request
 * validation, response serialization and the generated contract on the
 * assembled Fastify application.
 */

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

const TOKEN = 'management-secret';
const AUTHORIZATION = { authorization: `Bearer ${TOKEN}` };

const ACCOUNT_KEYS = [
  'id',
  'extensionId',
  'identity',
  'lastPolledAt',
  'lastDeliveryAt',
  'lastDeliveryState',
  'nextPollAt',
  'pollIntervalMs',
  'disabledAt',
  'disabledReason',
  'credentialError',
  'lossWindows',
  'createdAt',
  'connected',
];

const FLOW_KEYS = [
  'id',
  'extensionId',
  'status',
  'state',
  'redirectUri',
  'authorizationUrl',
  'account',
  'error',
];

function accountView(overrides: Partial<AdminAccountView> = {}): AdminAccountView {
  return {
    id: 'rec-1',
    extensionId: 'fake',
    identity: {
      accountId: '@alice@fake.example',
      displayName: 'Alice',
      avatarUrl: 'https://fake.example/avatars/alice.png',
      profileUrl: 'https://fake.example/@alice',
    },
    lastPolledAt: '2026-01-01T00:00:00.000Z',
    lastDeliveryAt: '2026-01-01T00:05:00.000Z',
    lastDeliveryState: 'sent',
    nextPollAt: '2026-01-01T00:10:00.000Z',
    pollIntervalMs: 300_000,
    disabledAt: '2026-01-02T00:00:00.000Z',
    disabledReason: 'token revoked by the silo',
    credentialError: 'the credential must be entered again',
    lossWindows: [
      {
        from: '2026-01-03T00:00:00.000Z',
        to: '2026-01-03T01:00:00.000Z',
        reason: 'the silo was unavailable',
      },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    connected: true,
    ...overrides,
  };
}

function minimalAccount(): AdminAccountView {
  return {
    id: 'rec-min',
    extensionId: 'fake',
    identity: { accountId: '@min@fake.example', displayName: 'Min' },
    createdAt: '2026-01-01T00:00:00.000Z',
    connected: false,
  };
}

function nullableAccount(): AdminAccountView {
  return {
    id: 'rec-null',
    extensionId: 'fake',
    identity: { accountId: '@null@fake.example', displayName: 'Null' },
    lastPolledAt: null,
    lastDeliveryAt: null,
    lastDeliveryState: null,
    nextPollAt: null,
    pollIntervalMs: null,
    disabledAt: null,
    disabledReason: null,
    credentialError: null,
    lossWindows: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    connected: false,
  };
}

function pendingFlow(overrides: Partial<AdminAuthorizationFlow> = {}): AdminAuthorizationFlow {
  return {
    id: 'flow-1',
    extensionId: 'oauth',
    status: 'pending',
    state: 'state-value',
    redirectUri: 'https://luigi.example/admin/oauth/callback',
    authorizationUrl: 'https://auth.example/authorize?state=state-value',
    ...overrides,
  };
}

function isStandardValidationError(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const record = body as Record<string, unknown>;
  return (
    record['statusCode'] === 400 &&
    record['error'] === 'Bad Request' &&
    record['code'] === 'FST_ERR_VALIDATION' &&
    typeof record['message'] === 'string' &&
    Array.isArray(record['validation']) &&
    record['validation'].length > 0
  );
}

test('account and flow responses serialize only declared fields, keep optional nulls and document Location on creations', async (t) => {
  const full = accountView();
  const minimal = minimalAccount();
  const nullable = nullableAccount();
  const created = accountView({ id: 'rec-new' });
  const existing = accountView({ id: 'rec-1' });
  const pending = pendingFlow();
  const completed = pendingFlow({
    id: 'flow-completed',
    status: 'completed',
    account: accountView({
      id: 'rec-flow',
      identity: { accountId: '@flow@fake.example', displayName: 'Flow' },
    }),
  });
  const admin = stubAdminSurface({
    async listAccountViews() {
      return [
        { ...full, extensionName: 'Fake Application', unexpected: 'drop' } as AdminAccountView,
        minimal,
        nullable,
      ];
    },
    async getAccountView(id) {
      return id === full.id ? full : undefined;
    },
    async connectAccount(input) {
      return input.credential === 'new-token'
        ? { account: created, created: true }
        : { account: existing, created: false };
    },
    async disconnectAccount() {
      return { account: existing };
    },
    startRedirectFlow() {
      return { ...pending, unexpected: 'drop' } as AdminAuthorizationFlow;
    },
    getRedirectFlow(id) {
      if (id === pending.id) return pending;
      if (id === completed.id) return completed;
      throw new AdminHttpError(404, 'no such authorization flow');
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());

  const listed = await app.inject({
    method: 'GET',
    url: '/admin/api/silo-accounts',
    headers: AUTHORIZATION,
  });
  assert.equal(listed.statusCode, 200);
  const listedBody = listed.json() as { items: Array<Record<string, unknown>> };
  assert.deepEqual(Object.keys(listedBody), ['items']);
  assert.equal(listedBody.items.length, 3);
  assert.deepEqual(listedBody.items[0], full);
  assert.deepEqual(
    Object.keys(listedBody.items[0] ?? {}).sort(),
    [...ACCOUNT_KEYS].sort(),
  );
  assert.deepEqual(listedBody.items[1], minimal);
  assert.deepEqual(listedBody.items[2], nullable);
  assert.equal(listedBody.items[2]?.['lastPolledAt'], null);
  assert.equal(listedBody.items[2]?.['lossWindows'], null);

  const single = await app.inject({
    method: 'GET',
    url: '/admin/api/silo-accounts/rec-1',
    headers: AUTHORIZATION,
  });
  assert.equal(single.statusCode, 200);
  assert.deepEqual(single.json(), full);

  const missingAccount = await app.inject({
    method: 'GET',
    url: '/admin/api/silo-accounts/no-such-account',
    headers: AUTHORIZATION,
  });
  assert.equal(missingAccount.statusCode, 404);
  assert.deepEqual(missingAccount.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such silo account: no-such-account',
  });

  const createdResponse = await app.inject({
    method: 'POST',
    url: '/admin/api/silo-accounts',
    headers: { ...AUTHORIZATION, 'content-type': 'application/json' },
    payload: JSON.stringify({ extensionId: 'fake', credential: 'new-token' }),
  });
  assert.equal(createdResponse.statusCode, 201);
  assert.equal(createdResponse.headers.location, '/admin/api/silo-accounts/rec-new');
  assert.deepEqual(createdResponse.json(), created);

  const reconnectedResponse = await app.inject({
    method: 'POST',
    url: '/admin/api/silo-accounts',
    headers: { ...AUTHORIZATION, 'content-type': 'application/json' },
    payload: JSON.stringify({ extensionId: 'fake', credential: 'existing-token' }),
  });
  assert.equal(reconnectedResponse.statusCode, 200);
  assert.equal(reconnectedResponse.headers.location, undefined);
  assert.deepEqual(reconnectedResponse.json(), existing);

  const disconnected = await app.inject({
    method: 'DELETE',
    url: '/admin/api/silo-accounts/rec-1/credential',
    headers: AUTHORIZATION,
  });
  assert.equal(disconnected.statusCode, 204);
  assert.equal(disconnected.body, '');

  const started = await app.inject({
    method: 'POST',
    url: '/admin/api/authorization-flows',
    headers: { ...AUTHORIZATION, 'content-type': 'application/json' },
    payload: JSON.stringify({ extensionId: 'oauth' }),
  });
  assert.equal(started.statusCode, 201);
  assert.equal(started.headers.location, '/admin/api/authorization-flows/flow-1');
  const startedBody = started.json() as Record<string, unknown>;
  assert.deepEqual(startedBody, pending);
  assert.deepEqual(Object.keys(startedBody), FLOW_KEYS.slice(0, 6));

  const readFlow = await app.inject({
    method: 'GET',
    url: '/admin/api/authorization-flows/flow-1',
    headers: AUTHORIZATION,
  });
  assert.equal(readFlow.statusCode, 200);
  assert.deepEqual(readFlow.json(), pending);

  const completedFlow = await app.inject({
    method: 'GET',
    url: '/admin/api/authorization-flows/flow-completed',
    headers: AUTHORIZATION,
  });
  assert.equal(completedFlow.statusCode, 200);
  const completedBody = completedFlow.json() as Record<string, unknown>;
  assert.deepEqual(
    Object.keys(completedBody),
    ['id', 'extensionId', 'status', 'state', 'redirectUri', 'authorizationUrl', 'account'],
  );
  assert.deepEqual(completedBody['account'], completed.account);

  const missingFlow = await app.inject({
    method: 'GET',
    url: '/admin/api/authorization-flows/no-such-flow',
    headers: AUTHORIZATION,
  });
  assert.equal(missingFlow.statusCode, 404);
  assert.deepEqual(missingFlow.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such authorization flow',
  });
});

test('account and flow request validation rejects closed shapes, wrong types, blank strings and unknown or repeated query parameters', async (t) => {
  const logger = new CollectingLogger();
  const calls: string[] = [];
  const account = accountView();
  const flow = pendingFlow();
  const admin = stubAdminSurface({
    async listAccountViews() {
      calls.push('listAccountViews');
      return [account];
    },
    async getAccountView() {
      calls.push('getAccountView');
      return account;
    },
    async connectAccount() {
      calls.push('connectAccount');
      return { account, created: true };
    },
    async disconnectAccount() {
      calls.push('disconnectAccount');
      return { account };
    },
    startRedirectFlow() {
      calls.push('startRedirectFlow');
      return flow;
    },
    getRedirectFlow() {
      calls.push('getRedirectFlow');
      return flow;
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin, logger });
  t.after(() => app.close());

  const post = (url: string, payload: string) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...AUTHORIZATION, 'content-type': 'application/json' },
      payload,
    });
  const get = (url: string) =>
    app.inject({ method: 'GET', url, headers: AUTHORIZATION });
  const remove = (url: string) =>
    app.inject({ method: 'DELETE', url, headers: AUTHORIZATION });

  for (const payload of [
    '[]',
    'null',
    'true',
    '"value"',
    '42',
    '{}',
    '{"extensionId":"fake"}',
    '{"credential":"x"}',
    '{"extensionId":5,"credential":"x"}',
    '{"extensionId":"fake","credential":true}',
    '{"extensionId":"fake","credential":null}',
    '{"extensionId":"fake","credential":"x","unexpected":true}',
    '{"extensionId":"","credential":"x"}',
    '{"extensionId":"   ","credential":"x"}',
    '{"extensionId":"fake","credential":" \\t\\n "}',
  ]) {
    const response = await post('/admin/api/silo-accounts', payload);
    assert.equal(response.statusCode, 400, `${payload} is rejected`);
    assert.ok(
      isStandardValidationError(response.json()),
      `${payload} answers the standard validation envelope: ${response.body}`,
    );
  }

  for (const payload of [
    '[]',
    'null',
    'true',
    '{}',
    '{"extensionId":5}',
    '{"extensionId":null}',
    '{"extensionId":""}',
    '{"extensionId":"   "}',
    '{"extensionId":"oauth","unexpected":1}',
  ]) {
    const response = await post('/admin/api/authorization-flows', payload);
    assert.equal(response.statusCode, 400, `${payload} is rejected`);
    assert.ok(
      isStandardValidationError(response.json()),
      `${payload} answers the standard validation envelope: ${response.body}`,
    );
  }

  for (const url of ['/admin/api/silo-accounts', '/admin/api/authorization-flows']) {
    const response = await app.inject({ method: 'POST', url, headers: AUTHORIZATION });
    assert.equal(response.statusCode, 400, `POST ${url} without a body is rejected`);
    assert.ok(
      isStandardValidationError(response.json()),
      `POST ${url} without a body answers the standard validation envelope: ${response.body}`,
    );
  }

  const validAccountBody = '{"extensionId":"fake","credential":"x"}';
  const validFlowBody = '{"extensionId":"oauth"}';
  for (const [method, url, payload] of [
    ['GET', '/admin/api/silo-accounts?unexpected=1', undefined],
    ['GET', '/admin/api/silo-accounts?unexpected=1&unexpected=2', undefined],
    ['GET', '/admin/api/silo-accounts/rec-1?unexpected=1', undefined],
    ['GET', '/admin/api/silo-accounts/rec-1?accountId=a&accountId=b', undefined],
    ['POST', '/admin/api/silo-accounts?unexpected=1', validAccountBody],
    ['POST', '/admin/api/silo-accounts?x=1&x=2', validAccountBody],
    ['DELETE', '/admin/api/silo-accounts/rec-1/credential?unexpected=1', undefined],
    ['DELETE', '/admin/api/silo-accounts/rec-1/credential?x=1&x=2', undefined],
    ['POST', '/admin/api/authorization-flows?unexpected=1', validFlowBody],
    ['POST', '/admin/api/authorization-flows?x=1&x=2', validFlowBody],
    ['GET', '/admin/api/authorization-flows/flow-1?unexpected=1', undefined],
    ['GET', '/admin/api/authorization-flows/flow-1?flowId=a&flowId=b', undefined],
    ['GET', '/admin/api/silo-accounts/%20', undefined],
    ['DELETE', '/admin/api/silo-accounts/%20/credential', undefined],
    ['GET', '/admin/api/authorization-flows/%20', undefined],
  ] as const) {
    let response;
    if (method === 'GET') response = await get(url);
    else if (method === 'DELETE') response = await remove(url);
    else response = await post(url, payload ?? '{}');
    assert.equal(response.statusCode, 400, `${method} ${url} is rejected`);
    assert.ok(
      isStandardValidationError(response.json()),
      `${method} ${url} answers the standard validation envelope: ${response.body}`,
    );
  }

  assert.deepEqual(calls, [], 'no invalid request reaches an account or flow operation');
  assert.deepEqual(
    logger.entries.filter((entry) => entry.level === 'error'),
    [],
    'expected validation failures are not logged as unexpected server errors',
  );
});

test('well-shaped account and flow requests keep domain outcomes, messages and the explicit 502 mapping', async (t) => {
  const account = accountView();
  const flow = pendingFlow();
  const receivedConnects: Array<{ extensionId: string; credential: string }> = [];
  const receivedFlowStarts: string[] = [];
  let connectFailure: AdminHttpError | undefined;
  let flowFailure: AdminHttpError | undefined;
  let disconnectFailure: AdminHttpError | undefined;
  const admin = stubAdminSurface({
    async getAccountView() {
      return undefined;
    },
    async connectAccount(input) {
      receivedConnects.push({ extensionId: input.extensionId, credential: input.credential });
      if (connectFailure !== undefined) throw connectFailure;
      return { account, created: true };
    },
    async disconnectAccount() {
      if (disconnectFailure !== undefined) throw disconnectFailure;
      return { account };
    },
    startRedirectFlow(extensionId) {
      receivedFlowStarts.push(extensionId);
      if (flowFailure !== undefined) throw flowFailure;
      return flow;
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());

  const post = (url: string, payload: unknown) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...AUTHORIZATION, 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    });

  connectFailure = new AdminHttpError(404, 'no extension registered: missing');
  let response = await post('/admin/api/silo-accounts', {
    extensionId: 'missing',
    credential: 'x',
  });
  assert.equal(response.statusCode, 404);
  assert.deepEqual(response.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no extension registered: missing',
  });

  connectFailure = new AdminHttpError(502, 'the silo refused the token');
  response = await post('/admin/api/silo-accounts', { extensionId: 'failing', credential: 'x' });
  assert.equal(response.statusCode, 502);
  assert.deepEqual(response.json(), {
    statusCode: 502,
    error: 'Bad Gateway',
    message: 'the silo refused the token',
  });

  disconnectFailure = new AdminHttpError(404, 'no such silo account: no-such-account');
  response = await app.inject({
    method: 'DELETE',
    url: '/admin/api/silo-accounts/no-such-account/credential',
    headers: AUTHORIZATION,
  });
  assert.equal(response.statusCode, 404);
  assert.deepEqual(response.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such silo account: no-such-account',
  });

  flowFailure = new AdminHttpError(404, 'no extension registered: missing');
  response = await post('/admin/api/authorization-flows', { extensionId: 'missing' });
  assert.equal(response.statusCode, 404);
  assert.deepEqual(response.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no extension registered: missing',
  });

  flowFailure = new AdminHttpError(400, 'extension paste does not use a redirect credential flow');
  response = await post('/admin/api/authorization-flows', { extensionId: 'paste' });
  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: 'extension paste does not use a redirect credential flow',
  });

  flowFailure = new AdminHttpError(502, 'the authorization server is unavailable');
  response = await post('/admin/api/authorization-flows', { extensionId: 'oauth' });
  assert.equal(response.statusCode, 502);
  assert.deepEqual(response.json(), {
    statusCode: 502,
    error: 'Bad Gateway',
    message: 'the authorization server is unavailable',
  });

  // Shape-valid strings reach the application untouched; trimming and other
  // domain normalization stay outside the schema.
  connectFailure = undefined;
  flowFailure = undefined;
  response = await post('/admin/api/silo-accounts', {
    extensionId: ' fake ',
    credential: '  token  ',
  });
  assert.equal(response.statusCode, 201);
  assert.deepEqual(receivedConnects.at(-1), {
    extensionId: ' fake ',
    credential: '  token  ',
  });
  response = await post('/admin/api/authorization-flows', { extensionId: ' oauth ' });
  assert.equal(response.statusCode, 201);
  assert.equal(receivedFlowStarts.at(-1), ' oauth ');
});
