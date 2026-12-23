import type { LuigiFastifyInstance } from '../../fastify-instance.ts';

import { registerAccountsRoutes } from './accounts.ts';
import { registerAuthorsRoutes } from './authors.ts';
import { registerBlocklistRoutes } from './blocklist.ts';
import { registerClientModuleRoutes } from './client-modules.ts';
import type { AdminRouteContext } from './context.ts';
import { registerExtensionPageRoutes } from './extension-pages.ts';
import { registerExtensionsRoutes } from './extensions.ts';
import { registerHealthRoutes } from './health.ts';
import { registerInteractionsRoutes } from './interactions.ts';
import { registerMappingsRoutes } from './mappings.ts';
import { registerOwnSitesRoutes } from './own-sites.ts';
import { registerTasksRoutes } from './tasks.ts';
import { registerHistoryImportRoutes } from './history-imports.ts';

export { registerPublicAdminRoutes } from './oauth.ts';

/**
 * The protected administration route families, in one composition list.
 *
 * Each family owns one module under this directory and one registration call
 * here; the authentication hook and prefix registration stay in
 * `../plugin.ts`.
 */
export function registerProtectedAdminRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  registerAccountsRoutes(plugin, context);
  registerAuthorsRoutes(plugin, context);
  registerInteractionsRoutes(plugin, context);
  registerClientModuleRoutes(plugin, context);
  registerOwnSitesRoutes(plugin, context);
  registerHealthRoutes(plugin, context);
  registerExtensionsRoutes(plugin, context);
  registerBlocklistRoutes(plugin, context);
  registerMappingsRoutes(plugin, context);
  registerTasksRoutes(plugin, context);
  registerExtensionPageRoutes(plugin, context);
  registerHistoryImportRoutes(plugin, context);
}
