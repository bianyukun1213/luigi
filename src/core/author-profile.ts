import type { AuthorProfile } from '../extension/interface.ts';

/**
 * The three optional text fields that make up one interaction's stored author
 * profile snapshot. Storage records, the pipeline's normalization and the
 * source-page view share this shape; an absent value means the next
 * visible-name fallback applies. Avatar URL and snapshot version stay separate
 * because they belong to the avatar job lifecycle.
 */
export interface AuthorProfileText {
  readonly authorDisplayName?: string;
  readonly authorHandle?: string;
  readonly authorProfileUrl?: string;
}

/**
 * The same three current profile values as stored on an author record, where
 * the field names carry no `author` prefix.
 */
export interface AuthorProfileValues {
  readonly displayName?: string;
  readonly handle?: string;
  readonly profileUrl?: string;
}

function trimmedOrAbsent(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * Trim the optional profile values a silo supplied. An empty value is absent,
 * so a later observation can fill it and the page falls through to the next
 * fallback. The URL is stored as given; the renderer decides whether it is a
 * usable absolute http(s) link.
 */
export function normalizedAuthorProfile(profile: AuthorProfile | undefined): AuthorProfileText {
  const authorDisplayName = trimmedOrAbsent(profile?.displayName);
  const authorHandle = trimmedOrAbsent(profile?.handle);
  const authorProfileUrl = trimmedOrAbsent(profile?.profileUrl);
  return {
    ...(authorDisplayName === undefined ? {} : { authorDisplayName }),
    ...(authorHandle === undefined ? {} : { authorHandle }),
    ...(authorProfileUrl === undefined ? {} : { authorProfileUrl }),
  };
}

/** Whether two snapshots carry the same three text profile values. */
export function sameAuthorProfileText(
  left: AuthorProfileText,
  right: AuthorProfileText,
): boolean {
  return (
    left.authorDisplayName === right.authorDisplayName &&
    left.authorHandle === right.authorHandle &&
    left.authorProfileUrl === right.authorProfileUrl
  );
}

/** Drop the previous snapshot's keys so an absent new value clears them. */
export function withoutAuthorProfile<T extends AuthorProfileText>(
  record: T,
): Omit<T, keyof AuthorProfileText> {
  const { authorDisplayName, authorHandle, authorProfileUrl, ...rest } = record;
  void authorDisplayName;
  void authorHandle;
  void authorProfileUrl;
  return rest;
}

/** Map one observation's trimmed snapshot text onto the author record's field names. */
export function authorProfileFromSnapshot(snapshot: AuthorProfileText): AuthorProfileValues {
  return {
    ...(snapshot.authorDisplayName === undefined ? {} : { displayName: snapshot.authorDisplayName }),
    ...(snapshot.authorHandle === undefined ? {} : { handle: snapshot.authorHandle }),
    ...(snapshot.authorProfileUrl === undefined ? {} : { profileUrl: snapshot.authorProfileUrl }),
  };
}

/**
 * Map an author record's latest text values onto the names one interaction's
 * rendered snapshot carries. Absent values stay absent so the page falls
 * through display name, handle and author identity.
 */
export function authorProfileSnapshot(values: AuthorProfileValues): AuthorProfileText {
  return {
    ...(values.displayName === undefined ? {} : { authorDisplayName: values.displayName }),
    ...(values.handle === undefined ? {} : { authorHandle: values.handle }),
    ...(values.profileUrl === undefined ? {} : { authorProfileUrl: values.profileUrl }),
  };
}

/** Whether an author record already carries exactly these latest profile values. */
export function sameAuthorProfileValues(
  left: AuthorProfileValues,
  right: AuthorProfileValues,
): boolean {
  return (
    left.displayName === right.displayName &&
    left.handle === right.handle &&
    left.profileUrl === right.profileUrl
  );
}

/** Drop the previous latest profile values so an absent new value clears them. */
export function withoutAuthorProfileValues<T extends AuthorProfileValues>(
  record: T,
): Omit<T, keyof AuthorProfileValues> {
  const { displayName, handle, profileUrl, ...rest } = record;
  void displayName;
  void handle;
  void profileUrl;
  return rest;
}
