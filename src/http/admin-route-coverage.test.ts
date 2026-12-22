import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { FastifySchema, RouteOptions } from 'fastify';

import { stubAdminSurface } from '../fixtures/admin-surface.ts';
import { HISTORY_IMPORT_COLLECTION } from '../extensions/history-import-names.ts';
import { buildHttpApp } from './app.ts';
import type { SourcePageRenderer } from './app.ts';
import {
  HISTORY_IMPORT_UPLOAD_MEDIA_TYPE,
  historyImportUploadSwaggerTransform,
} from './admin/schemas/history-imports.ts';

/**
 * Ticket 73 route coverage: every protected `/api/*` operation on the
 * assembled application must declare its applicable request schemas and a
 * response schema for every contractual status. Operations of route families
 * not yet migrated are listed temporarily in `UNCONTRACTED_OPERATIONS`; each
 * family ticket removes its own entries, and ticket 81 removes the list.
 */

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

const ADMIN_ROOT = '/admin';
const HISTORY_IMPORT_PATH = `/api/${HISTORY_IMPORT_COLLECTION}`;

/**
 * Temporary exemption list for operations the first contract slice has not
 * migrated yet. Delete each entry when its route family declares schemas.
 */
const UNCONTRACTED_OPERATIONS = new Set<string>([
  'GET /api/health',
]);

const CONTRACTED_OPERATIONS = [
  'GET /api/tasks',
  'GET /api/tasks/:taskId',
  'POST /api/tasks/:taskId/runs',
  'GET /api/silo-accounts',
  'GET /api/silo-accounts/:accountId',
  'POST /api/silo-accounts',
  'DELETE /api/silo-accounts/:accountId/credential',
  'POST /api/authorization-flows',
  'GET /api/authorization-flows/:flowId',
  'GET /api/extensions',
  'GET /api/extensions/:extensionId',
  'GET /api/own-sites',
  'GET /api/authors',
  'GET /api/authors/:authorId',
  'POST /api/authors/:authorId/refreshes',
  'GET /api/blocklist-entries',
  'POST /api/blocklist-entries',
  'DELETE /api/blocklist-entries/:extensionId/:channelKey/:authorIdentity',
  'GET /api/syndication-mappings',
  'POST /api/syndication-mappings/imports',
  'GET /api/interactions',
  'GET /api/interactions/:interactionId',
  'GET /api/examined-interactions',
  'POST /api/targets/:targetId/resends',
  'DELETE /api/source-pages/:pageId',
  `POST ${HISTORY_IMPORT_PATH}`,
  `GET ${HISTORY_IMPORT_PATH}/:importId`,
  `POST ${HISTORY_IMPORT_PATH}/:importId/commits`,
] as const;

/**
 * The one narrow raw-body exemption: the history-import upload keeps
 * its `application/zip` content-type parser and Buffer body, so Fastify must
 * not compile a JSON schema validator for those bytes. Instead the route
 * declares its OpenAPI request media type through Swagger route metadata, and
 * every other `/api/*` mutation keeps requiring a closed JSON body schema.
 */
const RAW_REQUEST_MEDIA_TYPE_CONTRACTS = new Map<
  string,
  {
    readonly mediaType: string;
    readonly swaggerTransform: typeof historyImportUploadSwaggerTransform;
  }
>([
  [
    `POST ${HISTORY_IMPORT_PATH}`,
    {
      mediaType: HISTORY_IMPORT_UPLOAD_MEDIA_TYPE,
      swaggerTransform: historyImportUploadSwaggerTransform,
    },
  ],
]);

interface CollectedRoute {
  readonly method: string;
  readonly path: string;
  readonly schema: Record<string, unknown> | undefined;
  readonly config: unknown;
}

function collectRoutes(routes: readonly RouteOptions[]): CollectedRoute[] {
  const collected: CollectedRoute[] = [];
  for (const route of routes) {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const rawMethod of methods) {
      const method = String(rawMethod).toUpperCase();
      if (method === 'HEAD') continue;
      if (!route.url.startsWith(`${ADMIN_ROOT}/api/`)) continue;
      collected.push({
        method,
        path: route.url.slice(ADMIN_ROOT.length),
        schema:
          route.schema === undefined
            ? undefined
            : (route.schema as unknown as Record<string, unknown>),
        config: route.config,
      });
    }
  }
  return collected;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pathParameterNames(path: string): string[] {
  return [...path.matchAll(/:([A-Za-z0-9_]+)/g)].map((match) => match[1] ?? '');
}

function isClosedObjectSchema(schema: unknown): boolean {
  return isRecord(schema) && schema['additionalProperties'] === false;
}

function isClosedBodySchema(schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  if (schema['additionalProperties'] === false) return true;
  if (schema['type'] === 'array') return isClosedBodySchema(schema['items']);
  const variants = schema['anyOf'] ?? schema['oneOf'];
  return (
    Array.isArray(variants) &&
    variants.length > 0 &&
    variants.every((variant) => isClosedBodySchema(variant))
  );
}

function assertContracted(route: CollectedRoute): void {
  const label = `${route.method} ${route.path}`;
  assert.ok(isRecord(route.schema), `${label} declares a route schema`);
  const schema = route.schema;

  assert.ok(
    isClosedObjectSchema(schema['querystring']),
    `${label} declares a closed querystring schema`,
  );

  const params = pathParameterNames(route.path);
  if (params.length > 0) {
    const paramsSchema = schema['params'];
    assert.ok(isRecord(paramsSchema), `${label} declares a params schema`);
    assert.equal(paramsSchema['additionalProperties'], false, `${label} params are closed`);
    const properties = paramsSchema['properties'];
    assert.ok(isRecord(properties), `${label} params declare properties`);
    for (const name of params) {
      assert.ok(isRecord(properties[name]), `${label} declares path parameter ${name}`);
      assert.equal(
        (properties[name] as Record<string, unknown>)['pattern'],
        '\\S',
        `${label} path parameter ${name} is non-blank`,
      );
    }
  }

  if (['POST', 'PUT', 'PATCH'].includes(route.method)) {
    const rawRequestContract = RAW_REQUEST_MEDIA_TYPE_CONTRACTS.get(label);
    if (rawRequestContract === undefined) {
      const body = schema['body'];
      assert.ok(isRecord(body), `${label} declares a body schema`);
      assert.ok(isClosedBodySchema(body), `${label} body is closed`);
    } else {
      assert.equal(
        schema['body'],
        undefined,
        `${label} keeps its raw request bytes out of Ajv body validation`,
      );
      assert.ok(
        isRecord(route.config),
        `${label} declares route config for its raw request media type`,
      );
      assert.equal(
        route.config['swaggerTransform'],
        rawRequestContract.swaggerTransform,
        `${label} declares its request media type through the Swagger route transform`,
      );
      const transformed = rawRequestContract.swaggerTransform({
        schema: schema as unknown as FastifySchema,
        url: `${ADMIN_ROOT}${route.path}`,
      });
      const transformedBody = transformed.schema.body;
      const content = isRecord(transformedBody) ? transformedBody['content'] : undefined;
      assert.ok(isRecord(content), `${label} declares its raw request body media content`);
      assert.deepEqual(
        Object.keys(content),
        [rawRequestContract.mediaType],
        `${label} declares exactly the ${rawRequestContract.mediaType} request media type`,
      );
      const media = content[rawRequestContract.mediaType];
      const mediaSchema = isRecord(media) ? media['schema'] : undefined;
      assert.ok(isRecord(mediaSchema), `${label} describes the raw request media schema`);
      assert.equal(mediaSchema['type'], 'string', `${label} documents raw bytes as a string`);
      assert.equal(mediaSchema['format'], 'binary', `${label} documents the raw binary format`);
    }
  }

  const responses = schema['response'];
  assert.ok(isRecord(responses), `${label} declares response schemas`);
  const statuses = Object.keys(responses);
  assert.ok(
    statuses.some((status) => /^2\d\d$/.test(status)),
    `${label} declares a successful response schema`,
  );
  assert.ok(statuses.includes('401'), `${label} declares the 401 response schema`);
  assert.ok(statuses.includes('default'), `${label} declares the default error response schema`);
  assert.ok(statuses.includes('400'), `${label} declares the 400 response schema`);
  for (const [status, responseSchema] of Object.entries(responses)) {
    assert.ok(isRecord(responseSchema), `${label} ${status} has a schema object`);
  }
}

test('every protected /api operation on the assembled app is contracted or temporarily exempt', async (t) => {
  const routes: RouteOptions[] = [];
  const app = buildHttpApp({
    pipeline: missingPages,
    admin: stubAdminSurface({ adminRoot: ADMIN_ROOT }),
    onRoute(route) {
      routes.push(route);
    },
  });
  t.after(() => app.close());
  await app.ready();

  const protectedApi = collectRoutes(routes);
  const operations = new Set(protectedApi.map((route) => `${route.method} ${route.path}`));

  // The enumeration sees every registered protected API operation, while the
  // HTML shells, OAuth result callback and client modules stay outside it.
  assert.equal(operations.size, protectedApi.length, 'every API route operation is enumerated once');
  assert.equal(operations.size, 29, 'all current protected /api operations are enumerated');
  assert.ok(routes.some((route) => route.url === `${ADMIN_ROOT}/tasks`), 'HTML shells are registered');
  assert.ok(
    routes.some((route) => route.url === `${ADMIN_ROOT}/oauth/callback`),
    'the public OAuth callback is registered',
  );
  assert.ok(
    routes.some((route) => route.url === `${ADMIN_ROOT}/client/*`),
    'the admin client modules are registered',
  );
  for (const operation of operations) {
    assert.ok(
      operation.includes(' /api/'),
      `${operation} is under the admin root's /api/ prefix`,
    );
  }

  for (const contracted of CONTRACTED_OPERATIONS) {
    assert.ok(operations.has(contracted), `${contracted} is a registered protected operation`);
    assert.equal(
      UNCONTRACTED_OPERATIONS.has(contracted),
      false,
      `${contracted} is exempt while it has a contract`,
    );
  }

  for (const operation of operations) {
    if (UNCONTRACTED_OPERATIONS.has(operation)) continue;
    assert.ok(
      (CONTRACTED_OPERATIONS as readonly string[]).includes(operation),
      `${operation} has a declared contract or a temporary exemption`,
    );
  }
  for (const exempt of UNCONTRACTED_OPERATIONS) {
    assert.ok(
      operations.has(exempt),
      `the temporary exemption ${exempt} names a registered operation`,
    );
  }

  for (const route of protectedApi) {
    const operation = `${route.method} ${route.path}`;
    if (UNCONTRACTED_OPERATIONS.has(operation)) continue;
    assertContracted(route);
  }
});
