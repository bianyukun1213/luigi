import type {
  HistoryImportCommittedResource,
  HistoryImportCommitSummary,
  HistoryImportPreviewResource,
  HistoryImportPreviewSummary,
  HistoryImportResource,
} from '../schemas/history-imports.ts';

/**
 * The history-import JSON resources inferred from the registered
 * schemas. The mappers project one administration resource onto exactly the
 * declared wire fields, including the nested preview range and avatar facts,
 * so an undeclared field never reaches the serializer or its union branch
 * selection.
 */

function previewSummaryJson(summary: HistoryImportPreviewSummary): HistoryImportPreviewSummary {
  return {
    messages: summary.messages,
    threads: summary.threads,
    recognizedPosts: summary.recognizedPosts,
    directComments: summary.directComments,
    automaticForwardRoots: summary.automaticForwardRoots,
    nestedReplies: summary.nestedReplies,
    ignored: summary.ignored,
    skippedExisting: summary.skippedExisting,
    blocked: summary.blocked,
    sourcePagesToCreate: summary.sourcePagesToCreate,
    targetsToCreate: summary.targetsToCreate,
    rangeCoverage: {
      requested: {
        since: summary.rangeCoverage.requested.since,
        until: summary.rangeCoverage.requested.until,
        minPostId: summary.rangeCoverage.requested.minPostId,
        maxPostId: summary.rangeCoverage.requested.maxPostId,
      },
      coverage: {
        complete: summary.rangeCoverage.coverage.complete,
        oldestPostId: summary.rangeCoverage.coverage.oldestPostId,
        newestPostId: summary.rangeCoverage.coverage.newestPostId,
        oldestPostAt: summary.rangeCoverage.coverage.oldestPostAt,
        newestPostAt: summary.rangeCoverage.coverage.newestPostAt,
      },
    },
    avatarAvailability: {
      available: summary.avatarAvailability.available,
      none: summary.avatarAvailability.none,
      unavailable: summary.avatarAvailability.unavailable,
      files: summary.avatarAvailability.files,
    },
  };
}

function commitSummaryJson(summary: HistoryImportCommitSummary): HistoryImportCommitSummary {
  return {
    created: summary.created,
    skippedExisting: summary.skippedExisting,
    blocked: summary.blocked,
    ignored: summary.ignored,
    sourcePagesCreated: summary.sourcePagesCreated,
    targetsQueued: summary.targetsQueued,
  };
}

/** Project one preview resource onto the declared HistoryImportPreview fields. */
export function historyImportPreviewResourceJson(
  resource: HistoryImportPreviewResource,
): HistoryImportPreviewResource {
  return {
    id: resource.id,
    accountId: resource.accountId,
    status: 'previewed',
    expiresAt: resource.expiresAt,
    summary: previewSummaryJson(resource.summary),
  };
}

/** Project one committed resource onto the declared HistoryImportCommitted fields. */
export function historyImportCommittedResourceJson(
  resource: HistoryImportCommittedResource,
): HistoryImportCommittedResource {
  return {
    id: resource.id,
    accountId: resource.accountId,
    status: 'committed',
    summary: commitSummaryJson(resource.summary),
  };
}

/** Project a live read's preview or committed resource onto its declared variant. */
export function historyImportResourceJson(
  resource: HistoryImportResource,
): HistoryImportResource {
  return resource.status === 'committed'
    ? historyImportCommittedResourceJson(resource)
    : historyImportPreviewResourceJson(resource);
}
