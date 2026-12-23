import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Type } from '@sinclair/typebox';

import { HISTORY_IMPORT_COLLECTION } from '../../src/extensions/telegram/admin/names.ts';
import { stubAdminSurface } from '../support/doubles/admin-surface-double.ts';
import { CollectingLogger } from '../support/doubles/test-doubles.ts';
import { isStandardValidationError } from '../support/assertions/standard-validation-error.ts';
import type { TaskDescriptor, TaskView } from '../../src/scheduling/task-registry.ts';
import { AdminHttpError } from '../../src/http/admin/errors.ts';
import { buildHttpApp } from '../../src/http/app.ts';
import { documentationAdminSurface } from '../../src/http/admin/documentation-surface.ts';
import type { SourcePageRenderer } from '../../src/http/app.ts';

/**
 * Ticket 73: the shared schema contract foundation, proved through the Tasks
 * family on the assembled Fastify application.
 */

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

const TOKEN = 'management-secret';
const AUTHORIZATION = { authorization: `Bearer ${TOKEN}` };

const TASK_KEYS = [
  'id',
  'label',
  'enabled',
  'forceSupported',
  'kind',
  'intervalMs',
  'running',
  'pendingWake',
  'pendingForce',
  'nextCheckAt',
  'nextDueAt',
  'lastStartedAt',
  'lastFinishedAt',
  'lastSummary',
  'lastError',
  'disabledReason',
];

function taskView(overrides: Partial<TaskView> = {}): TaskView {
  return {
    id: 'poll',
    label: 'Account poll',
    enabled: true,
    forceSupported: true,
    kind: 'due-driven',
    intervalMs: 30_000,
    running: false,
    pendingWake: false,
    pendingForce: false,
    nextCheckAt: new Date('2030-01-01T00:00:30.000Z'),
    nextDueAt: undefined,
    lastStartedAt: new Date('2030-01-01T00:00:00.000Z'),
    lastFinishedAt: new Date('2030-01-01T00:00:00.000Z'),
    lastSummary: '0 polled',
    lastError: undefined,
    disabledReason: null,
    ...overrides,
  };
}

function taskDescriptor(overrides: Partial<TaskDescriptor> = {}): TaskDescriptor {
  return {
    id: 'poll',
    label: 'Account poll',
    enabled: true,
    forceSupported: true,
    kind: 'due-driven',
    intervalMs: 30_000,
    loop: {
      status() {
        return {
          running: false,
          pendingWake: true,
          pendingForce: false,
          nextCheckAt: undefined,
          lastStartedAt: new Date('2030-01-01T00:00:00.000Z'),
          lastFinishedAt: undefined,
          lastOutcome: undefined,
          lastError: undefined,
        };
      },
      wake() {},
    },
    ...overrides,
  };
}

test('Tasks routes serialize only the declared task resource fields with the declared statuses', async (t) => {
  const poll = taskView();
  const avatars = taskView({
    id: 'avatars',
    label: 'Avatar work',
    enabled: false,
    forceSupported: false,
    kind: 'due-driven',
    nextCheckAt: undefined,
    lastStartedAt: undefined,
    lastFinishedAt: undefined,
    lastSummary: undefined,
    disabledReason: 'Avatar storage is not configured',
  });
  const admin = stubAdminSurface({
    async listTaskViews() {
      // The extra property is not part of TaskView; it must not reach the wire.
      return [
        { ...poll, unexpected: 'drop' } as TaskView,
        avatars,
      ];
    },
    triggerTask() {
      return taskDescriptor();
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());

  const collection = await app.inject({
    method: 'GET',
    url: '/admin/api/tasks',
    headers: AUTHORIZATION,
  });
  assert.equal(collection.statusCode, 200);
  const collectionBody = collection.json() as { items: Array<Record<string, unknown>> };
  assert.deepEqual(Object.keys(collectionBody), ['items']);
  assert.equal(collectionBody.items.length, 2);
  for (const item of collectionBody.items) {
    assert.deepEqual(Object.keys(item), TASK_KEYS);
  }
  assert.deepEqual(collectionBody.items[0], {
    id: 'poll',
    label: 'Account poll',
    enabled: true,
    forceSupported: true,
    kind: 'due-driven',
    intervalMs: 30_000,
    running: false,
    pendingWake: false,
    pendingForce: false,
    nextCheckAt: '2030-01-01T00:00:30.000Z',
    nextDueAt: null,
    lastStartedAt: '2030-01-01T00:00:00.000Z',
    lastFinishedAt: '2030-01-01T00:00:00.000Z',
    lastSummary: '0 polled',
    lastError: null,
    disabledReason: null,
  });
  assert.equal(collectionBody.items[1]?.disabledReason, 'Avatar storage is not configured');
  assert.equal(collectionBody.items[1]?.nextCheckAt, null);

  const single = await app.inject({
    method: 'GET',
    url: '/admin/api/tasks/poll',
    headers: AUTHORIZATION,
  });
  assert.equal(single.statusCode, 200);
  const singleBody = single.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(singleBody), TASK_KEYS);
  assert.equal(singleBody['id'], 'poll');

  const unknown = await app.inject({
    method: 'GET',
    url: '/admin/api/tasks/no-such-task',
    headers: AUTHORIZATION,
  });
  assert.equal(unknown.statusCode, 404);
  assert.deepEqual(unknown.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such scheduled task: no-such-task',
  });
});

test('responses are serialized through declared schemas and undeclared handler fields stay off the wire', async (t) => {
  const app = buildHttpApp({ pipeline: missingPages, admin: stubAdminSurface() });
  t.after(() => app.close());
  app.get(
    '/__test/serialization',
    {
      schema: {
        response: {
          200: Type.Object(
            {
              kept: Type.String(),
              optional: Type.Optional(Type.String()),
              nullable: Type.Union([Type.String(), Type.Null()]),
            },
            { additionalProperties: false },
          ),
        },
      },
    },
    async () => ({ kept: 'yes', nullable: null, dropped: 'no' }),
  );

  const response = await app.inject({ method: 'GET', url: '/__test/serialization' });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { kept: 'yes', nullable: null });
});

test('Tasks request validation rejects wrong JSON types, unknown keys and blank strings before the handler', async (t) => {
  const logger = new CollectingLogger();
  const calls: Array<{ id: string; options: unknown }> = [];
  const admin = stubAdminSurface({
    async listTaskViews() {
      return [taskView()];
    },
    triggerTask(id, options) {
      calls.push({ id, options });
      return taskDescriptor();
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin, logger });
  t.after(() => app.close());

  // A required-field schema on the same application proves Fastify answers a
  // missing required property with the standard validation envelope.
  app.post(
    '/__test/required',
    {
      schema: {
        body: Type.Object(
          { name: Type.String({ pattern: '\\S' }) },
          { additionalProperties: false },
        ),
      },
    },
    async (request) => request.body,
  );

  const postRun = (url: string, payload?: string, contentType = 'application/json') =>
    app.inject({
      method: 'POST',
      url,
      headers: {
        ...AUTHORIZATION,
        ...(payload === undefined ? {} : { 'content-type': contentType }),
      },
      ...(payload === undefined ? {} : { payload }),
    });
  const get = (url: string) =>
    app.inject({ method: 'GET', url, headers: AUTHORIZATION });

  for (const payload of [
    '[]',
    'null',
    'true',
    '"force"',
    '42',
    '{"force":"true"}',
    '{"force":1}',
    '{"force":0}',
    '{"force":null}',
    '{"force":[]}',
    '{"force":{}}',
    '{"force":true,"unexpected":true}',
    '{"unexpected":true}',
  ]) {
    const response = await postRun('/admin/api/tasks/poll/runs', payload);
    assert.equal(response.statusCode, 400, `${payload} is rejected`);
    assert.ok(
      isStandardValidationError(response.json()),
      `${payload} answers the standard validation envelope: ${response.body}`,
    );
  }

  for (const payload of ['{}', '{"name":5}', '{"name":"   "}', '{"name":"ok","extra":1}']) {
    const response = await app.inject({
      method: 'POST',
      url: '/__test/required',
      headers: { 'content-type': 'application/json' },
      payload,
    });
    assert.equal(response.statusCode, 400, `${payload} is rejected`);
    assert.ok(
      isStandardValidationError(response.json()),
      `${payload} answers the standard validation envelope: ${response.body}`,
    );
  }

  for (const url of [
    '/admin/api/tasks?unexpected=1',
    '/admin/api/tasks?unexpected=1&unexpected=2',
    '/admin/api/tasks/poll?unexpected=1',
    '/admin/api/tasks/%20',
    '/admin/api/tasks/%20/runs',
  ]) {
    const response =
      url.endsWith('/runs')
        ? await postRun(url, '{}')
        : await get(url);
    assert.equal(response.statusCode, 400, `${url} is rejected`);
    assert.ok(
      isStandardValidationError(response.json()),
      `${url} answers the standard validation envelope: ${response.body}`,
    );
  }

  const runBlank = await postRun('/admin/api/tasks/%20/runs', '{}');
  assert.equal(runBlank.statusCode, 400);
  assert.ok(isStandardValidationError(runBlank.json()));

  assert.deepEqual(calls, [], 'no invalid request reaches the task trigger');
  assert.deepEqual(
    logger.entries.filter((entry) => entry.level === 'error'),
    [],
    'expected validation failures are not logged as unexpected server errors',
  );
});

test('Tasks trigger keeps its domain outcomes and accepts an absent body, an empty object and real boolean force', async (t) => {
  const calls: Array<{ id: string; options: unknown }> = [];
  let failure: AdminHttpError | undefined;
  const admin = stubAdminSurface({
    triggerTask(id, options) {
      calls.push({ id, options });
      if (failure !== undefined) throw failure;
      return taskDescriptor();
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());

  const postRun = (id: string, payload?: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: `/admin/api/tasks/${id}/runs`,
      headers: {
        ...AUTHORIZATION,
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(payload === undefined ? {} : { payload }),
    });

  const accepted: Array<{ payload: string | undefined; force: boolean }> = [
    { payload: undefined, force: false },
    { payload: '{}', force: false },
    { payload: '{"force":false}', force: false },
    { payload: '{"force":true}', force: true },
  ];
  for (const variant of accepted) {
    const response = await postRun('poll', variant.payload);
    const text = response.body;
    assert.equal(response.statusCode, 202, `${String(variant.payload)}: ${text}`);
    const body = response.json() as { task: Record<string, unknown> };
    assert.deepEqual(Object.keys(body), ['task']);
    assert.deepEqual(Object.keys(body.task), TASK_KEYS);
    assert.equal(body.task['id'], 'poll');
    assert.equal(body.task['pendingWake'], true);
    assert.deepEqual(calls.at(-1), { id: 'poll', options: { force: variant.force } });
  }

  // Closed request shapes reject an extra body field before the trigger.
  const beforeExtra = calls.length;
  const extra = await postRun('poll', '{"force":false,"note":"ignored"}');
  assert.equal(extra.statusCode, 400);
  assert.ok(isStandardValidationError(extra.json()));
  assert.equal(calls.length, beforeExtra, 'the extra field never reaches the trigger');

  for (const [statusCode, error, message] of [
    [404, 'Not Found', 'no such scheduled task: nope'],
    [409, 'Conflict', 'scheduled task is disabled: poll'],
    [400, 'Bad Request', 'scheduled task does not support force: poll'],
  ] as const) {
    failure = new AdminHttpError(statusCode, message);
    const response = await postRun('poll', '{"force":true}');
    assert.equal(response.statusCode, statusCode);
    assert.deepEqual(response.json(), { statusCode, error, message });
  }
  failure = undefined;

  // The protected route keeps the standard 401 guard ahead of parsing.
  const anonymous = await app.inject({
    method: 'POST',
    url: '/admin/api/tasks/poll/runs',
    headers: { 'content-type': 'application/json' },
    payload: '{"force":"true"}',
  });
  assert.equal(anonymous.statusCode, 401);
  assert.deepEqual(anonymous.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });
});

test('every JSON-body POST answers its declared 413 and 415 parser outcomes with the shared ErrorEnvelope', async (t) => {
  const app = buildHttpApp({
    pipeline: missingPages,
    admin: stubAdminSurface({
      extensionRoutes: documentationAdminSurface().extensionRoutes,
    }),
  });
  t.after(() => app.close());
  await app.ready();
  const limit = 1_048_576;
  const operations = [
    '/admin/api/tasks/poll/runs',
    '/admin/api/silo-accounts',
    '/admin/api/authorization-flows',
    '/admin/api/authors/author-1/refreshes',
    '/admin/api/blocklist-entries',
    '/admin/api/syndication-mappings/imports',
    '/admin/api/targets/target-1/resends',
    `/admin/api/${HISTORY_IMPORT_COLLECTION}/import-1/commits`,
  ];
  for (const url of operations) {
    const unsupported = await app.inject({
      method: 'POST',
      url,
      headers: { ...AUTHORIZATION, 'content-type': 'application/xml' },
      payload: '<request/>',
    });
    assert.equal(unsupported.statusCode, 415, `${url} rejects an unsupported media type`);
    const unsupportedBody = unsupported.json() as Record<string, unknown>;
    assert.deepEqual(Object.keys(unsupportedBody).sort(), [
      'code',
      'error',
      'message',
      'statusCode',
    ]);
    assert.equal(unsupportedBody['statusCode'], 415);
    assert.equal(unsupportedBody['error'], 'Unsupported Media Type');
    assert.equal(unsupportedBody['code'], 'FST_ERR_CTP_INVALID_MEDIA_TYPE');
    assert.equal(typeof unsupportedBody['message'], 'string');

    const oversized = await app.inject({
      method: 'POST',
      url,
      headers: { ...AUTHORIZATION, 'content-type': 'application/json' },
      payload: `${' '.repeat(limit)}{}`,
    });
    assert.equal(oversized.statusCode, 413, `${url} rejects an oversized JSON body`);
    const oversizedBody = oversized.json() as Record<string, unknown>;
    assert.deepEqual(Object.keys(oversizedBody).sort(), [
      'code',
      'error',
      'message',
      'statusCode',
    ]);
    assert.equal(oversizedBody['statusCode'], 413);
    assert.equal(oversizedBody['error'], 'Payload Too Large');
    assert.equal(oversizedBody['code'], 'FST_ERR_CTP_BODY_TOO_LARGE');
    assert.equal(typeof oversizedBody['message'], 'string');
  }
});
