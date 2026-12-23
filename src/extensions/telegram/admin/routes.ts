import type { TSchema } from '@sinclair/typebox';

import { AdminHttpError } from '../../../extension/interface.ts';
import type {
  ExtensionAdminRouteBehavior,
  ExtensionAdminRouteDeclaration,
  ExtensionAdminRuntimeHost,
} from '../../../extension/interface.ts';
import { TELEGRAM_HISTORY_MAX_COMPRESSED_BYTES } from '../../telegram-history-bundle/zip-reader.ts';
import type {
  AdminHistoryImportCommittedResource,
  AdminHistoryImportCreateInput,
  AdminHistoryImportPreviewResource,
  AdminHistoryImportResource,
} from './history-imports.ts';
import { HistoryImportPreviews } from './history-import-previews.ts';
import {
  HistoryImportCommitBodySchema,
  HistoryImportCommitResponses,
  HistoryImportCommittedResourceSchema,
  HistoryImportCommitSummarySchema,
  HistoryImportParamsSchema,
  HistoryImportPreviewResourceSchema,
  HistoryImportPreviewSummarySchema,
  HistoryImportQuerySchema,
  HistoryImportReadResponses,
  HistoryImportUploadQuerySchema,
  HistoryImportUploadResponses,
  historyImportUploadSwaggerTransform,
} from './schemas.ts';
import {
  historyImportCommittedResourceJson,
  historyImportPreviewResourceJson,
  historyImportResourceJson,
} from './views.ts';

const ZIP_MEDIA_TYPE = /^application\/zip(?:\s*;.*)?$/i;

/** The route path relative to the core-fixed `/api/telegram` namespace. */
const COLLECTION_PATH = '/imports';

/** The preview-store operations the history import routes delegate to. */
export interface TelegramHistoryImportOperations {
  create(input: AdminHistoryImportCreateInput): Promise<AdminHistoryImportPreviewResource>;
  get(importId: string): AdminHistoryImportResource;
  commit(importId: string): Promise<AdminHistoryImportCommittedResource>;
}

/**
 * The reusable TypeBox component schemas the history import routes reference.
 * They travel with the static route declarations and need no runtime host.
 */
export const TELEGRAM_HISTORY_IMPORT_SCHEMAS: readonly TSchema[] = [
  HistoryImportPreviewSummarySchema,
  HistoryImportCommitSummarySchema,
  HistoryImportPreviewResourceSchema,
  HistoryImportCommittedResourceSchema,
];

const createHistoryImportRoute: ExtensionAdminRouteDeclaration = {
  method: 'POST',
  path: COLLECTION_PATH,
  bodyLimit: TELEGRAM_HISTORY_MAX_COMPRESSED_BYTES,
  rawBody: {
    mediaType: 'application/zip',
    bodyLimit: TELEGRAM_HISTORY_MAX_COMPRESSED_BYTES,
  },
  swaggerTransform: historyImportUploadSwaggerTransform,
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
};

const readHistoryImportRoute: ExtensionAdminRouteDeclaration = {
  method: 'GET',
  path: `${COLLECTION_PATH}/:importId`,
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
};

const commitHistoryImportRoute: ExtensionAdminRouteDeclaration = {
  method: 'POST',
  path: `${COLLECTION_PATH}/:importId/commits`,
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
};

/** The static history import route declarations, in registration order. */
export const TELEGRAM_HISTORY_IMPORT_ROUTE_DECLARATIONS: readonly ExtensionAdminRouteDeclaration[] =
  [createHistoryImportRoute, readHistoryImportRoute, commitHistoryImportRoute];

/**
 * The Telegram history import family: the raw ZIP upload creates an in-memory
 * preview, GET reads it and the commits subresource performs the one-shot
 * commit. The static declarations above carry the paths, schemas and Swagger
 * metadata; this binding attaches the handlers once for a runtime surface.
 *
 * The route schemas own the request and response shapes: the optional single
 * `accountId` upload query, non-blank import ids, closed empty queries and
 * commit body, every contractual error envelope and the preview, committed and
 * summary resources. The upload keeps its raw ZIP content-type parser,
 * compressed body limit, archive checks and 415 domain check; its
 * application/zip request media type is declared to OpenAPI through route
 * Swagger metadata without attaching JSON schema validation to bytes.
 */
export function bindTelegramHistoryImportRoutes(
  host: ExtensionAdminRuntimeHost,
  operations?: TelegramHistoryImportOperations,
): readonly ExtensionAdminRouteBehavior[] {
  const previews: TelegramHistoryImportOperations =
    operations ??
    new HistoryImportPreviews({
      pipeline: host.pipeline,
      repository: host.repository,
      registry: host.registry,
      ownSites: host.ownSites,
      now: host.now,
    });

  return [
    {
      route: createHistoryImportRoute,
      async handler(request, reply): Promise<AdminHistoryImportPreviewResource> {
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
        const rawAccountId = request.query['accountId'];
        const resource = await previews.create({
          ...(rawAccountId === undefined ? {} : { accountId: String(rawAccountId) }),
          zipBytes: request.body,
        });
        reply.code(201);
        reply.header(
          'location',
          `${host.adminRoot}/api/${host.extensionId}${COLLECTION_PATH}/${encodeURIComponent(resource.id)}`,
        );
        return historyImportPreviewResourceJson(resource);
      },
    },
    {
      route: readHistoryImportRoute,
      handler(request): AdminHistoryImportResource {
        return historyImportResourceJson(previews.get(request.params['importId'] ?? ''));
      },
    },
    {
      route: commitHistoryImportRoute,
      // A request with neither body nor content type reaches the schema as an
      // absent body; an empty commit body is the schema's empty object.
      prepare(request) {
        if (request.body === undefined) request.body = {};
      },
      async handler(request): Promise<AdminHistoryImportCommittedResource> {
        return historyImportCommittedResourceJson(
          await previews.commit(request.params['importId'] ?? ''),
        );
      },
    },
  ];
}
