import { authorRefreshStatus } from '../../core/author-refresh.ts';
import type {
  AuthorAvatarObservation,
  AuthorRefreshOutcome,
  AuthorRefreshSummary,
  AuthorRefreshTrigger,
} from '../../core/author-refresh.ts';
import type { AuthorRecord } from '../../repository/interface.ts';

/**
 * The Authors JSON family's view types and pure record-to-JSON mappers,
 * shared by the protected Fastify routes and the temporary legacy bridge.
 */

/** The refresh state one author entry exposes alongside its current profile. */
export interface AdminAuthorRefreshView {
  readonly state: 'never' | 'scheduled' | 'retrying' | 'unavailable';
  readonly lastAttemptAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly nextDueAt: string | null;
  readonly consecutiveFailures: number;
  readonly lastError: string | null;
  readonly unavailableAt: string | null;
}

/**
 * One author in the admin JSON listing: only the current stored profile
 * values (including the uploaded avatar URL and version), the stable ids, the
 * record timestamps and the refresh state. No alias history exists.
 */
export interface AdminAuthorView {
  readonly id: string;
  readonly extensionId: string;
  readonly authorNativeId: string;
  readonly authorIdentity: string;
  readonly displayName: string | null;
  readonly handle: string | null;
  readonly profileUrl: string | null;
  readonly avatarUrl: string | null;
  readonly avatarVersion: number;
  readonly refresh: AdminAuthorRefreshView;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** The response body of `POST /api/authors/refresh`, one refresh's summary. */
export interface AdminAuthorRefreshResponse {
  readonly ok: boolean;
  readonly outcome: AuthorRefreshOutcome;
  readonly trigger: AuthorRefreshTrigger;
  readonly extensionId: string;
  readonly authorId: string;
  readonly authorNativeId: string;
  readonly authorIdentity: string;
  readonly updatedPages: number;
  readonly profileChanged: boolean;
  readonly avatar: AuthorAvatarObservation;
  readonly reason: string | null;
  readonly author: AdminAuthorView;
}

/** The Authors JSON listing response body. */
export interface AdminAuthorListView {
  readonly count: number;
  readonly authors: AdminAuthorView[];
}

export function adminAuthorView(author: AuthorRecord): AdminAuthorView {
  return {
    id: author.id,
    extensionId: author.extensionId,
    authorNativeId: author.authorNativeId,
    authorIdentity: author.authorIdentity,
    displayName: author.displayName ?? null,
    handle: author.handle ?? null,
    profileUrl: author.profileUrl ?? null,
    avatarUrl: author.avatarUrl ?? null,
    avatarVersion: author.avatarVersion,
    refresh: {
      state: authorRefreshStatus(author),
      lastAttemptAt: author.refresh.lastAttemptAt?.toISOString() ?? null,
      lastSuccessAt: author.refresh.lastSuccessAt?.toISOString() ?? null,
      nextDueAt: author.refresh.nextDueAt?.toISOString() ?? null,
      consecutiveFailures: author.refresh.consecutiveFailures,
      lastError: author.refresh.lastError ?? null,
      unavailableAt: author.refresh.unavailableAt?.toISOString() ?? null,
    },
    createdAt: author.createdAt.toISOString(),
    updatedAt: author.updatedAt.toISOString(),
  };
}

export function adminAuthorRefreshResponse(
  summary: AuthorRefreshSummary,
  author: AuthorRecord,
): AdminAuthorRefreshResponse {
  return {
    ok: summary.ok,
    outcome: summary.outcome,
    trigger: summary.trigger,
    extensionId: summary.extensionId,
    authorId: summary.authorId,
    authorNativeId: summary.authorNativeId,
    authorIdentity: summary.authorIdentity,
    updatedPages: summary.updatedPages,
    profileChanged: summary.profileChanged,
    avatar: summary.avatar,
    reason: summary.reason ?? null,
    author: adminAuthorView(author),
  };
}
