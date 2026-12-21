import type { FastifyInstance } from 'fastify';

import { renderOAuthResultPage } from '../views/oauth-result.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * The public OAuth callback registered under the configured administration
 * root in its own plugin, outside the protected `onRequest` hook. The flow's
 * unguessable state guards it; every other registered administration route
 * keeps Luigi's credential check.
 */
export function registerPublicAdminRoutes(
  plugin: FastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin } = context;
  plugin.get('/oauth/callback', async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const outcome = await admin.completeOAuthCallback({
      state: firstQueryValue(query['state']),
      code: firstQueryValue(query['code']),
      error: firstQueryValue(query['error']),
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

/** A query value's first string form, keeping absent distinct from empty. */
function firstQueryValue(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') return item;
    }
  }
  return null;
}
