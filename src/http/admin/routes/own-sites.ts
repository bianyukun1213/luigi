import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import { renderOwnSitesShell } from '../views/own-sites-shell.ts';
import type { AdminRouteContext } from './context.ts';

/** The own-sites family: the browser shell and its read-only JSON collection. */
export function registerOwnSitesRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;
  plugin.get('/own-sites', async (_request, reply) =>
    reply.type('text/html; charset=utf-8').send(renderOwnSitesShell(adminRoot)),
  );
  plugin.get('/api/own-sites', async () => ({
    items: admin.ownSites.map((domain) => ({ domain })),
  }));
}
