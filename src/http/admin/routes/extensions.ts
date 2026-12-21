import type { FastifyInstance } from 'fastify';

import { AdminHttpError } from '../errors.ts';
import type { AdminRouteContext } from './context.ts';

/** The read-only registered-extension collection and item resources. */
export function registerExtensionsRoutes(
  plugin: FastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin } = context;

  plugin.get('/api/extensions', async () => ({
    items: admin.listExtensionViews(),
  }));

  plugin.get<{ Params: { extensionId: string } }>(
    '/api/extensions/:extensionId',
    async (request) => {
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
