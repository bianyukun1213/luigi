import { renderTemplate } from '../../template-engine.ts';
import { adminClientModuleHref, adminPageShell } from '../shell.ts';
import type { AdminTab } from '../shell.ts';

/**
 * The Eta document shell for the Authors browser client.
 *
 * The server renders only navigation and an empty mount; the sign-in cookie
 * stays HttpOnly and the native module reads and refreshes recorded authors
 * through the admin JSON API.
 */
export function renderAuthorsShell(
  adminRoot = '/admin',
  tabs?: readonly AdminTab[],
): string {
  return renderTemplate('admin/authors-shell', {
    ...adminPageShell({
      title: 'Authors',
      adminRoot,
      activeTab: 'authors',
      clientModule: adminClientModuleHref('authors', adminRoot),
      ...(tabs === undefined ? {} : { tabs }),
    }),
  });
}
