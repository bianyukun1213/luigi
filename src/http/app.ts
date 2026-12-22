import { STATUS_CODES } from 'node:http';

import cookie from '@fastify/cookie';
import swagger from '@fastify/swagger';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Fastify from 'fastify';
import type { FastifyReply, FastifyRequest, RouteOptions } from 'fastify';

import type { Logger } from '../core/logger.ts';
import { silentLogger } from '../core/logger.ts';
import { normalizeBasePath } from '../core/opaque-id.ts';
import type { RenderedSourcePage } from '../core/pipeline.ts';
import type { LuigiFastifyInstance } from './fastify-instance.ts';
import { adminOpenApiSwaggerOptions } from './admin/openapi-config.ts';
import { registerAdminSchemaComponents } from './admin/schemas/index.ts';
import { registerAdminRoutes } from './admin/plugin.ts';
import type { AdminRouteSurface } from './admin/surface.ts';

/**
 * The one Fastify application behind the listener (ADR-0034).
 *
 * It owns the shared Cookie plugin, the strict Ajv policy, the native body
 * limit, the central error policy, the public source-page routes and the
 * administration route plugins.
 */

export interface SourcePageRenderer {
  renderSourcePage(opaqueId: string): Promise<RenderedSourcePage | undefined>;
}

export interface HttpAppOptions {
  readonly pipeline: SourcePageRenderer;
  readonly logger?: Logger;
  /** The administration surface registered on this application. */
  readonly admin?: AdminRouteSurface;
  /**
   * A public subdirectory such as `/luigi`. Source pages are served at both
   * `<basePath>/i/<opaqueId>` and the internal `/i/<opaqueId>`.
   */
  readonly basePath?: string;
  /**
   * Register `@fastify/swagger` for static OpenAPI generation only. The
   * running server leaves this unset, so it exposes no documentation route or
   * Swagger UI and carries no generation plugin.
   */
  readonly openapi?: boolean;
  /** Observe each route definition while the app is assembled (tests). */
  readonly onRoute?: (route: RouteOptions) => void;
}

type SourcePageRequest = FastifyRequest<{ Params: { opaqueId: string } }>;

export function buildHttpApp(options: HttpAppOptions): LuigiFastifyInstance {
  const logger = options.logger ?? silentLogger;
  const basePath = normalizeBasePath(options.basePath);
  const admin = options.admin;

  const app = Fastify({
    // The existing Winston logger owns HTTP and lifecycle logging.
    logger: false,
    // JSON fields keep their declared types; strings, numbers and booleans
    // are never silently converted into one another.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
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
  }).withTypeProvider<TypeBoxTypeProvider>();

  if (options.onRoute !== undefined) {
    app.addHook('onRoute', options.onRoute);
  }

  if (options.openapi === true) {
    app.register(swagger, adminOpenApiSwaggerOptions(admin?.adminRoot ?? '/admin'));
  }

  // Shared schema components referenced by `$ref` from route response maps.
  registerAdminSchemaComponents(app);

  // Listener lifecycle failures, including a failed bind, go to the existing
  // logger with the same message and error field as before.
  app.server.on('error', (error) => {
    logger.error('http listener error', { error: String(error) });
  });

  // Shared HTTP formats live in the root scope so every route inherits them.
  app.register(cookie);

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
    // The route plugins register the public OAuth callback and every protected
    // administration family under the configured admin root. Authentication is
    // an onRequest hook on the protected plugin, so unmatched paths never
    // reach a handler and stay Fastify's standard 404.
    registerAdminRoutes(app, admin);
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
