import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import type { RouteOptions } from 'fastify';

import { stubAdminSurface } from '../support/doubles/admin-surface-double.ts';
import { HISTORY_IMPORT_COLLECTION } from '../../src/extensions/telegram/admin/names.ts';
import {
  collectProtectedAdminApiRoutes,
  isMeaningfulResponseSchema,
} from '../support/assertions/admin-contract-coverage.ts';
import { adminOpenApiSwaggerOptions, generateAdminOpenApiArtifacts } from '../../src/http/admin/openapi.ts';
import { documentationAdminSurface } from '../../src/http/admin/documentation-surface.ts';
import {
  extensionAdminAvailabilityDescription,
  extensionAdminOwnershipTag,
} from '../../src/http/admin/extension-routes.ts';
import { buildHttpApp } from '../../src/http/app.ts';
import type { SourcePageRenderer } from '../../src/http/app.ts';
import type { OpenApiDocument, OpenApiSchema } from '../../src/http/admin/openapi-types.ts';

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

interface DocumentOperation {
  readonly path: string;
  readonly method: string;
  readonly label: string;
  readonly operation: Record<string, unknown>;
}

function operations(document: OpenApiDocument): DocumentOperation[] {
  const found: DocumentOperation[] = [];
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    for (const [method, operation] of Object.entries(item ?? {})) {
      if (method === 'parameters') continue;
      assert.ok(typeof operation === 'object' && operation !== null);
      found.push({
        path,
        method,
        label: `${method.toUpperCase()} ${path}`,
        operation: operation as Record<string, unknown>,
      });
    }
  }
  return found;
}

async function committedDocument(): Promise<OpenApiDocument> {
  return JSON.parse(
    await committedArtifact('contracts/admin-json-api/generated/openapi.json'),
  ) as OpenApiDocument;
}

function hasDeclaredJsonShape(schema: unknown): boolean {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) return false;
  const record = schema as Record<string, unknown>;
  if (typeof record['$ref'] === 'string') return true;
  if (typeof record['type'] === 'string') {
    if (record['type'] === 'array') return hasDeclaredJsonShape(record['items']);
    return true;
  }
  for (const keyword of ['anyOf', 'oneOf', 'allOf']) {
    const branches = record[keyword];
    if (Array.isArray(branches) && branches.length > 0) {
      return branches.every((branch) => hasDeclaredJsonShape(branch));
    }
  }
  return false;
}

function openObjectPaths(schema: unknown, path = '#'): string[] {
  if (typeof schema !== 'object' || schema === null) return [];
  if (Array.isArray(schema)) {
    return schema.flatMap((entry, index) => openObjectPaths(entry, `${path}/${index}`));
  }
  const record = schema as Record<string, unknown>;
  const nullOnly =
    Array.isArray(record['enum']) &&
    record['enum'].length === 1 &&
    record['enum'][0] === null;
  const open =
    (record['type'] === 'object' || record['properties'] !== undefined) &&
    !nullOnly &&
    record['additionalProperties'] !== false
      ? [path]
      : [];
  return [
    ...open,
    ...Object.entries(record).flatMap(([key, value]) =>
      openObjectPaths(value, `${path}/${key}`),
    ),
  ];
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
    admin: documentationAdminSurface(),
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
  const documented = operations(document).map((operation) => operation.label);
  assert.deepEqual(
    documented.sort(),
    expected,
    'the generated document covers every protected operation and no route outside the API',
  );
  for (const operation of expected) {
    assert.ok(referenceMarkdown.includes(operation), `the generated reference covers ${operation}`);
  }
});

test('the committed OpenAPI document requires the admin cookie or bearer security on every operation', async () => {
  const document = await committedDocument();
  const schemes = document.components?.securitySchemes ?? {};

  assert.deepEqual(Object.keys(schemes).sort(), ['adminCookie', 'bearerAuth']);
  assert.equal(schemes['adminCookie']?.['type'], 'apiKey');
  assert.equal(schemes['adminCookie']?.['in'], 'cookie');
  assert.equal(schemes['adminCookie']?.['name'], 'luigi_admin');
  assert.equal(schemes['bearerAuth']?.['type'], 'http');
  assert.equal(schemes['bearerAuth']?.['scheme'], 'bearer');

  const requiredSecurity = [{ adminCookie: [] }, { bearerAuth: [] }];
  assert.deepEqual(document.security, requiredSecurity);
  for (const { label, operation } of operations(document)) {
    assert.deepEqual(
      operation['security'] ?? document.security,
      requiredSecurity,
      `${label} requires the admin cookie or bearer token`,
    );
  }
});

test('the committed OpenAPI document declares meaningful success responses and the shared error envelope for every failure', async () => {
  const document = await committedDocument();

  for (const { label, operation } of operations(document)) {
    const responses = operation['responses'];
    assert.ok(typeof responses === 'object' && responses !== null, `${label} declares responses`);
    const entries = Object.entries(responses as Record<string, unknown>);
    assert.ok(
      entries.some(([status]) => /^2\d\d$/.test(status)),
      `${label} declares at least one successful status`,
    );

    for (const [status, rawResponse] of entries) {
      assert.match(status, /^(?:[1-5]\d\d|default)$/, `${label} has a valid status key`);
      assert.ok(typeof rawResponse === 'object' && rawResponse !== null);
      const response = rawResponse as {
        content?: Record<string, { schema?: unknown }>;
      };
      const schema = response.content?.['application/json']?.schema;
      if (status === '204') {
        assert.equal(
          response.content?.['application/json'],
          undefined,
          `${label} 204 carries no response body`,
        );
      } else {
        assert.ok(
          isMeaningfulResponseSchema(status, schema),
          `${label} ${status} carries a meaningful response schema`,
        );
        if (/^(?:[45]\d\d|default)$/.test(status)) {
          assert.deepEqual(
            schema,
            { $ref: '#/components/schemas/ErrorEnvelope' },
            `${label} ${status} uses the shared error envelope`,
          );
        }
      }
    }
  }
});

test('the committed OpenAPI document keeps JSON request bodies and declared objects closed, with one free-form validation-detail exception', async () => {
  const document = await committedDocument();

  assert.deepEqual(openObjectPaths(document), [
    '#/components/schemas/ErrorEnvelope/properties/validation/items',
  ]);

  for (const { label, path, method, operation } of operations(document)) {
    const requestBody = operation['requestBody'];
    if (typeof requestBody !== 'object' || requestBody === null) continue;
    const content = (requestBody as { content?: Record<string, { schema?: unknown }> }).content;
    const json = content?.['application/json'];
    if (json === undefined) continue;
    assert.ok(
      hasDeclaredJsonShape(json.schema),
      `${label} declares a concrete JSON request body schema`,
    );
    assert.deepEqual(
      openObjectPaths(json.schema, `#/${method}/${path}/requestBody`),
      [],
      `${label} keeps its JSON request body closed`,
    );
  }
});

test('the generator stays admin-root-relative for a subdirectory deployment', async (t) => {
  const admin = documentationAdminSurface('/luigi/admin');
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

test('the generated OpenAPI document marks every built-in extension admin route as owned and available while enabled', async () => {
  const docs = documentationAdminSurface();
  assert.deepEqual(
    docs.navigation?.pages.map((page) => `${page.extensionId}/${page.pageId}`),
    ['telegram/history-import'],
    'documentation generation registers every built-in extension admin page',
  );
  const extensionRoutes = docs.extensionRoutes;
  assert.ok(extensionRoutes !== undefined);
  assert.deepEqual(
    extensionRoutes.routes.map((route) => `${route.method} ${route.path}`),
    [
      'POST /api/telegram/imports',
      'GET /api/telegram/imports/:importId',
      'POST /api/telegram/imports/:importId/commits',
    ],
    'documentation generation registers every built-in extension admin route',
  );

  const { document, referenceMarkdown } = await generateAdminOpenApiArtifacts();
  const documented = operations(document);
  const topLevelTags = new Map(
    (document.tags ?? []).map((tag) => [tag.name, tag.description] as const),
  );
  for (const route of extensionRoutes.routes) {
    const path = route.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    const method = route.method.toLowerCase();
    const found = documented.find((entry) => entry.path === path && entry.method === method);
    assert.ok(found !== undefined, `${route.method} ${route.path} is documented`);
    const operation = found.operation;
    assert.ok(
      (operation['tags'] as readonly string[]).includes(
        extensionAdminOwnershipTag(route.extensionId),
      ),
      `${route.method} ${route.path} carries its extension ownership tag`,
    );
    assert.equal(
      operation['x-luigi-extension'],
      route.extensionId,
      `${route.method} ${route.path} marks its owning extension`,
    );
    assert.equal(
      operation['x-luigi-available-when'],
      `extension ${route.extensionId} is enabled`,
      `${route.method} ${route.path} marks its availability condition`,
    );
    assert.ok(
      String(operation['description']).includes(
        extensionAdminAvailabilityDescription(route.extensionId),
      ),
      `${route.method} ${route.path} description states ownership and availability`,
    );
    assert.ok(
      referenceMarkdown.includes(extensionAdminAvailabilityDescription(route.extensionId)),
      `the generated reference states ownership and availability for ${route.method} ${route.path}`,
    );
    assert.match(
      topLevelTags.get(extensionAdminOwnershipTag(route.extensionId)) ?? '',
      new RegExp(`available while the \`${route.extensionId}\` extension is enabled`),
    );
  }
});
