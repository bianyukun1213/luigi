import { Type } from '@sinclair/typebox';

/**
 * Shared Admin JSON API schema pieces (ADR-0041).
 *
 * Request objects are closed and strings that must carry a value use the
 * non-blank pattern. The running app has Ajv coercion and additional-property
 * removal disabled, so these declarations reject rather than rewrite input.
 */

/** A string with at least one non-whitespace character. */
export const NonBlankStringSchema = Type.String({ pattern: '\\S' });

/** A string that may explicitly be absent as `null`. */
export const NullableStringSchema = Type.Union([Type.String(), Type.Null()]);

/** A closed query string for an operation that accepts no query keys. */
export const EmptyQuerySchema = Type.Object({}, { additionalProperties: false });

/** A closed, empty JSON body: an empty object is the only accepted shape. */
export const EmptyBodySchema = Type.Object({}, { additionalProperties: false });

/** A 204 response: the status carries no body and declares no content schema. */
export const NoContentResponseSchema = Type.Null();

/** The admin-root-prefixed `Location` header of a 201 creation response. */
export const LocationHeaderSchema = {
  type: 'string',
  description: 'The admin-root-prefixed `Location` URL of the newly created resource.',
} as const;

/** One Ajv validation issue as Fastify's standard validation envelope carries it. */
export const ValidationIssueSchema = Type.Object(
  {
    instancePath: Type.String(),
    schemaPath: Type.String(),
    keyword: Type.String(),
    params: Type.Any(),
    message: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);

/**
 * The one shared error envelope. `statusCode`, `error` and `message` are
 * required; `code` and `validation` appear on framework and validation errors.
 */
export const ErrorEnvelopeSchema = Type.Object(
  {
    statusCode: Type.Integer(),
    error: Type.String(),
    message: Type.String(),
    code: Type.Optional(Type.String()),
    validation: Type.Optional(Type.Array(ValidationIssueSchema)),
  },
  {
    $id: 'ErrorEnvelope',
    title: 'ErrorEnvelope',
    additionalProperties: false,
  },
);

/** A typed reference to the registered shared error envelope component. */
export const ErrorEnvelopeRef = Type.Ref(ErrorEnvelopeSchema);
