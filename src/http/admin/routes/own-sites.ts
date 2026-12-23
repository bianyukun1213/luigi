import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import { ErrorEnvelopeRef } from '../schemas/common.ts';
import { OwnSiteCollectionSchema, OwnSiteQuerySchema } from '../schemas/own-sites.ts';
import type { OwnSiteCollection } from '../schemas/own-sites.ts';
import { renderOwnSitesShell } from '../views/own-sites-shell.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * The own-sites family: the browser shell and its read-only JSON collection.
 *
 * The route schema (ticket 75, ADR-0041) owns the closed empty query string,
 * the read-only `domain` item shape and the error envelopes.
 */
export function registerOwnSitesRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;
  plugin.get('/own-sites', async (_request, reply) =>
    reply
      .type('text/html; charset=utf-8')
      .send(renderOwnSitesShell(adminRoot, admin.navigation?.tabs)),
  );
  plugin.get(
    '/api/own-sites',
    {
      schema: {
        tags: ['Own sites'],
        summary: 'List configured own sites',
        description:
          'Returns every canonical own-site domain from configuration in configuration order.',
        operationId: 'listOwnSites',
        querystring: OwnSiteQuerySchema,
        response: {
          200: OwnSiteCollectionSchema,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (): Promise<OwnSiteCollection> => ({
      items: admin.ownSites.map((domain) => ({ domain })),
    }),
  );
}
