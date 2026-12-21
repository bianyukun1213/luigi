import type { SyndicationMappingRecord } from '../../repository/interface.ts';
import { isActiveSyndicationMapping } from '../../repository/interface.ts';

/**
 * The Syndication mappings JSON family's view type and pure record-to-JSON
 * mapper used by the protected administration routes.
 */

/** One stored mapping with its derived active state and stored claim fields. */
export interface AdminSyndicationMappingView {
  readonly id: string;
  readonly siloCopyUrl: string;
  readonly ownSiteUrl: string;
  readonly manual: boolean;
  readonly discovered: boolean;
  readonly active: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** The Syndication mappings collection response body. */
export interface AdminSyndicationMappingListView {
  readonly items: AdminSyndicationMappingView[];
  readonly activeCount: number;
  readonly lastDiscoveryAt: string | null;
}

/** The response body of one syndication mapping import batch. */
export interface AdminSyndicationMappingImportView {
  readonly imported: number;
  readonly items: AdminSyndicationMappingView[];
}

export function adminSyndicationMappingView(
  mapping: SyndicationMappingRecord,
): AdminSyndicationMappingView {
  return {
    id: mapping.id,
    siloCopyUrl: mapping.siloCopyUrl,
    ownSiteUrl: mapping.ownSiteUrl,
    manual: mapping.manual,
    discovered: mapping.discovered,
    active: isActiveSyndicationMapping(mapping),
    createdAt: mapping.createdAt.toISOString(),
    updatedAt: mapping.updatedAt.toISOString(),
  };
}
