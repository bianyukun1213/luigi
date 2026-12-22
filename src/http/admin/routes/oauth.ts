import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import { renderOAuthResultPage } from '../views/oauth-result.ts';
import type { AdminRouteContext } from './context.ts';
import { firstRequestValue } from './request-values.ts';

/**
 * The public OAuth callback registered under the configured administration
 * root in its own plugin, outside the protected `onRequest` hook. The flow's
 * unguessable state guards it; every other registered administration route
 * keeps Luigi's credential check.
 */
export function registerPublicAdminRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin } = context;
  plugin.get('/oauth/callback', async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const outcome = await admin.completeOAuthCallback({
      state: firstRequestValue(query, 'state') ?? null,
      code: firstRequestValue(query, 'code') ?? null,
      error: firstRequestValue(query, 'error') ?? null,
    });
    if (outcome.kind === 'unauthorized') {
      return reply.code(401).type('text/plain; charset=utf-8').send('unauthorized');
    }
    return reply
      .code(outcome.statusCode)
      .type('text/html; charset=utf-8')
      .send(renderOAuthResultPage(outcome.title, outcome.detail));
  });
}
