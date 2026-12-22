import { Type, type Static } from '@sinclair/typebox';

import { EmptyQuerySchema } from './common.ts';

/**
 * The Syndication mapping family route schemas (ADR-0041).
 *
 * These declarations own the mapping list and manual-import request and
 * response shapes. The import body accepts the closed object form and the
 * closed bare-array form. URL strings stay plain strings here because the
 * domain mapping parser owns the absolute http(s) grammar, trimming and its
 * one-based entry-indexed messages.
 */

const NullableStringSchema = Type.Union([Type.String(), Type.Null()]);

/** One stored syndication mapping resource with its derived active state. */
export const SyndicationMappingResourceSchema = Type.Object(
  {
    id: Type.String(),
    siloCopyUrl: Type.String(),
    ownSiteUrl: Type.String(),
    manual: Type.Boolean(),
    discovered: Type.Boolean(),
    active: Type.Boolean(),
    createdAt: Type.String(),
    updatedAt: Type.String(),
  },
  {
    $id: 'SyndicationMapping',
    title: 'SyndicationMapping',
    additionalProperties: false,
  },
);

/** A typed reference to the registered shared SyndicationMapping resource component. */
export const SyndicationMappingResourceRef = Type.Ref(SyndicationMappingResourceSchema);

/** One manual mapping-import entry: exactly the two URL strings. */
const MappingImportEntrySchema = Type.Object(
  {
    siloCopyUrl: Type.String(),
    ownSiteUrl: Type.String(),
  },
  { additionalProperties: false },
);

/**
 * `POST /api/syndication-mappings/imports`: either an object with only a
 * `mappings` array or a bare array of closed URL-pair entries.
 */
export const SyndicationMappingImportBodySchema = Type.Union([
  Type.Object(
    { mappings: Type.Array(MappingImportEntrySchema) },
    { additionalProperties: false },
  ),
  Type.Array(MappingImportEntrySchema),
]);

/** `GET /api/syndication-mappings` */
export const SyndicationMappingCollectionSchema = Type.Object(
  {
    items: Type.Array(SyndicationMappingResourceRef),
    activeCount: Type.Integer(),
    lastDiscoveryAt: NullableStringSchema,
  },
  { additionalProperties: false },
);

/** The 200 response of one accepted manual mapping import batch. */
export const SyndicationMappingImportResultSchema = Type.Object(
  {
    imported: Type.Integer(),
    items: Type.Array(SyndicationMappingResourceRef),
  },
  { additionalProperties: false },
);

/** Shared closed query shape for the list and import operations. */
export const SyndicationMappingQuerySchema = EmptyQuerySchema;

export type SyndicationMappingResource = Static<typeof SyndicationMappingResourceSchema>;
export type SyndicationMappingCollection = Static<typeof SyndicationMappingCollectionSchema>;
export type SyndicationMappingImportResult = Static<
  typeof SyndicationMappingImportResultSchema
>;
export type SyndicationMappingImportBody = Static<typeof SyndicationMappingImportBodySchema>;
