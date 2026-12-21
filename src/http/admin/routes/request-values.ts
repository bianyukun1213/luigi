/**
 * Luigi's first-value rule for repeated query and URL-encoded form fields.
 *
 * Fastify's query parser may represent a repeated key as an array, and the
 * official URL-encoded form plugin represents a repeated field the same way.
 * The management edges read the first submitted value, so route families
 * normalize at this boundary. Absent and non-string values mean no field; a
 * present empty string stays an empty field.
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

/**
 * Normalize the named fields of a URL-encoded form submission.
 *
 * The form routes keep every named field present for their imperative
 * validation, so an absent or non-string field becomes the empty string while
 * repeated fields keep their first submitted string value.
 */
export function firstRequestFormValues(
  source: unknown,
  names: readonly string[],
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of names) {
    values[name] = firstRequestValue(source, name) ?? '';
  }
  return values;
}
