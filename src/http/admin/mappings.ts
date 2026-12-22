import type { SyndicationMappingRecord } from '../../repository/interface.ts';
import { isActiveSyndicationMapping } from '../../repository/interface.ts';
import type {
  SyndicationMappingCollection,
  SyndicationMappingImportResult,
  SyndicationMappingResource,
} from './schemas/mappings.ts';

/**
 * The Syndication mappings JSON family's view type and pure record-to-JSON
 * mapper used by the protected administration routes.
 */

/**
 * One stored mapping with its derived active state and stored claim fields.
 * The type is inferred from the registered `SyndicationMapping` TypeBox schema.
 */
export type AdminSyndicationMappingView = SyndicationMappingResource;

/**
 * The Syndication mappings collection response body. The type is inferred
 * from the declared collection schema.
 */
export type AdminSyndicationMappingListView = SyndicationMappingCollection;

/**
 * The response body of one syndication mapping import batch. The type is
 * inferred from the declared import-result schema.
 */
export type AdminSyndicationMappingImportView = SyndicationMappingImportResult;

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
