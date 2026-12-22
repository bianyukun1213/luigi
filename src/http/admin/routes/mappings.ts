import { MappingImportError } from '../../../core/syndication-mappings.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import { AdminHttpError } from '../errors.ts';
import { adminSyndicationMappingView } from '../mappings.ts';
import type { AdminSyndicationMappingListView } from '../mappings.ts';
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
    reply.type('text/html; charset=utf-8').send(renderMappingsShell(adminRoot)),
  );

  plugin.get('/api/syndication-mappings', async (): Promise<AdminSyndicationMappingListView> => {
    const mappings = await admin.listSyndicationMappings();
    const discovery = await admin.getDiscoveryState();
    const items = mappings.map(adminSyndicationMappingView);
    return {
      items,
      activeCount: items.filter((item) => item.active).length,
      lastDiscoveryAt: discovery.lastRunAt?.toISOString() ?? null,
    };
  });

  plugin.post('/api/syndication-mappings/imports', async (request) => {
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
  });
}
