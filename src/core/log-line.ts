/**
 * The one text shape shared by the terminal and rotating-file transports:
 * `<UTC ISO-8601 timestamp> [<level>] <message>` followed by a space and the
 * safely serialized structured data when data is defined. Transport newlines
 * are added by each transport; this function returns the line body only.
 */

/** The structured data carried from the logger adapter to the shared format. */
export const LOG_DATA: unique symbol = Symbol('luigi.logging.data');
/** The single UTC timestamp generated once per log call for every transport. */
export const LOG_TIMESTAMP: unique symbol = Symbol('luigi.logging.timestamp');

export function formatLogLine(
  level: string,
  message: string,
  data: unknown,
  timestamp: string = new Date().toISOString(),
): string {
  let text: string;
  try {
    text = typeof message === 'string' ? message : String(message);
  } catch {
    text = '[unprintable message]';
  }
  const suffix = data === undefined ? '' : ` ${safeJson(data)}`;
  return `${timestamp} [${level}] ${text}${suffix}`;
}

/**
 * Serialize structured data without letting a logging call throw. JSON is
 * preferred; a value JSON cannot represent falls back to `String()`, matching
 * the terminal writer's historical behavior. An unprintable fallback is
 * replaced by a marker rather than throwing out of a log call.
 */
export function safeJson(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    if (json !== undefined) return json;
  } catch {
    // Fall through to string conversion for BigInt, cycles and throwing toJSON.
  }
  try {
    return String(value);
  } catch {
    return '[unserializable]';
  }
}
