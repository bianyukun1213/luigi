/**
 * Safe single-segment predicates shared by the extension admin page addresses
 * (ADR-0042) and the extension admin route namespaces.
 *
 * A safe segment is non-empty, never `.` or `..`, and contains no path
 * separator, query or fragment marker, percent escape or whitespace.
 */
export function isSafeAdminPathSegment(value: string): boolean {
  return value !== '' && value !== '.' && value !== '..' && !/[\\/?#%\s]/.test(value);
}
