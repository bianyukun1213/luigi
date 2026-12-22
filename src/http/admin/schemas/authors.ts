import { Type, type Static } from '@sinclair/typebox';

import { EmptyBodySchema, EmptyQuerySchema, NonBlankStringSchema } from './common.ts';

/**
 * The Authors family route schemas (ADR-0041).
 *
 * These declarations own the Authors request and response shapes. Optional
 * author profile values are explicit nulls; the nested refresh state carries
 * explicit nulls for its absent timestamps and error, and the avatar
 * observation keeps only its declared optional facts.
 */

const NullableStringSchema = Type.Union([Type.String(), Type.Null()]);

/** The persisted refresh bookkeeping one author resource exposes. */
export const AuthorRefreshStateSchema = Type.Object(
  {
    state: Type.Union([
      Type.Literal('never'),
      Type.Literal('scheduled'),
      Type.Literal('retrying'),
      Type.Literal('unavailable'),
    ]),
    lastAttemptAt: NullableStringSchema,
    lastSuccessAt: NullableStringSchema,
    nextDueAt: NullableStringSchema,
    consecutiveFailures: Type.Integer(),
    lastError: NullableStringSchema,
    unavailableAt: NullableStringSchema,
  },
  { additionalProperties: false },
);

/** One recorded author resource. */
export const AuthorResourceSchema = Type.Object(
  {
    id: Type.String(),
    extensionId: Type.String(),
    authorNativeId: Type.String(),
    authorIdentity: Type.String(),
    displayName: NullableStringSchema,
    handle: NullableStringSchema,
    profileUrl: NullableStringSchema,
    avatarUrl: NullableStringSchema,
    avatarVersion: Type.Integer(),
    refresh: AuthorRefreshStateSchema,
    createdAt: Type.String(),
    updatedAt: Type.String(),
  },
  {
    $id: 'Author',
    title: 'Author',
    additionalProperties: false,
  },
);

/** A typed reference to the registered shared Author resource component. */
export const AuthorResourceRef = Type.Ref(AuthorResourceSchema);

/** What one refresh did to the author's avatar lifecycle. */
const AuthorAvatarObservationSchema = Type.Object(
  {
    outcome: Type.Union([
      Type.Literal('enqueued'),
      Type.Literal('kept'),
      Type.Literal('cancelled'),
      Type.Literal('discarded'),
      Type.Literal('none'),
      Type.Literal('skipped'),
    ]),
    mode: Type.Optional(
      Type.Union([Type.Literal('download'), Type.Literal('upload')]),
    ),
    jobId: Type.Optional(Type.String()),
    version: Type.Optional(Type.Integer()),
    reason: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

/** One refresh result with the updated author resource. */
export const AuthorRefreshResultSchema = Type.Object(
  {
    ok: Type.Boolean(),
    outcome: Type.Union([
      Type.Literal('updated'),
      Type.Literal('unchanged'),
      Type.Literal('unavailable'),
      Type.Literal('failed'),
      Type.Literal('rejected'),
    ]),
    trigger: Type.Union([Type.Literal('manual'), Type.Literal('scheduled')]),
    extensionId: Type.String(),
    authorId: Type.String(),
    authorNativeId: Type.String(),
    authorIdentity: Type.String(),
    updatedPages: Type.Integer(),
    profileChanged: Type.Boolean(),
    avatar: AuthorAvatarObservationSchema,
    reason: NullableStringSchema,
    author: AuthorResourceRef,
  },
  {
    $id: 'AuthorRefreshResult',
    title: 'AuthorRefreshResult',
    additionalProperties: false,
  },
);

/** A typed reference to the registered shared refresh-result component. */
export const AuthorRefreshResultRef = Type.Ref(AuthorRefreshResultSchema);

/** `GET /api/authors` */
export const AuthorCollectionSchema = Type.Object(
  { items: Type.Array(AuthorResourceRef) },
  { additionalProperties: false },
);

/** `GET /api/authors`: the extension filter is optional, single and non-blank. */
export const AuthorsListQuerySchema = Type.Object(
  { extensionId: Type.Optional(NonBlankStringSchema) },
  { additionalProperties: false },
);

/** The author id path parameter for reads and refresh triggers. */
export const AuthorParamsSchema = Type.Object(
  { authorId: NonBlankStringSchema },
  { additionalProperties: false },
);

/** `POST /api/authors/{authorId}/refreshes`: a closed empty object. */
export const AuthorRefreshBodySchema = EmptyBodySchema;

/** Shared closed query shape for the item read and refresh operations. */
export const AuthorQuerySchema = EmptyQuerySchema;

export type AuthorRefreshState = Static<typeof AuthorRefreshStateSchema>;
export type AuthorResource = Static<typeof AuthorResourceSchema>;
export type AuthorCollection = Static<typeof AuthorCollectionSchema>;
export type AuthorRefreshResult = Static<typeof AuthorRefreshResultSchema>;
export type AuthorsListQuery = Static<typeof AuthorsListQuerySchema>;
export type AuthorParams = Static<typeof AuthorParamsSchema>;
