import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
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
