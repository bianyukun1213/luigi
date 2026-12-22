import { Type, type Static } from '@sinclair/typebox';

import { EmptyQuerySchema } from './common.ts';

/**
 * The own-sites family route schemas (ADR-0041).
 *
 * Own-site items keep their single read-only `domain` field; the configured
 * domain strings stay in the application and are mapped into these items.
 */

/** One read-only own-site resource. */
export const OwnSiteResourceSchema = Type.Object(
  { domain: Type.String() },
  {
    $id: 'OwnSite',
    title: 'OwnSite',
    additionalProperties: false,
  },
);

/** A typed reference to the registered shared OwnSite resource component. */
export const OwnSiteResourceRef = Type.Ref(OwnSiteResourceSchema);

/** `GET /api/own-sites` */
export const OwnSiteCollectionSchema = Type.Object(
  { items: Type.Array(OwnSiteResourceRef) },
  { additionalProperties: false },
);

/** Shared closed query shape for the read operation. */
export const OwnSiteQuerySchema = EmptyQuerySchema;

export type OwnSiteResource = Static<typeof OwnSiteResourceSchema>;
export type OwnSiteCollection = Static<typeof OwnSiteCollectionSchema>;
