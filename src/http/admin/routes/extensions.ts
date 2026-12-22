import { AdminHttpError } from '../errors.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import { ErrorEnvelopeRef } from '../schemas/common.ts';
import {
  ExtensionCollectionSchema,
  ExtensionParamsSchema,
  ExtensionQuerySchema,
  ExtensionResourceRef,
} from '../schemas/extensions.ts';
import type { ExtensionCollection, ExtensionResource } from '../schemas/extensions.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * The read-only registered-extension collection and item resources.
 *
 * The route schemas (ticket 75, ADR-0041) own the closed empty query string,
 * non-blank id path parameter, declared resource shapes and error envelopes;
 * the handler keeps the unknown-extension 404 outcome.
 */
export function registerExtensionsRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin } = context;

  plugin.get(
    '/api/extensions',
    {
      schema: {
        tags: ['Extensions'],
        summary: 'List registered extensions',
        description: 'Returns every registered extension in registry order.',
        operationId: 'listExtensions',
        querystring: ExtensionQuerySchema,
        response: {
          200: ExtensionCollectionSchema,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (): Promise<ExtensionCollection> => ({
      items: admin.listExtensionViews(),
    }),
  );

  plugin.get(
    '/api/extensions/:extensionId',
    {
      schema: {
        tags: ['Extensions'],
        summary: 'Read one registered extension',
        description: 'Returns one registered extension by id.',
        operationId: 'getExtension',
        params: ExtensionParamsSchema,
        querystring: ExtensionQuerySchema,
        response: {
          200: ExtensionResourceRef,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          404: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (request): Promise<ExtensionResource> => {
      const extension = admin
        .listExtensionViews()
        .find((entry) => entry.id === request.params.extensionId);
      if (extension === undefined) {
        throw new AdminHttpError(
          404,
          `no extension registered: ${request.params.extensionId}`,
        );
      }
      return extension;
    },
  );
}
