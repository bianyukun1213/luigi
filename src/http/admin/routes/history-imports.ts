import { HISTORY_IMPORT_COLLECTION } from '../../../extensions/history-import-names.ts';
import { HISTORY_IMPORT_MAX_COMPRESSED_BYTES } from '../../../extensions/history-import-runtime.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import { AdminHttpError } from '../errors.ts';
import {
  HistoryImportCommitBodySchema,
  HistoryImportCommitResponses,
  HistoryImportParamsSchema,
  HistoryImportQuerySchema,
  HistoryImportReadResponses,
  HistoryImportUploadQuerySchema,
  HistoryImportUploadResponses,
  historyImportUploadSwaggerTransform,
} from '../schemas/history-imports.ts';
import type {
  AdminHistoryImportCommittedResource,
  AdminHistoryImportPreviewResource,
  AdminHistoryImportResource,
} from '../history-imports.ts';
import {
  historyImportCommittedResourceJson,
  historyImportPreviewResourceJson,
  historyImportResourceJson,
} from '../views/history-imports.ts';
import type { AdminRouteContext } from './context.ts';

const ZIP_MEDIA_TYPE = /^application\/zip(?:\s*;.*)?$/i;

/**
 * The history import family: the raw ZIP upload creates an in-memory preview,
 * GET reads it and the commits subresource performs the one-shot commit.
 * Authentication stays in the protected plugin's onRequest hook, ahead of the
 * raw body parser and its 64 MiB request limit.
 *
 * The route schemas (ticket 79, ADR-0041) own the request and response shapes:
 * the optional single `accountId` upload query, non-blank import ids, closed
 * empty queries and commit body, every contractual error envelope and the
 * preview, committed and summary resources. The upload keeps its raw ZIP
 * content-type parser, compressed body limit, archive checks and 415 domain
 * check; its application/zip request media type is declared to OpenAPI through
 * route Swagger metadata without attaching JSON schema validation to bytes.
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

  plugin.post(
    collectionPath,
    {
      bodyLimit: HISTORY_IMPORT_MAX_COMPRESSED_BYTES,
      config: {
        swaggerTransform: historyImportUploadSwaggerTransform,
      },
      schema: {
        tags: ['History imports'],
        summary: 'Create a history import preview',
        description:
          'Validates a raw history bundle ZIP archive as application/zip, holds its parsed ' +
          'snapshot as an in-memory preview for ten minutes and returns the preview resource ' +
          'with an admin-root-prefixed Location header. An optional single accountId selects ' +
          'the connected importing account; an absent one uses the sole connected account of ' +
          'the importing extension. A blank accountId, a bad account binding, an invalid ' +
          'archive or an archive budget failure answers 400 or 413, an unknown account ' +
          'answers 404, another media type answers 415 and an oversize body answers 413.',
        operationId: 'createHistoryImport',
        querystring: HistoryImportUploadQuerySchema,
        response: HistoryImportUploadResponses,
      },
    },
    async (request, reply): Promise<AdminHistoryImportPreviewResource> => {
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
      const resource = await admin.createHistoryImport({
        ...(rawAccountId === undefined ? {} : { accountId: rawAccountId }),
        zipBytes: request.body,
      });
      reply.code(201);
      reply.header(
        'location',
        `${adminRoot}${collectionPath}/${encodeURIComponent(resource.id)}`,
      );
      return historyImportPreviewResourceJson(resource);
    },
  );

  plugin.get(
    `${collectionPath}/:importId`,
    {
      schema: {
        tags: ['History imports'],
        summary: 'Read a history import preview or committed import',
        description:
          'Returns the still-live preview resource or the committed resource for an import ' +
          'id. An unknown id or an expired preview answers 404.',
        operationId: 'getHistoryImport',
        params: HistoryImportParamsSchema,
        querystring: HistoryImportQuerySchema,
        response: HistoryImportReadResponses,
      },
    },
    async (request): Promise<AdminHistoryImportResource> =>
      historyImportResourceJson(admin.getHistoryImport(request.params.importId)),
  );

  plugin.post(
    `${collectionPath}/:importId/commits`,
    {
      schema: {
        tags: ['History imports'],
        summary: 'Commit a history import preview',
        description:
          'Commits one preview once against the current state and returns the committed ' +
          'resource with the actual created, skipped, blocked, ignored, source-page and ' +
          'target counts. An absent body or an empty object is accepted. An unknown or expired ' +
          'import answers 404; a repeated or concurrent commit or an account that is no longer ' +
          'connected answers 409.',
        operationId: 'commitHistoryImport',
        params: HistoryImportParamsSchema,
        querystring: HistoryImportQuerySchema,
        body: HistoryImportCommitBodySchema,
        response: HistoryImportCommitResponses,
      },
      // A request with neither body nor content type reaches the schema as an
      // absent body; an empty commit body is the schema's empty object.
      preValidation: async (request) => {
        if (request.body === undefined) request.body = {};
      },
    },
    async (request): Promise<AdminHistoryImportCommittedResource> =>
      historyImportCommittedResourceJson(
        await admin.commitHistoryImport(request.params.importId),
      ),
  );
}
