import { Type, type Static } from '@sinclair/typebox';

import { INTERACTION_TYPES, type InteractionType } from '../../../core/interaction-types.ts';
import {
  SOURCE_PAGE_STATES,
  SOURCE_PAGE_TOMBSTONE_CAUSES,
  type SourcePageState,
  type SourcePageTombstoneCause,
} from '../../../repository/interface.ts';
import { DeliveryStateSchema } from './accounts.ts';
import {
  EmptyBodySchema,
  EmptyQuerySchema,
  NonBlankStringSchema,
} from './common.ts';

/**
 * The Interactions, examined-interactions, target and source-page route
 * schemas (ADR-0041).
 *
 * These declarations own the interaction family request and response shapes.
 * The nested interaction summary and detail, read-only source page, target,
 * target summary, account label and examined resources are registered once
 * and referenced by `$ref`; optional facts are explicit nulls. TypeScript
 * resource types below come from the same schemas (`Static`).
 */

const NullableStringSchema = Type.Union([Type.String(), Type.Null()]);

/** Which recorded interactions the list shows: one of two exact spellings. */
export const InteractionScopeSchema = Type.Union([
  Type.Literal('default'),
  Type.Literal('all'),
]);

/** The closed interaction-type vocabulary, matching the repository. */
export const InteractionTypeSchema = Type.Unsafe<InteractionType>({
  type: 'string',
  enum: [...INTERACTION_TYPES],
});

/** The live or tombstone state of one source page. */
export const SourcePageStateSchema = Type.Unsafe<SourcePageState>({
  type: 'string',
  enum: [...SOURCE_PAGE_STATES],
});

/** Why one source page became a tombstone. */
export const SourcePageTombstoneCauseSchema = Type.Unsafe<SourcePageTombstoneCause>({
  type: 'string',
  enum: [...SOURCE_PAGE_TOMBSTONE_CAUSES],
});

/** The account labels embedded in an interaction or examined resource. */
export const InteractionAccountResourceSchema = Type.Object(
  {
    extensionId: NullableStringSchema,
    extensionName: NullableStringSchema,
    accountId: NullableStringSchema,
    displayName: NullableStringSchema,
  },
  {
    $id: 'InteractionAccount',
    title: 'InteractionAccount',
    additionalProperties: false,
  },
);

/** A typed reference to the registered account-label resource. */
export const InteractionAccountResourceRef = Type.Ref(InteractionAccountResourceSchema);

/** One target's summary row inside an interaction summary. */
export const TargetSummaryResourceSchema = Type.Object(
  {
    id: Type.String(),
    state: DeliveryStateSchema,
    lastReason: NullableStringSchema,
  },
  {
    $id: 'TargetSummary',
    title: 'TargetSummary',
    additionalProperties: false,
  },
);

/** A typed reference to the registered target-summary resource. */
export const TargetSummaryResourceRef = Type.Ref(TargetSummaryResourceSchema);

/** The read-only source page resource embedded in a detail and returned by tombstone. */
export const SourcePageResourceSchema = Type.Object(
  {
    id: Type.String(),
    interactionId: Type.String(),
    opaqueId: Type.String(),
    state: SourcePageStateSchema,
    tombstoneCause: Type.Union([SourcePageTombstoneCauseSchema, Type.Null()]),
    localPath: Type.String(),
    publicUrl: NullableStringSchema,
    createdAt: Type.String(),
    updatedAt: Type.String(),
  },
  {
    $id: 'SourcePage',
    title: 'SourcePage',
    additionalProperties: false,
  },
);

/** A typed reference to the registered source-page resource. */
export const SourcePageResourceRef = Type.Ref(SourcePageResourceSchema);

/** The complete target resource embedded in a detail and returned by resend. */
export const TargetResourceSchema = Type.Object(
  {
    id: Type.String(),
    sourcePageId: Type.String(),
    targetUrl: Type.String(),
    state: DeliveryStateSchema,
    attempts: Type.Integer(),
    lastAttemptAt: NullableStringSchema,
    nextAttemptAt: NullableStringSchema,
    endpoint: NullableStringSchema,
    statusCode: Type.Union([Type.Integer(), Type.Null()]),
    statusUrl: NullableStringSchema,
    lastReason: NullableStringSchema,
    lastError: NullableStringSchema,
    createdAt: Type.String(),
    updatedAt: Type.String(),
    reasonText: Type.String(),
    resendable: Type.Boolean(),
    resendLabel: NullableStringSchema,
  },
  {
    $id: 'Target',
    title: 'Target',
    additionalProperties: false,
  },
);

/** A typed reference to the registered target resource. */
export const TargetResourceRef = Type.Ref(TargetResourceSchema);

const interactionSummaryFields = {
  id: Type.String(),
  type: InteractionTypeSchema,
  authorIdentity: Type.String(),
  siloItemId: Type.String(),
  body: Type.String(),
  excerpt: Type.String(),
  siloPermalink: NullableStringSchema,
  publishedAt: Type.String(),
  gone: Type.Boolean(),
  goneAt: NullableStringSchema,
  account: Type.Union([InteractionAccountResourceRef, Type.Null()]),
  targets: Type.Array(TargetSummaryResourceRef),
};

/** One interaction row in the Interactions list collection. */
export const InteractionSummaryResourceSchema = Type.Object(interactionSummaryFields, {
  $id: 'InteractionSummary',
  title: 'InteractionSummary',
  additionalProperties: false,
});

/** A typed reference to the registered interaction-summary resource. */
export const InteractionSummaryResourceRef = Type.Ref(InteractionSummaryResourceSchema);

/** One link recorded on an interaction. */
const InteractionLinkSchema = Type.Object(
  {
    url: Type.String(),
    role: Type.String(),
  },
  { additionalProperties: false },
);

const { targets: _summaryTargets, ...interactionDetailSummaryFields } =
  interactionSummaryFields;
void _summaryTargets;

/** One interaction's detail resource, embedding its read-only page and targets. */
export const InteractionDetailResourceSchema = Type.Object(
  {
    ...interactionDetailSummaryFields,
    links: Type.Array(InteractionLinkSchema),
    sourcePage: Type.Union([SourcePageResourceRef, Type.Null()]),
    targets: Type.Array(TargetResourceRef),
    createdAt: Type.String(),
    updatedAt: Type.String(),
  },
  {
    $id: 'InteractionDetail',
    title: 'InteractionDetail',
    additionalProperties: false,
  },
);

/** A typed reference to the registered interaction-detail resource. */
export const InteractionDetailResourceRef = Type.Ref(InteractionDetailResourceSchema);

/** One examined-without-a-Webmention resource. */
export const ExaminedInteractionResourceSchema = Type.Object(
  {
    siloAccountId: Type.String(),
    siloItemId: Type.String(),
    type: InteractionTypeSchema,
    authorIdentity: NullableStringSchema,
    channelScope: NullableStringSchema,
    body: NullableStringSchema,
    excerpt: NullableStringSchema,
    reason: Type.String(),
    examinedAt: Type.String(),
    account: Type.Union([InteractionAccountResourceRef, Type.Null()]),
  },
  {
    $id: 'ExaminedInteraction',
    title: 'ExaminedInteraction',
    additionalProperties: false,
  },
);

/** A typed reference to the registered examined-interaction resource. */
export const ExaminedInteractionResourceRef = Type.Ref(ExaminedInteractionResourceSchema);

/** `GET /api/interactions` */
export const InteractionCollectionSchema = Type.Object(
  {
    items: Type.Array(InteractionSummaryResourceRef),
    scope: InteractionScopeSchema,
  },
  { additionalProperties: false },
);

/** `GET /api/examined-interactions` */
export const ExaminedInteractionCollectionSchema = Type.Object(
  { items: Type.Array(ExaminedInteractionResourceRef) },
  { additionalProperties: false },
);

/** `GET /api/interactions`: the optional scope is one of the two exact spellings. */
export const InteractionsListQuerySchema = Type.Object(
  { scope: Type.Optional(InteractionScopeSchema) },
  { additionalProperties: false },
);

/** The interaction id path parameter for the detail read. */
export const InteractionParamsSchema = Type.Object(
  { interactionId: NonBlankStringSchema },
  { additionalProperties: false },
);

/** The target id path parameter for the resend subresource. */
export const TargetParamsSchema = Type.Object(
  { targetId: NonBlankStringSchema },
  { additionalProperties: false },
);

/** The source-page id path parameter for the tombstone operation. */
export const SourcePageParamsSchema = Type.Object(
  { pageId: NonBlankStringSchema },
  { additionalProperties: false },
);

/** Shared closed query shape for the examined read, resend and tombstone operations. */
export const InteractionQuerySchema = EmptyQuerySchema;

/** `POST /api/targets/{targetId}/resends`: a closed empty object. */
export const TargetResendBodySchema = EmptyBodySchema;

export type InteractionScope = Static<typeof InteractionScopeSchema>;
export type InteractionAccountResource = Static<typeof InteractionAccountResourceSchema>;
export type TargetSummaryResource = Static<typeof TargetSummaryResourceSchema>;
export type SourcePageResource = Static<typeof SourcePageResourceSchema>;
export type TargetResource = Static<typeof TargetResourceSchema>;
export type InteractionSummaryResource = Static<typeof InteractionSummaryResourceSchema>;
export type InteractionDetailResource = Static<typeof InteractionDetailResourceSchema>;
export type ExaminedInteractionResource = Static<typeof ExaminedInteractionResourceSchema>;
export type InteractionCollection = Static<typeof InteractionCollectionSchema>;
export type ExaminedInteractionCollection = Static<typeof ExaminedInteractionCollectionSchema>;
export type InteractionsListQuery = Static<typeof InteractionsListQuerySchema>;
export type InteractionParams = Static<typeof InteractionParamsSchema>;
export type TargetParams = Static<typeof TargetParamsSchema>;
export type SourcePageParams = Static<typeof SourcePageParamsSchema>;
