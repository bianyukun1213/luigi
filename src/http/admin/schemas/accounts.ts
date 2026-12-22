import { Type, type Static } from '@sinclair/typebox';

import {
  DELIVERY_STATES,
  type DeliveryState as RepositoryDeliveryState,
} from '../../../repository/interface.ts';
import { NonBlankStringSchema } from './common.ts';

/**
 * The silo-account and authorization-flow route schemas (ADR-0041).
 *
 * These declarations own the Accounts request and response shapes. TypeScript
 * resource types below come from the same schemas (`Static`), and the shared
 * account and flow resources are registered once and referenced by `$ref`.
 * Optional account facts stay optional on the wire; a handler may also send
 * an explicit `null` for one of them.
 */

const NullableStringSchema = Type.Union([Type.String(), Type.Null()]);
const NullableNumberSchema = Type.Union([Type.Number(), Type.Null()]);

/** One delivery attempt state, matching the repository's `DeliveryState`. */
export const DeliveryStateSchema = Type.Unsafe<RepositoryDeliveryState>({
  type: 'string',
  enum: [...DELIVERY_STATES],
});

const NullableDeliveryStateSchema = Type.Union([DeliveryStateSchema, Type.Null()]);

/** The stable identity of one silo account. */
const SiloIdentitySchema = Type.Object(
  {
    accountId: Type.String(),
    displayName: Type.String(),
    avatarUrl: Type.Optional(NullableStringSchema),
    profileUrl: Type.Optional(NullableStringSchema),
  },
  { additionalProperties: false },
);

/** One recorded gap in an account's observation coverage. */
const LossWindowSchema = Type.Object(
  {
    from: Type.String(),
    to: Type.String(),
    reason: Type.String(),
  },
  { additionalProperties: false },
);

/**
 * One silo account as the admin JSON API exposes it. The optional poll,
 * delivery, disabled, credential-error and loss-window facts are explicit
 * optional and nullable fields; timestamps are ISO 8601 strings.
 */
export const SiloAccountResourceSchema = Type.Object(
  {
    id: Type.String(),
    extensionId: Type.String(),
    identity: SiloIdentitySchema,
    lastPolledAt: Type.Optional(NullableStringSchema),
    lastDeliveryAt: Type.Optional(NullableStringSchema),
    lastDeliveryState: Type.Optional(NullableDeliveryStateSchema),
    nextPollAt: Type.Optional(NullableStringSchema),
    pollIntervalMs: Type.Optional(NullableNumberSchema),
    disabledAt: Type.Optional(NullableStringSchema),
    disabledReason: Type.Optional(NullableStringSchema),
    credentialError: Type.Optional(NullableStringSchema),
    lossWindows: Type.Optional(Type.Union([Type.Array(LossWindowSchema), Type.Null()])),
    createdAt: Type.String(),
    connected: Type.Boolean(),
  },
  {
    $id: 'SiloAccount',
    title: 'SiloAccount',
    additionalProperties: false,
  },
);

/** A typed reference to the registered shared silo-account resource. */
export const SiloAccountResourceRef = Type.Ref(SiloAccountResourceSchema);

/** The flow lifecycle states the authorization-flow resource can report. */
export const AuthorizationFlowStatusSchema = Type.Union([
  Type.Literal('pending'),
  Type.Literal('completed'),
  Type.Literal('failed'),
]);

/** One OAuth authorization flow resource. */
export const AuthorizationFlowResourceSchema = Type.Object(
  {
    id: Type.String(),
    extensionId: Type.String(),
    status: AuthorizationFlowStatusSchema,
    state: Type.String(),
    redirectUri: Type.String(),
    authorizationUrl: Type.String(),
    account: Type.Optional(SiloAccountResourceRef),
    error: Type.Optional(Type.String()),
  },
  {
    $id: 'AuthorizationFlow',
    title: 'AuthorizationFlow',
    additionalProperties: false,
  },
);

/** A typed reference to the registered shared authorization-flow resource. */
export const AuthorizationFlowResourceRef = Type.Ref(AuthorizationFlowResourceSchema);

/** `GET /api/silo-accounts` */
export const SiloAccountCollectionSchema = Type.Object(
  { items: Type.Array(SiloAccountResourceRef) },
  { additionalProperties: false },
);

/** The silo-account id path parameter for reads and credential disconnects. */
export const SiloAccountParamsSchema = Type.Object(
  { accountId: NonBlankStringSchema },
  { additionalProperties: false },
);

/** `POST /api/silo-accounts`: both closed body strings must be non-blank. */
export const ConnectSiloAccountBodySchema = Type.Object(
  {
    extensionId: NonBlankStringSchema,
    credential: NonBlankStringSchema,
  },
  { additionalProperties: false },
);

/** The authorization-flow id path parameter for flow reads. */
export const AuthorizationFlowParamsSchema = Type.Object(
  { flowId: NonBlankStringSchema },
  { additionalProperties: false },
);

/** `POST /api/authorization-flows`: a closed body with one non-blank string. */
export const StartAuthorizationFlowBodySchema = Type.Object(
  { extensionId: NonBlankStringSchema },
  { additionalProperties: false },
);

const locationHeaderSchema = {
  type: 'string',
  description: 'The admin-root-prefixed `Location` URL of the newly created resource.',
} as const;

/** The 201 account response: the account resource and its `Location` header. */
export const SiloAccountCreatedResponseSchema = {
  ...SiloAccountResourceRef,
  headers: { location: locationHeaderSchema },
};

/** The 201 flow response: the flow resource and its `Location` header. */
export const AuthorizationFlowCreatedResponseSchema = {
  ...AuthorizationFlowResourceRef,
  headers: { location: locationHeaderSchema },
};

export type DeliveryState = Static<typeof DeliveryStateSchema>;
export type SiloAccountResource = Static<typeof SiloAccountResourceSchema>;
export type AuthorizationFlowResource = Static<typeof AuthorizationFlowResourceSchema>;
export type SiloAccountCollection = Static<typeof SiloAccountCollectionSchema>;
export type SiloAccountParams = Static<typeof SiloAccountParamsSchema>;
export type ConnectSiloAccountBody = Static<typeof ConnectSiloAccountBodySchema>;
export type AuthorizationFlowParams = Static<typeof AuthorizationFlowParamsSchema>;
export type StartAuthorizationFlowBody = Static<typeof StartAuthorizationFlowBodySchema>;
