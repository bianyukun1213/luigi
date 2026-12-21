import type { FastifyInstance } from 'fastify';

import { renderOwnSitesPage } from '../views/own-sites.ts';
import type { AdminRouteContext } from './context.ts';

/** The own-sites family: the read-only list of configured own sites. */
export function registerOwnSitesRoutes(
  plugin: FastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;
  plugin.get('/own-sites', async (_request, reply) =>
    reply.type('text/html; charset=utf-8').send(renderOwnSitesPage(admin.ownSites, adminRoot)),
  );
}
