import assert from 'node:assert/strict';

import type { FastifySchema, RouteOptions } from 'fastify';

/**
 * Route-contract coverage for every protected Admin JSON API operation
 * (ADR-0041). The assertions are pure so the live assembled-app test and
 * synthetic negative tests use the same strict checks.
 */

export const ADMIN_ROOT = '/admin';
export const ADMIN_API_PREFIX = '/api/';

export interface AdminContractRoute {
  readonly method: string;
  readonly path: string;
  readonly schema: Record<string, unknown> | undefined;
  readonly config: unknown;
}

export interface RawRequestMediaTypeContract {
  readonly mediaType: string;
  readonly swaggerTransform: (input: {
    readonly schema: FastifySchema;
    readonly url: string;
  }) => { readonly schema: FastifySchema };
}

export interface AdminRouteContractOptions {
  readonly adminRoot?: string;
  /** The permanent raw-body request contracts, keyed by `METHOD /api/...`. */
  readonly rawRequestMediaTypeContracts?: ReadonlyMap<
    string,
    RawRequestMediaTypeContract
  >;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeAdminRoot(adminRoot: string): string {
  if (adminRoot === '' || adminRoot === '/') return '';
  return adminRoot.replace(/\/+$/, '');
}

/** Collect every protected `/api/*` operation registered on the assembled app. */
export function collectProtectedAdminApiRoutes(
  routes: readonly RouteOptions[],
  adminRoot: string = ADMIN_ROOT,
): AdminContractRoute[] {
  const prefix = `${normalizeAdminRoot(adminRoot)}${ADMIN_API_PREFIX}`;
  const root = normalizeAdminRoot(adminRoot);
  const collected: AdminContractRoute[] = [];
  for (const route of routes) {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const rawMethod of methods) {
      const method = String(rawMethod).toUpperCase();
      if (method === 'HEAD') continue;
      if (!route.url.startsWith(prefix)) continue;
      collected.push({
        method,
        path: route.url.slice(root.length),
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

function pathParameterNames(path: string): string[] {
  return [...path.matchAll(/:([A-Za-z0-9_]+)/g)].map((match) => match[1] ?? '');
}

function isClosedObjectSchema(schema: unknown): boolean {
  return (
    isRecord(schema) &&
    schema['type'] === 'object' &&
    schema['additionalProperties'] === false
  );
}

function isClosedBodySchema(schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  if (schema['type'] === 'object') return isClosedObjectSchema(schema);
  if (schema['type'] === 'array') return isClosedBodySchema(schema['items']);
  const variants = schema['anyOf'] ?? schema['oneOf'];
  return (
    Array.isArray(variants) &&
    variants.length > 0 &&
    variants.every((variant) => isClosedBodySchema(variant))
  );
}

const JSON_SCHEMA_TYPES = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
]);
const RESPONSE_STATUS_PATTERN = /^(?:default|[1-5](?:\d\d|xx))$/;
const SUCCESS_STATUS_PATTERN = /^2(?:\d\d|xx)$/;

/**
 * A response schema must describe a real value. Annotation-only objects,
 * empty unions, empty references and missing schemas do not count.
 */
export function isMeaningfulSchema(schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  if (Object.hasOwn(schema, '$ref')) {
    return typeof schema['$ref'] === 'string' && schema['$ref'].trim().length > 0;
  }
  if (Object.hasOwn(schema, 'type')) {
    const type = schema['type'];
    if (typeof type === 'string') return JSON_SCHEMA_TYPES.has(type);
    if (Array.isArray(type)) {
      return (
        type.length > 0 &&
        type.every((entry) => typeof entry === 'string' && JSON_SCHEMA_TYPES.has(entry))
      );
    }
    return false;
  }
  if (Object.hasOwn(schema, 'const')) {
    return schema['const'] !== undefined;
  }
  if (Object.hasOwn(schema, 'enum')) {
    const values = schema['enum'];
    return Array.isArray(values) && values.length > 0;
  }
  for (const keyword of ['anyOf', 'oneOf', 'allOf']) {
    if (!Object.hasOwn(schema, keyword)) continue;
    const variants = schema[keyword];
    return (
      Array.isArray(variants) &&
      variants.length > 0 &&
      variants.every((variant) => isMeaningfulSchema(variant))
    );
  }
  const properties = schema['properties'];
  if (isRecord(properties) && Object.keys(properties).length > 0) return true;
  if (Object.hasOwn(schema, 'items')) return isMeaningfulSchema(schema['items']);
  return false;
}

function isNullOnlySchema(schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  const type = schema['type'];
  if (type === 'null') return true;
  if (Array.isArray(type) && type.length === 1 && type[0] === 'null') return true;
  if (Object.hasOwn(schema, 'const') && schema['const'] === null) return true;
  if (Array.isArray(schema['enum']) && schema['enum'].length > 0) {
    return schema['enum'].every((value) => value === null);
  }
  for (const keyword of ['anyOf', 'oneOf', 'allOf']) {
    const variants = schema[keyword];
    if (
      Array.isArray(variants) &&
      variants.length > 0 &&
      variants.every((variant) => isNullOnlySchema(variant))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Check the schema for one contractual response status. `204` carries no body,
 * so only its null schema is acceptable; every other status must describe a
 * value rather than only null or an empty placeholder object.
 */
export function isMeaningfulResponseSchema(status: string, schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  if (status === '204') return isNullOnlySchema(schema);
  return isMeaningfulSchema(schema) && !isNullOnlySchema(schema);
}

/**
 * Assert the full Admin JSON API contract of one protected `/api/*` operation:
 * closed query and path schemas, an applicable closed body or the declared raw
 * request media type, and a meaningful response schema for every contractual
 * status.
 */
export function assertAdminRouteContract(
  route: AdminContractRoute,
  options: AdminRouteContractOptions = {},
): void {
  const adminRoot = normalizeAdminRoot(options.adminRoot ?? ADMIN_ROOT);
  const rawRequestMediaTypeContracts = options.rawRequestMediaTypeContracts ?? new Map();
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
    assert.equal(paramsSchema['type'], 'object', `${label} params are an object schema`);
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
    const rawRequestContract = rawRequestMediaTypeContracts.get(label);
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
        url: `${adminRoot}${route.path}`,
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
    statuses.some((status) => SUCCESS_STATUS_PATTERN.test(status)),
    `${label} declares a successful response schema`,
  );
  assert.ok(statuses.includes('401'), `${label} declares the 401 response schema`);
  assert.ok(statuses.includes('default'), `${label} declares the default error response schema`);
  assert.ok(statuses.includes('400'), `${label} declares the 400 response schema`);
  if (['POST', 'PUT', 'PATCH'].includes(route.method)) {
    assert.ok(
      statuses.includes('413'),
      `${label} declares the 413 response schema for an oversized request body`,
    );
    assert.ok(
      statuses.includes('415'),
      `${label} declares the 415 response schema for an unsupported request media type`,
    );
  }
  for (const [status, responseSchema] of Object.entries(responses)) {
    assert.match(
      status,
      RESPONSE_STATUS_PATTERN,
      `${label} declares a valid response status, found ${status}`,
    );
    assert.ok(
      isMeaningfulResponseSchema(status, responseSchema),
      `${label} ${status} has a meaningful response schema`,
    );
  }
}
