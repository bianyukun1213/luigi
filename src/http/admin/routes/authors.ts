import { AdminHttpError } from '../errors.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import { ErrorEnvelopeRef } from '../schemas/common.ts';
import {
  AuthorCollectionSchema,
  AuthorParamsSchema,
  AuthorQuerySchema,
  AuthorRefreshBodySchema,
  AuthorRefreshResultRef,
  AuthorResourceRef,
  AuthorsListQuerySchema,
} from '../schemas/authors.ts';
import type {
  AuthorCollection,
  AuthorRefreshResult,
  AuthorResource,
} from '../schemas/authors.ts';
import { renderAuthorsShell } from '../views/authors-shell.ts';
import type { AdminRouteContext } from './context.ts';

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

export function registerAuthorsRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/authors', async (_request, reply) =>
    reply
      .type('text/html; charset=utf-8')
      .send(renderAuthorsShell(adminRoot, admin.navigation?.tabs)),
  );

  plugin.get(
    '/api/authors',
    {
      schema: {
        tags: ['Authors'],
        summary: 'List recorded authors',
        description:
          'Returns recorded authors in deterministic (extensionId, authorNativeId) order, ' +
          'optionally filtered by extensionId. The filter is trimmed by the application.',
        operationId: 'listAuthors',
        querystring: AuthorsListQuerySchema,
        response: {
          200: AuthorCollectionSchema,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (request): Promise<AuthorCollection> => {
      const authors = await admin.listAuthorViews(request.query.extensionId);
      return { items: authors };
    },
  );

  plugin.get(
    '/api/authors/:authorId',
    {
      schema: {
        tags: ['Authors'],
        summary: 'Read one recorded author',
        description: 'Returns one recorded author by its server-issued resource id.',
        operationId: 'getAuthor',
        params: AuthorParamsSchema,
        querystring: AuthorQuerySchema,
        response: {
          200: AuthorResourceRef,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          404: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (request): Promise<AuthorResource> => {
      const author = await admin.getAuthorView(request.params.authorId);
      if (author === undefined) {
        throw new AdminHttpError(404, `no such author: ${request.params.authorId}`);
      }
      return author;
    },
  );

  plugin.post(
    '/api/authors/:authorId/refreshes',
    {
      schema: {
        tags: ['Authors'],
        summary: 'Refresh one recorded author',
        description:
          'Refreshes one recorded author by its server-issued resource id and returns the ' +
          'refresh result with the updated author. Every recorded author answers 200, ' +
          'including an ok:false result with a reason; an unknown author answers 404.',
        operationId: 'refreshAuthor',
        params: AuthorParamsSchema,
        querystring: AuthorQuerySchema,
        body: AuthorRefreshBodySchema,
        response: {
          200: AuthorRefreshResultRef,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          404: ErrorEnvelopeRef,
          413: ErrorEnvelopeRef,
          415: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
      // A request with neither body nor content type reaches the schema as an
      // absent body; an empty refresh body is the schema's empty object.
      preValidation: async (request) => {
        if (request.body === undefined) request.body = {};
      },
    },
    async (request): Promise<AuthorRefreshResult> =>
      admin.refreshAuthor(request.params.authorId),
  );
}
