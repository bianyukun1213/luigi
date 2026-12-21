import type { FastifyInstance } from 'fastify';

import { createAdminOnRequestHook } from './auth.ts';
import { registerProtectedAdminRoutes, registerPublicAdminRoutes } from './routes/index.ts';
import type { AdminRouteSurface } from './surface.ts';

/**
 * Register the protected administration routes on the shared Fastify
 * application under Luigi's configured admin root.
 *
 * Authentication is an `onRequest` hook inside this plugin, so it runs before
 * body parsing, schema validation and every protected handler, and only for
 * routes registered here. Paths no registered route matches fall through to
 * the temporary raw legacy bridge installed by `buildHttpApp`, not to this
 * guard.
 */
export function registerAdminRoutes(app: FastifyInstance, admin: AdminRouteSurface): void {
  const context = { admin, adminRoot: admin.adminRoot };
  // The public OAuth callback shares the configured administration root but
  // stays outside the protected plugin's `onRequest` credential hook; its
  // unguessable flow state is the guard.
  app.register(
    async (publicApp) => {
      registerPublicAdminRoutes(publicApp, context);
    },
    { prefix: admin.adminRoot },
  );
  app.register(
    async (protectedApp) => {
      protectedApp.addHook('onRequest', createAdminOnRequestHook(admin.auth));
      registerProtectedAdminRoutes(protectedApp, context);
    },
    { prefix: admin.adminRoot },
  );
}
