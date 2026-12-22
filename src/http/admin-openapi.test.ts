import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { stubAdminSurface } from '../fixtures/admin-surface.ts';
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

function committedArtifact(relativePath: string): Promise<string> {
  return readFile(new URL(`../../${relativePath}`, import.meta.url), 'utf8');
}

function schemaAt(schema: unknown): OpenApiSchema {
  assert.ok(typeof schema === 'object' && schema !== null, 'a schema object is declared');
  return schema as OpenApiSchema;
}

test('the generated OpenAPI document and Markdown reference match the committed artifacts', async () => {
  const generated = await generateAdminOpenApiArtifacts();
  assert.equal(generated.openapiJson, await committedArtifact('openapi.json'));
  assert.equal(
    generated.referenceMarkdown,
    await committedArtifact('docs/reference/admin-json-api.md'),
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
  ]) {
    for (const requestHeaders of [{}, headers]) {
      const response = await app.inject({ method: 'GET', url, headers: requestHeaders });
      assert.equal(response.statusCode, 404, `GET ${url} has no documentation route`);
    }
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
    '/api/silo-accounts',
    '/api/silo-accounts/{accountId}',
    '/api/silo-accounts/{accountId}/credential',
    '/api/tasks',
    '/api/tasks/{taskId}',
    '/api/tasks/{taskId}/runs',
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
  for (const status of ['400', '401', '404', '409', 'default']) {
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
  for (const status of ['400', '401', '404', '502', 'default']) {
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
  for (const status of ['400', '401', '404', '502', 'default']) {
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

test('the generator stays admin-root-relative for a subdirectory deployment', async (t) => {
  const admin = stubAdminSurface({ adminRoot: '/luigi/admin' });
  const app = buildHttpApp({ pipeline: missingPages, admin, openapi: true });
  t.after(() => app.close());
  await app.ready();
  const document = app.swagger() as unknown as OpenApiDocument;
  assert.deepEqual(Object.keys(document.paths ?? {}).sort(), [
    '/api/authorization-flows',
    '/api/authorization-flows/{flowId}',
    '/api/silo-accounts',
    '/api/silo-accounts/{accountId}',
    '/api/silo-accounts/{accountId}/credential',
    '/api/tasks',
    '/api/tasks/{taskId}',
    '/api/tasks/{taskId}/runs',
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
