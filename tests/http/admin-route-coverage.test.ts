import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { FastifySchema, RouteOptions } from 'fastify';

import { HISTORY_IMPORT_COLLECTION } from '../../src/extensions/telegram/admin/names.ts';
import {
  ADMIN_ROOT,
  assertAdminRouteContract,
  collectProtectedAdminApiRoutes,
  isMeaningfulResponseSchema,
  type AdminContractRoute,
} from '../support/assertions/admin-contract-coverage.ts';
import { buildHttpApp } from '../../src/http/app.ts';
import type { SourcePageRenderer } from '../../src/http/app.ts';
import { documentationAdminSurface } from '../../src/http/admin/documentation-surface.ts';
import {
  HISTORY_IMPORT_UPLOAD_MEDIA_TYPE,
  historyImportUploadSwaggerTransform,
} from '../../src/extensions/telegram/admin/schemas.ts';

/**
 * Admin JSON API route coverage: every protected `/api/*` operation on the
 * assembled application declares its applicable request schemas and a
 * meaningful response schema for every contractual status.
 */

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

const HISTORY_IMPORT_PATH = `/api/${HISTORY_IMPORT_COLLECTION}`;

const CONTRACTED_OPERATIONS = [
  'GET /api/health',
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
 * The permanent raw-body request contract for the history-import upload: it keeps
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

test('every protected /api operation on the assembled app is contracted', async (t) => {
  const routes: RouteOptions[] = [];
  const app = buildHttpApp({
    pipeline: missingPages,
    admin: documentationAdminSurface(ADMIN_ROOT),
    onRoute(route) {
      routes.push(route);
    },
  });
  t.after(() => app.close());
  await app.ready();

  const protectedApi = collectProtectedAdminApiRoutes(routes, ADMIN_ROOT);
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
  }

  for (const operation of operations) {
    assert.ok(
      (CONTRACTED_OPERATIONS as readonly string[]).includes(operation),
      `${operation} has a declared contract`,
    );
  }
  assert.deepEqual(
    [...operations].sort(),
    [...CONTRACTED_OPERATIONS].sort(),
    'the assembled app registers exactly the enumerated protected operations',
  );

  for (const route of protectedApi) {
    assertAdminRouteContract(route, {
      rawRequestMediaTypeContracts: RAW_REQUEST_MEDIA_TYPE_CONTRACTS,
    });
  }
});

const ERROR_ENVELOPE_REF = { $ref: '#/components/schemas/ErrorEnvelope' };
const OK_RESPONSE_SCHEMA = {
  type: 'object',
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
  additionalProperties: false,
};

function validRouteSchema(): Record<string, unknown> {
  return {
    querystring: { type: 'object', properties: {}, additionalProperties: false },
    response: {
      200: OK_RESPONSE_SCHEMA,
      400: ERROR_ENVELOPE_REF,
      401: ERROR_ENVELOPE_REF,
      default: ERROR_ENVELOPE_REF,
    },
  };
}

function validJsonBodySchema(): Record<string, unknown> {
  const schema = validRouteSchema();
  schema['body'] = { type: 'object', properties: {}, additionalProperties: false };
  const responses = responsesOf(schema);
  responses[413] = ERROR_ENVELOPE_REF;
  responses[415] = ERROR_ENVELOPE_REF;
  return schema;
}

function routeWith(
  schema: Record<string, unknown> | undefined,
  overrides: Partial<AdminContractRoute> = {},
): AdminContractRoute {
  return {
    method: 'GET',
    path: '/api/example',
    schema,
    config: undefined,
    ...overrides,
  };
}

function responsesOf(schema: Record<string, unknown>): Record<string, unknown> {
  return schema['response'] as Record<string, unknown>;
}

test('the coverage helper rejects a missing route schema, response map or contractual status schema', () => {
  assert.doesNotThrow(() => assertAdminRouteContract(routeWith(validRouteSchema())));

  assert.throws(() => assertAdminRouteContract(routeWith(undefined)), /declares a route schema/);

  const withoutResponses = validRouteSchema();
  delete withoutResponses['response'];
  assert.throws(
    () => assertAdminRouteContract(routeWith(withoutResponses)),
    /declares response schemas/,
  );

  for (const status of ['200', '400', '401', 'default']) {
    const schema = validRouteSchema();
    delete responsesOf(schema)[status];
    assert.throws(
      () => assertAdminRouteContract(routeWith(schema)),
      /response schema/,
      `removing the ${status} response map entry fails coverage`,
    );
  }
});

test('the coverage helper requires 413 and 415 on every JSON-body POST, PUT and PATCH operation', () => {
  for (const method of ['POST', 'PUT', 'PATCH']) {
    assert.doesNotThrow(() =>
      assertAdminRouteContract(routeWith(validJsonBodySchema(), { method })),
    );
    for (const status of ['413', '415']) {
      const schema = validJsonBodySchema();
      delete responsesOf(schema)[status];
      assert.throws(
        () => assertAdminRouteContract(routeWith(schema, { method })),
        new RegExp(`${status} response schema`),
        `${method} without ${status} fails coverage`,
      );
    }
  }
  // A GET has no request body parser outcomes to declare.
  assert.doesNotThrow(() => assertAdminRouteContract(routeWith(validRouteSchema())));
});

test('the coverage helper rejects an empty, null or missing schema for every contractual status', () => {
  const statuses = ['200', '201', '204', '400', '401', '404', '409', '413', '415', 'default'];
  for (const status of statuses) {
    const badSchemas: unknown[] = [{}, null, undefined, { title: 'Empty' }, { enum: [] }, { anyOf: [] }];
    if (status !== '204') badSchemas.push({ type: 'null' });
    for (const bad of badSchemas) {
      const schema = validRouteSchema();
      const responses = responsesOf(schema);
      if (status === '200') {
        responses[201] = OK_RESPONSE_SCHEMA;
      }
      responses[status] = bad;
      assert.throws(
        () => assertAdminRouteContract(routeWith(schema)),
        /response schema/,
        `status ${status} with ${String(bad)} fails coverage`,
      );
    }
  }

  const withNoContent = validRouteSchema();
  responsesOf(withNoContent)[204] = { type: 'null' };
  assert.doesNotThrow(() => assertAdminRouteContract(routeWith(withNoContent)));
});

test('a meaningful response schema is a real definition and 204 only accepts the null schema', () => {
  for (const bad of [
    {},
    { title: 'Empty' },
    { description: 'Annotations only' },
    { anyOf: [] },
    { oneOf: [{}] },
    { allOf: [{ type: 'string' }, {}] },
    { $ref: '' },
    { type: '' },
    { type: [] },
    { enum: [] },
    null,
    undefined,
    'object',
  ]) {
    assert.equal(
      isMeaningfulResponseSchema('200', bad),
      false,
      `${String(bad)} is not a meaningful response schema`,
    );
  }

  for (const good of [
    { $ref: '#/components/schemas/Example' },
    { type: 'object' },
    { type: 'array', items: { type: 'string' } },
    { type: 'string' },
    { enum: ['ok'] },
    { const: 'ok' },
    { anyOf: [{ type: 'string' }, { type: 'null' }] },
    { oneOf: [{ type: 'object', properties: { ok: { type: 'boolean' } } }] },
    { properties: { ok: { type: 'boolean' } } },
  ]) {
    assert.equal(
      isMeaningfulResponseSchema('200', good),
      true,
      `${String(good)} is a meaningful response schema`,
    );
  }

  assert.equal(isMeaningfulResponseSchema('204', { type: 'null' }), true);
  assert.equal(isMeaningfulResponseSchema('204', { type: ['null'] }), true);
  assert.equal(isMeaningfulResponseSchema('204', { anyOf: [{ type: 'null' }] }), true);
  assert.equal(isMeaningfulResponseSchema('204', {}), false);
  assert.equal(isMeaningfulResponseSchema('204', undefined), false);
  assert.equal(isMeaningfulResponseSchema('204', { type: 'object' }), false);
  assert.equal(isMeaningfulResponseSchema('200', { type: 'null' }), false);
  assert.equal(isMeaningfulResponseSchema('200', { const: null }), false);
  assert.equal(isMeaningfulResponseSchema('200', { enum: [null] }), false);
  assert.equal(isMeaningfulResponseSchema('204', { const: null }), true);
});

test('the coverage helper rejects missing or open querystring, params and body schemas', () => {
  {
    const schema = validRouteSchema();
    delete schema['querystring'];
    assert.throws(
      () => assertAdminRouteContract(routeWith(schema)),
      /closed querystring schema/,
    );
  }
  for (const bad of [
    undefined,
    {},
    { type: 'object' },
    { type: 'object', additionalProperties: true },
  ]) {
    const schema = validRouteSchema();
    schema['querystring'] = bad;
    assert.throws(
      () => assertAdminRouteContract(routeWith(schema)),
      /closed querystring schema/,
    );
  }

  const withParams = (params: unknown): AdminContractRoute => {
    const schema = validRouteSchema();
    schema['params'] = params;
    return routeWith(schema, { path: '/api/examples/:exampleId' });
  };
  assert.doesNotThrow(() =>
    assertAdminRouteContract(
      withParams({
        type: 'object',
        additionalProperties: false,
        properties: { exampleId: { type: 'string', pattern: '\\S' } },
      }),
    ),
  );
  assert.throws(() => assertAdminRouteContract(withParams(undefined)), /declares a params schema/);
  assert.throws(
    () =>
      assertAdminRouteContract(
        withParams({ type: 'object', additionalProperties: false, properties: {} }),
      ),
    /declares path parameter exampleId/,
  );
  assert.throws(
    () =>
      assertAdminRouteContract(
        withParams({
          type: 'object',
          additionalProperties: true,
          properties: { exampleId: { type: 'string', pattern: '\\S' } },
        }),
      ),
    /params are closed/,
  );
  assert.throws(
    () =>
      assertAdminRouteContract(
        withParams({
          type: 'object',
          additionalProperties: false,
          properties: { exampleId: { type: 'string' } },
        }),
      ),
    /non-blank/,
  );

  const postWithBody = (body: unknown): AdminContractRoute => {
    const schema = validJsonBodySchema();
    schema['body'] = body;
    return routeWith(schema, { method: 'POST' });
  };
  assert.doesNotThrow(() =>
    assertAdminRouteContract(
      postWithBody({ type: 'object', properties: {}, additionalProperties: false }),
    ),
  );
  assert.doesNotThrow(() =>
    assertAdminRouteContract(
      postWithBody({ type: 'array', items: { type: 'object', additionalProperties: false } }),
    ),
  );
  assert.doesNotThrow(() =>
    assertAdminRouteContract(
      postWithBody({
        anyOf: [
          { type: 'object', additionalProperties: false },
          { type: 'array', items: { type: 'object', additionalProperties: false } },
        ],
      }),
    ),
  );
  for (const bad of [
    undefined,
    {},
    { type: 'object' },
    { type: 'array', items: { type: 'object' } },
  ]) {
    assert.throws(() => assertAdminRouteContract(postWithBody(bad)), /body/);
  }
});

test('the coverage helper accepts the history-import upload only through its raw media-type contract', () => {
  const schema = validRouteSchema();
  schema['response'] = {
    201: { $ref: '#/components/schemas/HistoryImportPreview' },
    400: ERROR_ENVELOPE_REF,
    401: ERROR_ENVELOPE_REF,
    413: ERROR_ENVELOPE_REF,
    415: ERROR_ENVELOPE_REF,
    default: ERROR_ENVELOPE_REF,
  };
  const route = routeWith(schema, {
    method: 'POST',
    path: `/api/${HISTORY_IMPORT_COLLECTION}`,
  });
  const rawContract = RAW_REQUEST_MEDIA_TYPE_CONTRACTS.get(`POST ${route.path}`);
  assert.ok(rawContract !== undefined, 'the upload has its raw media-type contract');
  const uploadRoute = routeWith(schema, {
    method: 'POST',
    path: `/api/${HISTORY_IMPORT_COLLECTION}`,
    config: { swaggerTransform: rawContract.swaggerTransform },
  });
  assert.throws(() => assertAdminRouteContract(route), /declares a body schema/);
  assert.doesNotThrow(() =>
    assertAdminRouteContract(uploadRoute, {
      rawRequestMediaTypeContracts: RAW_REQUEST_MEDIA_TYPE_CONTRACTS,
    }),
  );

  const withJsonBody: Record<string, unknown> = {
    ...schema,
    body: { type: 'object', properties: {}, additionalProperties: false },
  };
  assert.throws(
    () =>
      assertAdminRouteContract(routeWith(withJsonBody, { method: 'POST', path: route.path }), {
        rawRequestMediaTypeContracts: RAW_REQUEST_MEDIA_TYPE_CONTRACTS,
      }),
    /keeps its raw request bytes/,
  );

  const wrongTransform = new Map(
    [...RAW_REQUEST_MEDIA_TYPE_CONTRACTS].map(([label, contract]) =>
      [
        label,
        {
          mediaType: contract.mediaType,
          swaggerTransform: (input: { readonly schema: FastifySchema; readonly url: string }) => ({
            schema: input.schema,
            url: input.url,
          }),
        },
      ] as const,
    ),
  );
  assert.throws(
    () =>
      assertAdminRouteContract(uploadRoute, {
        rawRequestMediaTypeContracts: wrongTransform,
      }),
    /Swagger route transform/,
  );

  for (const status of ['413', '415']) {
    const missing: Record<string, unknown> = {
      ...schema,
      response: { ...(schema['response'] as Record<string, unknown>) },
    };
    delete responsesOf(missing)[status];
    assert.throws(
      () =>
        assertAdminRouteContract(routeWith(missing, {
          method: 'POST',
          path: `/api/${HISTORY_IMPORT_COLLECTION}`,
          config: { swaggerTransform: rawContract.swaggerTransform },
        }), {
          rawRequestMediaTypeContracts: RAW_REQUEST_MEDIA_TYPE_CONTRACTS,
        }),
      new RegExp(`${status} response schema`),
      `the raw upload still declares its ${status} parser outcome`,
    );
  }
});
