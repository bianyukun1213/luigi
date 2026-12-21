import type { FastifyInstance } from 'fastify';

import type { AdminRouteContext } from './context.ts';

/** The read-only registered-extension list the management client reads. */
export function registerExtensionsRoutes(
  plugin: FastifyInstance,
  context: AdminRouteContext,
): void {
  plugin.get('/api/extensions', async () => ({
    extensions: context.admin.listExtensionViews(),
  }));
}
