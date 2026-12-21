import type { FastifyInstance } from 'fastify';

import { registerAccountsRoutes } from './accounts.ts';
import { registerAuthorsRoutes } from './authors.ts';
import { registerBlocklistRoutes } from './blocklist.ts';
import type { AdminRouteContext } from './context.ts';
import { registerExtensionsRoutes } from './extensions.ts';
import { registerHealthRoutes } from './health.ts';
import { registerInteractionsRoutes } from './interactions.ts';
import { registerMappingsRoutes } from './mappings.ts';
import { registerOwnSitesRoutes } from './own-sites.ts';
import { registerTasksRoutes } from './tasks.ts';

export { registerPublicAdminRoutes } from './oauth.ts';

/**
 * The protected administration route families, in one composition list.
 *
 * Tickets 35-40 add their own family module under this directory and one call
 * here; they do not change the authentication hook, the prefix registration or
 * the temporary raw fallback in `../plugin.ts` and `../../app.ts`.
 */
export function registerProtectedAdminRoutes(
  plugin: FastifyInstance,
  context: AdminRouteContext,
): void {
  registerAccountsRoutes(plugin, context);
  registerAuthorsRoutes(plugin, context);
  registerInteractionsRoutes(plugin, context);
  registerOwnSitesRoutes(plugin, context);
  registerHealthRoutes(plugin, context);
  registerExtensionsRoutes(plugin, context);
  registerBlocklistRoutes(plugin, context);
  registerMappingsRoutes(plugin, context);
  registerTasksRoutes(plugin, context);
}
