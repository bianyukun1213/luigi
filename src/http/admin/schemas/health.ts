import { Type, type Static } from '@sinclair/typebox';

/**
 * The service-health probe schema (ADR-0041).
 *
 * The probe answers its fixed status literal and the version read from the
 * running build's package.json. The version is nullable when the manifest is
 * missing or carries no usable string, so the probe stays available. It is
 * used by one route, so its response schema stays inline rather than becoming
 * a shared `$ref` component.
 */

/** The read-only management probe response: acceptance state and build version. */
export const HealthResponseSchema = Type.Object(
  {
    status: Type.Literal('ok'),
    version: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);

export type HealthResponse = Static<typeof HealthResponseSchema>;
