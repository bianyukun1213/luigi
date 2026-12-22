import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import type { RouteOptions } from 'fastify';

import { stubAdminSurface } from './admin/surface-double.ts';
import { HISTORY_IMPORT_COLLECTION } from '../extensions/history-import-names.ts';
import { collectProtectedAdminApiRoutes } from './admin-contract-coverage.ts';
import { adminOpenApiSwaggerOptions, generateAdminOpenApiArtifacts } from './admin/openapi.ts';
import { buildHttpApp } from './app.ts';
import type { SourcePageRenderer } from './app.ts';
import type { OpenApiDocument, OpenApiSchema } from './admin/openapi-types.ts';

/**
 * Ticket 73: the committed OpenAPI document and generated Markdown reference
 * are built from the same Fastify route schemas the application uses.
 */

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

const HISTORY_IMPORT_PATH = `/api/${HISTORY_IMPORT_COLLECTION}`;
const HISTORY_IMPORT_ITEM_PATH = `${HISTORY_IMPORT_PATH}/{importId}`;
const HISTORY_IMPORT_COMMITS_PATH = `${HISTORY_IMPORT_ITEM_PATH}/commits`;

function committedArtifact(relativePath: string): Promise<string> {
  return readFile(new URL(`../../${relativePath}`, import.meta.url), 'utf8');
}

function schemaAt(schema: unknown): OpenApiSchema {
  assert.ok(typeof schema === 'object' && schema !== null, 'a schema object is declared');
  return schema as OpenApiSchema;
}

test('the generated OpenAPI document and Markdown reference match the committed artifacts', async () => {
  const generated = await generateAdminOpenApiArtifacts();
  assert.equal(
    generated.openapiJson,
    await committedArtifact('contracts/admin-json-api/generated/openapi.json'),
  );
  assert.equal(
    generated.referenceMarkdown,
    await committedArtifact('contracts/admin-json-api/generated/reference.md'),
  );
  assert.deepEqual(generated.document, JSON.parse(generated.openapiJson));
});

test('OpenAPI generation is deterministic and the running service registers no documentation route or Swagger UI', async (t) => {
  const first = await generateAdminOpenApiArtifacts();
  const second = await generateAdminOpenApiArtifacts();
  assert.equal(first.openapiJson, second.openapiJson);
  assert.equal(first.referenceMarkdown, second.referenceMarkdown);
  assert.deepEqual(first.document, second.document);

  const app = buildHttpApp({ pipeline: missingPages, admin: stubAdminSurface() });
  t.after(() => app.close());
  await app.ready();

  assert.equal(
    (app as unknown as { swagger?: unknown }).swagger,
    undefined,
    'the running app carries no swagger() decorator or registered documentation plugin',
  );
  const headers = { authorization: 'Bearer management-secret' };
  for (const url of [
    '/documentation/json',
    '/documentation',
    '/documentation/static/index.html',
    '/openapi.json',
    '/admin/api/openapi.json',
    '/admin/api/docs',
    '/admin/documentation/json',
    '/admin/swagger',
    '/admin/swagger/json',
    '/admin/docs',
    '/admin/swagger-ui',
    '/admin/api/openapi.yaml',
    '/documentation/yaml',
  ]) {
    for (const requestHeaders of [{}, headers]) {
      const response = await app.inject({ method: 'GET', url, headers: requestHeaders });
      assert.equal(response.statusCode, 404, `GET ${url} has no documentation route`);
    }
  }
});

test('the generated document carries deterministic schema-derived examples and the reference renders constraints and examples', async () => {
  const first = await generateAdminOpenApiArtifacts();
  const second = await generateAdminOpenApiArtifacts();
  assert.deepEqual(first.document, second.document, 'examples are deterministic');
  const { document, referenceMarkdown } = first;

  type Media = { schema?: OpenApiSchema; example?: unknown };
  type Operation = {
    requestBody?: { content?: Record<string, Media> };
    responses?: Record<string, { content?: Record<string, Media> }>;
  };
  const operationAt = (path: string, method: string): Operation => {
    const item = document.paths?.[path] as Record<string, unknown> | undefined;
    const operation = item?.[method];
    assert.ok(typeof operation === 'object' && operation !== null, `${method} ${path} exists`);
    return operation as Operation;
  };

  const schemas = document.components?.schemas ?? {};
  const taskExample = schemaAt(schemas['Task']).example as Record<string, unknown>;
  assert.equal(taskExample['id'], 'poll');
  assert.equal(taskExample['kind'], 'due-driven');
  assert.equal(taskExample['enabled'], true);
  assert.equal(taskExample['nextCheckAt'], 'string');
  const errorExample = schemaAt(schemas['ErrorEnvelope']).example as Record<string, unknown>;
  assert.equal(errorExample['statusCode'], 1);
  assert.equal(errorExample['error'], 'string');
  assert.equal(errorExample['message'], 'string');

  const run = operationAt('/api/tasks/{taskId}/runs', 'post');
  const runMedia = run.requestBody?.content?.['application/json'];
  assert.deepEqual(runMedia?.example, { force: true });
  assert.equal(runMedia?.schema?.$ref, undefined);
  assert.deepEqual(
    run.responses?.['202']?.content?.['application/json']?.example,
    { task: taskExample },
  );
  const connectMedia = operationAt('/api/silo-accounts', 'post').requestBody?.content?.[
    'application/json'
  ];
  assert.deepEqual(connectMedia?.example, { extensionId: 'string', credential: 'string' });
  const uploadMedia = operationAt(HISTORY_IMPORT_PATH, 'post').requestBody?.content?.[
    'application/zip'
  ];
  assert.equal(uploadMedia?.schema?.format, 'binary');
  assert.equal(uploadMedia?.example, '<binary>');

  for (const text of [
    'pattern: `\\S`',
    'format: `binary`',
    'Example:',
    '"force": true',
    '"extensionId": "string"',
    '"id": "poll"',
    '"statusCode": 1',
    '| Field | Type | Required | Constraints | Description |',
  ]) {
    assert.ok(referenceMarkdown.includes(text), `the reference renders ${text}`);
  }
});

test('the generated OpenAPI document and reference cover every protected /api operation on the assembled app', async (t) => {
  const routes: RouteOptions[] = [];
  const app = buildHttpApp({
    pipeline: missingPages,
    admin: stubAdminSurface(),
    onRoute(route) {
      routes.push(route);
    },
  });
  t.after(() => app.close());
  await app.ready();

  const expected = collectProtectedAdminApiRoutes(routes)
    .map(
      (route) =>
        `${route.method} ${route.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}')}`,
    )
    .sort();
  assert.equal(expected.length, 29, 'the assembled app registers all 29 protected operations');

  const { document, referenceMarkdown } = await generateAdminOpenApiArtifacts();
  const documented: string[] = [];
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    for (const method of Object.keys(item ?? {})) {
      if (method === 'parameters') continue;
      documented.push(`${method.toUpperCase()} ${path}`);
    }
  }
  assert.deepEqual(
    documented.sort(),
    expected,
    'the generated document covers every protected operation and no route outside the API',
  );
  for (const operation of expected) {
    assert.ok(referenceMarkdown.includes(operation), `the generated reference covers ${operation}`);
  }
});

test('the OpenAPI document declares the admin-root-relative Tasks contract, shared error envelope and security schemes', async () => {
  const { document, referenceMarkdown } = await generateAdminOpenApiArtifacts();

  assert.match(document.openapi, /^3\./);
  assert.equal(document.info.title, 'Luigi Admin JSON API');
  assert.equal(document.info.version, '0.1.0');
  assert.match(document.info.description ?? '', /admin root/i);
  assert.match(document.info.description ?? '', /base path/i);
  assert.match(document.info.description ?? '', /deployment configuration/i);
  assert.match(document.info.description ?? '', /npm run openapi/);

  const paths = document.paths ?? {};
  assert.deepEqual(Object.keys(paths).sort(), [
    '/api/authorization-flows',
    '/api/authorization-flows/{flowId}',
    '/api/authors',
    '/api/authors/{authorId}',
    '/api/authors/{authorId}/refreshes',
    '/api/blocklist-entries',
    '/api/blocklist-entries/{extensionId}/{channelKey}/{authorIdentity}',
    '/api/examined-interactions',
    '/api/extensions',
    '/api/extensions/{extensionId}',
    '/api/health',
    '/api/interactions',
    '/api/interactions/{interactionId}',
    '/api/own-sites',
    '/api/silo-accounts',
    '/api/silo-accounts/{accountId}',
    '/api/silo-accounts/{accountId}/credential',
    '/api/source-pages/{pageId}',
    '/api/syndication-mappings',
    '/api/syndication-mappings/imports',
    '/api/targets/{targetId}/resends',
    '/api/tasks',
    '/api/tasks/{taskId}',
    '/api/tasks/{taskId}/runs',
    HISTORY_IMPORT_PATH,
    HISTORY_IMPORT_ITEM_PATH,
    HISTORY_IMPORT_COMMITS_PATH,
  ]);
  for (const path of Object.keys(paths)) {
    assert.ok(path.startsWith('/api/'), `${path} is relative to the admin root`);
    assert.equal(path.startsWith('/admin'), false);
    assert.equal(path.includes('/oauth'), false);
    assert.equal(path.includes('/client'), false);
  }

  const schemes = document.components?.securitySchemes ?? {};
  assert.equal(schemes['adminCookie']?.['type'], 'apiKey');
  assert.equal(schemes['adminCookie']?.['in'], 'cookie');
  assert.equal(schemes['adminCookie']?.['name'], 'luigi_admin');
  assert.equal(schemes['bearerAuth']?.['type'], 'http');
  assert.equal(schemes['bearerAuth']?.['scheme'], 'bearer');
  assert.deepEqual(document.security, [{ adminCookie: [] }, { bearerAuth: [] }]);

  const errorEnvelope = schemaAt(document.components?.schemas?.['ErrorEnvelope']);
  assert.deepEqual([...(errorEnvelope.required ?? [])].sort(), [
    'error',
    'message',
    'statusCode',
  ]);
  assert.equal(errorEnvelope.additionalProperties, false);
  assert.equal(schemaAt(errorEnvelope.properties?.['statusCode']).type, 'integer');
  assert.equal(schemaAt(errorEnvelope.properties?.['error']).type, 'string');
  assert.equal(schemaAt(errorEnvelope.properties?.['message']).type, 'string');
  assert.equal(schemaAt(errorEnvelope.properties?.['code']).type, 'string');
  assert.equal(schemaAt(errorEnvelope.properties?.['validation']).type, 'array');

  const task = schemaAt(document.components?.schemas?.['Task']);
  const taskFields = Object.keys(task.properties ?? {});
  assert.deepEqual([...taskFields].sort(), [
    'disabledReason',
    'enabled',
    'forceSupported',
    'id',
    'intervalMs',
    'kind',
    'label',
    'lastError',
    'lastFinishedAt',
    'lastStartedAt',
    'lastSummary',
    'nextCheckAt',
    'nextDueAt',
    'pendingForce',
    'pendingWake',
    'running',
  ]);
  assert.deepEqual([...(task.required ?? [])].sort(), [...taskFields].sort());
  for (const nullable of [
    'nextCheckAt',
    'nextDueAt',
    'lastStartedAt',
    'lastFinishedAt',
    'lastSummary',
    'lastError',
    'disabledReason',
  ]) {
    assert.equal(
      schemaAt(task.properties?.[nullable]).nullable,
      true,
      `${nullable} is declared nullable`,
    );
  }

  type Operation = {
    parameters?: Array<{ name: string; in: string; required: boolean; schema: unknown }>;
    requestBody?: { required?: boolean; content?: Record<string, { schema: unknown }> };
    responses?: Record<string, { content?: Record<string, { schema: unknown }> }>;
  };
  const operationAt = (path: string, method: string): Operation => {
    const item = paths[path] as Record<string, unknown> | undefined;
    const operation = item?.[method];
    assert.ok(typeof operation === 'object' && operation !== null, `${method} ${path} exists`);
    return operation as Operation;
  };
  const responseSchema = (operation: Operation, status: string): unknown =>
    operation.responses?.[status]?.content?.['application/json']?.schema;

  const list = operationAt('/api/tasks', 'get');
  assert.deepEqual(Object.keys(list.responses ?? {}).sort(), ['200', '400', '401', 'default']);
  assert.deepEqual(responseSchema(list, '200'), {
    additionalProperties: false,
    type: 'object',
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        items: { $ref: '#/components/schemas/Task' },
      },
    },
  });
  for (const status of ['400', '401', 'default']) {
    assert.deepEqual(responseSchema(list, status), {
      $ref: '#/components/schemas/ErrorEnvelope',
    });
  }

  const item = operationAt('/api/tasks/{taskId}', 'get');
  assert.equal(item.parameters?.length, 1);
  assert.equal(item.parameters?.[0]?.name, 'taskId');
  assert.equal(item.parameters?.[0]?.in, 'path');
  assert.equal(item.parameters?.[0]?.required, true);
  assert.equal(schemaAt(item.parameters?.[0]?.schema).pattern, '\\S');
  assert.deepEqual(Object.keys(item.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    '404',
    'default',
  ]);
  assert.deepEqual(responseSchema(item, '200'), {
    $ref: '#/components/schemas/Task',
  });

  const run = operationAt('/api/tasks/{taskId}/runs', 'post');
  assert.deepEqual(Object.keys(run.responses ?? {}).sort(), [
    '202',
    '400',
    '401',
    '404',
    '409',
    '413',
    '415',
    'default',
  ]);
  const bodySchema = schemaAt(run.requestBody?.content?.['application/json']?.schema);
  assert.equal(run.requestBody?.required, false, 'an absent or empty run body is accepted');
  assert.equal(bodySchema.type, 'object');
  assert.equal(bodySchema.additionalProperties, false);
  assert.equal(schemaAt(bodySchema.properties?.['force']).type, 'boolean');
  assert.equal((bodySchema.required ?? []).includes('force'), false);
  assert.deepEqual(responseSchema(run, '202'), {
    additionalProperties: false,
    type: 'object',
    required: ['task'],
    properties: { task: { $ref: '#/components/schemas/Task' } },
  });
  for (const status of ['400', '401', '404', '409', '413', '415', 'default']) {
    assert.deepEqual(responseSchema(run, status), {
      $ref: '#/components/schemas/ErrorEnvelope',
    });
  }

  for (const text of [
    'GET /api/tasks',
    'GET /api/tasks/{taskId}',
    'POST /api/tasks/{taskId}/runs',
    'ErrorEnvelope',
    'Task',
    'force',
    '202',
    '409',
    'adminCookie',
    'bearerAuth',
    'Do not edit by hand',
  ]) {
    assert.ok(referenceMarkdown.includes(text), `the reference mentions ${text}`);
  }
});

test('the OpenAPI document declares the health probe with a closed empty query and the ok response', async () => {
  const { document, referenceMarkdown } = await generateAdminOpenApiArtifacts();
  const paths = document.paths ?? {};
  const health = (paths['/api/health'] as Record<string, unknown> | undefined)?.['get'] as
    | {
        operationId?: string;
        tags?: readonly string[];
        parameters?: readonly unknown[];
        responses?: Record<string, { content?: Record<string, { schema: unknown }> }>;
      }
    | undefined;
  assert.ok(health !== undefined, 'GET /api/health is documented');
  assert.equal(health.operationId, 'getHealth');
  assert.deepEqual(health.tags, ['Health']);
  assert.equal(health.parameters, undefined, 'the closed empty query declares no parameters');
  assert.deepEqual(Object.keys(health.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    'default',
  ]);
  const success = schemaAt(health.responses?.['200']?.content?.['application/json']?.schema);
  assert.equal(success.type, 'object');
  assert.equal(success.additionalProperties, false);
  assert.deepEqual(success.required, ['status']);
  const status = schemaAt(success.properties?.['status']);
  assert.equal(status.type, 'string');
  assert.ok(
    status.const === 'ok' || status.enum?.includes('ok') === true,
    'the success status is the ok literal',
  );
  for (const errorStatus of ['400', '401', 'default']) {
    assert.deepEqual(
      health.responses?.[errorStatus]?.content?.['application/json']?.schema,
      { $ref: '#/components/schemas/ErrorEnvelope' },
    );
  }
  for (const text of ['GET /api/health', 'getHealth', 'Health', '"ok"']) {
    assert.ok(referenceMarkdown.includes(text), `the reference mentions ${text}`);
  }
});

test('the OpenAPI document declares the Accounts and authorization-flow schemas, statuses and Location headers', async () => {
  const { document, referenceMarkdown } = await generateAdminOpenApiArtifacts();
  const paths = document.paths ?? {};
  const schemas = document.components?.schemas ?? {};

  const account = schemaAt(schemas['SiloAccount']);
  const accountFields = Object.keys(account.properties ?? {});
  assert.deepEqual([...accountFields].sort(), [
    'connected',
    'createdAt',
    'credentialError',
    'disabledAt',
    'disabledReason',
    'extensionId',
    'id',
    'identity',
    'lastDeliveryAt',
    'lastDeliveryState',
    'lastPolledAt',
    'lossWindows',
    'nextPollAt',
    'pollIntervalMs',
  ]);
  assert.deepEqual([...(account.required ?? [])].sort(), [
    'connected',
    'createdAt',
    'extensionId',
    'id',
    'identity',
  ]);
  assert.equal(account.additionalProperties, false);
  const requiredAccountFields = new Set(account.required ?? []);
  for (const optional of [
    'lastPolledAt',
    'lastDeliveryAt',
    'lastDeliveryState',
    'nextPollAt',
    'pollIntervalMs',
    'disabledAt',
    'disabledReason',
    'credentialError',
    'lossWindows',
  ]) {
    assert.equal(requiredAccountFields.has(optional), false, `${optional} is optional`);
    const property = schemaAt(account.properties?.[optional]);
    const nullable =
      property.nullable === true ||
      (property.anyOf ?? []).some((member) => member.nullable === true);
    assert.equal(nullable, true, `${optional} is declared nullable`);
  }
  const identity = schemaAt(account.properties?.['identity']);
  assert.equal(identity.additionalProperties, false);
  assert.deepEqual([...(identity.required ?? [])].sort(), ['accountId', 'displayName']);
  assert.deepEqual(Object.keys(identity.properties ?? {}).sort(), [
    'accountId',
    'avatarUrl',
    'displayName',
    'profileUrl',
  ]);
  const lossWindows = schemaAt(account.properties?.['lossWindows']);
  assert.equal(lossWindows.type, 'array');
  assert.equal(lossWindows.nullable, true);
  const lossWindow = schemaAt(lossWindows.items);
  assert.deepEqual([...(lossWindow.required ?? [])].sort(), ['from', 'reason', 'to']);
  for (const field of ['from', 'reason', 'to']) {
    assert.equal(schemaAt(lossWindow.properties?.[field]).type, 'string');
  }
  const deliveryState = schemaAt(account.properties?.['lastDeliveryState']);
  const deliveryText = JSON.stringify(deliveryState);
  for (const state of ['unsent', 'sent', 'skipped', 'failed', 'error']) {
    assert.ok(deliveryText.includes(`"${state}"`), `delivery state ${state} is documented`);
  }
  assert.equal(schemaAt(account.properties?.['pollIntervalMs']).type, 'number');
  assert.equal(schemaAt(account.properties?.['createdAt']).type, 'string');
  assert.equal(schemaAt(account.properties?.['connected']).type, 'boolean');

  const flow = schemaAt(schemas['AuthorizationFlow']);
  assert.equal(flow.additionalProperties, false);
  assert.deepEqual(Object.keys(flow.properties ?? {}).sort(), [
    'account',
    'authorizationUrl',
    'error',
    'extensionId',
    'id',
    'redirectUri',
    'state',
    'status',
  ]);
  assert.deepEqual([...(flow.required ?? [])].sort(), [
    'authorizationUrl',
    'extensionId',
    'id',
    'redirectUri',
    'state',
    'status',
  ]);
  assert.deepEqual(schemaAt(flow.properties?.['account']), {
    $ref: '#/components/schemas/SiloAccount',
  });
  const statusText = JSON.stringify(schemaAt(flow.properties?.['status']));
  for (const status of ['pending', 'completed', 'failed']) {
    assert.ok(statusText.includes(`"${status}"`), `flow status ${status} is documented`);
  }

  type Operation = {
    parameters?: Array<{ name: string; in: string; required: boolean; schema: unknown }>;
    requestBody?: { required?: boolean; content?: Record<string, { schema: unknown }> };
    responses?: Record<
      string,
      {
        headers?: Record<string, { description?: string; schema?: unknown }>;
        content?: Record<string, { schema: unknown }>;
      }
    >;
  };
  const operationAt = (path: string, method: string): Operation => {
    const item = paths[path] as Record<string, unknown> | undefined;
    const operation = item?.[method];
    assert.ok(typeof operation === 'object' && operation !== null, `${method} ${path} exists`);
    return operation as Operation;
  };
  const responseSchema = (operation: Operation, status: string): unknown =>
    operation.responses?.[status]?.content?.['application/json']?.schema;
  const assertErrorEnvelope = (operation: Operation, status: string): void => {
    assert.deepEqual(responseSchema(operation, status), {
      $ref: '#/components/schemas/ErrorEnvelope',
    });
  };
  const assertLocationHeader = (operation: Operation, status: string): void => {
    const header = operation.responses?.[status]?.headers?.['location'];
    assert.ok(header !== undefined, `${status} response documents the location header`);
    assert.equal(schemaAt(header.schema).type, 'string');
    assert.match(header.description ?? '', /admin-root-prefixed/i);
    assert.match(header.description ?? '', /Location/);
  };

  const list = operationAt('/api/silo-accounts', 'get');
  assert.deepEqual(Object.keys(list.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    'default',
  ]);
  assert.deepEqual(responseSchema(list, '200'), {
    additionalProperties: false,
    type: 'object',
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        items: { $ref: '#/components/schemas/SiloAccount' },
      },
    },
  });
  for (const status of ['400', '401', 'default']) assertErrorEnvelope(list, status);

  const item = operationAt('/api/silo-accounts/{accountId}', 'get');
  assert.deepEqual(Object.keys(item.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    '404',
    'default',
  ]);
  assert.equal(item.parameters?.[0]?.name, 'accountId');
  assert.equal(item.parameters?.[0]?.in, 'path');
  assert.equal(item.parameters?.[0]?.required, true);
  assert.equal(schemaAt(item.parameters?.[0]?.schema).pattern, '\\S');
  assert.deepEqual(responseSchema(item, '200'), { $ref: '#/components/schemas/SiloAccount' });
  for (const status of ['400', '401', '404', 'default']) assertErrorEnvelope(item, status);

  const connect = operationAt('/api/silo-accounts', 'post');
  assert.deepEqual(Object.keys(connect.responses ?? {}).sort(), [
    '200',
    '201',
    '400',
    '401',
    '404',
    '413',
    '415',
    '502',
    'default',
  ]);
  const connectBody = schemaAt(connect.requestBody?.content?.['application/json']?.schema);
  assert.equal(connect.requestBody?.required, true);
  assert.equal(connectBody.type, 'object');
  assert.equal(connectBody.additionalProperties, false);
  assert.deepEqual([...(connectBody.required ?? [])].sort(), ['credential', 'extensionId']);
  assert.equal(schemaAt(connectBody.properties?.['extensionId']).pattern, '\\S');
  assert.equal(schemaAt(connectBody.properties?.['credential']).pattern, '\\S');
  for (const status of ['200', '201']) {
    assert.deepEqual(responseSchema(connect, status), {
      $ref: '#/components/schemas/SiloAccount',
    });
  }
  assertLocationHeader(connect, '201');
  for (const status of ['400', '401', '404', '413', '415', '502', 'default']) {
    assertErrorEnvelope(connect, status);
  }

  const disconnect = operationAt('/api/silo-accounts/{accountId}/credential', 'delete');
  assert.deepEqual(Object.keys(disconnect.responses ?? {}).sort(), [
    '204',
    '400',
    '401',
    '404',
    'default',
  ]);
  assert.equal(disconnect.parameters?.[0]?.name, 'accountId');
  assert.equal(schemaAt(disconnect.parameters?.[0]?.schema).pattern, '\\S');
  assert.equal(disconnect.responses?.['204']?.content, undefined, '204 declares no body');
  for (const status of ['400', '401', '404', 'default']) assertErrorEnvelope(disconnect, status);

  const start = operationAt('/api/authorization-flows', 'post');
  assert.deepEqual(Object.keys(start.responses ?? {}).sort(), [
    '201',
    '400',
    '401',
    '404',
    '413',
    '415',
    '502',
    'default',
  ]);
  const startBody = schemaAt(start.requestBody?.content?.['application/json']?.schema);
  assert.equal(start.requestBody?.required, true);
  assert.equal(startBody.additionalProperties, false);
  assert.deepEqual(startBody.required, ['extensionId']);
  assert.equal(schemaAt(startBody.properties?.['extensionId']).pattern, '\\S');
  assert.deepEqual(responseSchema(start, '201'), {
    $ref: '#/components/schemas/AuthorizationFlow',
  });
  assertLocationHeader(start, '201');
  for (const status of ['400', '401', '404', '413', '415', '502', 'default']) {
    assertErrorEnvelope(start, status);
  }

  const readFlow = operationAt('/api/authorization-flows/{flowId}', 'get');
  assert.deepEqual(Object.keys(readFlow.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    '404',
    'default',
  ]);
  assert.equal(readFlow.parameters?.[0]?.name, 'flowId');
  assert.equal(schemaAt(readFlow.parameters?.[0]?.schema).pattern, '\\S');
  assert.deepEqual(responseSchema(readFlow, '200'), {
    $ref: '#/components/schemas/AuthorizationFlow',
  });
  for (const status of ['400', '401', '404', 'default']) {
    assertErrorEnvelope(readFlow, status);
  }

  for (const text of [
    'GET /api/silo-accounts',
    'POST /api/silo-accounts',
    'DELETE /api/silo-accounts/{accountId}/credential',
    'POST /api/authorization-flows',
    'GET /api/authorization-flows/{flowId}',
    'SiloAccount',
    'AuthorizationFlow',
    'lossWindows',
    'location',
    '502',
    '204',
  ]) {
    assert.ok(referenceMarkdown.includes(text), `the reference mentions ${text}`);
  }
});

test('the OpenAPI document declares the Extensions, own-sites and Authors schemas, statuses and validation', async () => {
  const { document, referenceMarkdown } = await generateAdminOpenApiArtifacts();
  const paths = document.paths ?? {};
  const schemas = document.components?.schemas ?? {};
  const nullable = (schema: OpenApiSchema | undefined): boolean => {
    if (schema === undefined) return false;
    return (
      schema.nullable === true ||
      (schema.anyOf ?? []).some(
        (member) => member.nullable === true || member.type === 'null',
      )
    );
  };

  const extension = schemaAt(schemas['Extension']);
  assert.equal(extension.additionalProperties, false);
  assert.deepEqual(Object.keys(extension.properties ?? {}).sort(), [
    'credentialFlow',
    'displayName',
    'id',
  ]);
  assert.deepEqual([...(extension.required ?? [])].sort(), [
    'credentialFlow',
    'displayName',
    'id',
  ]);
  assert.equal(schemaAt(extension.properties?.['id']).type, 'string');
  assert.equal(schemaAt(extension.properties?.['displayName']).type, 'string');
  const flow = schemaAt(extension.properties?.['credentialFlow']);
  const flowVariants = flow.anyOf ?? flow.oneOf ?? [];
  assert.equal(flowVariants.length, 3, 'the three credential flow kinds are declared');
  const flowText = JSON.stringify(flowVariants);
  for (const kind of ['redirect', 'pasteToken', 'pasteBotToken']) {
    assert.ok(flowText.includes(`"${kind}"`), `credential flow kind ${kind} is documented`);
  }
  const flowWithKind = (kind: string): OpenApiSchema => {
    const variant = flowVariants.find((candidate) =>
      JSON.stringify(candidate.properties?.['kind']).includes(`"${kind}"`),
    );
    assert.ok(variant !== undefined, `${kind} credential flow variant exists`);
    return schemaAt(variant);
  };

  const redirect = flowWithKind('redirect');
  assert.equal(redirect.additionalProperties, false);
  assert.deepEqual(Object.keys(redirect.properties ?? {}).sort(), [
    'kind',
    'scopes',
    'startUrl',
  ]);
  assert.deepEqual([...(redirect.required ?? [])].sort(), ['kind', 'scopes', 'startUrl']);
  const scopes = schemaAt(redirect.properties?.['scopes']);
  assert.equal(scopes.type, 'array');
  assert.equal(schemaAt(scopes.items).type, 'string');

  const pasteToken = flowWithKind('pasteToken');
  assert.equal(pasteToken.additionalProperties, false);
  assert.deepEqual(Object.keys(pasteToken.properties ?? {}).sort(), ['hint', 'kind', 'label']);
  assert.deepEqual([...(pasteToken.required ?? [])].sort(), ['kind', 'label']);
  assert.equal(schemaAt(pasteToken.properties?.['hint']).type, 'string');

  const pasteBotToken = flowWithKind('pasteBotToken');
  assert.equal(pasteBotToken.additionalProperties, false);
  assert.deepEqual(Object.keys(pasteBotToken.properties ?? {}).sort(), [
    'hint',
    'kind',
    'label',
    'registrationUrl',
  ]);
  assert.deepEqual([...(pasteBotToken.required ?? [])].sort(), [
    'kind',
    'label',
    'registrationUrl',
  ]);
  assert.equal(schemaAt(pasteBotToken.properties?.['registrationUrl']).type, 'string');
  assert.equal(schemaAt(pasteBotToken.properties?.['hint']).type, 'string');

  const ownSite = schemaAt(schemas['OwnSite']);
  assert.equal(ownSite.additionalProperties, false);
  assert.deepEqual(Object.keys(ownSite.properties ?? {}), ['domain']);
  assert.deepEqual(ownSite.required, ['domain']);
  assert.equal(schemaAt(ownSite.properties?.['domain']).type, 'string');

  const author = schemaAt(schemas['Author']);
  assert.equal(author.additionalProperties, false);
  const authorFields = [
    'authorIdentity',
    'authorNativeId',
    'avatarUrl',
    'avatarVersion',
    'createdAt',
    'displayName',
    'extensionId',
    'handle',
    'id',
    'profileUrl',
    'refresh',
    'updatedAt',
  ];
  assert.deepEqual(Object.keys(author.properties ?? {}).sort(), authorFields);
  assert.deepEqual([...(author.required ?? [])].sort(), authorFields);
  for (const nullableField of ['displayName', 'handle', 'profileUrl', 'avatarUrl']) {
    assert.equal(
      nullable(schemaAt(author.properties?.[nullableField])),
      true,
      `${nullableField} is declared nullable`,
    );
  }
  assert.equal(schemaAt(author.properties?.['avatarVersion']).type, 'integer');
  const refreshState = schemaAt(author.properties?.['refresh']);
  assert.equal(refreshState.additionalProperties, false);
  const refreshFields = [
    'consecutiveFailures',
    'lastAttemptAt',
    'lastError',
    'lastSuccessAt',
    'nextDueAt',
    'state',
    'unavailableAt',
  ];
  assert.deepEqual(Object.keys(refreshState.properties ?? {}).sort(), refreshFields);
  assert.deepEqual([...(refreshState.required ?? [])].sort(), refreshFields);
  for (const nullableField of [
    'lastAttemptAt',
    'lastSuccessAt',
    'nextDueAt',
    'lastError',
    'unavailableAt',
  ]) {
    assert.equal(
      nullable(schemaAt(refreshState.properties?.[nullableField])),
      true,
      `refresh.${nullableField} is declared nullable`,
    );
  }
  const refreshStateText = JSON.stringify(schemaAt(refreshState.properties?.['state']));
  for (const state of ['never', 'scheduled', 'retrying', 'unavailable']) {
    assert.ok(refreshStateText.includes(`"${state}"`), `refresh state ${state} is documented`);
  }

  const resultSchema = schemaAt(schemas['AuthorRefreshResult']);
  assert.equal(resultSchema.additionalProperties, false);
  const resultFields = [
    'author',
    'authorId',
    'authorIdentity',
    'authorNativeId',
    'avatar',
    'extensionId',
    'ok',
    'outcome',
    'profileChanged',
    'reason',
    'trigger',
    'updatedPages',
  ];
  assert.deepEqual(Object.keys(resultSchema.properties ?? {}).sort(), resultFields);
  assert.deepEqual([...(resultSchema.required ?? [])].sort(), resultFields);
  assert.equal(schemaAt(resultSchema.properties?.['ok']).type, 'boolean');
  assert.equal(schemaAt(resultSchema.properties?.['profileChanged']).type, 'boolean');
  assert.equal(schemaAt(resultSchema.properties?.['updatedPages']).type, 'integer');
  assert.equal(nullable(schemaAt(resultSchema.properties?.['reason'])), true);
  assert.deepEqual(schemaAt(resultSchema.properties?.['author']), {
    $ref: '#/components/schemas/Author',
  });
  const resultOutcomeText = JSON.stringify(schemaAt(resultSchema.properties?.['outcome']));
  for (const outcome of ['updated', 'unchanged', 'unavailable', 'failed', 'rejected']) {
    assert.ok(
      resultOutcomeText.includes(`"${outcome}"`),
      `refresh outcome ${outcome} is documented`,
    );
  }
  const triggerText = JSON.stringify(schemaAt(resultSchema.properties?.['trigger']));
  for (const trigger of ['manual', 'scheduled']) {
    assert.ok(triggerText.includes(`"${trigger}"`), `refresh trigger ${trigger} is documented`);
  }
  const avatar = schemaAt(resultSchema.properties?.['avatar']);
  assert.equal(avatar.additionalProperties, false);
  assert.deepEqual(Object.keys(avatar.properties ?? {}).sort(), [
    'jobId',
    'mode',
    'outcome',
    'reason',
    'version',
  ]);
  assert.deepEqual(avatar.required, ['outcome']);
  const avatarOutcomeText = JSON.stringify(schemaAt(avatar.properties?.['outcome']));
  for (const outcome of ['enqueued', 'kept', 'cancelled', 'discarded', 'none', 'skipped']) {
    assert.ok(
      avatarOutcomeText.includes(`"${outcome}"`),
      `avatar outcome ${outcome} is documented`,
    );
  }
  const avatarModeText = JSON.stringify(schemaAt(avatar.properties?.['mode']));
  for (const mode of ['download', 'upload']) {
    assert.ok(avatarModeText.includes(`"${mode}"`), `avatar mode ${mode} is documented`);
  }
  assert.equal(schemaAt(avatar.properties?.['jobId']).type, 'string');
  assert.equal(schemaAt(avatar.properties?.['version']).type, 'integer');
  assert.equal(schemaAt(avatar.properties?.['reason']).type, 'string');

  type Operation = {
    parameters?: Array<{ name: string; in: string; required?: boolean; schema: unknown }>;
    requestBody?: { required?: boolean; content?: Record<string, { schema: unknown }> };
    responses?: Record<string, { content?: Record<string, { schema: unknown }> }>;
  };
  const operationAt = (path: string, method: string): Operation => {
    const item = paths[path] as Record<string, unknown> | undefined;
    const operation = item?.[method];
    assert.ok(typeof operation === 'object' && operation !== null, `${method} ${path} exists`);
    return operation as Operation;
  };
  const responseSchema = (operation: Operation, status: string): unknown =>
    operation.responses?.[status]?.content?.['application/json']?.schema;
  const assertErrorEnvelope = (operation: Operation, status: string): void => {
    assert.deepEqual(responseSchema(operation, status), {
      $ref: '#/components/schemas/ErrorEnvelope',
    });
  };

  const listExtensions = operationAt('/api/extensions', 'get');
  assert.deepEqual(Object.keys(listExtensions.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    'default',
  ]);
  assert.deepEqual(responseSchema(listExtensions, '200'), {
    additionalProperties: false,
    type: 'object',
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        items: { $ref: '#/components/schemas/Extension' },
      },
    },
  });
  for (const status of ['400', '401', 'default']) assertErrorEnvelope(listExtensions, status);

  const readExtension = operationAt('/api/extensions/{extensionId}', 'get');
  assert.deepEqual(Object.keys(readExtension.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    '404',
    'default',
  ]);
  assert.equal(readExtension.parameters?.length, 1);
  assert.equal(readExtension.parameters?.[0]?.name, 'extensionId');
  assert.equal(readExtension.parameters?.[0]?.in, 'path');
  assert.equal(readExtension.parameters?.[0]?.required, true);
  assert.equal(schemaAt(readExtension.parameters?.[0]?.schema).pattern, '\\S');
  assert.deepEqual(responseSchema(readExtension, '200'), {
    $ref: '#/components/schemas/Extension',
  });
  for (const status of ['400', '401', '404', 'default']) {
    assertErrorEnvelope(readExtension, status);
  }

  const ownSites = operationAt('/api/own-sites', 'get');
  assert.deepEqual(Object.keys(ownSites.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    'default',
  ]);
  assert.deepEqual(responseSchema(ownSites, '200'), {
    additionalProperties: false,
    type: 'object',
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        items: { $ref: '#/components/schemas/OwnSite' },
      },
    },
  });
  for (const status of ['400', '401', 'default']) assertErrorEnvelope(ownSites, status);

  const listAuthors = operationAt('/api/authors', 'get');
  assert.equal(listAuthors.parameters?.length, 1);
  assert.equal(listAuthors.parameters?.[0]?.name, 'extensionId');
  assert.equal(listAuthors.parameters?.[0]?.in, 'query');
  assert.equal(listAuthors.parameters?.[0]?.required, false);
  assert.equal(schemaAt(listAuthors.parameters?.[0]?.schema).type, 'string');
  assert.equal(schemaAt(listAuthors.parameters?.[0]?.schema).pattern, '\\S');
  assert.deepEqual(Object.keys(listAuthors.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    'default',
  ]);
  assert.deepEqual(responseSchema(listAuthors, '200'), {
    additionalProperties: false,
    type: 'object',
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        items: { $ref: '#/components/schemas/Author' },
      },
    },
  });
  for (const status of ['400', '401', 'default']) assertErrorEnvelope(listAuthors, status);

  const readAuthor = operationAt('/api/authors/{authorId}', 'get');
  assert.deepEqual(Object.keys(readAuthor.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    '404',
    'default',
  ]);
  assert.equal(readAuthor.parameters?.length, 1);
  assert.equal(readAuthor.parameters?.[0]?.name, 'authorId');
  assert.equal(readAuthor.parameters?.[0]?.in, 'path');
  assert.equal(readAuthor.parameters?.[0]?.required, true);
  assert.equal(schemaAt(readAuthor.parameters?.[0]?.schema).pattern, '\\S');
  assert.deepEqual(responseSchema(readAuthor, '200'), {
    $ref: '#/components/schemas/Author',
  });
  for (const status of ['400', '401', '404', 'default']) {
    assertErrorEnvelope(readAuthor, status);
  }

  const refreshAuthor = operationAt('/api/authors/{authorId}/refreshes', 'post');
  assert.deepEqual(Object.keys(refreshAuthor.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    '404',
    '413',
    '415',
    'default',
  ]);
  assert.equal(refreshAuthor.parameters?.length, 1);
  assert.equal(refreshAuthor.parameters?.[0]?.name, 'authorId');
  assert.equal(refreshAuthor.parameters?.[0]?.in, 'path');
  assert.equal(refreshAuthor.parameters?.[0]?.required, true);
  assert.equal(schemaAt(refreshAuthor.parameters?.[0]?.schema).pattern, '\\S');
  const refreshBody = schemaAt(refreshAuthor.requestBody?.content?.['application/json']?.schema);
  assert.equal(
    refreshAuthor.requestBody?.required,
    false,
    'an absent or empty refresh body is accepted',
  );
  assert.equal(refreshBody.type, 'object');
  assert.equal(refreshBody.additionalProperties, false);
  assert.equal((refreshBody.required ?? []).length, 0);
  assert.deepEqual(responseSchema(refreshAuthor, '200'), {
    $ref: '#/components/schemas/AuthorRefreshResult',
  });
  for (const status of ['400', '401', '404', '413', '415', 'default']) {
    assertErrorEnvelope(refreshAuthor, status);
  }

  for (const text of [
    'GET /api/extensions',
    'GET /api/extensions/{extensionId}',
    'GET /api/own-sites',
    'GET /api/authors',
    'GET /api/authors/{authorId}',
    'POST /api/authors/{authorId}/refreshes',
    'Extension',
    'OwnSite',
    'Author',
    'AuthorRefreshResult',
    'extensionId',
    'credentialFlow',
    'refresh',
    'unavailableAt',
    'avatar',
    'reason',
  ]) {
    assert.ok(referenceMarkdown.includes(text), `the reference mentions ${text}`);
  }
});

test('the OpenAPI document declares the Blocklist entry schema, statuses, Location header and validation', async () => {
  const { document, referenceMarkdown } = await generateAdminOpenApiArtifacts();
  const paths = document.paths ?? {};
  const schemas = document.components?.schemas ?? {};

  const entry = schemaAt(schemas['BlocklistEntry']);
  assert.equal(entry.additionalProperties, false);
  const entryFields = ['authorIdentity', 'channelKey', 'createdAt', 'extensionId', 'scope'];
  assert.deepEqual(Object.keys(entry.properties ?? {}).sort(), entryFields);
  assert.deepEqual([...(entry.required ?? [])].sort(), entryFields);
  for (const field of entryFields) {
    assert.equal(schemaAt(entry.properties?.[field]).type, 'string', `${field} is a string`);
  }

  type Operation = {
    parameters?: Array<{ name: string; in: string; required?: boolean; schema: unknown }>;
    requestBody?: { required?: boolean; content?: Record<string, { schema: unknown }> };
    responses?: Record<
      string,
      {
        headers?: Record<string, { description?: string; schema?: unknown }>;
        content?: Record<string, { schema: unknown }>;
      }
    >;
  };
  const operationAt = (path: string, method: string): Operation => {
    const item = paths[path] as Record<string, unknown> | undefined;
    const operation = item?.[method];
    assert.ok(typeof operation === 'object' && operation !== null, `${method} ${path} exists`);
    return operation as Operation;
  };
  const responseSchema = (operation: Operation, status: string): unknown =>
    operation.responses?.[status]?.content?.['application/json']?.schema;
  const assertErrorEnvelope = (operation: Operation, status: string): void => {
    assert.deepEqual(responseSchema(operation, status), {
      $ref: '#/components/schemas/ErrorEnvelope',
    });
  };
  const assertLocationHeader = (operation: Operation, status: string): void => {
    const header = operation.responses?.[status]?.headers?.['location'];
    assert.ok(header !== undefined, `${status} response documents the location header`);
    assert.equal(schemaAt(header.schema).type, 'string');
    assert.match(header.description ?? '', /admin-root-prefixed/i);
    assert.match(header.description ?? '', /Location/);
  };
  const entryRef = { $ref: '#/components/schemas/BlocklistEntry' };
  const collectionSchema = {
    additionalProperties: false,
    type: 'object',
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        items: { $ref: '#/components/schemas/BlocklistEntry' },
      },
    },
  };

  const list = operationAt('/api/blocklist-entries', 'get');
  assert.equal(list.parameters?.length, 1);
  assert.equal(list.parameters?.[0]?.name, 'scope');
  assert.equal(list.parameters?.[0]?.in, 'query');
  assert.equal(list.parameters?.[0]?.required, false);
  assert.equal(schemaAt(list.parameters?.[0]?.schema).type, 'string');
  assert.equal(schemaAt(list.parameters?.[0]?.schema).pattern, '\\S');
  assert.deepEqual(Object.keys(list.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    'default',
  ]);
  assert.deepEqual(responseSchema(list, '200'), collectionSchema);
  for (const status of ['400', '401', 'default']) assertErrorEnvelope(list, status);

  const add = operationAt('/api/blocklist-entries', 'post');
  assert.deepEqual(Object.keys(add.responses ?? {}).sort(), [
    '200',
    '201',
    '400',
    '401',
    '413',
    '415',
    'default',
  ]);
  const addBody = schemaAt(add.requestBody?.content?.['application/json']?.schema);
  assert.equal(add.requestBody?.required, true);
  assert.equal(addBody.type, 'object');
  assert.equal(addBody.additionalProperties, false);
  assert.deepEqual([...(addBody.required ?? [])].sort(), ['authorIdentity', 'scope']);
  assert.equal(schemaAt(addBody.properties?.['scope']).pattern, '\\S');
  assert.equal(schemaAt(addBody.properties?.['authorIdentity']).pattern, '\\S');
  for (const status of ['200', '201']) {
    assert.deepEqual(responseSchema(add, status), entryRef);
  }
  assertLocationHeader(add, '201');
  assert.equal(add.responses?.['200']?.headers, undefined, '200 carries no creation Location');
  for (const status of ['400', '401', '413', '415', 'default']) assertErrorEnvelope(add, status);

  const remove = operationAt(
    '/api/blocklist-entries/{extensionId}/{channelKey}/{authorIdentity}',
    'delete',
  );
  assert.deepEqual(Object.keys(remove.responses ?? {}).sort(), [
    '204',
    '400',
    '401',
    '404',
    'default',
  ]);
  assert.deepEqual(
    remove.parameters?.map((parameter) => parameter.name),
    ['extensionId', 'channelKey', 'authorIdentity'],
  );
  for (const parameter of remove.parameters ?? []) {
    assert.equal(parameter.in, 'path');
    assert.equal(parameter.required, true);
    assert.equal(schemaAt(parameter.schema).type, 'string');
    assert.equal(schemaAt(parameter.schema).pattern, '\\S');
  }
  assert.equal(remove.responses?.['204']?.content, undefined, '204 declares no body');
  for (const status of ['400', '401', '404', 'default']) assertErrorEnvelope(remove, status);

  for (const text of [
    'GET /api/blocklist-entries',
    'POST /api/blocklist-entries',
    'DELETE /api/blocklist-entries/{extensionId}/{channelKey}/{authorIdentity}',
    'BlocklistEntry',
    'authorIdentity',
    'channelKey',
    'location',
    '204',
    '404',
  ]) {
    assert.ok(referenceMarkdown.includes(text), `the reference mentions ${text}`);
  }
});

test('the OpenAPI document declares the Syndication mapping schema, statuses and both import body forms', async () => {
  const { document, referenceMarkdown } = await generateAdminOpenApiArtifacts();
  const paths = document.paths ?? {};
  const schemas = document.components?.schemas ?? {};

  const mapping = schemaAt(schemas['SyndicationMapping']);
  assert.equal(mapping.additionalProperties, false);
  const mappingFields = [
    'active',
    'createdAt',
    'discovered',
    'id',
    'manual',
    'ownSiteUrl',
    'siloCopyUrl',
    'updatedAt',
  ];
  assert.deepEqual(Object.keys(mapping.properties ?? {}).sort(), mappingFields);
  assert.deepEqual([...(mapping.required ?? [])].sort(), mappingFields);
  for (const field of ['id', 'siloCopyUrl', 'ownSiteUrl', 'createdAt', 'updatedAt']) {
    assert.equal(schemaAt(mapping.properties?.[field]).type, 'string', `${field} is a string`);
  }
  for (const field of ['manual', 'discovered', 'active']) {
    assert.equal(schemaAt(mapping.properties?.[field]).type, 'boolean', `${field} is a boolean`);
  }

  type Operation = {
    parameters?: Array<{ name: string; in: string; required?: boolean; schema: unknown }>;
    requestBody?: { required?: boolean; content?: Record<string, { schema: unknown }> };
    responses?: Record<string, { content?: Record<string, { schema: unknown }> }>;
  };
  const operationAt = (path: string, method: string): Operation => {
    const item = paths[path] as Record<string, unknown> | undefined;
    const operation = item?.[method];
    assert.ok(typeof operation === 'object' && operation !== null, `${method} ${path} exists`);
    return operation as Operation;
  };
  const responseSchema = (operation: Operation, status: string): unknown =>
    operation.responses?.[status]?.content?.['application/json']?.schema;
  const assertErrorEnvelope = (operation: Operation, status: string): void => {
    assert.deepEqual(responseSchema(operation, status), {
      $ref: '#/components/schemas/ErrorEnvelope',
    });
  };
  const mappingRef = { $ref: '#/components/schemas/SyndicationMapping' };
  const entrySchema = {
    additionalProperties: false,
    type: 'object',
    required: ['siloCopyUrl', 'ownSiteUrl'],
    properties: {
      siloCopyUrl: { type: 'string' },
      ownSiteUrl: { type: 'string' },
    },
  };

  const list = operationAt('/api/syndication-mappings', 'get');
  assert.equal(list.parameters, undefined, 'the list operation accepts no query keys');
  assert.deepEqual(Object.keys(list.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    'default',
  ]);
  assert.deepEqual(responseSchema(list, '200'), {
    additionalProperties: false,
    type: 'object',
    required: ['items', 'activeCount', 'lastDiscoveryAt'],
    properties: {
      items: { type: 'array', items: mappingRef },
      activeCount: { type: 'integer' },
      lastDiscoveryAt: { type: 'string', nullable: true },
    },
  });
  for (const status of ['400', '401', 'default']) assertErrorEnvelope(list, status);

  const imports = operationAt('/api/syndication-mappings/imports', 'post');
  assert.equal(imports.parameters, undefined, 'the import operation accepts no query keys');
  assert.deepEqual(Object.keys(imports.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    '413',
    '415',
    'default',
  ]);
  assert.deepEqual(responseSchema(imports, '200'), {
    additionalProperties: false,
    type: 'object',
    required: ['imported', 'items'],
    properties: {
      imported: { type: 'integer' },
      items: { type: 'array', items: mappingRef },
    },
  });
  for (const status of ['400', '401', '413', '415', 'default']) {
    assertErrorEnvelope(imports, status);
  }

  assert.equal(imports.requestBody?.required, true);
  const importBody = schemaAt(imports.requestBody?.content?.['application/json']?.schema);
  assert.equal(importBody.type, undefined, 'the import body is a union without a single type');
  assert.equal(importBody.additionalProperties, undefined);
  const variants = importBody.anyOf ?? importBody.oneOf ?? [];
  assert.equal(variants.length, 2, 'the object-with-mappings and bare-array forms are declared');
  const objectVariant = schemaAt(
    variants.find((variant) => (variant as OpenApiSchema).type === 'object'),
  );
  assert.equal(objectVariant.additionalProperties, false);
  assert.deepEqual(objectVariant.required, ['mappings']);
  assert.deepEqual(Object.keys(objectVariant.properties ?? {}), ['mappings']);
  const objectMappings = schemaAt(objectVariant.properties?.['mappings']);
  assert.equal(objectMappings.type, 'array');
  assert.deepEqual(objectMappings.items, entrySchema);
  const arrayVariant = schemaAt(
    variants.find((variant) => (variant as OpenApiSchema).type === 'array'),
  );
  assert.equal(arrayVariant.type, 'array');
  assert.deepEqual(arrayVariant.items, entrySchema);

  for (const text of [
    'GET /api/syndication-mappings',
    'POST /api/syndication-mappings/imports',
    'SyndicationMapping',
    'lastDiscoveryAt',
    'activeCount',
    'siloCopyUrl',
    'ownSiteUrl',
    '413',
  ]) {
    assert.ok(referenceMarkdown.includes(text), `the reference mentions ${text}`);
  }
});

test('the OpenAPI document declares the Interactions, examined, target and source-page schemas, statuses and validation', async () => {
  const { document, referenceMarkdown } = await generateAdminOpenApiArtifacts();
  const paths = document.paths ?? {};
  const schemas = document.components?.schemas ?? {};
  const nullable = (schema: OpenApiSchema | undefined): boolean => {
    if (schema === undefined) return false;
    return (
      schema.nullable === true ||
      (schema.anyOf ?? []).some(
        (member) => member.nullable === true || member.type === 'null',
      )
    );
  };
  const assertAllRequired = (schema: OpenApiSchema, fields: string[]): void => {
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(Object.keys(schema.properties ?? {}).sort(), fields);
    assert.deepEqual([...(schema.required ?? [])].sort(), fields);
  };
  const enumText = (schema: OpenApiSchema): string =>
    JSON.stringify(schema.anyOf ?? schema.oneOf ?? schema.enum ?? schema);

  const account = schemaAt(schemas['InteractionAccount']);
  const accountFields = ['accountId', 'displayName', 'extensionId', 'extensionName'];
  assertAllRequired(account, accountFields);
  for (const field of accountFields) {
    assert.equal(
      nullable(schemaAt(account.properties?.[field])),
      true,
      `InteractionAccount.${field} is declared nullable`,
    );
  }

  const targetSummary = schemaAt(schemas['TargetSummary']);
  assertAllRequired(targetSummary, ['id', 'lastReason', 'state']);
  assert.equal(nullable(schemaAt(targetSummary.properties?.['lastReason'])), true);
  const targetSummaryState = enumText(schemaAt(targetSummary.properties?.['state']));
  for (const state of ['unsent', 'sent', 'skipped', 'failed', 'error']) {
    assert.ok(targetSummaryState.includes(`"${state}"`), `target summary state ${state}`);
  }

  const sourcePage = schemaAt(schemas['SourcePage']);
  const sourcePageFields = [
    'createdAt',
    'id',
    'interactionId',
    'localPath',
    'opaqueId',
    'publicUrl',
    'state',
    'tombstoneCause',
    'updatedAt',
  ];
  assertAllRequired(sourcePage, sourcePageFields);
  for (const field of ['publicUrl', 'tombstoneCause']) {
    assert.equal(
      nullable(schemaAt(sourcePage.properties?.[field])),
      true,
      `SourcePage.${field} is declared nullable`,
    );
  }
  for (const field of ['state', 'tombstoneCause']) {
    const text = enumText(schemaAt(sourcePage.properties?.[field]));
    if (field === 'state') {
      assert.ok(text.includes('"live"') && text.includes('"tombstone"'));
    } else {
      assert.ok(text.includes('"silo-deleted"') && text.includes('"operator"'));
    }
  }

  const target = schemaAt(schemas['Target']);
  const targetFields = [
    'attempts',
    'createdAt',
    'endpoint',
    'id',
    'lastAttemptAt',
    'lastError',
    'lastReason',
    'nextAttemptAt',
    'reasonText',
    'resendLabel',
    'resendable',
    'sourcePageId',
    'state',
    'statusCode',
    'statusUrl',
    'targetUrl',
    'updatedAt',
  ];
  assertAllRequired(target, targetFields);
  for (const field of [
    'lastAttemptAt',
    'nextAttemptAt',
    'endpoint',
    'statusCode',
    'statusUrl',
    'lastReason',
    'lastError',
    'resendLabel',
  ]) {
    assert.equal(
      nullable(schemaAt(target.properties?.[field])),
      true,
      `Target.${field} is declared nullable`,
    );
  }
  assert.equal(schemaAt(target.properties?.['attempts']).type, 'integer');
  assert.equal(schemaAt(target.properties?.['statusCode']).type, 'integer');
  assert.equal(schemaAt(target.properties?.['resendable']).type, 'boolean');
  const targetStateText = enumText(schemaAt(target.properties?.['state']));
  for (const state of ['unsent', 'sent', 'skipped', 'failed', 'error']) {
    assert.ok(targetStateText.includes(`"${state}"`), `target state ${state}`);
  }

  const summary = schemaAt(schemas['InteractionSummary']);
  const summaryFields = [
    'account',
    'authorIdentity',
    'body',
    'excerpt',
    'gone',
    'goneAt',
    'id',
    'publishedAt',
    'siloItemId',
    'siloPermalink',
    'targets',
    'type',
  ];
  assertAllRequired(summary, summaryFields);
  for (const field of ['siloPermalink', 'goneAt', 'account']) {
    assert.equal(
      nullable(schemaAt(summary.properties?.[field])),
      true,
      `InteractionSummary.${field} is declared nullable`,
    );
  }
  assert.ok(
    JSON.stringify(summary.properties?.['account']).includes(
      '#/components/schemas/InteractionAccount',
    ),
  );
  assert.deepEqual(summary.properties?.['targets'], {
    type: 'array',
    items: { $ref: '#/components/schemas/TargetSummary' },
  });
  const interactionTypeText = enumText(schemaAt(summary.properties?.['type']));
  for (const type of [
    'in-reply-to',
    'like-of',
    'repost-of',
    'bookmark-of',
    'mention-of',
    'rsvp',
  ]) {
    assert.ok(interactionTypeText.includes(`"${type}"`), `interaction type ${type}`);
  }

  const detail = schemaAt(schemas['InteractionDetail']);
  const detailFields = [
    'account',
    'authorIdentity',
    'body',
    'createdAt',
    'excerpt',
    'gone',
    'goneAt',
    'id',
    'links',
    'publishedAt',
    'siloItemId',
    'siloPermalink',
    'sourcePage',
    'targets',
    'type',
    'updatedAt',
  ];
  assertAllRequired(detail, detailFields);
  for (const field of ['account', 'sourcePage']) {
    assert.equal(
      nullable(schemaAt(detail.properties?.[field])),
      true,
      `InteractionDetail.${field} is declared nullable`,
    );
  }
  assert.deepEqual(detail.properties?.['targets'], {
    type: 'array',
    items: { $ref: '#/components/schemas/Target' },
  });
  const links = schemaAt(detail.properties?.['links']);
  assert.equal(links.type, 'array');
  const link = schemaAt(links.items);
  assert.equal(link.additionalProperties, false);
  assert.deepEqual([...(link.required ?? [])].sort(), ['role', 'url']);

  const examined = schemaAt(schemas['ExaminedInteraction']);
  const examinedFields = [
    'account',
    'authorIdentity',
    'body',
    'channelScope',
    'examinedAt',
    'excerpt',
    'reason',
    'siloAccountId',
    'siloItemId',
    'type',
  ];
  assertAllRequired(examined, examinedFields);
  for (const field of ['authorIdentity', 'channelScope', 'body', 'excerpt', 'account']) {
    assert.equal(
      nullable(schemaAt(examined.properties?.[field])),
      true,
      `ExaminedInteraction.${field} is declared nullable`,
    );
  }

  type Operation = {
    parameters?: Array<{ name: string; in: string; required?: boolean; schema: unknown }>;
    requestBody?: { required?: boolean; content?: Record<string, { schema: unknown }> };
    responses?: Record<
      string,
      { headers?: Record<string, unknown>; content?: Record<string, { schema: unknown }> }
    >;
  };
  const operationAt = (path: string, method: string): Operation => {
    const item = paths[path] as Record<string, unknown> | undefined;
    const operation = item?.[method];
    assert.ok(typeof operation === 'object' && operation !== null, `${method} ${path} exists`);
    return operation as Operation;
  };
  const responseSchema = (operation: Operation, status: string): unknown =>
    operation.responses?.[status]?.content?.['application/json']?.schema;
  const assertErrorEnvelope = (operation: Operation, status: string): void => {
    assert.deepEqual(responseSchema(operation, status), {
      $ref: '#/components/schemas/ErrorEnvelope',
    });
  };
  const assertPathParameter = (operation: Operation, name: string): void => {
    assert.equal(operation.parameters?.length, 1);
    assert.equal(operation.parameters?.[0]?.name, name);
    assert.equal(operation.parameters?.[0]?.in, 'path');
    assert.equal(operation.parameters?.[0]?.required, true);
    assert.equal(schemaAt(operation.parameters?.[0]?.schema).type, 'string');
    assert.equal(schemaAt(operation.parameters?.[0]?.schema).pattern, '\\S');
  };

  const list = operationAt('/api/interactions', 'get');
  assert.equal(list.parameters?.length, 1);
  assert.equal(list.parameters?.[0]?.name, 'scope');
  assert.equal(list.parameters?.[0]?.in, 'query');
  assert.equal(list.parameters?.[0]?.required, false);
  const scopeSchema = schemaAt(list.parameters?.[0]?.schema);
  const scopeVariants = scopeSchema.anyOf ?? scopeSchema.oneOf ?? [];
  assert.equal(scopeVariants.length, 2, 'scope accepts exactly default and all');
  const scopeText = JSON.stringify(scopeSchema);
  assert.ok(scopeText.includes('"default"') && scopeText.includes('"all"'));
  assert.deepEqual(Object.keys(list.responses ?? {}).sort(), ['200', '400', '401', 'default']);
  assert.deepEqual(responseSchema(list, '200'), {
    additionalProperties: false,
    type: 'object',
    required: ['items', 'scope'],
    properties: {
      items: { type: 'array', items: { $ref: '#/components/schemas/InteractionSummary' } },
      scope: scopeSchema,
    },
  });
  for (const status of ['400', '401', 'default']) assertErrorEnvelope(list, status);

  const item = operationAt('/api/interactions/{interactionId}', 'get');
  assertPathParameter(item, 'interactionId');
  assert.deepEqual(Object.keys(item.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    '404',
    'default',
  ]);
  assert.deepEqual(responseSchema(item, '200'), {
    $ref: '#/components/schemas/InteractionDetail',
  });
  for (const status of ['400', '401', '404', 'default']) assertErrorEnvelope(item, status);

  const examinedList = operationAt('/api/examined-interactions', 'get');
  assert.equal(examinedList.parameters, undefined, 'the examined read accepts no query keys');
  assert.deepEqual(Object.keys(examinedList.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    'default',
  ]);
  assert.deepEqual(responseSchema(examinedList, '200'), {
    additionalProperties: false,
    type: 'object',
    required: ['items'],
    properties: {
      items: { type: 'array', items: { $ref: '#/components/schemas/ExaminedInteraction' } },
    },
  });
  for (const status of ['400', '401', 'default']) {
    assertErrorEnvelope(examinedList, status);
  }

  const resend = operationAt('/api/targets/{targetId}/resends', 'post');
  assertPathParameter(resend, 'targetId');
  assert.deepEqual(Object.keys(resend.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    '404',
    '409',
    '413',
    '415',
    'default',
  ]);
  const resendBody = schemaAt(resend.requestBody?.content?.['application/json']?.schema);
  assert.equal(resend.requestBody?.required, false, 'an absent or empty resend body is accepted');
  assert.equal(resendBody.type, 'object');
  assert.equal(resendBody.additionalProperties, false);
  assert.deepEqual(Object.keys(resendBody.properties ?? {}), []);
  assert.deepEqual(responseSchema(resend, '200'), { $ref: '#/components/schemas/Target' });
  for (const status of ['400', '401', '404', '409', '413', '415', 'default']) assertErrorEnvelope(resend, status);

  const tombstone = operationAt('/api/source-pages/{pageId}', 'delete');
  assertPathParameter(tombstone, 'pageId');
  assert.deepEqual(Object.keys(tombstone.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    '404',
    'default',
  ]);
  assert.deepEqual(responseSchema(tombstone, '200'), {
    $ref: '#/components/schemas/SourcePage',
  });
  assert.equal(tombstone.requestBody, undefined, 'the tombstone delete declares no request body');
  for (const status of ['400', '401', '404', 'default']) {
    assertErrorEnvelope(tombstone, status);
  }

  for (const text of [
    'GET /api/interactions',
    'GET /api/interactions/{interactionId}',
    'GET /api/examined-interactions',
    'POST /api/targets/{targetId}/resends',
    'DELETE /api/source-pages/{pageId}',
    'InteractionSummary',
    'InteractionDetail',
    'InteractionAccount',
    'ExaminedInteraction',
    'SourcePage',
    'Target',
    'TargetSummary',
    'siloPermalink',
    'tombstoneCause',
    'resendLabel',
    'channelScope',
    '409',
  ]) {
    assert.ok(referenceMarkdown.includes(text), `the reference mentions ${text}`);
  }
});

test('the OpenAPI document declares the history-import schemas, media type, statuses and Location header', async () => {
  const { document, referenceMarkdown } = await generateAdminOpenApiArtifacts();
  const paths = document.paths ?? {};
  const schemas = document.components?.schemas ?? {};
  const nullable = (schema: OpenApiSchema | undefined): boolean => {
    if (schema === undefined) return false;
    return (
      schema.nullable === true ||
      (schema.anyOf ?? []).some(
        (member) => member.nullable === true || member.type === 'null',
      )
    );
  };
  const assertAllRequired = (schema: OpenApiSchema, fields: string[]): void => {
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(Object.keys(schema.properties ?? {}).sort(), [...fields].sort());
    assert.deepEqual([...(schema.required ?? [])].sort(), [...fields].sort());
  };
  const assertIntegerFields = (schema: OpenApiSchema, fields: string[]): void => {
    for (const field of fields) {
      assert.equal(
        schemaAt(schema.properties?.[field]).type,
        'integer',
        `${field} is an integer`,
      );
    }
  };

  const previewSummary = schemaAt(schemas['HistoryImportPreviewSummary']);
  const previewSummaryFields = [
    'automaticForwardRoots',
    'avatarAvailability',
    'blocked',
    'directComments',
    'ignored',
    'messages',
    'nestedReplies',
    'rangeCoverage',
    'recognizedPosts',
    'skippedExisting',
    'sourcePagesToCreate',
    'targetsToCreate',
    'threads',
  ];
  assertAllRequired(previewSummary, previewSummaryFields);
  assertIntegerFields(previewSummary, [
    'automaticForwardRoots',
    'blocked',
    'directComments',
    'ignored',
    'messages',
    'nestedReplies',
    'recognizedPosts',
    'skippedExisting',
    'sourcePagesToCreate',
    'targetsToCreate',
    'threads',
  ]);
  const rangeCoverage = schemaAt(previewSummary.properties?.['rangeCoverage']);
  assertAllRequired(rangeCoverage, ['requested', 'coverage']);
  const requested = schemaAt(rangeCoverage.properties?.['requested']);
  assertAllRequired(requested, ['since', 'until', 'minPostId', 'maxPostId']);
  assertIntegerFields(requested, ['since', 'until', 'minPostId', 'maxPostId']);
  for (const field of ['since', 'until', 'minPostId', 'maxPostId']) {
    assert.equal(
      nullable(schemaAt(requested.properties?.[field])),
      true,
      `requested.${field} is declared nullable`,
    );
  }
  const coverage = schemaAt(rangeCoverage.properties?.['coverage']);
  assertAllRequired(coverage, [
    'complete',
    'oldestPostId',
    'newestPostId',
    'oldestPostAt',
    'newestPostAt',
  ]);
  assert.equal(schemaAt(coverage.properties?.['complete']).type, 'boolean');
  assertIntegerFields(coverage, [
    'oldestPostId',
    'newestPostId',
    'oldestPostAt',
    'newestPostAt',
  ]);
  for (const field of ['oldestPostId', 'newestPostId', 'oldestPostAt', 'newestPostAt']) {
    assert.equal(
      nullable(schemaAt(coverage.properties?.[field])),
      true,
      `coverage.${field} is declared nullable`,
    );
  }
  const avatarAvailability = schemaAt(previewSummary.properties?.['avatarAvailability']);
  assertAllRequired(avatarAvailability, ['available', 'none', 'unavailable', 'files']);
  assertIntegerFields(avatarAvailability, ['available', 'none', 'unavailable', 'files']);

  const commitSummary = schemaAt(schemas['HistoryImportCommitSummary']);
  const commitSummaryFields = [
    'blocked',
    'created',
    'ignored',
    'skippedExisting',
    'sourcePagesCreated',
    'targetsQueued',
  ];
  assertAllRequired(commitSummary, commitSummaryFields);
  assertIntegerFields(commitSummary, commitSummaryFields);

  const preview = schemaAt(schemas['HistoryImportPreview']);
  assertAllRequired(preview, ['id', 'accountId', 'status', 'expiresAt', 'summary']);
  assert.deepEqual(schemaAt(preview.properties?.['status']).enum, ['previewed']);
  assert.equal(schemaAt(preview.properties?.['id']).type, 'string');
  assert.equal(schemaAt(preview.properties?.['accountId']).type, 'string');
  assert.equal(schemaAt(preview.properties?.['expiresAt']).type, 'string');
  assert.deepEqual(preview.properties?.['summary'], {
    $ref: '#/components/schemas/HistoryImportPreviewSummary',
  });

  const committed = schemaAt(schemas['HistoryImportCommitted']);
  assertAllRequired(committed, ['id', 'accountId', 'status', 'summary']);
  assert.deepEqual(schemaAt(committed.properties?.['status']).enum, ['committed']);
  assert.equal(committed.properties?.['expiresAt'], undefined, 'committed has no expiry');
  assert.deepEqual(committed.properties?.['summary'], {
    $ref: '#/components/schemas/HistoryImportCommitSummary',
  });

  type Operation = {
    parameters?: Array<{ name: string; in: string; required?: boolean; schema: unknown }>;
    requestBody?: { required?: boolean; content?: Record<string, { schema: unknown }> };
    responses?: Record<
      string,
      {
        headers?: Record<string, { description?: string; schema?: unknown }>;
        content?: Record<string, { schema: unknown }>;
      }
    >;
  };
  const operationAt = (path: string, method: string): Operation => {
    const item = paths[path] as Record<string, unknown> | undefined;
    const operation = item?.[method];
    assert.ok(typeof operation === 'object' && operation !== null, `${method} ${path} exists`);
    return operation as Operation;
  };
  const responseSchema = (operation: Operation, status: string): unknown =>
    operation.responses?.[status]?.content?.['application/json']?.schema;
  const assertErrorEnvelope = (operation: Operation, status: string): void => {
    assert.deepEqual(responseSchema(operation, status), {
      $ref: '#/components/schemas/ErrorEnvelope',
    });
  };

  const upload = operationAt(HISTORY_IMPORT_PATH, 'post');
  assert.deepEqual(
    upload.parameters?.map((parameter) => ({
      name: parameter.name,
      in: parameter.in,
      required: parameter.required,
      type: schemaAt(parameter.schema).type,
    })),
    [{ name: 'accountId', in: 'query', required: false, type: 'string' }],
    'the upload accepts an optional single plain-string accountId',
  );
  assert.equal(schemaAt(upload.parameters?.[0]?.schema).pattern, undefined);
  assert.equal(upload.requestBody?.required, true);
  assert.deepEqual(Object.keys(upload.requestBody?.content ?? {}), ['application/zip']);
  const zipMedia = schemaAt(upload.requestBody?.content?.['application/zip']?.schema);
  assert.equal(zipMedia.type, 'string');
  assert.equal(zipMedia.format, 'binary');
  assert.match(zipMedia.description ?? '', /raw history bundle ZIP/i);
  assert.deepEqual(Object.keys(upload.responses ?? {}).sort(), [
    '201',
    '400',
    '401',
    '404',
    '413',
    '415',
    'default',
  ]);
  assert.deepEqual(responseSchema(upload, '201'), {
    $ref: '#/components/schemas/HistoryImportPreview',
  });
  const location = upload.responses?.['201']?.headers?.['location'];
  assert.ok(location !== undefined, '201 documents the Location header');
  assert.equal(schemaAt(location.schema).type, 'string');
  assert.match(location.description ?? '', /admin-root-prefixed/i);
  assert.match(location.description ?? '', /Location/);
  for (const status of ['400', '401', '404', '413', '415', 'default']) {
    assertErrorEnvelope(upload, status);
  }

  const read = operationAt(HISTORY_IMPORT_ITEM_PATH, 'get');
  assert.deepEqual(
    read.parameters?.map((parameter) => ({
      name: parameter.name,
      in: parameter.in,
      required: parameter.required,
      type: schemaAt(parameter.schema).type,
      pattern: schemaAt(parameter.schema).pattern,
    })),
    [
      {
        name: 'importId',
        in: 'path',
        required: true,
        type: 'string',
        pattern: '\\S',
      },
    ],
  );
  assert.deepEqual(Object.keys(read.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    '404',
    'default',
  ]);
  assert.deepEqual(responseSchema(read, '200'), {
    anyOf: [
      { $ref: '#/components/schemas/HistoryImportPreview' },
      { $ref: '#/components/schemas/HistoryImportCommitted' },
    ],
  });
  for (const status of ['400', '401', '404', 'default']) assertErrorEnvelope(read, status);

  const commit = operationAt(HISTORY_IMPORT_COMMITS_PATH, 'post');
  assert.deepEqual(
    commit.parameters?.map((parameter) => ({
      name: parameter.name,
      in: parameter.in,
      required: parameter.required,
      pattern: schemaAt(parameter.schema).pattern,
    })),
    [{ name: 'importId', in: 'path', required: true, pattern: '\\S' }],
  );
  assert.equal(commit.requestBody?.required, false, 'an absent or empty commit body is accepted');
  assert.deepEqual(Object.keys(commit.requestBody?.content ?? {}), ['application/json']);
  const commitBody = schemaAt(commit.requestBody?.content?.['application/json']?.schema);
  assert.equal(commitBody.type, 'object');
  assert.equal(commitBody.additionalProperties, false);
  assert.deepEqual(commitBody.properties, {});
  assert.equal((commitBody.required ?? []).length, 0);
  assert.deepEqual(Object.keys(commit.responses ?? {}).sort(), [
    '200',
    '400',
    '401',
    '404',
    '409',
    '413',
    '415',
    'default',
  ]);
  assert.deepEqual(responseSchema(commit, '200'), {
    $ref: '#/components/schemas/HistoryImportCommitted',
  });
  for (const status of ['400', '401', '404', '409', '413', '415', 'default']) {
    assertErrorEnvelope(commit, status);
  }

  for (const text of [
    `POST ${HISTORY_IMPORT_PATH}`,
    `GET ${HISTORY_IMPORT_ITEM_PATH}`,
    `POST ${HISTORY_IMPORT_COMMITS_PATH}`,
    'HistoryImportPreview',
    'HistoryImportCommitted',
    'HistoryImportPreviewSummary',
    'HistoryImportCommitSummary',
    'rangeCoverage',
    'avatarAvailability',
    'oldestPostAt',
    'sourcePagesCreated',
    'targetsQueued',
    'application/zip',
    '413',
    '415',
    '409',
  ]) {
    assert.ok(referenceMarkdown.includes(text), `the reference mentions ${text}`);
  }
});

test('the generator stays admin-root-relative for a subdirectory deployment', async (t) => {
  const admin = stubAdminSurface({ adminRoot: '/luigi/admin' });
  const app = buildHttpApp({ pipeline: missingPages, admin, openapi: true });
  t.after(() => app.close());
  await app.ready();
  const document = app.swagger() as unknown as OpenApiDocument;
  assert.deepEqual(Object.keys(document.paths ?? {}).sort(), [
    '/api/authorization-flows',
    '/api/authorization-flows/{flowId}',
    '/api/authors',
    '/api/authors/{authorId}',
    '/api/authors/{authorId}/refreshes',
    '/api/blocklist-entries',
    '/api/blocklist-entries/{extensionId}/{channelKey}/{authorIdentity}',
    '/api/examined-interactions',
    '/api/extensions',
    '/api/extensions/{extensionId}',
    '/api/health',
    '/api/interactions',
    '/api/interactions/{interactionId}',
    '/api/own-sites',
    '/api/silo-accounts',
    '/api/silo-accounts/{accountId}',
    '/api/silo-accounts/{accountId}/credential',
    '/api/source-pages/{pageId}',
    '/api/syndication-mappings',
    '/api/syndication-mappings/imports',
    '/api/targets/{targetId}/resends',
    '/api/tasks',
    '/api/tasks/{taskId}',
    '/api/tasks/{taskId}/runs',
    HISTORY_IMPORT_PATH,
    HISTORY_IMPORT_ITEM_PATH,
    HISTORY_IMPORT_COMMITS_PATH,
  ]);
  assert.equal(
    JSON.stringify(document).includes('/luigi/admin'),
    false,
    'the deployment admin root never appears in paths',
  );

  // The pure options function applies the same rewrite for an explicit root.
  const options = adminOpenApiSwaggerOptions('/luigi/admin');
  assert.ok(typeof options === 'object');
});
