import type { BlocklistService } from '../../core/blocklist.ts';
import { resolveChannelScope } from '../../core/blocklist.ts';
import { ownSiteDomainsFrom } from '../../core/own-sites.ts';
import { computeTargets } from '../../core/targets.ts';
import type { HistoryImportPlanContext } from '../../extensions/history-import-runtime.ts';
import type { ExtensionRegistry } from '../../extension/registry.ts';
import type { Repository, SiloAccountRecord } from '../../repository/interface.ts';
import type {
  HistoryImportCommitSummary,
  HistoryImportCommittedResource,
  HistoryImportPreviewResource,
} from './schemas/history-imports.ts';

/** The preview resource shape inferred from the registered HistoryImportPreview schema. */
export type AdminHistoryImportPreviewResource = HistoryImportPreviewResource;

/** The commit summary shape inferred from the registered HistoryImportCommitSummary schema. */
export type AdminHistoryImportCommitSummary = HistoryImportCommitSummary;

/** The committed resource shape inferred from the registered HistoryImportCommitted schema. */
export type AdminHistoryImportCommittedResource = HistoryImportCommittedResource;

/** The preview or committed resource returned by a live history-import read. */
export type AdminHistoryImportResource =
  | HistoryImportPreviewResource
  | HistoryImportCommittedResource;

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
