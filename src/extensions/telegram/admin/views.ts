import type {
  HistoryImportCommittedResource,
  HistoryImportPreviewResource,
  HistoryImportResource,
  HistoryImportSummary,
} from './schemas.ts';

/**
 * The history-import JSON resources inferred from the registered
 * schemas. The mappers project one administration resource onto exactly the
 * declared wire fields, including the nested preview range and avatar facts,
 * so an undeclared field never reaches the serializer or its union branch
 * selection.
 */

function summaryJson(summary: HistoryImportSummary): HistoryImportSummary {
  return {
    outcomes: {
      new: summary.outcomes.new,
      updated: summary.outcomes.updated,
      unchanged: summary.outcomes.unchanged,
      ignored: summary.outcomes.ignored,
      refusedNotPublic: summary.outcomes.refusedNotPublic,
      refusedBlocklist: summary.outcomes.refusedBlocklist,
      siloPosts: summary.outcomes.siloPosts,
      sourcePages: summary.outcomes.sourcePages,
      targets: summary.outcomes.targets,
      requeuedTargets: summary.outcomes.requeuedTargets,
    },
    bundle: {
      messages: summary.bundle.messages,
      threads: summary.bundle.threads,
      recognizedPosts: summary.bundle.recognizedPosts,
      directComments: summary.bundle.directComments,
      automaticForwardRoots: summary.bundle.automaticForwardRoots,
      nestedReplies: summary.bundle.nestedReplies,
      rangeCoverage: {
        requested: {
          since: summary.bundle.rangeCoverage.requested.since,
          until: summary.bundle.rangeCoverage.requested.until,
          minPostId: summary.bundle.rangeCoverage.requested.minPostId,
          maxPostId: summary.bundle.rangeCoverage.requested.maxPostId,
        },
        coverage: {
          complete: summary.bundle.rangeCoverage.coverage.complete,
          oldestPostId: summary.bundle.rangeCoverage.coverage.oldestPostId,
          newestPostId: summary.bundle.rangeCoverage.coverage.newestPostId,
          oldestPostAt: summary.bundle.rangeCoverage.coverage.oldestPostAt,
          newestPostAt: summary.bundle.rangeCoverage.coverage.newestPostAt,
        },
      },
      avatarAvailability: {
        available: summary.bundle.avatarAvailability.available,
        none: summary.bundle.avatarAvailability.none,
        unavailable: summary.bundle.avatarAvailability.unavailable,
        files: summary.bundle.avatarAvailability.files,
      },
    },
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
    summary: summaryJson(resource.summary),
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
    summary: summaryJson(resource.summary),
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
