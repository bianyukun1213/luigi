import type { FastifyReply, FastifyRequest } from 'fastify';

import type { ExtensionAdminRequest, ExtensionAdminReply } from '../../../extension/admin.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * Register the JSON routes enabled extensions contribute through the admin
 * host (ADR-0042). The protected plugin's onRequest hook runs before parsing
 * and validation exactly as it does for core routes, so authentication and the
 * contract gate cover extension routes unchanged. Paths were fixed to
 * `/api/<extensionId>/...` while the admin surface was built.
 */
export function registerExtensionApiRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const bound = context.admin.extensionRoutes;
  if (bound === undefined) return;

  for (const schema of bound.schemas) {
    plugin.addSchema(schema);
  }

  const rawMediaTypes = new Map<string, number>();
  for (const route of bound.routes) {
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

  for (const route of bound.routes) {
    plugin.route({
      method: route.method,
      url: route.path,
      schema: route.schema,
      ...(route.bodyLimit === undefined ? {} : { bodyLimit: route.bodyLimit }),
      ...(route.swaggerTransform === undefined
        ? {}
        : { config: { swaggerTransform: route.swaggerTransform } }),
      ...(route.prepare === undefined
        ? {}
        : {
            preValidation: async (request: FastifyRequest): Promise<void> => {
              await route.prepare?.(requestFacade(request));
            },
          }),
      handler: async (request: FastifyRequest, reply: FastifyReply) => {
        const replyFacade: ExtensionAdminReply = {
          code(statusCode) {
            reply.code(statusCode);
          },
          header(name, value) {
            reply.header(name, value);
          },
        };
        return await route.handler(requestFacade(request), replyFacade);
      },
    });
  }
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
