import type { FastifySchema } from 'fastify';
import type { TSchema } from '@sinclair/typebox';

import type {
  ExtensionAdminRawBody,
  ExtensionAdminRoute,
  ExtensionAdminRouteHost,
  ExtensionAdminRouteMethod,
  ExtensionAdminSwaggerTransform,
} from '../../extension/admin.ts';
import type { ExtensionRegistry } from '../../extension/registry.ts';
import type { Pipeline } from '../../core/pipeline.ts';
import type { Repository } from '../../repository/interface.ts';

/**
 * Extension-owned admin JSON routes (ADR-0042).
 *
 * Core builds these definitions once while constructing the admin surface. The
 * host injects `/api/<extensionId>` around every route path, so an extension
 * can only claim routes under its own id; the core keeps the top-level `/api`
 * namespace. Duplicate routes inside one extension fail startup. The extension
 * owns the TypeBox request/response schemas and the handler; core owns
 * authentication, registration, validation, serialization and OpenAPI.
 */

const ROUTE_METHODS: readonly ExtensionAdminRouteMethod[] = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
];

/** One bound extension admin route, ready for the protected Fastify plugin. */
export interface ExtensionAdminBoundRoute {
  readonly extensionId: string;
  readonly method: ExtensionAdminRouteMethod;
  /** The full path relative to the configured admin root, `/api/<extensionId>/...`. */
  readonly path: string;
  readonly schema: FastifySchema;
  readonly bodyLimit?: number;
  readonly rawBody?: ExtensionAdminRawBody;
  readonly swaggerTransform?: ExtensionAdminSwaggerTransform;
  readonly prepare?: ExtensionAdminRoute['prepare'];
  readonly handler: ExtensionAdminRoute['handler'];
}

/** The component schemas and routes every enabled extension contributes. */
export interface ExtensionAdminBoundRoutes {
  readonly schemas: readonly TSchema[];
  readonly routes: readonly ExtensionAdminBoundRoute[];
}

/** The runtime services and admin root the route host exposes to extensions. */
export interface ExtensionAdminRouteDependencies {
  readonly adminRoot: string;
  readonly pipeline: Pipeline;
  readonly repository: Repository;
  readonly registry: ExtensionRegistry;
  readonly ownSites: readonly string[];
  readonly now: () => Date;
}

/** The ownership and availability sentence core appends to every extension route. */
export function extensionAdminAvailabilityDescription(extensionId: string): string {
  return `Owned by the \`${extensionId}\` extension; available while the \`${extensionId}\` extension is enabled.`;
}

/** The authoritative ownership tag core adds to every route of one extension. */
export function extensionAdminOwnershipTag(extensionId: string): string {
  return `extension:${extensionId}`;
}

/**
 * Build and validate every registered extension's admin routes. An extension's
 * `routes(host)` contribution runs once here, for every extension in the given
 * registry (the runtime registry contains enabled extensions only; OpenAPI
 * generation passes every built-in extension).
 */
export function buildExtensionAdminRoutes(
  registry: ExtensionRegistry,
  dependencies: ExtensionAdminRouteDependencies,
): ExtensionAdminBoundRoutes {
  const schemas: TSchema[] = [];
  const routes: ExtensionAdminBoundRoute[] = [];
  for (const extensionId of registry.ids()) {
    const extension = registry.get(extensionId);
    if (extension === undefined) continue;
    const admin = extension.admin;
    if (admin === undefined || admin.routes === undefined) continue;
    assertNamespaceSegment(extensionId);
    const seenRoutes = new Set<string>();
    const seenSchemas = new Set<string>();
    const host: ExtensionAdminRouteHost = {
      extensionId,
      adminRoot: dependencies.adminRoot,
      pipeline: dependencies.pipeline,
      repository: dependencies.repository,
      registry: dependencies.registry,
      ownSites: dependencies.ownSites,
      now: dependencies.now,
      registerRoute(route) {
        const bound = bindRoute(extensionId, route, seenRoutes);
        routes.push(bound);
      },
      addSchema(schema) {
        const id = typeof schema === 'object' && schema !== null ? schema.$id : undefined;
        if (typeof id === 'string') {
          if (seenSchemas.has(id)) {
            throw new Error(`duplicate extension admin schema: ${extensionId}/${id}`);
          }
          seenSchemas.add(id);
        }
        schemas.push(schema);
      },
    };
    admin.routes(host);
  }
  return { schemas, routes };
}

function assertNamespaceSegment(extensionId: string): void {
  if (extensionId === '' || extensionId === '.' || extensionId === '..' || /[\\/?#%\s]/.test(extensionId)) {
    throw new Error(`invalid extension admin route namespace: ${JSON.stringify(extensionId)}`);
  }
}

function bindRoute(
  extensionId: string,
  route: ExtensionAdminRoute,
  seenRoutes: Set<string>,
): ExtensionAdminBoundRoute {
  const label = `extension admin route ${extensionId}`;
  if (typeof route !== 'object' || route === null) {
    throw new Error(`${label}: route must be an object`);
  }
  if (!ROUTE_METHODS.includes(route.method)) {
    throw new Error(`${label}: unsupported method ${JSON.stringify(route.method)}`);
  }
  if (typeof route.path !== 'string') {
    throw new Error(`${label}: path must be a string`);
  }
  assertRoutePath(extensionId, route.path);
  const fullPath = `/api/${extensionId}${route.path}`;
  const key = `${route.method} ${route.path}`;
  if (seenRoutes.has(key)) {
    throw new Error(`duplicate extension admin route: ${route.method} ${fullPath}`);
  }
  seenRoutes.add(key);
  if (typeof route.handler !== 'function') {
    throw new Error(`${label} ${route.method} ${fullPath}: handler must be a function`);
  }
  const declared = route.schema;
  if (typeof declared !== 'object' || declared === null) {
    throw new Error(`${label} ${route.method} ${fullPath}: declares a route schema`);
  }
  const response = declared.response;
  if (
    typeof response !== 'object' ||
    response === null ||
    Array.isArray(response) ||
    Object.keys(response).length === 0
  ) {
    throw new Error(`${label} ${route.method} ${fullPath}: declares response schemas`);
  }
  if (route.rawBody !== undefined) {
    if (
      typeof route.rawBody.mediaType !== 'string' ||
      route.rawBody.mediaType.trim() === '' ||
      !Number.isSafeInteger(route.rawBody.bodyLimit) ||
      route.rawBody.bodyLimit <= 0
    ) {
      throw new Error(`${label} ${route.method} ${fullPath}: declares an invalid raw body`);
    }
  }
  const ownershipTag = extensionAdminOwnershipTag(extensionId);
  // Extension ownership is structural: a declared `extension:*` tag never gets
  // to name another extension and misattribute the operation in OpenAPI.
  const tags = [
    ...(declared.tags ?? []).filter((tag) => !tag.startsWith('extension:')),
    ownershipTag,
  ];
  const availability = extensionAdminAvailabilityDescription(extensionId);
  const description =
    declared.description === undefined || declared.description === ''
      ? availability
      : `${declared.description}\n\n${availability}`;
  const schema: FastifySchema = {
    ...(declared.summary === undefined ? {} : { summary: declared.summary }),
    description,
    ...(declared.operationId === undefined ? {} : { operationId: declared.operationId }),
    tags,
    ...(declared.querystring === undefined ? {} : { querystring: declared.querystring }),
    ...(declared.params === undefined ? {} : { params: declared.params }),
    ...(declared.body === undefined ? {} : { body: declared.body }),
    response: response as FastifySchema['response'],
  };
  return {
    extensionId,
    method: route.method,
    path: fullPath,
    schema,
    ...(route.bodyLimit === undefined ? {} : { bodyLimit: route.bodyLimit }),
    ...(route.rawBody === undefined ? {} : { rawBody: route.rawBody }),
    ...(route.swaggerTransform === undefined ? {} : { swaggerTransform: route.swaggerTransform }),
    ...(route.prepare === undefined ? {} : { prepare: route.prepare }),
    handler: route.handler,
  };
}

function assertRoutePath(extensionId: string, path: string): void {
  const label = `extension admin route ${extensionId}`;
  if (!path.startsWith('/')) {
    throw new Error(`${label}: path must start with "/" relative to /api/${extensionId}`);
  }
  if (path === '/api' || path.startsWith('/api/')) {
    throw new Error(
      `${label}: registers outside its /api/${extensionId}/ namespace: ${JSON.stringify(path)}`,
    );
  }
  for (const segment of path.slice(1).split('/')) {
    if (
      segment === '' ||
      segment === '.' ||
      segment === '..' ||
      /[\\?#%\s]/.test(segment)
    ) {
      throw new Error(
        `${label}: registers outside its /api/${extensionId}/ namespace: ${JSON.stringify(path)}`,
      );
    }
  }
}
