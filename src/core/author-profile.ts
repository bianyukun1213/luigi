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
