import { STATUS_CODES } from 'node:http';

import type { FastifyReply } from 'fastify';

import { AdminHttpError } from '../errors.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import { renderAccountsShell } from '../views/accounts-shell.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * The Accounts family: the Eta shell for the browser client and the
 * RESTful silo-account and authorization-flow resources. They are Fastify
 * routes inside the protected plugin, so authentication runs in `onRequest`
 * before body parsing, schema validation or a handler.
 */
export function registerAccountsRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/', async (_request, reply) =>
    reply.type('text/html; charset=utf-8').send(renderAccountsShell(adminRoot)),
  );

  plugin.get('/api/silo-accounts', async () => ({ items: await admin.listAccountViews() }));

  plugin.get<{ Params: { accountId: string } }>(
    '/api/silo-accounts/:accountId',
    async (request) => {
      const account = await admin.getAccountView(request.params.accountId);
      if (account === undefined) {
        throw new AdminHttpError(404, `no such silo account: ${request.params.accountId}`);
      }
      return account;
    },
  );

  plugin.post<{ Body: ConnectBody }>(
    '/api/silo-accounts',
    { schema: { body: connectBodySchema } },
    async (request, reply) => {
      const { extensionId, credential } = request.body;
      try {
        if (extensionId.trim() === '') {
          throw new AdminHttpError(
            400,
            'extensionId is required and must be a non-empty string',
          );
        }
        if (credential.trim() === '') {
          throw new AdminHttpError(400, 'credential is required and must be a non-empty string');
        }
        const connected = await admin.connectAccount({ extensionId, credential });
        if (connected.created) {
          reply.code(201);
          reply.header(
            'location',
            `${adminRoot}/api/silo-accounts/${encodeURIComponent(connected.account.id)}`,
          );
        }
        return connected.account;
      } catch (error) {
        if (!(error instanceof AdminHttpError)) throw error;
        if (error.statusCode === 502) return sendExplicitRouteError(reply, error);
        throw error;
      }
    },
  );

  plugin.delete<{ Params: { accountId: string } }>(
    '/api/silo-accounts/:accountId/credential',
    async (request, reply) => {
      await admin.disconnectAccount(request.params.accountId);
      return reply.code(204).send();
    },
  );

  plugin.post<{ Body: RedirectStartBody }>(
    '/api/authorization-flows',
    { schema: { body: redirectStartBodySchema } },
    async (request, reply) => {
      const { extensionId } = request.body;
      try {
        if (extensionId.trim() === '') {
          throw new AdminHttpError(
            400,
            'extensionId is required and must be a non-empty string',
          );
        }
        const flow = admin.startRedirectFlow(extensionId);
        reply.code(201);
        reply.header(
          'location',
          `${adminRoot}/api/authorization-flows/${encodeURIComponent(flow.id)}`,
        );
        return flow;
      } catch (error) {
        if (!(error instanceof AdminHttpError)) throw error;
        if (error.statusCode === 502) return sendExplicitRouteError(reply, error);
        throw error;
      }
    },
  );

  plugin.get<{ Params: { flowId: string } }>(
    '/api/authorization-flows/:flowId',
    async (request) => admin.getRedirectFlow(request.params.flowId),
  );
}

interface ConnectBody {
  readonly extensionId: string;
  readonly credential: string;
}

interface RedirectStartBody {
  readonly extensionId: string;
}

const connectBodySchema = {
  type: 'object',
  required: ['extensionId', 'credential'],
  properties: {
    extensionId: { type: 'string' },
    credential: { type: 'string' },
  },
};

const redirectStartBodySchema = {
  type: 'object',
  required: ['extensionId'],
  properties: {
    extensionId: { type: 'string' },
  },
};

/** The explicit public 502 mapping for the JSON connect and flow routes. */
function sendExplicitRouteError(reply: FastifyReply, error: AdminHttpError): FastifyReply {
  const statusCode = error.statusCode;
  return reply.code(statusCode).send({
    statusCode,
    error: STATUS_CODES[statusCode] ?? 'Error',
    message: error.message,
  });
}
