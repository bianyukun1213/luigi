import type { FastifyInstance } from 'fastify';

import type { AdminRouteContext } from './context.ts';

/**
 * The Authors JSON family (ticket 37): list recorded authors with the existing
 * extension / legacy extensionId filter fallback, and trigger one manual
 * author refresh. Request shape validation lives in the JSON schema; trimming,
 * reference interpretation, extension lookup and domain validation stay in
 * the application.
 */

interface AuthorsListQuery {
  readonly extension?: string | readonly string[];
  readonly extensionId?: string | readonly string[];
}

interface AuthorRefreshBody {
  readonly extensionId: string;
  readonly author: string;
}

export function registerAuthorsRoutes(
  plugin: FastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin } = context;

  plugin.get<{ Querystring: AuthorsListQuery }>('/api/authors', async (request) => {
    const authors = await admin.listAuthorViews(authorFilter(request.query));
    return { count: authors.length, authors };
  });

  plugin.post<{ Body: AuthorRefreshBody }>(
    '/api/authors/refresh',
    {
      schema: {
        body: {
          type: 'object',
          required: ['extensionId', 'author'],
          properties: {
            extensionId: { type: 'string' },
            author: { type: 'string' },
          },
        },
      },
    },
    async (request) =>
      admin.refreshAuthorByReference(request.body.extensionId, request.body.author),
  );
}

/**
 * Fastify may represent a repeated query key as an array. The old listing read
 * one value: `extension` when present, otherwise the legacy `extensionId`, with
 * the first submitted value winning. Absence stays `undefined`; a present empty
 * value stays `''` so the application can reject it as blank.
 */
function authorFilter(query: AuthorsListQuery): string | undefined {
  const raw = query.extension !== undefined ? query.extension : query.extensionId;
  return firstValue(raw);
}

function firstValue(value: string | readonly string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : value?.[0];
}
