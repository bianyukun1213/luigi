import { renderTemplate } from '../../template-engine.ts';
import type { AdminExtensionPageEntry } from '../contributions.ts';
import {
  adminBrowserToolkitImportMap,
  adminPageShell,
  serializeAdminImportMap,
} from '../shell.ts';
import type { AdminTab } from '../shell.ts';

/**
 * Wrap one extension admin page's title and body HTML fragment in the shared
 * Eta admin layout. Navigation, styles, authentication, the current-tab state
 * and the script tag stay core-owned; the extension owns only its declared
 * fragment and browser module entry.
 */
export function renderExtensionPageShell(
  adminRoot: string,
  tabs: readonly AdminTab[],
  page: AdminExtensionPageEntry,
): string {
  return renderTemplate('admin/extension-page', {
    ...adminPageShell({
      title: page.title,
      adminRoot,
      activeTab: page.key,
      clientModule: `${adminRoot}/${page.clientPath}`,
      tabs,
    }),
    body: page.body,
    importMapJson: serializeAdminImportMap(adminBrowserToolkitImportMap(adminRoot)),
  });
}
