import type { FastifyInstance } from 'fastify';

import type { AdminRouteSurface } from '../surface.ts';

/**
 * What one protected administration route family receives when it registers
 * its Fastify routes. Each family lives in its own module under `routes/` and
 * its pure renderer under `views/`; later tickets add one registration call in
 * `routes/index.ts` and extension methods on `AdminRouteSurface`.
 */
export interface AdminRouteContext {
  readonly admin: AdminRouteSurface;
  /** The configured administration root, including any public prefix. */
  readonly adminRoot: string;
}

export type AdminRouteRegistrar = (
  plugin: FastifyInstance,
  context: AdminRouteContext,
) => void;
