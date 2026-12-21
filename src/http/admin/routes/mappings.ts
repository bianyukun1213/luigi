import type { FastifyInstance } from 'fastify';

import { MappingImportError } from '../../../core/syndication-mappings.ts';
import { isActiveSyndicationMapping } from '../../../repository/interface.ts';
import { AdminHttpError } from '../errors.ts';
import { renderMappingsPage } from '../views/mappings.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * The Mappings family (ticket 38): the read-only syndication mappings page,
 * the mapping list JSON and the mapping import API. Discovery, scheduling and
 * mapping semantics stay in their existing modules; the administration
 * surface exposes the stored state and the pipeline's import.
 */
export function registerMappingsRoutes(
  plugin: FastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/mappings', async (_request, reply) => {
    const mappings = await admin.listSyndicationMappings();
    const discovery = await admin.getDiscoveryState();
    return reply
      .type('text/html; charset=utf-8')
      .send(renderMappingsPage(mappings, discovery.lastRunAt, adminRoot));
  });

  plugin.get('/api/mappings', async () => {
    const mappings = await admin.listSyndicationMappings();
    const discovery = await admin.getDiscoveryState();
    return {
      count: mappings.length,
      activeCount: mappings.filter(isActiveSyndicationMapping).length,
      lastDiscoveryAt: discovery.lastRunAt?.toISOString() ?? null,
      mappings,
    };
  });

  plugin.post('/api/mappings/import', async (request) => {
    try {
      const imported = await admin.importSyndicationMappings(request.body);
      return { imported: imported.length, mappings: imported };
    } catch (error) {
      if (error instanceof MappingImportError) {
        throw new AdminHttpError(400, error.message);
      }
      throw error;
    }
  });
}
