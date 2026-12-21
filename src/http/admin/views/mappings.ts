import type { SyndicationMappingRecord } from '../../../repository/interface.ts';
import { isActiveSyndicationMapping } from '../../../repository/interface.ts';
import { renderTemplate } from '../../template-engine.ts';
import type { AdminTimestampView } from '../format.ts';
import { timestampView } from '../format.ts';
import { adminPageShell } from '../shell.ts';

/**
 * The read-only Syndication mappings family (ticket 38): the view types and
 * the pure wrapper over the shared Eta templates. The mappings page keeps the
 * read-only information of the stored mappings, their claims and the last
 * discovery run; the JSON API and the mapping import live on their own routes.
 */

interface AdminMappingRowView {
  readonly id: string;
  readonly ownSiteUrl: string;
  readonly siloCopyUrl: string;
  readonly active: boolean;
  readonly manual: boolean;
  readonly discovered: boolean;
  readonly updatedAt: AdminTimestampView;
}

/**
 * Every stored syndication mapping with its claims, state and update time,
 * plus the total and active counts and the last completed discovery run.
 */
export function renderMappingsPage(
  mappings: readonly SyndicationMappingRecord[],
  lastDiscoveryAt?: Date,
  adminRoot = '/admin',
): string {
  return renderTemplate('admin/mappings', {
    ...adminPageShell({ title: 'Syndication mappings', adminRoot, activeTab: 'mappings' }),
    totalCount: mappings.length,
    activeCount: mappings.filter(isActiveSyndicationMapping).length,
    lastDiscovery: timestampView(lastDiscoveryAt, 'never'),
    mappings: mappings.map(mappingRowView),
  });
}

function mappingRowView(mapping: SyndicationMappingRecord): AdminMappingRowView {
  return {
    id: mapping.id,
    ownSiteUrl: mapping.ownSiteUrl,
    siloCopyUrl: mapping.siloCopyUrl,
    active: isActiveSyndicationMapping(mapping),
    manual: mapping.manual,
    discovered: mapping.discovered,
    updatedAt: timestampView(mapping.updatedAt, 'unknown'),
  };
}
