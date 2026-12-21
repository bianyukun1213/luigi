import { STATUS_CODES } from 'node:http';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { AdminRouteError } from '../errors.ts';
import { renderAccountsPage } from '../views/accounts.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * The Accounts family: the Eta accounts page, the JSON account API and the
 * OAuth redirect routes. The legacy dispatch for these paths is gone; they are
 * Fastify routes inside the protected plugin, so authentication runs in
 * `onRequest` before body parsing, schema validation or a handler.
 *
 * The browser's connect, redirect-start and disconnect forms reuse these same
 * existing paths with `application/x-www-form-urlencoded` bodies. The media
 * type is the only branch: JSON keeps the strict schemas and JSON responses,
 * while a URL-encoded form is validated imperatively, answers 303 on success
 * and renders the Accounts page with 400 feedback and its preserved extension
 * choice on a rejected submission. No new feature path or content negotiation
 * is introduced.
 */
export function registerAccountsRoutes(
  plugin: FastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/', async (_request, reply) => {
    const accounts = await admin.listAccountPageViews();
    const extensions = admin.listExtensionViews();
    return reply
      .type('text/html; charset=utf-8')
      .send(renderAccountsPage(accounts, adminRoot, { extensions }));
  });

  plugin.get('/api/accounts', async () => ({ accounts: await admin.listAccountViews() }));

  plugin.post<{ Body: ConnectBody }>(
    '/api/accounts',
    {
      schema: { body: connectBodySchema },
      preValidation: normalizeConnectForm,
    },
    async (request, reply) => {
      const form = isUrlEncodedForm(request);
      const { extensionId, credential } = request.body;
      try {
        if (extensionId.trim() === '') {
          throw new AdminRouteError(
            400,
            'extensionId is required and must be a non-empty string',
          );
        }
        if (credential.trim() === '') {
          throw new AdminRouteError(400, 'credential is required and must be a non-empty string');
        }
        const connected = await admin.connectAccount({ extensionId, credential });
        if (form) return reply.redirect(adminRoot, 303);
        return connected;
      } catch (error) {
        if (!(error instanceof AdminRouteError)) throw error;
        if (form) {
          if (error.statusCode === 500) throw error;
          return replyAccountsError(admin, adminRoot, reply, error, extensionId);
        }
        if (error.statusCode === 502) return sendExplicitRouteError(reply, error);
        throw error;
      }
    },
  );

  plugin.post<{ Body: RedirectStartBody }>(
    '/api/connect/redirect',
    {
      schema: { body: redirectStartBodySchema },
      preValidation: normalizeRedirectForm,
    },
    async (request, reply) => {
      const form = isUrlEncodedForm(request);
      const extensionId = request.body.extensionId;
      try {
        if (extensionId.trim() === '') {
          throw new AdminRouteError(
            400,
            'extensionId is required and must be a non-empty string',
          );
        }
        const started = admin.startRedirectFlow(extensionId);
        if (form) return reply.redirect(started.authorizationUrl, 303);
        return started;
      } catch (error) {
        if (!(error instanceof AdminRouteError)) throw error;
        if (form) {
          if (error.statusCode === 500) throw error;
          return replyAccountsError(admin, adminRoot, reply, error, extensionId);
        }
        throw error;
      }
    },
  );

  plugin.get<{ Params: { flowId: string } }>('/api/connect/redirect/:flowId', async (request) =>
    admin.getRedirectFlow(request.params.flowId),
  );

  plugin.delete<{ Params: { id: string } }>('/api/accounts/:id', async (request) =>
    admin.disconnectAccount(request.params.id),
  );

  plugin.post<{ Params: { id: string } }>('/api/accounts/:id/disconnect', async (request, reply) => {
    const form = isUrlEncodedForm(request);
    try {
      const disconnected = await admin.disconnectAccount(request.params.id);
      if (form) return reply.redirect(adminRoot, 303);
      return disconnected;
    } catch (error) {
      if (!(error instanceof AdminRouteError)) throw error;
      if (form) {
        if (error.statusCode === 500) throw error;
        return replyAccountsError(admin, adminRoot, reply, error);
      }
      if (error.statusCode === 502) return sendExplicitRouteError(reply, error);
      throw error;
    }
  });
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

/** Whether the request body is an explicit URL-encoded HTML form submission. */
function isUrlEncodedForm(request: FastifyRequest): boolean {
  const header = request.headers['content-type'];
  if (typeof header !== 'string') return false;
  return (
    header.split(';', 1)[0]?.trim().toLowerCase() === 'application/x-www-form-urlencoded'
  );
}

/**
 * The official form plugin repeats a key as an array. Luigi keeps the first
 * submitted value, and an absent field stays an empty string so the
 * imperative form check (rather than a JSON schema) reports it as 400 HTML.
 */
async function normalizeConnectForm(request: FastifyRequest): Promise<void> {
  if (!isUrlEncodedForm(request)) return;
  const body = formRecord(request.body);
  request.body = {
    extensionId: firstFormValue(body['extensionId']),
    credential: firstFormValue(body['credential']),
  };
}

async function normalizeRedirectForm(request: FastifyRequest): Promise<void> {
  if (!isUrlEncodedForm(request)) return;
  const body = formRecord(request.body);
  request.body = { extensionId: firstFormValue(body['extensionId']) };
}

function formRecord(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

function firstFormValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const first = value[0];
    if (typeof first === 'string') return first;
  }
  return '';
}

/** Render the Accounts page with a browser form's validation or domain error. */
async function replyAccountsError(
  admin: AdminRouteContext['admin'],
  adminRoot: string,
  reply: FastifyReply,
  error: AdminRouteError,
  submittedExtensionId?: string,
): Promise<FastifyReply> {
  const accounts = await admin.listAccountPageViews();
  const extensions = admin.listExtensionViews();
  return reply
    .code(error.statusCode)
    .type('text/html; charset=utf-8')
    .send(
      renderAccountsPage(accounts, adminRoot, {
        extensions,
        error: error.message,
        ...(submittedExtensionId === undefined ? {} : { submittedExtensionId }),
      }),
    );
}

/** The explicit public 502 mapping for the JSON connect route. */
function sendExplicitRouteError(reply: FastifyReply, error: AdminRouteError): FastifyReply {
  const statusCode = error.statusCode;
  return reply.code(statusCode).send({
    statusCode,
    error: STATUS_CODES[statusCode] ?? 'Error',
    message: error.message,
  });
}
