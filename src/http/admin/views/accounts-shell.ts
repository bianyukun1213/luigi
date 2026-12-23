import { renderTemplate } from '../../template-engine.ts';
import { adminClientModuleHref, adminPageShell } from '../shell.ts';
import type { AdminTab } from '../shell.ts';

/**
 * The Eta document shell for the Accounts browser client.
 *
 * The server renders only navigation and an empty mount. The client module
 * reads accounts and extensions from the admin JSON API through the
 * HttpOnly admin cookie.
 */
export function renderAccountsShell(
  adminRoot = '/admin',
  tabs?: readonly AdminTab[],
): string {
  return renderTemplate('admin/accounts-shell', {
    ...adminPageShell({
      title: 'Accounts',
      adminRoot,
      activeTab: 'accounts',
      clientModule: adminClientModuleHref('accounts', adminRoot),
      ...(tabs === undefined ? {} : { tabs }),
    }),
  });
}
