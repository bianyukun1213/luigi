import { MappingImportError } from '../../../core/syndication-mappings.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import { AdminHttpError } from '../errors.ts';
import { adminSyndicationMappingView } from '../mappings.ts';
import { ErrorEnvelopeRef } from '../schemas/common.ts';
import {
  SyndicationMappingCollectionSchema,
  SyndicationMappingImportBodySchema,
  SyndicationMappingImportResultSchema,
  SyndicationMappingQuerySchema,
} from '../schemas/mappings.ts';
import type {
  SyndicationMappingCollection,
  SyndicationMappingImportResult,
} from '../schemas/mappings.ts';
import { renderMappingsShell } from '../views/mappings-shell.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * The Mappings family: the browser shell, the syndication mapping collection
 * and the mapping import subresource. Discovery, scheduling and mapping
 * semantics stay in their existing modules; the administration surface
 * exposes the stored state and the pipeline's import.
 */
export function registerMappingsRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/mappings', async (_request, reply) =>
    reply
      .type('text/html; charset=utf-8')
      .send(renderMappingsShell(adminRoot, admin.navigation?.tabs)),
  );

  plugin.get(
    '/api/syndication-mappings',
    {
      schema: {
        tags: ['Syndication mappings'],
        summary: 'List syndication mappings',
        description:
          'Returns stored syndication mappings in repository order with the count of active ' +
          'mappings and the nullable time of the last discovery run.',
        operationId: 'listSyndicationMappings',
        querystring: SyndicationMappingQuerySchema,
        response: {
          200: SyndicationMappingCollectionSchema,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (): Promise<SyndicationMappingCollection> => {
      const mappings = await admin.listSyndicationMappings();
      const discovery = await admin.getDiscoveryState();
      const items = mappings.map(adminSyndicationMappingView);
      return {
        items,
        activeCount: items.filter((item) => item.active).length,
        lastDiscoveryAt: discovery.lastRunAt?.toISOString() ?? null,
      };
    },
  );

  plugin.post(
    '/api/syndication-mappings/imports',
    {
      schema: {
        tags: ['Syndication mappings'],
        summary: 'Import syndication mappings',
        description:
          'Imports a mapping document with an object carrying a mappings array or a bare array ' +
          'of closed URL-pair entries. The domain parser owns absolute http(s) URL validation, ' +
          'trimming and entry-indexed errors; duplicate pairs collapse idempotently.',
        operationId: 'importSyndicationMappings',
        querystring: SyndicationMappingQuerySchema,
        body: SyndicationMappingImportBodySchema,
        response: {
          200: SyndicationMappingImportResultSchema,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          413: ErrorEnvelopeRef,
          415: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (request): Promise<SyndicationMappingImportResult> => {
      try {
        const imported = await admin.importSyndicationMappings(request.body);
        const items = imported.map(adminSyndicationMappingView);
        return { imported: items.length, items };
      } catch (error) {
        if (error instanceof MappingImportError) {
          throw new AdminHttpError(400, error.message);
        }
        throw error;
      }
    },
  );
}
