/**
 * Whether a response body is Fastify's standard request-validation error
 * envelope: status 400 with the validation code and a non-empty list of
 * issues. Shared by the Admin JSON API contract tests.
 */
export function isStandardValidationError(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const record = body as Record<string, unknown>;
  return (
    record['statusCode'] === 400 &&
    record['error'] === 'Bad Request' &&
    record['code'] === 'FST_ERR_VALIDATION' &&
    typeof record['message'] === 'string' &&
    Array.isArray(record['validation']) &&
    record['validation'].length > 0
  );
}
