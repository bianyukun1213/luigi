import { Type, type Static } from '@sinclair/typebox';
import type { FastifySchema } from 'fastify';

import {
  EmptyBodySchema,
  EmptyQuerySchema,
  ErrorEnvelopeRef,
  LocationHeaderSchema,
  NonBlankStringSchema,
} from '../../../extension/interface.ts';

/**
 * The history-import family route schemas (ADR-0041).
 *
 * These declarations own the preview-upload, read and commit request and
 * response shapes. Preview and committed resources are discriminated by their
 * literal `status`; the live read answers with either resource. Every summary
 * counter is required and every nullable range fact is an explicit union with
 * `null`. The raw ZIP bytes keep their own `application/zip` content-type
 * parser and compressed body limit, so the upload declares its request media
 * type to OpenAPI without attaching JSON schema validation to the Buffer.
 */

const NullableIntegerSchema = Type.Union([Type.Integer(), Type.Null()]);

/** The requested post and time window carried unchanged from the bundle manifest. */
export const HistoryImportRequestedRangeSchema = Type.Object(
  {
    since: NullableIntegerSchema,
    until: NullableIntegerSchema,
    minPostId: NullableIntegerSchema,
    maxPostId: NullableIntegerSchema,
  },
  { additionalProperties: false },
);

/** The post and time coverage the validated bundle actually contains. */
export const HistoryImportCoverageSchema = Type.Object(
  {
    complete: Type.Boolean(),
    oldestPostId: NullableIntegerSchema,
    newestPostId: NullableIntegerSchema,
    oldestPostAt: NullableIntegerSchema,
    newestPostAt: NullableIntegerSchema,
  },
  { additionalProperties: false },
);

/** The request and coverage range facts reported by a preview. */
export const HistoryImportRangeCoverageSchema = Type.Object(
  {
    requested: HistoryImportRequestedRangeSchema,
    coverage: HistoryImportCoverageSchema,
  },
  { additionalProperties: false },
);

/** Counts of the bundle authors' avatar states and distinct content-addressed files. */
export const HistoryImportAvatarAvailabilitySchema = Type.Object(
  {
    available: Type.Integer(),
    none: Type.Integer(),
    unavailable: Type.Integer(),
    files: Type.Integer(),
  },
  { additionalProperties: false },
);

/**
 * The work an import would perform, or did perform, against the state at the
 * time it ran. Preview reports the planned counts; commit reports actual ones.
 */
export const HistoryImportOutcomesSchema = Type.Object(
  {
    new: Type.Integer(),
    updated: Type.Integer(),
    unchanged: Type.Integer(),
    ignored: Type.Integer(),
    refusedNotPublic: Type.Integer(),
    refusedBlocklist: Type.Integer(),
    siloPosts: Type.Integer(),
    sourcePages: Type.Integer(),
    targets: Type.Integer(),
    requeuedTargets: Type.Integer(),
  },
  {
    $id: 'HistoryImportOutcomes',
    title: 'HistoryImportOutcomes',
    additionalProperties: false,
  },
);

/** The facts the validated bundle snapshot carries into both resource states. */
export const HistoryImportBundleSchema = Type.Object(
  {
    messages: Type.Integer(),
    threads: Type.Integer(),
    recognizedPosts: Type.Integer(),
    directComments: Type.Integer(),
    automaticForwardRoots: Type.Integer(),
    nestedReplies: Type.Integer(),
    rangeCoverage: HistoryImportRangeCoverageSchema,
    avatarAvailability: HistoryImportAvatarAvailabilitySchema,
  },
  {
    $id: 'HistoryImportBundle',
    title: 'HistoryImportBundle',
    additionalProperties: false,
  },
);

/** The one summary shape shared by previewed and committed imports. */
export const HistoryImportSummarySchema = Type.Object(
  {
    outcomes: HistoryImportOutcomesSchema,
    bundle: HistoryImportBundleSchema,
  },
  {
    $id: 'HistoryImportSummary',
    title: 'HistoryImportSummary',
    additionalProperties: false,
  },
);

export const HistoryImportSummaryRef = Type.Ref(HistoryImportSummarySchema);

/** The JSON resource returned when a history bundle becomes a preview. */
export const HistoryImportPreviewResourceSchema = Type.Object(
  {
    id: Type.String(),
    accountId: Type.String(),
    status: Type.Literal('previewed'),
    expiresAt: Type.String(),
    summary: HistoryImportSummaryRef,
  },
  {
    $id: 'HistoryImportPreview',
    title: 'HistoryImportPreview',
    additionalProperties: false,
  },
);

/** A typed reference to the registered preview import resource. */
export const HistoryImportPreviewResourceRef = Type.Ref(HistoryImportPreviewResourceSchema);

/** The JSON resource returned after a successful one-shot commit. */
export const HistoryImportCommittedResourceSchema = Type.Object(
  {
    id: Type.String(),
    accountId: Type.String(),
    status: Type.Literal('committed'),
    summary: HistoryImportSummaryRef,
  },
  {
    $id: 'HistoryImportCommitted',
    title: 'HistoryImportCommitted',
    additionalProperties: false,
  },
);

/** A typed reference to the registered committed import resource. */
export const HistoryImportCommittedResourceRef = Type.Ref(
  HistoryImportCommittedResourceSchema,
);

/**
 * The live read resource: a still-previewed import or the one committed
 * import, discriminated by its `status` literal.
 */
export const HistoryImportResourceSchema = Type.Union([
  HistoryImportPreviewResourceRef,
  HistoryImportCommittedResourceRef,
]);

/** The 201 upload response: the preview resource and its `Location` header. */
export const HistoryImportPreviewCreatedResponseSchema = {
  ...HistoryImportPreviewResourceRef,
  headers: { location: LocationHeaderSchema },
};

/**
 * `POST /api/<history-import-collection>?accountId=...`: an optional single account id.
 * It stays a plain string so a present blank value reaches the account-binding
 * owner and keeps its documented domain 400 message.
 */
export const HistoryImportUploadQuerySchema = Type.Object(
  { accountId: Type.Optional(Type.String()) },
  { additionalProperties: false },
);

/** The import id path parameter for live reads and commit triggers. */
export const HistoryImportParamsSchema = Type.Object(
  { importId: NonBlankStringSchema },
  { additionalProperties: false },
);

/** Shared closed query shape for live reads and commit triggers. */
export const HistoryImportQuerySchema = EmptyQuerySchema;

/** The commit subresource's closed empty body shape. */
export const HistoryImportCommitBodySchema = EmptyBodySchema;

/** The media type the raw history-import upload accepts and documents. */
export const HISTORY_IMPORT_UPLOAD_MEDIA_TYPE = 'application/zip';

/**
 * The OpenAPI-only request body schema for the raw ZIP upload. It is attached
 * through the route's Swagger transform, so Fastify never compiles it as an
 * Ajv validator for the Buffer produced by the content-type parser.
 */
export const HistoryImportUploadMediaSchema = {
  type: 'string',
  format: 'binary',
  description:
    'Raw history bundle ZIP archive bytes. The route keeps its application/zip ' +
    'content-type parser and 64 MiB compressed body limit.',
} as const;

/**
 * Swagger route metadata that declares the raw upload's request media type in
 * the generated OpenAPI document. The running app never registers Swagger, so
 * this transform only shapes static documentation.
 */
export function historyImportUploadSwaggerTransform(input: {
  readonly schema: FastifySchema;
  readonly url: string;
}): { readonly schema: FastifySchema; readonly url: string } {
  const schema = {
    ...(input.schema as Record<string, unknown>),
    body: {
      content: {
        [HISTORY_IMPORT_UPLOAD_MEDIA_TYPE]: {
          schema: HistoryImportUploadMediaSchema,
        },
      },
    },
  };
  return {
    schema: schema as FastifySchema,
    url: input.url,
  };
}

/** Shared error responses for the upload operation. */
export const HistoryImportUploadResponses = {
  201: HistoryImportPreviewCreatedResponseSchema,
  400: ErrorEnvelopeRef,
  401: ErrorEnvelopeRef,
  404: ErrorEnvelopeRef,
  413: ErrorEnvelopeRef,
  415: ErrorEnvelopeRef,
  default: ErrorEnvelopeRef,
} as const;

/** Shared error responses for the live read operation. */
export const HistoryImportReadResponses = {
  200: HistoryImportResourceSchema,
  400: ErrorEnvelopeRef,
  401: ErrorEnvelopeRef,
  404: ErrorEnvelopeRef,
  default: ErrorEnvelopeRef,
} as const;

/** Shared error responses for the one-shot commit operation. */
export const HistoryImportCommitResponses = {
  200: HistoryImportCommittedResourceRef,
  400: ErrorEnvelopeRef,
  401: ErrorEnvelopeRef,
  404: ErrorEnvelopeRef,
  409: ErrorEnvelopeRef,
  413: ErrorEnvelopeRef,
  415: ErrorEnvelopeRef,
  default: ErrorEnvelopeRef,
} as const;

export type HistoryImportRangeCoverage = Static<typeof HistoryImportRangeCoverageSchema>;
export type HistoryImportAvatarAvailability = Static<
  typeof HistoryImportAvatarAvailabilitySchema
>;
export type HistoryImportOutcomes = Static<typeof HistoryImportOutcomesSchema>;
export type HistoryImportBundle = Static<typeof HistoryImportBundleSchema>;
export type HistoryImportSummary = Static<typeof HistoryImportSummarySchema>;
export type HistoryImportPreviewResource = Static<
  typeof HistoryImportPreviewResourceSchema
>;
export type HistoryImportCommittedResource = Static<
  typeof HistoryImportCommittedResourceSchema
>;
export type HistoryImportResource = Static<typeof HistoryImportResourceSchema>;
export type HistoryImportUploadQuery = Static<typeof HistoryImportUploadQuerySchema>;
export type HistoryImportParams = Static<typeof HistoryImportParamsSchema>;
