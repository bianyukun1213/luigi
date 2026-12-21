import type { FastifyInstance } from 'fastify';

import type { AdminRouteContext } from './context.ts';

/** The read-only health check: the management client probes it before acting. */
export function registerHealthRoutes(
  plugin: FastifyInstance,
  _context: AdminRouteContext,
): void {
  plugin.get('/api/health', async () => ({ status: 'ok' }));
}
