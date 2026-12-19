import type { AuthorProfile } from '../extension/interface.ts';

/**
 * One author's three optional text profile values. Author records, profile
 * observations and the mapping helpers below share this one canonical shape;
 * an absent value means the next visible-name fallback applies.
 */
export interface AuthorProfileValues {
  readonly displayName?: string;
  readonly handle?: string;
  readonly profileUrl?: string;
}

type AuthorProfileTextKey<K extends keyof AuthorProfileValues> = `author${Capitalize<K>}`;

/**
 * The same profile values as stored on an interaction snapshot. The field
 * names carry the `author` prefix used by storage records, the pipeline and
 * the source-page view. Avatar URL and snapshot version stay separate because
 * they belong to the avatar job lifecycle.
 */
export type AuthorProfileText = {
  readonly [K in keyof AuthorProfileValues as AuthorProfileTextKey<K>]?: AuthorProfileValues[K];
};

/** The one mapping between author-record keys and interaction-snapshot keys. */
const AUTHOR_PROFILE_FIELDS = [
  ['displayName', 'authorDisplayName'],
  ['handle', 'authorHandle'],
  ['profileUrl', 'authorProfileUrl'],
] as const satisfies readonly (readonly [
  keyof AuthorProfileValues,
  keyof AuthorProfileText,
])[];

type ProfileFieldSide = 'values' | 'snapshot';

function fieldName(
  pair: (typeof AUTHOR_PROFILE_FIELDS)[number],
  side: ProfileFieldSide,
): string {
  return side === 'values' ? pair[0] : pair[1];
}

function trimmedOrAbsent(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function mapProfileFields<Target extends object>(
  source: object,
  sourceSide: ProfileFieldSide,
): Target {
  const mapped: Record<string, unknown> = {};
  const targetSide: ProfileFieldSide = sourceSide === 'values' ? 'snapshot' : 'values';
  for (const pair of AUTHOR_PROFILE_FIELDS) {
    const value = (source as Record<string, unknown>)[fieldName(pair, sourceSide)];
    if (value !== undefined) mapped[fieldName(pair, targetSide)] = value;
  }
  return mapped as Target;
}

function sameProfileFields(
  left: object,
  right: object,
  side: ProfileFieldSide,
): boolean {
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  return AUTHOR_PROFILE_FIELDS.every((pair) => {
    const key = fieldName(pair, side);
    return leftRecord[key] === rightRecord[key];
  });
}

function withoutProfileFields<T extends object, K extends string>(
  record: T,
  side: ProfileFieldSide,
): Omit<T, K> {
  const rest: Record<string, unknown> = { ...(record as Record<string, unknown>) };
  for (const pair of AUTHOR_PROFILE_FIELDS) delete rest[fieldName(pair, side)];
  return rest as Omit<T, K>;
}

/**
 * Trim the optional profile values a silo supplied into the canonical author
 * record shape. An empty value is absent, so a later observation can fill it
 * and the page falls through to the next fallback. The URL is stored as given;
 * the renderer decides whether it is a usable absolute http(s) link.
 */
function normalizedAuthorProfileValues(
  profile: AuthorProfile | undefined,
): AuthorProfileValues {
  const values: Record<string, unknown> = {};
  for (const pair of AUTHOR_PROFILE_FIELDS) {
    const valueKey = pair[0];
    const trimmed = trimmedOrAbsent(profile?.[valueKey]);
    if (trimmed !== undefined) values[valueKey] = trimmed;
  }
  return values as AuthorProfileValues;
}

/**
 * Trim the optional profile values a silo supplied. An empty value is absent,
 * so a later observation can fill it and the page falls through to the next
 * fallback. The URL is stored as given; the renderer decides whether it is a
 * usable absolute http(s) link.
 */
export function normalizedAuthorProfile(profile: AuthorProfile | undefined): AuthorProfileText {
  return authorProfileSnapshot(normalizedAuthorProfileValues(profile));
}

/** Whether two snapshots carry the same three text profile values. */
export function sameAuthorProfileText(
  left: AuthorProfileText,
  right: AuthorProfileText,
): boolean {
  return sameProfileFields(left, right, 'snapshot');
}

/** Drop the previous snapshot's keys so an absent new value clears them. */
export function withoutAuthorProfile<T extends AuthorProfileText>(
  record: T,
): Omit<T, keyof AuthorProfileText> {
  return withoutProfileFields<T, keyof AuthorProfileText>(record, 'snapshot');
}

/** Map one observation's trimmed snapshot text onto the author record's field names. */
export function authorProfileFromSnapshot(snapshot: AuthorProfileText): AuthorProfileValues {
  return mapProfileFields<AuthorProfileValues>(snapshot, 'snapshot');
}

/**
 * Map an author record's latest text values onto the names one interaction's
 * rendered snapshot carries. Absent values stay absent so the page falls
 * through display name, handle and author identity.
 */
export function authorProfileSnapshot(values: AuthorProfileValues): AuthorProfileText {
  return mapProfileFields<AuthorProfileText>(values, 'values');
}

/** Whether an author record already carries exactly these latest profile values. */
export function sameAuthorProfileValues(
  left: AuthorProfileValues,
  right: AuthorProfileValues,
): boolean {
  return sameProfileFields(left, right, 'values');
}

/** Drop the previous latest profile values so an absent new value clears them. */
export function withoutAuthorProfileValues<T extends AuthorProfileValues>(
  record: T,
): Omit<T, keyof AuthorProfileValues> {
  return withoutProfileFields<T, keyof AuthorProfileValues>(record, 'values');
}
