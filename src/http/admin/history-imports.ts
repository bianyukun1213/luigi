import type { BlocklistService } from '../../core/blocklist.ts';
import { resolveChannelScope } from '../../core/blocklist.ts';
import { ownSiteDomainsFrom } from '../../core/own-sites.ts';
import { computeTargets } from '../../core/targets.ts';
import type {
  HistoryImportPlanContext,
  HistoryImportPreview,
} from '../../extensions/history-import-runtime.ts';
import type { ExtensionRegistry } from '../../extension/registry.ts';
import type { Repository, SiloAccountRecord } from '../../repository/interface.ts';

/** The JSON resource returned when a history bundle becomes a preview. */
export interface AdminHistoryImportPreviewResource {
  readonly id: string;
  readonly accountId: string;
  readonly status: 'previewed';
  /** ISO timestamp ten minutes after the preview was created. */
  readonly expiresAt: string;
  readonly summary: HistoryImportPreview;
}

/** The actual work one commit performed against the current state. */
export interface AdminHistoryImportCommitSummary {
  /** New direct-comment interactions recorded. */
  readonly created: number;
  /** Existing `(siloAccountId, siloItemId)` interactions left untouched. */
  readonly skippedExisting: number;
  /** New direct comments refused by the ordinary blocklist admission. */
  readonly blocked: number;
  /** Observations classified as nothing. */
  readonly ignored: number;
  /** Missing interactions that minted a new source page. */
  readonly sourcePagesCreated: number;
  /** Delivery targets queued by the import. */
  readonly targetsQueued: number;
}

/** The JSON resource returned after a successful one-shot commit. */
export interface AdminHistoryImportCommittedResource {
  readonly id: string;
  readonly accountId: string;
  readonly status: 'committed';
  readonly summary: AdminHistoryImportCommitSummary;
}

export type AdminHistoryImportResource =
  | AdminHistoryImportPreviewResource
  | AdminHistoryImportCommittedResource;

/** The input one preview creation accepts from the route or another caller. */
export interface AdminHistoryImportCreateInput {
  readonly accountId?: string;
  readonly zipBytes: Uint8Array;
}

/**
 * Build the preview helper's read-only lookups from the real repository,
 * blocklist service, extension registry and own-site configuration, so the
 * preview counters match what the commit path will actually decide.
 */
export async function historyImportPlanContext(input: {
  readonly repository: Repository;
  readonly registry: ExtensionRegistry;
  readonly blocklist: BlocklistService;
  readonly account: SiloAccountRecord;
  readonly ownSites: readonly string[];
}): Promise<HistoryImportPlanContext> {
  const { repository, registry, blocklist, account, ownSites } = input;
  const extension = registry.get(account.extensionId);
  const ownDomains = ownSiteDomainsFrom(ownSites);
  const mappings = await repository.listSyndicationMappings({ activeOnly: true });
  const canonicalizeSiloUrl =
    extension === undefined
      ? undefined
      : (url: string): string | null => extension.canonicalizeSiloUrl(url, account.identity);
  const expandLinkUrl =
    extension?.expandLinkUrl === undefined
      ? undefined
      : (url: string): string | null =>
          extension.expandLinkUrl?.call(extension, url, account.identity) ?? null;
  return {
    interactionExists: async (siloItemId) =>
      (await repository.findInteractionBySiloItem(account.id, siloItemId)) !== undefined,
    isBlocked: async ({ channelKey, authorIdentity }) =>
      blocklist.isBlocked({
        scope: resolveChannelScope(
          account.extensionId,
          account.identity.accountId,
          channelKey,
        ),
        authorIdentity,
      }),
    countTargets: (normalized) =>
      computeTargets(normalized.links, ownDomains, {
        siloPermalink: normalized.siloPermalink,
        mappings,
        ...(canonicalizeSiloUrl === undefined ? {} : { canonicalizeSiloUrl }),
        ...(expandLinkUrl === undefined ? {} : { expandLinkUrl }),
      }).length,
  };
}
