import { AdminHttpError } from '../errors.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import {
  examinedInteractionResource,
  interactionDetailResource,
  interactionSummaryResource,
  sourcePageResource,
  targetResource,
} from '../views/interactions.ts';
import type { InteractionScope } from '../views/interactions.ts';
import {
  renderInteractionDetailShell,
  renderInteractionsShell,
} from '../views/interactions-shell.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * The Interactions family (ticket 49): the Eta page shells, the RESTful
 * interaction resources and the target resend subresource.
 *
 * Domain data and the resend state gate stay on the administration surface;
 * this module owns request validation and resource serialization.
 */
export function registerInteractionsRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/interactions', async (_request, reply) =>
    reply.type('text/html; charset=utf-8').send(renderInteractionsShell(adminRoot)),
  );

  plugin.get<{ Params: { id: string } }>('/interactions/:id', async (_request, reply) =>
    reply.type('text/html; charset=utf-8').send(renderInteractionDetailShell(adminRoot)),
  );

  plugin.get('/api/interactions', async (request) => {
    const scope = interactionScope(request.query);
    const views = await admin.listInteractionViews(scope);
    return { items: views.map(interactionSummaryResource), scope };
  });

  plugin.get<{ Params: { interactionId: string } }>(
    '/api/interactions/:interactionId',
    async (request) => {
      const view = await admin.getInteractionView(request.params.interactionId);
      if (view === undefined) {
        throw new AdminHttpError(404, `no such interaction: ${request.params.interactionId}`);
      }
      return interactionDetailResource(view);
    },
  );

  plugin.get('/api/examined-interactions', async () => ({
    items: (await admin.listExaminedViews()).map(examinedInteractionResource),
  }));

  plugin.post<{ Params: { targetId: string } }>(
    '/api/targets/:targetId/resends',
    async (request) => {
      const outcome = await admin.resendTarget(request.params.targetId);
      if (outcome.kind === 'not-found') {
        throw new AdminHttpError(404, `no such target: ${request.params.targetId}`);
      }
      if (outcome.kind === 'not-resendable') {
        throw new AdminHttpError(409, outcome.message);
      }
      return targetResource(outcome.target);
    },
  );

  plugin.delete<{ Params: { pageId: string } }>(
    '/api/source-pages/:pageId',
    async (request) => {
      const outcome = await admin.tombstoneSourcePage(request.params.pageId);
      if (outcome.kind === 'not-found') {
        throw new AdminHttpError(404, `no such source page: ${request.params.pageId}`);
      }
      return sourcePageResource(outcome.page, outcome.publicUrl);
    },
  );
}

/**
 * The list scope: absent means the default own-site-interactions scope. Any
 * present value other than the two exact strings (including repeated keys and
 * array-shaped values Fastify parses) is a public 400.
 */
function interactionScope(query: unknown): InteractionScope {
  if (typeof query !== 'object' || query === null) return 'default';
  const values = query as Record<string, unknown>;
  for (const key of Object.keys(values)) {
    if (key !== 'scope') {
      throw new AdminHttpError(400, 'scope must be "default" or "all"');
    }
  }
  const scope = values['scope'];
  if (scope === undefined) return 'default';
  if (scope === 'default' || scope === 'all') return scope;
  throw new AdminHttpError(400, 'scope must be "default" or "all"');
}
