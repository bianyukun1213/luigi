import { Type, type Static } from '@sinclair/typebox';

/**
 * The service-health probe schema (ADR-0041).
 *
 * The probe is the only operation whose success body is a fixed status
 * literal. It is used by one route, so its response schema stays inline
 * rather than becoming a shared `$ref` component.
 */

/** The read-only management probe response: the service is accepting requests. */
export const HealthResponseSchema = Type.Object(
  { status: Type.Literal('ok') },
  { additionalProperties: false },
);

export type HealthResponse = Static<typeof HealthResponseSchema>;
