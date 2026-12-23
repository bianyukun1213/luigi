import { readFileSync } from 'node:fs';
import { STATUS_CODES } from 'node:http';

import { ADMIN_COOKIE_NAME } from './auth.ts';
import { attachSchemaExamples } from './openapi-examples.ts';
import type {
  OpenApiDocument,
  OpenApiOperation,
  OpenApiResponse,
} from './openapi-types.ts';

/**
 * Static OpenAPI generation settings (ADR-0041).
 *
 * The document is produced from the same Fastify route schemas the running
 * application validates and serializes with. Paths are rewritten to be
 * relative to the configured admin root and only operations that declare
 * response contracts enter the document; every protected `/api/*` operation
 * declares one. No Swagger UI or documentation route is registered anywhere.
 */

export const ADMIN_COOKIE_SECURITY_SCHEME = 'adminCookie';
export const ADMIN_BEARER_SECURITY_SCHEME = 'bearerAuth';
export const ADMIN_OPENAPI_TITLE = 'Luigi Admin JSON API';

const GENERATED_NOTICE =
  'Generated from the Admin JSON API route schemas by `npm run openapi`; do not edit by hand.';

export function adminOpenApiDescription(): string {
  return (
    'The JSON management API for Luigi. Every path is written relative to the ' +
    'configured admin root (`/api/...`); the admin root and the public base path ' +
    'are deployment configuration. Every protected operation accepts either the ' +
    `\`${ADMIN_COOKIE_NAME}\` administration cookie or an \`Authorization: Bearer\` token. ` +
    GENERATED_NOTICE
  );
}

function packageVersion(): string {
  const raw = readFileSync(new URL('../../../package.json', import.meta.url), 'utf8');
  const parsed = JSON.parse(raw) as { readonly version?: unknown };
  return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
}

function normalizeAdminRoot(adminRoot: string): string {
  if (adminRoot === '' || adminRoot === '/') return '';
  return adminRoot.replace(/\/+$/, '');
}

/** Rewrite one assembled-app path to the admin-root-relative `/api/...` form. */
function relativeAdminApiPath(path: string, adminRoot: string): string | undefined {
  const root = normalizeAdminRoot(adminRoot);
  const prefix = `${root}/api/`;
  if (!path.startsWith(prefix)) return undefined;
  return path.slice(root.length);
}

function declaresResponseContract(operation: OpenApiOperation): boolean {
  const responses = operation.responses;
  if (responses === undefined) return false;
  return Object.values(responses).some((response) => {
    if (response === null || typeof response !== 'object') return false;
    const content = (response as OpenApiResponse).content;
    return content !== undefined && Object.keys(content).length > 0;
  });
}

function describeDefaultResponses(operation: OpenApiOperation): void {
  const responses = operation.responses;
  if (responses === undefined) return;
  for (const [status, response] of Object.entries(responses)) {
    if (response === null || typeof response !== 'object') continue;
    const existing = (response as OpenApiResponse).description;
    if (existing !== undefined && existing !== 'Default Response') continue;
    const description =
      status === 'default'
        ? 'Unexpected server error'
        : (STATUS_CODES[Number(status)] ?? 'Response');
    (response as OpenApiResponse).description = description;
  }
}

/**
 * A JSON object body whose schema has no required properties is effectively
 * optional: the application accepts an absent body as the same empty object
 * (for example an ordinary task run). OpenAPI otherwise marks any declared
 * body schema as required.
 */
function markOptionalObjectBody(operation: OpenApiOperation): void {
  const requestBody = operation.requestBody;
  if (requestBody === undefined) return;
  const content = requestBody.content;
  if (content === undefined) return;
  const entries = Object.values(content);
  if (entries.length === 0) return;
  const allOptionalObjects = entries.every((media) => {
    const schema = media.schema;
    if (schema === undefined || schema.$ref !== undefined) return false;
    if (schema.type !== 'object' && schema.properties === undefined) return false;
    const required = schema.required;
    return required === undefined || required.length === 0;
  });
  if (allOptionalObjects) requestBody.required = false;
}

function collectRefs(value: unknown, refs: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectRefs(item, refs);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  const record = value as Record<string, unknown>;
  const ref = record['$ref'];
  if (typeof ref === 'string' && ref.startsWith('#/components/schemas/')) {
    refs.add(ref.slice('#/components/schemas/'.length));
  }
  for (const child of Object.values(record)) collectRefs(child, refs);
}

/** Keep only component schemas reachable from the kept operations. */
function pruneUnusedSchemas(document: OpenApiDocument): void {
  const schemas = document.components?.schemas;
  if (schemas === undefined) return;
  const referenced = new Set<string>();
  collectRefs(document.paths, referenced);
  const queue = [...referenced];
  while (queue.length > 0) {
    const name = queue.pop();
    if (name === undefined) continue;
    const schema = schemas[name];
    if (schema === undefined) continue;
    const nested = new Set<string>();
    collectRefs(schema, nested);
    for (const next of nested) {
      if (!referenced.has(next)) {
        referenced.add(next);
        queue.push(next);
      }
    }
  }
  const kept: Record<string, (typeof schemas)[string]> = {};
  for (const [name, schema] of Object.entries(schemas)) {
    if (referenced.has(name)) kept[name] = schema;
  }
  document.components = { ...document.components, schemas: kept };
}

/**
 * The `@fastify/swagger` options used only by the static generation process.
 * `adminRoot` is the configured administration root of the built application.
 */
export function adminOpenApiSwaggerOptions(adminRoot: string): Record<string, unknown> {
  const root = normalizeAdminRoot(adminRoot);
  return {
    openapi: {
      info: {
        title: ADMIN_OPENAPI_TITLE,
        version: packageVersion(),
        description: adminOpenApiDescription(),
      },
      components: {
        securitySchemes: {
          [ADMIN_COOKIE_SECURITY_SCHEME]: {
            type: 'apiKey',
            in: 'cookie',
            name: ADMIN_COOKIE_NAME,
            description:
              'The administration cookie set by the management link at the admin root.',
          },
          [ADMIN_BEARER_SECURITY_SCHEME]: {
            type: 'http',
            scheme: 'bearer',
            description: 'The management token sent as `Authorization: Bearer <token>`.',
          },
        },
      },
      security: [
        { [ADMIN_COOKIE_SECURITY_SCHEME]: [] },
        { [ADMIN_BEARER_SECURITY_SCHEME]: [] },
      ],
    },
    refResolver: {
      buildLocalReference(
        json: unknown,
        _baseUri: unknown,
        _fragment: string,
        index: number,
      ): string {
        if (typeof json === 'object' && json !== null) {
          const record = json as Record<string, unknown>;
          if (typeof record['$id'] === 'string' && record['$id'].length > 0) {
            return record['$id'];
          }
          if (typeof record['title'] === 'string' && record['title'].length > 0) {
            return record['title'];
          }
        }
        return `def-${index}`;
      },
    },
    transformObject(documentObject: unknown): unknown {
      if (typeof documentObject !== 'object' || documentObject === null) {
        return documentObject;
      }
      const holder = documentObject as { readonly openapiObject?: OpenApiDocument };
      const document = holder.openapiObject;
      if (document === undefined) return documentObject;

      const keptPaths: Record<string, Record<string, unknown>> = {};
      for (const [path, item] of Object.entries(document.paths ?? {})) {
        const apiPath = relativeAdminApiPath(path, root);
        if (apiPath === undefined || item === null || typeof item !== 'object') continue;
        const operations: Record<string, unknown> = {};
        for (const [method, rawOperation] of Object.entries(item)) {
          if (
            method === 'parameters' ||
            rawOperation === null ||
            typeof rawOperation !== 'object'
          ) {
            continue;
          }
          const operation = rawOperation as OpenApiOperation;
          if (!declaresResponseContract(operation)) continue;
          describeDefaultResponses(operation);
          markOptionalObjectBody(operation);
          operations[method] = operation;
        }
        if (Object.keys(operations).length > 0) keptPaths[apiPath] = operations;
      }
      document.paths = keptPaths;
      describeExtensionOwnership(document);
      pruneUnusedSchemas(document);
      attachSchemaExamples(document);
      return document;
    },
  };
}

/**
 * Mark every extension-owned operation with its owning extension and the
 * condition under which it exists. Core injects the `extension:<id>` tag when
 * it binds an extension admin route, so ownership follows the route itself
 * rather than a deployment's enabled set.
 */
function describeExtensionOwnership(document: OpenApiDocument): void {
  const tags = new Map<string, string>();
  for (const item of Object.values(document.paths ?? {})) {
    if (item === null || typeof item !== 'object') continue;
    for (const [method, rawOperation] of Object.entries(item)) {
      if (method === 'parameters' || rawOperation === null || typeof rawOperation !== 'object') {
        continue;
      }
      const operation = rawOperation as OpenApiOperation;
      const ownerTag = (operation.tags ?? []).find(
        (tag): tag is string => typeof tag === 'string' && tag.startsWith('extension:'),
      );
      if (ownerTag === undefined) continue;
      const extensionId = ownerTag.slice('extension:'.length);
      operation['x-luigi-extension'] = extensionId;
      operation['x-luigi-available-when'] = `extension ${extensionId} is enabled`;
      tags.set(
        ownerTag,
        `Admin routes owned by the \`${extensionId}\` extension; available while the ` +
          `\`${extensionId}\` extension is enabled.`,
      );
    }
  }
  if (tags.size === 0) return;
  const existing = Array.isArray(document.tags) ? document.tags : [];
  const existingNames = new Set(existing.map((tag) => tag.name));
  document.tags = [
    ...existing,
    ...[...tags.entries()]
      .filter(([name]) => !existingNames.has(name))
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, description]) => ({ name, description })),
  ];
}
