import type { FastifyInstance } from 'fastify';

import { renderAccountsPage } from '../views/accounts.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * The Accounts family: the accounts page and its read-only account list.
 * Ticket 34 keeps both read-only; ticket 35 attaches connect/disconnect,
 * redirect-flow and OAuth callback routes through this module and its Eta
 * account templates.
 */
export function registerAccountsRoutes(
  plugin: FastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/', async (_request, reply) => {
    const accounts = await admin.listAccountPageViews();
    return reply.type('text/html; charset=utf-8').send(renderAccountsPage(accounts, adminRoot));
  });

  plugin.get('/api/accounts', async () => ({ accounts: await admin.listAccountViews() }));
}
