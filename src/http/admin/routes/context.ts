import type { FastifyReply } from 'fastify';

import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import type { AdminTab } from '../shell.ts';
import type { AdminRouteSurface } from '../surface.ts';

/**
 * What one protected administration route family receives when it registers
 * its Fastify routes. Each family lives in its own module under `routes/` and
 * its pure renderer under `views/`; its registration call is listed in
 * `routes/index.ts` and its operations are declared on `AdminRouteSurface`.
 */
export interface AdminRouteContext {
  readonly admin: AdminRouteSurface;
  /** The configured administration root, including any public prefix. */
  readonly adminRoot: string;
}

export type AdminRouteRegistrar = (
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
) => void;

/**
 * Send one core admin shell page: the admin surface's ordered tabs (core tabs
 * plus registered extension pages) are handed to the view renderer, and the
 * HTML content type stays in one place. Route-contract doubles have no
 * navigation, so the views fall back to the core tabs.
 */
export function sendCoreAdminShell(
  reply: FastifyReply,
  context: AdminRouteContext,
  render: (adminRoot: string, tabs?: readonly AdminTab[]) => string,
): FastifyReply {
  return reply
    .type('text/html; charset=utf-8')
    .send(render(context.adminRoot, context.admin.navigation?.tabs));
}
