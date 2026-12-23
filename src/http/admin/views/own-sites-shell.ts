import { renderTemplate } from '../../template-engine.ts';
import { adminClientModuleHref, adminPageShell } from '../shell.ts';
import type { AdminTab } from '../shell.ts';

/**
 * The Eta document shell for the Own sites browser client.
 *
 * The server renders only navigation, the sign-in cookie stays HttpOnly and
 * the native module reads the configured domains from the admin JSON API.
 */
export function renderOwnSitesShell(
  adminRoot = '/admin',
  tabs?: readonly AdminTab[],
): string {
  return renderTemplate('admin/own-sites-shell', {
    ...adminPageShell({
      title: 'Own sites',
      adminRoot,
      activeTab: 'own-sites',
      clientModule: adminClientModuleHref('own-sites', adminRoot),
      ...(tabs === undefined ? {} : { tabs }),
    }),
  });
}
