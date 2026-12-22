import { AdminHttpError } from '../errors.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import { renderAuthorsShell } from '../views/authors-shell.ts';
import type { AdminRouteContext } from './context.ts';
import { firstRequestValue } from './request-values.ts';

/**
 * The Authors JSON family (ticket 45): list recorded authors with the
 * `extensionId` filter, read one author by its server-issued resource id and
 * refresh that author through its `refreshes` subresource with an empty body.
 *
 * Request shape validation lives in the JSON schema where applicable; trimming,
 * extension filtering and author id existence stay in the application. The old
 * `extension` query alias and reference lookup (native id, identity, handle)
 * are gone.
 */

interface AuthorsListQuery {
  readonly extensionId?: string | readonly string[];
}

export function registerAuthorsRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/authors', async (_request, reply) =>
    reply.type('text/html; charset=utf-8').send(renderAuthorsShell(adminRoot)),
  );

  plugin.get<{ Querystring: AuthorsListQuery }>('/api/authors', async (request) => {
    const authors = await admin.listAuthorViews(
      firstRequestValue(request.query, 'extensionId'),
    );
    return { items: authors };
  });

  plugin.get<{ Params: { authorId: string } }>(
    '/api/authors/:authorId',
    async (request) => {
      const author = await admin.getAuthorView(request.params.authorId);
      if (author === undefined) {
        throw new AdminHttpError(404, `no such author: ${request.params.authorId}`);
      }
      return author;
    },
  );

  plugin.post<{ Params: { authorId: string } }>(
    '/api/authors/:authorId/refreshes',
    async (request) => admin.refreshAuthor(request.params.authorId),
  );
}
