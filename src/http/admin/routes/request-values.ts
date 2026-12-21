/**
 * Luigi's first-value rule for repeated query and URL-encoded form fields.
 *
 * Fastify's query parser may represent a repeated key as an array, and the
 * official URL-encoded form plugin represents a repeated field the same way.
 * The management edges read the first submitted value, so migrated route
 * families normalize at this boundary. Absent and non-string values mean no
 * field; a present empty string stays an empty field.
 */
export function firstRequestValue(source: unknown, name: string): string | undefined {
  if (typeof source !== 'object' || source === null || Array.isArray(source)) {
    return undefined;
  }
  const value = (source as Readonly<Record<string, unknown>>)[name];
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const first: unknown = value[0];
    return typeof first === 'string' ? first : undefined;
  }
  return undefined;
}
