import { STATUS_CODES } from 'node:http';

import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { Logger } from '../core/logger.ts';
import { silentLogger } from '../core/logger.ts';
import { normalizeBasePath } from '../core/opaque-id.ts';
import type { RenderedSourcePage } from '../core/pipeline.ts';
import type { AdminSurface } from './admin.ts';
import { AmbiguousAuthorReferenceError } from './admin/errors.ts';
import { registerAdminRoutes } from './admin/plugin.ts';
import type { AdminRouteSurface } from './admin/surface.ts';

/**
 * The one Fastify application behind the listener (ADR-0034).
 *
 * It owns the shared Cookie and URL-encoded form plugins, the strict Ajv
 * policy, the native body limit, the central error policy and the public
 * source-page routes. Ticket #33 keeps one temporary raw fallback to the old
 * administration surface; later tickets register the administration routes on
 * this same application and remove that bridge.
 */

export interface SourcePageRenderer {
  renderSourcePage(opaqueId: string): Promise<RenderedSourcePage | undefined>;
}

/** The temporary raw bridge to the legacy administration surface. */
export type AdminRequestHandler = Pick<AdminSurface, 'handle'>;

/** The administration surface the Fastify routes and the legacy bridge share. */
export type AdminAppSurface = AdminRouteSurface & AdminRequestHandler;

export interface HttpAppOptions {
  readonly pipeline: SourcePageRenderer;
  readonly logger?: Logger;
  /** The administration surface: migrated Fastify routes plus the temporary raw bridge. */
  readonly admin?: AdminAppSurface;
  /**
   * A public subdirectory such as `/luigi`. Source pages are served at both
   * `<basePath>/i/<opaqueId>` and the internal `/i/<opaqueId>`.
   */
  readonly basePath?: string;
}

type SourcePageRequest = FastifyRequest<{ Params: { opaqueId: string } }>;

export function buildHttpApp(options: HttpAppOptions): FastifyInstance {
  const logger = options.logger ?? silentLogger;
  const basePath = normalizeBasePath(options.basePath);
  const admin = options.admin;

  const app = Fastify({
    // The existing Winston logger owns HTTP and lifecycle logging.
    logger: false,
    // JSON fields keep their declared types; strings, numbers and booleans
    // are never silently converted into one another.
    ajv: { customOptions: { coerceTypes: false } },
    // close() drops existing connections instead of waiting for them.
    forceCloseConnections: true,
    frameworkErrors(error, request, rawReply) {
      // Fastify types this reply with the generic route's never reply shape;
      // the runtime object is the ordinary Fastify reply.
      const reply = rawReply as unknown as FastifyReply;
      if (error.code === 'FST_ERR_BAD_URL' && isSourcePageUrl(request.url, basePath)) {
        // A malformed opaque id is an invalid source page, which answers like
        // every other missing id with Fastify's standard JSON 404.
        reply.statusCode = 404;
        reply.send(notFoundBody(request.method, request.url));
        return;
      }
      const statusCode =
        typeof error.statusCode === 'number' &&
        Number.isInteger(error.statusCode) &&
        error.statusCode >= 400 &&
        error.statusCode <= 599
          ? error.statusCode
          : 400;
      reply.statusCode = statusCode;
      reply.send({
        statusCode,
        ...(typeof error.code === 'string' ? { code: error.code } : {}),
        error: STATUS_CODES[statusCode] ?? 'Error',
        message: error.message,
      });
    },
  });

  // Listener lifecycle failures, including a failed bind, go to the existing
  // logger with the same message and error field as before.
  app.server.on('error', (error) => {
    logger.error('http listener error', { error: String(error) });
  });

  // Shared HTTP formats live in the root scope so every route inherits them.
  app.register(cookie);
  app.register(formbody);

  app.setErrorHandler((error, _request, reply) => {
    sendHandledError(error, reply, logger);
  });

  const renderSourcePage = async (
    request: SourcePageRequest,
    reply: FastifyReply,
  ): Promise<void> => {
    const opaqueId = request.params.opaqueId;
    if (opaqueId === '' || opaqueId.includes('/')) {
      reply.callNotFound();
      return;
    }

    const page = await options.pipeline.renderSourcePage(opaqueId);
    if (page === undefined) {
      reply.callNotFound();
      return;
    }

    // A tombstone still has a permanent URL; it reports the subject is gone
    // rather than becoming a 404 (ticket 07). Both a live page and a tombstone
    // carry Luigi's own strong validator over their exact bytes, and a matching
    // If-None-Match answers 304 without a body.
    reply.header('etag', page.etag);
    reply.header('cache-control', 'no-cache');
    if (ifNoneMatchMatches(request.headers['if-none-match'], page.etag)) {
      reply.code(304);
      reply.send();
      return;
    }
    reply.code(page.statusCode).type(page.contentType).send(page.html);
  };

  app.get<{ Params: { opaqueId: string } }>('/i/:opaqueId', renderSourcePage);
  if (basePath !== '') {
    app.get<{ Params: { opaqueId: string } }>(`${basePath}/i/:opaqueId`, renderSourcePage);
  }

  if (admin !== undefined) {
    // Ticket #34: the migrated administration families are registered
    // Fastify routes and run normally through the protected plugin (with
    // Luigi's token check in onRequest). The temporary raw bridge is now one
    // explicit not-found fallback: only a request no registered route matched
    // reaches the legacy handler, through preParsing so it still sees the raw
    // stream before Fastify parses a body.
    registerAdminRoutes(app, admin);
    app.setNotFoundHandler(
      // Fastify runs every lifecycle hook on the 404 context, including
      // preParsing; its type declarations list only the validation and
      // handler hooks on setNotFoundHandler.
      {
        preParsing: async (request: FastifyRequest, reply: FastifyReply) => {
          if (await admin.handle(request.raw, reply.raw, request.cookies)) {
            reply.hijack();
          }
        },
      } as unknown as {
        preHandler: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
      },
      (request, reply) => {
        reply.code(404).send(notFoundBody(request.method, request.url));
      },
    );
  }

  return app;
}

function isSourcePageUrl(rawUrl: string, basePath: string): boolean {
  const path = rawUrl.split('?', 1)[0] ?? '';
  return path.startsWith('/i/') || (basePath !== '' && path.startsWith(`${basePath}/i/`));
}

function notFoundBody(method: string, url: string): {
  statusCode: number;
  error: string;
  message: string;
} {
  return { statusCode: 404, error: 'Not Found', message: `Route ${method}:${url} not found` };
}

function sendHandledError(
  error: unknown,
  reply: FastifyReply,
  logger: Logger,
): void {
  // The one approved domain error with an extra public field (ADR-0034): an
  // ambiguous author reference keeps its candidate listing entries beside the
  // standard 409 envelope. Only this exact class carries `candidates`.
  if (error instanceof AmbiguousAuthorReferenceError) {
    reply.code(409).send({
      statusCode: 409,
      error: STATUS_CODES[409] ?? 'Conflict',
      message: error.message,
      candidates: error.candidates,
    });
    return;
  }

  const record =
    typeof error === 'object' && error !== null
      ? (error as {
          statusCode?: unknown;
          code?: unknown;
          message?: unknown;
          validation?: unknown;
        })
      : {};
  const declaredStatus = record.statusCode;
  const statusCode =
    typeof declaredStatus === 'number' &&
    Number.isInteger(declaredStatus) &&
    declaredStatus >= 400 &&
    declaredStatus <= 599
      ? declaredStatus
      : 500;

  if (statusCode >= 500) {
    // The complete error goes to the existing log; the client receives only a
    // generic message in Fastify's standard error envelope.
    logger.error('http request failed', { error: describeError(error) });
    reply.code(500).send({
      statusCode: 500,
      error: 'Internal Server Error',
      message: 'internal server error',
    });
    return;
  }

  const message =
    error instanceof Error
      ? error.message
      : typeof record.message === 'string'
        ? record.message
        : String(error);
  reply.code(statusCode).send({
    statusCode,
    ...(typeof record.code === 'string' ? { code: record.code } : {}),
    error: STATUS_CODES[statusCode] ?? 'Error',
    message,
    ...(Array.isArray(record.validation) ? { validation: record.validation } : {}),
  });
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? `${error.name}: ${error.message}`;
  }
  return String(error);
}

function ifNoneMatchMatches(
  header: string | string[] | undefined,
  etag: string,
): boolean {
  if (header === undefined) return false;
  const value = Array.isArray(header) ? header.join(',') : header;
  const ours = opaqueTag(etag);
  for (const candidate of value.split(',')) {
    const tag = candidate.trim();
    if (tag === '*') return true;
    if (opaqueTag(tag) === ours) return true;
  }
  return false;
}

/** Weak comparison: a W/ prefix is ignored for If-None-Match on GET and HEAD. */
function opaqueTag(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') ? trimmed.slice(2) : trimmed;
}
