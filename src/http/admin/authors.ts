import { authorRefreshStatus } from '../../core/author-refresh.ts';
import type { AuthorRefreshSummary } from '../../core/author-refresh.ts';
import type { AuthorRecord } from '../../repository/interface.ts';
import type {
  AuthorCollection,
  AuthorRefreshResult,
  AuthorRefreshState,
  AuthorResource,
} from './schemas/authors.ts';

/**
 * The Authors JSON family's view types and pure record-to-JSON mappers used by
 * the protected administration routes.
 */

/**
 * The refresh state one author entry exposes alongside its current profile.
 * The type is inferred from the declared Author refresh-state schema.
 */
export type AdminAuthorRefreshView = AuthorRefreshState;

/**
 * One author in the admin JSON listing: only the current stored profile
 * values (including the uploaded avatar URL and version), the stable ids, the
 * record timestamps and the refresh state. No alias history exists. The type
 * is inferred from the registered `Author` TypeBox schema, the one declaration
 * of the resource fields.
 */
export type AdminAuthorView = AuthorResource;

/**
 * The response body of `POST /api/authors/{authorId}/refreshes`, one refresh's
 * summary and updated author. The type is inferred from the registered
 * `AuthorRefreshResult` TypeBox schema.
 */
export type AdminAuthorRefreshResponse = AuthorRefreshResult;

/** The Authors JSON collection response body. */
export type AdminAuthorListView = AuthorCollection;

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
