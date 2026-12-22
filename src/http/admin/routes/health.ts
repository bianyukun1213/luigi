import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import { EmptyQuerySchema, ErrorEnvelopeRef } from '../schemas/common.ts';
import { HealthResponseSchema } from '../schemas/health.ts';
import type { HealthResponse } from '../schemas/health.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * The read-only health check: the management client probes it before acting.
 *
 * Its route schema (ADR-0041) owns the closed empty query string, the fixed
 * `status: "ok"` response and the shared error envelopes. The protected plugin
 * authenticates before the handler runs.
 */
export function registerHealthRoutes(
  plugin: LuigiFastifyInstance,
  _context: AdminRouteContext,
): void {
  plugin.get(
    '/api/health',
    {
      schema: {
        tags: ['Health'],
        summary: 'Read service health',
        description: 'Returns the read-only management probe status of the running service.',
        operationId: 'getHealth',
        querystring: EmptyQuerySchema,
        response: {
          200: HealthResponseSchema,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (): Promise<HealthResponse> => ({ status: 'ok' }),
  );
}
