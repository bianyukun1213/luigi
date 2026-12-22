import { Type, type Static } from '@sinclair/typebox';

import { EmptyQuerySchema, NonBlankStringSchema } from './common.ts';

/**
 * The Blocklist-entry family route schemas (ADR-0041).
 *
 * These declarations own the blocklist request and response shapes. A stored
 * entry exposes its canonical `scope` spelling beside the split extension and
 * channel components. Shape validation covers closed objects and non-blank
 * strings; scope grammar, extension registration and extension-wide support
 * stay with the blocklist service so well-shaped invalid input keeps the
 * domain 400 message.
 */

/** One stored blocklist entry resource. */
export const BlocklistEntryResourceSchema = Type.Object(
  {
    scope: Type.String(),
    extensionId: Type.String(),
    channelKey: Type.String(),
    authorIdentity: Type.String(),
    createdAt: Type.String(),
  },
  {
    $id: 'BlocklistEntry',
    title: 'BlocklistEntry',
    additionalProperties: false,
  },
);

/** A typed reference to the registered shared BlocklistEntry resource component. */
export const BlocklistEntryResourceRef = Type.Ref(BlocklistEntryResourceSchema);

/** `GET /api/blocklist-entries` */
export const BlocklistEntryCollectionSchema = Type.Object(
  { items: Type.Array(BlocklistEntryResourceRef) },
  { additionalProperties: false },
);

/**
 * `GET /api/blocklist-entries?scope={scope}`: the optional filter is one
 * non-blank string. Its grammar stays with the blocklist service.
 */
export const BlocklistEntriesQuerySchema = Type.Object(
  { scope: Type.Optional(NonBlankStringSchema) },
  { additionalProperties: false },
);

/**
 * `POST /api/blocklist-entries`: a closed body with the required raw scope
 * spelling and author identity, both non-blank. Trimming stays in the service.
 */
export const AddBlocklistEntryBodySchema = Type.Object(
  {
    scope: NonBlankStringSchema,
    authorIdentity: NonBlankStringSchema,
  },
  { additionalProperties: false },
);

/**
 * The separately URL-encoded address segments of one entry. Fastify decodes
 * each segment before the handler composes the scope spelling.
 */
export const BlocklistEntryParamsSchema = Type.Object(
  {
    extensionId: NonBlankStringSchema,
    channelKey: NonBlankStringSchema,
    authorIdentity: NonBlankStringSchema,
  },
  { additionalProperties: false },
);

/** Shared closed query shape for the add and remove operations. */
export const BlocklistMutationQuerySchema = EmptyQuerySchema;

const locationHeaderSchema = {
  type: 'string',
  description: 'The admin-root-prefixed `Location` URL of the newly created resource.',
} as const;

/** The 201 add response: the entry resource and its `Location` header. */
export const BlocklistEntryCreatedResponseSchema = {
  ...BlocklistEntryResourceRef,
  headers: { location: locationHeaderSchema },
};

export type BlocklistEntryResource = Static<typeof BlocklistEntryResourceSchema>;
export type BlocklistEntryCollection = Static<typeof BlocklistEntryCollectionSchema>;
export type BlocklistEntriesQuery = Static<typeof BlocklistEntriesQuerySchema>;
export type AddBlocklistEntryBody = Static<typeof AddBlocklistEntryBodySchema>;
export type BlocklistEntryParams = Static<typeof BlocklistEntryParamsSchema>;
