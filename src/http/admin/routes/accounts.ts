import { STATUS_CODES } from 'node:http';

import type { FastifyReply } from 'fastify';

import { AdminHttpError } from '../errors.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import type { AdminAccountView } from '../accounts.ts';
import {
  AuthorizationFlowCreatedResponseSchema,
  AuthorizationFlowParamsSchema,
  AuthorizationFlowResourceRef,
  ConnectSiloAccountBodySchema,
  SiloAccountCollectionSchema,
  SiloAccountCreatedResponseSchema,
  SiloAccountParamsSchema,
  SiloAccountResourceRef,
  StartAuthorizationFlowBodySchema,
} from '../schemas/accounts.ts';
import { EmptyQuerySchema, ErrorEnvelopeRef, NoContentResponseSchema } from '../schemas/common.ts';
import type { AdminAuthorizationFlow } from '../surface.ts';
import { renderAccountsShell } from '../views/accounts-shell.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * The Accounts family: the Eta shell for the browser client and the
 * RESTful silo-account and authorization-flow resources. They are Fastify
 * routes inside the protected plugin, so authentication runs in `onRequest`
 * before body parsing, schema validation or a handler.
 *
 * The route schemas (ticket 74, ADR-0041) own the request and response shapes:
 * closed connect and flow-start bodies with non-blank strings, non-blank id
 * path parameters, an empty closed query string, every contractual error
 * envelope, the 204 no-body response and the admin-root-prefixed `Location`
 * header on each 201 creation response. Handlers keep the domain outcomes,
 * the explicit 502 mapping and the response serializer ownership.
 */
export function registerAccountsRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/', async (_request, reply) =>
    reply
      .type('text/html; charset=utf-8')
      .send(renderAccountsShell(adminRoot, admin.navigation?.tabs)),
  );

  plugin.get(
    '/api/silo-accounts',
    {
      schema: {
        tags: ['Accounts'],
        summary: 'List silo accounts',
        description: 'Returns every silo account in repository order.',
        operationId: 'listSiloAccounts',
        querystring: EmptyQuerySchema,
        response: {
          200: SiloAccountCollectionSchema,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async () => ({ items: await admin.listAccountViews() }),
  );

  plugin.get(
    '/api/silo-accounts/:accountId',
    {
      schema: {
        tags: ['Accounts'],
        summary: 'Read one silo account',
        description: 'Returns one silo account resource by id.',
        operationId: 'getSiloAccount',
        params: SiloAccountParamsSchema,
        querystring: EmptyQuerySchema,
        response: {
          200: SiloAccountResourceRef,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          404: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (request): Promise<AdminAccountView> => {
      const account = await admin.getAccountView(request.params.accountId);
      if (account === undefined) {
        throw new AdminHttpError(404, `no such silo account: ${request.params.accountId}`);
      }
      return account;
    },
  );

  plugin.post(
    '/api/silo-accounts',
    {
      schema: {
        tags: ['Accounts'],
        summary: 'Connect a silo account',
        description:
          'Connects a silo account from an extension credential. A new account answers 201 ' +
          'with an admin-root-prefixed Location header; reconnecting an existing account answers 200.',
        operationId: 'connectSiloAccount',
        querystring: EmptyQuerySchema,
        body: ConnectSiloAccountBodySchema,
        response: {
          200: SiloAccountResourceRef,
          201: SiloAccountCreatedResponseSchema,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          404: ErrorEnvelopeRef,
          413: ErrorEnvelopeRef,
          415: ErrorEnvelopeRef,
          502: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (request, reply) => {
      const { extensionId, credential } = request.body;
      try {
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

  plugin.delete(
    '/api/silo-accounts/:accountId/credential',
    {
      schema: {
        tags: ['Accounts'],
        summary: 'Disconnect a silo account credential',
        description:
          'Removes the stored credential and answers 204 with no body. The account record remains.',
        operationId: 'disconnectSiloAccount',
        params: SiloAccountParamsSchema,
        querystring: EmptyQuerySchema,
        response: {
          204: NoContentResponseSchema,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          404: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (request, reply) => {
      await admin.disconnectAccount(request.params.accountId);
      return reply.code(204).send(null);
    },
  );

  plugin.post(
    '/api/authorization-flows',
    {
      schema: {
        tags: ['Authorization flows'],
        summary: 'Start an authorization flow',
        description:
          'Starts an OAuth redirect flow for an extension with a redirect credential flow. ' +
          'Answers 201 with an admin-root-prefixed Location header and the flow resource.',
        operationId: 'startAuthorizationFlow',
        querystring: EmptyQuerySchema,
        body: StartAuthorizationFlowBodySchema,
        response: {
          201: AuthorizationFlowCreatedResponseSchema,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          404: ErrorEnvelopeRef,
          413: ErrorEnvelopeRef,
          415: ErrorEnvelopeRef,
          502: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (request, reply): Promise<AdminAuthorizationFlow | void> => {
      const { extensionId } = request.body;
      try {
        const flow = admin.startRedirectFlow(extensionId);
        reply.code(201);
        reply.header(
          'location',
          `${adminRoot}/api/authorization-flows/${encodeURIComponent(flow.id)}`,
        );
        return flow;
      } catch (error) {
        if (!(error instanceof AdminHttpError)) throw error;
        if (error.statusCode === 502) {
          sendExplicitRouteError(reply, error);
          return;
        }
        throw error;
      }
    },
  );

  plugin.get(
    '/api/authorization-flows/:flowId',
    {
      schema: {
        tags: ['Authorization flows'],
        summary: 'Read one authorization flow',
        description: 'Returns one OAuth authorization flow resource by id.',
        operationId: 'getAuthorizationFlow',
        params: AuthorizationFlowParamsSchema,
        querystring: EmptyQuerySchema,
        response: {
          200: AuthorizationFlowResourceRef,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          404: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (request): Promise<AdminAuthorizationFlow> =>
      admin.getRedirectFlow(request.params.flowId),
  );
}

/** The explicit public 502 mapping for the JSON connect and flow routes. */
function sendExplicitRouteError(reply: FastifyReply, error: AdminHttpError): FastifyReply {
  const statusCode = error.statusCode;
  return reply.code(statusCode).send({
    statusCode,
    error: STATUS_CODES[statusCode] ?? 'Error',
    message: error.message,
  });
}
