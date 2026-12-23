import { resolve } from 'node:path';

import type { FastifySchema } from 'fastify';
import type { TSchema } from '@sinclair/typebox';

import type { Pipeline } from '../../core/pipeline.ts';
import type {
  ExtensionAdmin,
  ExtensionAdminDeclaration,
  ExtensionAdminRawBody,
  ExtensionAdminRouteBehavior,
  ExtensionAdminRouteDeclaration,
  ExtensionAdminRouteMethod,
  ExtensionAdminRuntimeHost,
  ExtensionAdminSwaggerTransform,
} from '../../extension/admin.ts';
import type { ExtensionRegistry } from '../../extension/registry.ts';
import type { Repository } from '../../repository/interface.ts';
import { adminClientModulePath } from './client-modules.ts';
import { isSafeAdminPathSegment } from './path-segments.ts';
import { ADMIN_TABS } from './shell.ts';
import type { AdminTab, AdminTabKey } from './shell.ts';

/**
 * The one composition seam for extension admin contributions.
 *
 * Core walks the declaration list once, validates and normalizes every page,
 * tab, route declaration and schema, and returns a read-only snapshot. Static
 * OpenAPI generation serializes that snapshot directly. A runtime surface then
 * binds each enabled extension's behavior to the same declarations, adding
 * handlers and preparation without changing the normalized route contract.
 */

export interface AdminExtensionPageEntry {
  readonly extensionId: string;
  readonly pageId: string;
  /** The tab key, equal to the page path. */
  readonly key: AdminTabKey;
  /** The page path relative to the configured admin root. */
  readonly path: string;
  readonly label: string;
  readonly title: string;
  /** The extension-supplied body HTML fragment wrapped by the core layout. */
  readonly body: string;
  /** The browser module entry relative to the extension's admin `client/` directory. */
  readonly client: string;
  /** The browser module path relative to the configured admin root. */
  readonly clientPath: string;
  /** The resolved disk file of the declared browser module entry. */
  readonly clientFile: string;
}

/** The tabs and extension admin pages fixed for one admin composition. */
export interface AdminNavigation {
  readonly tabs: readonly AdminTab[];
  readonly pages: readonly AdminExtensionPageEntry[];
}

/** One extension's pure declaration, keyed by its registry id. */
export interface ExtensionAdminDeclarationSource {
  readonly extensionId: string;
  readonly declaration: ExtensionAdminDeclaration;
}

/** One enabled extension's declaration and runtime binding hook. */
export interface ExtensionAdminRuntimeSource {
  readonly extensionId: string;
  readonly admin: ExtensionAdmin;
}

/** The runtime services and context one admin surface binds to its extensions. */
export interface ExtensionAdminBindingDependencies {
  readonly adminRoot: string;
  readonly pipeline: Pipeline;
  readonly repository: Repository;
  readonly registry: ExtensionRegistry;
  readonly ownSites: readonly string[];
  readonly now: () => Date;
}

/** One validated, normalized extension admin route before runtime binding. */
export interface ExtensionAdminRouteDescriptor {
  readonly extensionId: string;
  readonly method: ExtensionAdminRouteMethod;
  /** The full path relative to the configured admin root, `/api/<extensionId>/...`. */
  readonly path: string;
  readonly schema: FastifySchema;
  readonly bodyLimit?: number;
  readonly rawBody?: ExtensionAdminRawBody;
  readonly swaggerTransform?: ExtensionAdminSwaggerTransform;
}

/** One normalized route with its extension-supplied runtime behavior attached. */
export interface ExtensionAdminBoundRoute extends ExtensionAdminRouteDescriptor {
  readonly prepare?: ExtensionAdminRouteBehavior['prepare'];
  readonly handler: ExtensionAdminRouteBehavior['handler'];
}

/** The shared static composition consumed by runtime and documentation. */
export interface ComposedExtensionAdmin {
  readonly navigation: AdminNavigation;
  readonly routes: readonly ExtensionAdminRouteDescriptor[];
  readonly schemas: readonly TSchema[];
}

/** Project the enabled registry's admin-bearing extensions for runtime binding. */
export function extensionAdminRuntimeSources(
  registry: ExtensionRegistry,
): readonly ExtensionAdminRuntimeSource[] {
  return registry.ids().flatMap((extensionId) => {
    const admin = registry.get(extensionId)?.admin;
    return admin === undefined ? [] : [{ extensionId, admin }];
  });
}

/** Project the same enabled extensions as static declarations for composition. */
export function extensionAdminDeclarationSources(
  registry: ExtensionRegistry,
): readonly ExtensionAdminDeclarationSource[] {
  return extensionAdminRuntimeSources(registry).map(({ extensionId, admin }) => ({
    extensionId,
    declaration: admin.declaration,
  }));
}

/** A runtime admin surface's normalized routes with behavior bound. */
export interface BoundExtensionAdmin {
  readonly navigation: AdminNavigation;
  readonly routes: readonly ExtensionAdminBoundRoute[];
  readonly schemas: readonly TSchema[];
}

interface RouteSourcePair {
  readonly descriptor: ExtensionAdminRouteDescriptor;
  readonly declaration: ExtensionAdminRouteDeclaration;
}

interface ComposedInternals {
  readonly snapshot: ComposedExtensionAdmin;
  readonly routePairs: readonly RouteSourcePair[];
}

const ROUTE_METHODS: readonly ExtensionAdminRouteMethod[] = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
];

const CORE_TAB_KEYS = new Set<string>(ADMIN_TABS.map((tab) => tab.key));

/** The ownership and availability sentence core appends to every extension route. */
export function extensionAdminAvailabilityDescription(extensionId: string): string {
  return `Owned by the \`${extensionId}\` extension; available while the \`${extensionId}\` extension is enabled.`;
}

/** The authoritative ownership tag core adds to every route of one extension. */
export function extensionAdminOwnershipTag(extensionId: string): string {
  return `extension:${extensionId}`;
}

/**
 * Validate and normalize every page, tab, route declaration and schema once.
 * This function never sees a runtime host or an extension's `bind` behavior.
 */
export function composeExtensionAdmin(
  sources: readonly ExtensionAdminDeclarationSource[],
): ComposedExtensionAdmin {
  return composeInternals(sources).snapshot;
}

/**
 * Compose the enabled extensions' declarations and bind each extension's
 * runtime behavior once. Core rejects an unbound, duplicate or unknown route
 * binding at startup; static documentation never reaches this function.
 */
export function bindExtensionAdmin(
  runtimeSources: readonly ExtensionAdminRuntimeSource[],
  dependencies: ExtensionAdminBindingDependencies,
): BoundExtensionAdmin {
  const declarationSources = runtimeSources.map(({ extensionId, admin }) => ({
    extensionId,
    declaration: admin.declaration,
  }));
  const { snapshot, routePairs } = composeInternals(declarationSources);

  const pairsByExtension = new Map<string, RouteSourcePair[]>();
  for (const pair of routePairs) {
    const extensionId = pair.descriptor.extensionId;
    const bucket = pairsByExtension.get(extensionId) ?? [];
    bucket.push(pair);
    pairsByExtension.set(extensionId, bucket);
  }

  const boundByDescriptor = new Map<ExtensionAdminRouteDescriptor, ExtensionAdminBoundRoute>();
  for (const { extensionId, admin } of runtimeSources) {
    const pairs = pairsByExtension.get(extensionId) ?? [];
    if (pairs.length === 0) continue;
    if (admin.bind === undefined) {
      throw new Error(`extension admin ${extensionId}: declares routes without a bind contribution`);
    }
    const host: ExtensionAdminRuntimeHost = { ...dependencies, extensionId };
    const behaviors = admin.bind(host);
    if (!Array.isArray(behaviors)) {
      throw new Error(`extension admin ${extensionId}: bind must return an array of route behaviors`);
    }

    const pending = new Map<ExtensionAdminRouteDeclaration, RouteSourcePair>(
      pairs.map((pair) => [pair.declaration, pair]),
    );
    const seenDeclarations = new Set<ExtensionAdminRouteDeclaration>();
    for (const behavior of behaviors) {
      if (typeof behavior !== 'object' || behavior === null) {
        throw new Error(`extension admin ${extensionId}: bind returned an invalid route behavior`);
      }
      const declaration = behavior.route;
      if (!pending.has(declaration)) {
        if (seenDeclarations.has(declaration)) {
          throw new Error(
            `extension admin ${extensionId}: duplicate bound route ${routeLabel(declaration)}`,
          );
        }
        throw new Error(
          `extension admin ${extensionId}: bind returned an unknown route ${routeLabel(declaration)}`,
        );
      }
      if (typeof behavior.handler !== 'function') {
        throw new Error(
          `extension admin ${extensionId}: bound route ${routeLabel(declaration)} must have a handler`,
        );
      }
      if (behavior.prepare !== undefined && typeof behavior.prepare !== 'function') {
        throw new Error(
          `extension admin ${extensionId}: bound route ${routeLabel(declaration)} has an invalid prepare`,
        );
      }
      const pair = pending.get(declaration) as RouteSourcePair;
      pending.delete(declaration);
      seenDeclarations.add(declaration);
      boundByDescriptor.set(pair.descriptor, {
        ...pair.descriptor,
        ...(behavior.prepare === undefined ? {} : { prepare: behavior.prepare }),
        handler: behavior.handler,
      });
    }
    if (pending.size > 0) {
      const missing = [...pending.values()].map((pair) => routeLabel(pair.declaration)).join(', ');
      throw new Error(`extension admin ${extensionId}: missing bound route behavior for ${missing}`);
    }
  }

  const routes = routePairs.map((pair) => {
    const bound = boundByDescriptor.get(pair.descriptor);
    if (bound === undefined) {
      throw new Error(
        `extension admin ${pair.descriptor.extensionId}: missing bound route behavior for ${routeLabel(pair.declaration)}`,
      );
    }
    return bound;
  });
  return { navigation: snapshot.navigation, routes, schemas: snapshot.schemas };
}

function composeInternals(
  sources: readonly ExtensionAdminDeclarationSource[],
): ComposedInternals {
  const tabsByAnchor = new Map<string, AdminTab[]>();
  const endTabs: AdminTab[] = [];
  const pages: AdminExtensionPageEntry[] = [];
  const seenPaths = new Set<string>();
  const routes: ExtensionAdminRouteDescriptor[] = [];
  const routePairs: RouteSourcePair[] = [];
  const schemas: TSchema[] = [];
  const seenExtensionIds = new Set<string>();

  for (const { extensionId, declaration } of sources) {
    if (seenExtensionIds.has(extensionId)) {
      throw new Error(`duplicate extension admin contribution: ${extensionId}`);
    }
    seenExtensionIds.add(extensionId);
    assertPageSegment(extensionId, 'extension id');
    const seenPageIds = new Set<string>();
    for (const page of declaration.pages) {
      if (seenPageIds.has(page.id)) {
        throw new Error(`duplicate extension admin page id: ${extensionId}/${page.id}`);
      }
      seenPageIds.add(page.id);
      assertPageSegment(page.id, 'page id');
      const path = `${extensionId}/${page.id}`;
      if (seenPaths.has(path)) {
        throw new Error(`duplicate extension admin page path: ${path}`);
      }
      seenPaths.add(path);
      if (page.after !== undefined && !CORE_TAB_KEYS.has(page.after)) {
        throw new Error(
          `extension admin page ${path} follows an unknown core tab: ${String(page.after)}`,
        );
      }
      const document = page.render();
      if (
        typeof document.title !== 'string' ||
        typeof document.body !== 'string' ||
        typeof document.client !== 'string'
      ) {
        throw new Error(`extension admin page ${path} rendered an invalid page document`);
      }
      const clientRoot = resolve(declaration.directory, 'client');
      const clientFile = adminClientModulePath(document.client, clientRoot);
      if (clientFile === undefined) {
        throw new Error(
          `extension admin page ${path} declares an invalid client entry: ${document.client}`,
        );
      }
      const entry: AdminExtensionPageEntry = {
        extensionId,
        pageId: page.id,
        key: path,
        path,
        label: page.label,
        title: document.title,
        body: document.body,
        client: document.client,
        clientPath: `${extensionId}/client/${document.client}`,
        clientFile,
      };
      pages.push(entry);
      const tab: AdminTab = { key: path, label: page.label, path };
      if (page.after === undefined) {
        endTabs.push(tab);
      } else {
        const bucket = tabsByAnchor.get(page.after) ?? [];
        bucket.push(tab);
        tabsByAnchor.set(page.after, bucket);
      }
    }

    const seenRoutes = new Set<string>();
    for (const declared of declaration.routes) {
      const descriptor = normalizeRouteDeclaration(extensionId, declared, seenRoutes);
      routes.push(descriptor);
      routePairs.push({ descriptor, declaration: declared });
    }

    const seenSchemas = new Set<string>();
    for (const schema of declaration.schemas) {
      const id = typeof schema === 'object' && schema !== null ? schema.$id : undefined;
      if (typeof id === 'string') {
        if (seenSchemas.has(id)) {
          throw new Error(`duplicate extension admin schema: ${extensionId}/${id}`);
        }
        seenSchemas.add(id);
      }
      schemas.push(schema);
    }
  }

  const tabs: AdminTab[] = [];
  for (const core of ADMIN_TABS) {
    tabs.push(core);
    tabs.push(...(tabsByAnchor.get(core.key) ?? []));
  }
  tabs.push(...endTabs);
  return {
    snapshot: { navigation: { tabs, pages }, routes, schemas },
    routePairs,
  };
}

function normalizeRouteDeclaration(
  extensionId: string,
  declared: ExtensionAdminRouteDeclaration,
  seenRoutes: Set<string>,
): ExtensionAdminRouteDescriptor {
  const label = `extension admin route ${extensionId}`;
  if (typeof declared !== 'object' || declared === null) {
    throw new Error(`${label}: route must be an object`);
  }
  if (!ROUTE_METHODS.includes(declared.method)) {
    throw new Error(`${label}: unsupported method ${JSON.stringify(declared.method)}`);
  }
  if (typeof declared.path !== 'string') {
    throw new Error(`${label}: path must be a string`);
  }
  assertRoutePath(extensionId, declared.path);
  const fullPath = `/api/${extensionId}${declared.path}`;
  const key = `${declared.method} ${declared.path}`;
  if (seenRoutes.has(key)) {
    throw new Error(`duplicate extension admin route: ${declared.method} ${fullPath}`);
  }
  seenRoutes.add(key);
  const schemaDeclaration = declared.schema;
  if (typeof schemaDeclaration !== 'object' || schemaDeclaration === null) {
    throw new Error(`${label} ${declared.method} ${fullPath}: declares a route schema`);
  }
  const response = schemaDeclaration.response;
  if (
    typeof response !== 'object' ||
    response === null ||
    Array.isArray(response) ||
    Object.keys(response).length === 0
  ) {
    throw new Error(`${label} ${declared.method} ${fullPath}: declares response schemas`);
  }
  if (declared.rawBody !== undefined) {
    if (
      typeof declared.rawBody.mediaType !== 'string' ||
      declared.rawBody.mediaType.trim() === '' ||
      !Number.isSafeInteger(declared.rawBody.bodyLimit) ||
      declared.rawBody.bodyLimit <= 0
    ) {
      throw new Error(`${label} ${declared.method} ${fullPath}: declares an invalid raw body`);
    }
  }
  const ownershipTag = extensionAdminOwnershipTag(extensionId);
  // Extension ownership is structural: a declared `extension:*` tag never gets
  // to name another extension and misattribute the operation in OpenAPI.
  const tags = [
    ...(schemaDeclaration.tags ?? []).filter((tag) => !tag.startsWith('extension:')),
    ownershipTag,
  ];
  const availability = extensionAdminAvailabilityDescription(extensionId);
  const description =
    schemaDeclaration.description === undefined || schemaDeclaration.description === ''
      ? availability
      : `${schemaDeclaration.description}\n\n${availability}`;
  const schema: FastifySchema = {
    ...(schemaDeclaration.summary === undefined ? {} : { summary: schemaDeclaration.summary }),
    description,
    ...(schemaDeclaration.operationId === undefined
      ? {}
      : { operationId: schemaDeclaration.operationId }),
    tags,
    ...(schemaDeclaration.querystring === undefined
      ? {}
      : { querystring: schemaDeclaration.querystring }),
    ...(schemaDeclaration.params === undefined ? {} : { params: schemaDeclaration.params }),
    ...(schemaDeclaration.body === undefined ? {} : { body: schemaDeclaration.body }),
    response: response as FastifySchema['response'],
  };
  return {
    extensionId,
    method: declared.method,
    path: fullPath,
    schema,
    ...(declared.bodyLimit === undefined ? {} : { bodyLimit: declared.bodyLimit }),
    ...(declared.rawBody === undefined ? {} : { rawBody: declared.rawBody }),
    ...(declared.swaggerTransform === undefined
      ? {}
      : { swaggerTransform: declared.swaggerTransform }),
  };
}

function routeLabel(route: unknown): string {
  if (typeof route === 'object' && route !== null) {
    const method = (route as { readonly method?: unknown }).method;
    const path = (route as { readonly path?: unknown }).path;
    if (typeof method === 'string' && typeof path === 'string') {
      return `${method} ${path}`;
    }
  }
  return '<unknown route>';
}

function assertPageSegment(value: string, what: string): void {
  if (!isSafeAdminPathSegment(value)) {
    throw new Error(`invalid extension admin ${what}: ${JSON.stringify(value)}`);
  }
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
    if (!isSafeAdminPathSegment(segment)) {
      throw new Error(
        `${label}: registers outside its /api/${extensionId}/ namespace: ${JSON.stringify(path)}`,
      );
    }
  }
}
