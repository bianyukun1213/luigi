import { renderTemplate } from '../../template-engine.ts';
import { adminClientModuleHref, adminPageShell } from '../shell.ts';
import type { AdminTab } from '../shell.ts';

/**
 * The Eta document shell for the Syndication mappings browser client.
 *
 * The server renders only navigation and an empty mount; the native module
 * reads the mappings and submits imports through the admin JSON API.
 */
export function renderMappingsShell(
  adminRoot = '/admin',
  tabs?: readonly AdminTab[],
): string {
  return renderTemplate('admin/mappings-shell', {
    ...adminPageShell({
      title: 'Syndication mappings',
      adminRoot,
      activeTab: 'mappings',
      clientModule: adminClientModuleHref('mappings', adminRoot),
      ...(tabs === undefined ? {} : { tabs }),
    }),
  });
}
