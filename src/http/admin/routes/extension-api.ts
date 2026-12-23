import type { FastifyReply, FastifyRequest } from 'fastify';

import type { ExtensionAdminRequest, ExtensionAdminReply } from '../../../extension/interface.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import type { ExtensionAdminRouteDescriptor } from '../contributions.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * Register the JSON routes enabled extensions contribute through the admin
 * host (ADR-0042). The protected plugin's onRequest hook runs before parsing
 * and validation exactly as it does for core routes, so authentication and the
 * contract gate cover extension routes unchanged. Paths were fixed to
 * `/api/<extensionId>/...` while the admin surface was composed.
 *
 * A runtime surface supplies bound routes and their real handlers. The static
 * documentation surface supplies the same normalized declarations without
 * handlers; each gets a guard that throws if it is ever dispatched. OpenAPI
 * generation reads only the route metadata.
 */
export function registerExtensionApiRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { routes, schemas } = context.admin.extensionAdmin;

  for (const schema of schemas) {
    plugin.addSchema(schema);
  }

  const rawMediaTypes = new Map<string, number>();
  for (const route of routes) {
    if (route.rawBody === undefined) continue;
    const { mediaType, bodyLimit } = route.rawBody;
    const existing = rawMediaTypes.get(mediaType);
    if (existing !== undefined) {
      if (existing !== bodyLimit) {
        throw new Error(
          `extension admin routes disagree on the ${mediaType} body limit: ${existing} and ${bodyLimit}`,
        );
      }
      continue;
    }
    rawMediaTypes.set(mediaType, bodyLimit);
    plugin.addContentTypeParser(mediaType, { parseAs: 'buffer', bodyLimit }, (_request, body, done) => {
      done(null, body);
    });
  }

  for (const route of routes) {
    const bound = 'handler' in route ? route : undefined;
    const prepare = bound?.prepare;
    plugin.route({
      method: route.method,
      url: route.path,
      schema: route.schema,
      ...(route.bodyLimit === undefined ? {} : { bodyLimit: route.bodyLimit }),
      ...(route.swaggerTransform === undefined
        ? {}
        : { config: { swaggerTransform: route.swaggerTransform } }),
      ...(prepare === undefined
        ? {}
        : {
            preValidation: async (request: FastifyRequest): Promise<void> => {
              await prepare(requestFacade(request));
            },
          }),
      handler:
        bound === undefined
          ? documentationRouteHandler(route)
          : async (request: FastifyRequest, reply: FastifyReply) => {
              const replyFacade: ExtensionAdminReply = {
                code(statusCode) {
                  reply.code(statusCode);
                },
                header(name, value) {
                  reply.header(name, value);
                },
              };
              return await bound.handler(requestFacade(request), replyFacade);
            },
    });
  }
}

function documentationRouteHandler(route: ExtensionAdminRouteDescriptor): () => Promise<never> {
  return async () => {
    throw new Error(
      `openapi generation must not dispatch extension admin route ${route.method} ${route.path}`,
    );
  };
}

function requestFacade(request: FastifyRequest): ExtensionAdminRequest {
  return {
    params: (request.params ?? {}) as Readonly<Record<string, string>>,
    query: (request.query ?? {}) as Readonly<Record<string, unknown>>,
    get body(): unknown {
      return request.body;
    },
    set body(value: unknown) {
      request.body = value;
    },
    headers: request.headers,
  };
}
