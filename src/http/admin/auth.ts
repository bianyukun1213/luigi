import { timingSafeEqual } from 'node:crypto';

import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * Luigi's administration credential policy (ADR-0012, ADR-0034).
 *
 * Fastify's Cookie plugin parses and serializes the browser cookie; Luigi
 * keeps the cookie name, its attributes, bearer acceptance and the constant
 * time token comparison. The same authenticator guards the protected Fastify
 * routes and, until the last administration family migrates, the temporary raw
 * legacy bridge.
 */

export const ADMIN_COOKIE_NAME = 'luigi_admin';

export interface AdminCookieSettings {
  readonly httpOnly: true;
  readonly sameSite: 'strict';
  readonly path: string;
}

/** The request fields token comparison reads: the parsed Cookie map and headers. */
export interface AdminCredentialSource {
  readonly headers: { readonly authorization?: string | string[] | undefined };
  readonly cookies: Readonly<Record<string, string | undefined>>;
}

/** Compare a presented token to the configured one in constant time. */
export function matchesAdminToken(expected: string, candidate: string): boolean {
  const provided = Buffer.from(candidate, 'utf8');
  const configured = Buffer.from(expected, 'utf8');
  return provided.length === configured.length && timingSafeEqual(provided, configured);
}

/** Read a bearer header or a raw token header, matching the legacy acceptance. */
export function matchesAdminAuthorization(expected: string, header: string): boolean {
  const trimmed = header.trim();
  const bearer = /^Bearer\s+(.+)$/i.exec(trimmed);
  const candidate = bearer?.[1] ?? trimmed;
  return matchesAdminToken(expected, candidate);
}

export class AdminAuthenticator {
  readonly adminRoot: string;
  readonly #token: string;

  constructor(token: string, adminRoot: string) {
    this.#token = token;
    this.adminRoot = adminRoot;
  }

  matchesToken(candidate: string): boolean {
    return matchesAdminToken(this.#token, candidate);
  }

  matchesAuthorization(header: string): boolean {
    return matchesAdminAuthorization(this.#token, header);
  }

  /** Accept the bearer (or raw token) header or the browser cookie. */
  isAuthorized(request: AdminCredentialSource): boolean {
    const header = request.headers.authorization;
    if (typeof header === 'string' && header.length > 0 && this.matchesAuthorization(header)) {
      return true;
    }
    const cookie = request.cookies[ADMIN_COOKIE_NAME];
    return cookie !== undefined && this.matchesToken(cookie);
  }

  /** The Cookie attributes Luigi keeps: HttpOnly, SameSite=Strict, admin scope. */
  cookieSettings(): AdminCookieSettings {
    return { httpOnly: true, sameSite: 'strict', path: this.adminRoot };
  }

  /** Serialize the browser login cookie through `@fastify/cookie`. */
  setLoginCookie(reply: FastifyReply): void {
    reply.setCookie(ADMIN_COOKIE_NAME, this.#token, this.cookieSettings());
  }
}

export type AdminOnRequestHook = (
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<FastifyReply | undefined>;

/**
 * The protected-plugin `onRequest` guard. It runs before body parsing, schema
 * validation and handlers, so anonymous malformed or oversized input never
 * reaches a parser. The management link at the admin root sets the Cookie and
 * answers 302 to the token-free address; an invalid query token continues to
 * the ordinary Cookie/bearer check.
 */
export function createAdminOnRequestHook(authenticator: AdminAuthenticator): AdminOnRequestHook {
  return async (request, reply) => {
    const url = new URL(request.url, 'http://localhost');
    if (
      url.pathname === authenticator.adminRoot &&
      (request.method === 'GET' || request.method === 'HEAD') &&
      url.searchParams.has('token')
    ) {
      const candidate = url.searchParams.get('token') ?? '';
      if (authenticator.matchesToken(candidate)) {
        const redirect = url.searchParams;
        redirect.delete('token');
        const remaining = redirect.toString();
        const location =
          remaining === '' ? authenticator.adminRoot : `${authenticator.adminRoot}?${remaining}`;
        authenticator.setLoginCookie(reply);
        reply.redirect(location, 302);
        return reply;
      }
    }
    if (!authenticator.isAuthorized(request)) {
      reply.code(401).send({
        statusCode: 401,
        error: 'Unauthorized',
        message: 'unauthorized',
      });
      return reply;
    }
    return undefined;
  };
}
