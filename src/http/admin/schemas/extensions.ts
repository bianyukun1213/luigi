import { Type, type Static } from '@sinclair/typebox';

import { EmptyQuerySchema, NonBlankStringSchema } from './common.ts';

/**
 * The Extensions family route schemas (ADR-0041).
 *
 * These declarations own the Extensions request and response shapes. The
 * credential flow is a closed union of its three declared kinds; optional
 * hints are omitted when absent.
 */

const RedirectCredentialFlowSchema = Type.Object(
  {
    kind: Type.Literal('redirect'),
    startUrl: Type.String(),
    scopes: Type.Readonly(Type.Array(Type.String())),
  },
  { additionalProperties: false },
);

const PasteTokenCredentialFlowSchema = Type.Object(
  {
    kind: Type.Literal('pasteToken'),
    label: Type.String(),
    hint: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const PasteBotTokenCredentialFlowSchema = Type.Object(
  {
    kind: Type.Literal('pasteBotToken'),
    label: Type.String(),
    hint: Type.Optional(Type.String()),
    registrationUrl: Type.String(),
  },
  { additionalProperties: false },
);

/** The credential flow one registered extension declares. */
export const CredentialFlowSchema = Type.Union([
  RedirectCredentialFlowSchema,
  PasteTokenCredentialFlowSchema,
  PasteBotTokenCredentialFlowSchema,
]);

/** One registered extension resource. */
export const ExtensionResourceSchema = Type.Object(
  {
    id: Type.String(),
    displayName: Type.String(),
    credentialFlow: CredentialFlowSchema,
  },
  {
    $id: 'Extension',
    title: 'Extension',
    additionalProperties: false,
  },
);

/** A typed reference to the registered shared Extension resource component. */
export const ExtensionResourceRef = Type.Ref(ExtensionResourceSchema);

/** `GET /api/extensions` */
export const ExtensionCollectionSchema = Type.Object(
  { items: Type.Array(ExtensionResourceRef) },
  { additionalProperties: false },
);

/** The extension id path parameter for `GET /api/extensions/{extensionId}`. */
export const ExtensionParamsSchema = Type.Object(
  { extensionId: NonBlankStringSchema },
  { additionalProperties: false },
);

/** Shared closed query shape for the read operations. */
export const ExtensionQuerySchema = EmptyQuerySchema;

export type CredentialFlowResource = Static<typeof CredentialFlowSchema>;
export type ExtensionResource = Static<typeof ExtensionResourceSchema>;
export type ExtensionCollection = Static<typeof ExtensionCollectionSchema>;
export type ExtensionParams = Static<typeof ExtensionParamsSchema>;
