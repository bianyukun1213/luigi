import { HISTORY_IMPORT_COLLECTION } from '../../../extensions/history-import-names.ts';
import { HISTORY_IMPORT_MAX_COMPRESSED_BYTES } from '../../../extensions/history-import-runtime.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import { AdminHttpError } from '../errors.ts';
import type { AdminRouteContext } from './context.ts';

const ZIP_MEDIA_TYPE = /^application\/zip(?:\s*;.*)?$/i;

/**
 * The history import family: the raw ZIP upload creates an in-memory preview,
 * GET reads it and the commits subresource performs the one-shot commit.
 * Authentication stays in the protected plugin's onRequest hook, ahead of the
 * raw body parser and its 64 MiB request limit.
 */
export function registerHistoryImportRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;
  const collectionPath = `/api/${HISTORY_IMPORT_COLLECTION}`;

  plugin.addContentTypeParser(
    'application/zip',
    { parseAs: 'buffer', bodyLimit: HISTORY_IMPORT_MAX_COMPRESSED_BYTES },
    (_request, body, done) => {
      done(null, body);
    },
  );

  plugin.post<{ Querystring: { accountId?: string } }>(
    collectionPath,
    { bodyLimit: HISTORY_IMPORT_MAX_COMPRESSED_BYTES },
    async (request, reply) => {
      const contentType = request.headers['content-type'];
      if (
        typeof contentType !== 'string' ||
        !ZIP_MEDIA_TYPE.test(contentType.trim()) ||
        !Buffer.isBuffer(request.body)
      ) {
        throw new AdminHttpError(
          415,
          'history import requires an application/zip request body',
        );
      }
      const rawAccountId = request.query.accountId;
      if (rawAccountId !== undefined && typeof rawAccountId !== 'string') {
        throw new AdminHttpError(400, 'accountId must be a single value');
      }
      const resource = await admin.createHistoryImport({
        ...(rawAccountId === undefined ? {} : { accountId: rawAccountId }),
        zipBytes: request.body,
      });
      reply.code(201);
      reply.header(
        'location',
        `${adminRoot}${collectionPath}/${encodeURIComponent(resource.id)}`,
      );
      return resource;
    },
  );

  plugin.get<{ Params: { importId: string } }>(
    `${collectionPath}/:importId`,
    async (request) => admin.getHistoryImport(request.params.importId),
  );

  plugin.post<{ Params: { importId: string } }>(
    `${collectionPath}/:importId/commits`,
    async (request) => admin.commitHistoryImport(request.params.importId),
  );
}
