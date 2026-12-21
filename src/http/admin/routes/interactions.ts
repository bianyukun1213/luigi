import type { FastifyInstance } from 'fastify';

import { renderInteractionPage, renderInteractionsPage } from '../views/interactions.ts';
import type { InteractionScope } from '../views/interactions.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * The Interactions family: the interaction list, one interaction's detail and
 * the resend form POST. The routes replace the legacy interaction branches;
 * domain data and resend staging stay on the administration surface.
 */
export function registerInteractionsRoutes(
  plugin: FastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/interactions', async (request, reply) => {
    const scope = interactionScope(request.query);
    const [interactions, examined] = await Promise.all([
      admin.listInteractionViews(scope),
      admin.listExaminedViews(),
    ]);
    return reply
      .type('text/html; charset=utf-8')
      .send(renderInteractionsPage(interactions, examined, adminRoot, scope));
  });

  plugin.get<{ Params: { id: string } }>('/interactions/:id', async (request, reply) => {
    const view = await admin.getInteractionView(request.params.id);
    if (view === undefined) {
      throw httpError(404, `no such interaction: ${request.params.id}`);
    }
    return reply
      .type('text/html; charset=utf-8')
      .send(renderInteractionPage(view, adminRoot));
  });

  plugin.post<{ Params: { id: string } }>('/targets/:id/resend', async (request, reply) => {
    const outcome = await admin.resendTarget(request.params.id);
    if (outcome.kind === 'not-found') {
      throw httpError(404, `no such target: ${request.params.id}`);
    }
    if (outcome.kind === 'not-resendable') {
      throw httpError(409, outcome.message);
    }
    return reply.redirect(outcome.location, 303);
  });
}

/**
 * `all` applies only to exactly one plain query value equal to `all`. Repeated
 * keys arrive as arrays, and any other shape falls back to the default scope.
 */
function interactionScope(query: unknown): InteractionScope {
  if (typeof query !== 'object' || query === null) return 'default';
  const scope = (query as Record<string, unknown>)['scope'];
  return scope === 'all' ? 'all' : 'default';
}

function httpError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode });
}
