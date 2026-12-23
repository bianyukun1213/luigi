import {
  BLOCKLIST_AUTHOR_EXAMPLE,
  BLOCKLIST_EXTENSION_WIDE_SCOPE_EXAMPLE,
  BLOCKLIST_SCOPE_EXAMPLE,
} from '../../../extensions/blocklist-examples.ts';
import { renderTemplate } from '../../template-engine.ts';
import { adminClientModuleHref, adminPageShell } from '../shell.ts';
import type { AdminTab } from '../shell.ts';

/**
 * The Eta document shell for the Blocklist browser client.
 *
 * The server renders only navigation, the static explanation and an empty
 * mount carrying the example placeholders. The native module reads entries,
 * scopes and writes from the admin JSON API through the HttpOnly cookie.
 */
export function renderBlocklistShell(
  adminRoot = '/admin',
  tabs?: readonly AdminTab[],
): string {
  return renderTemplate('admin/blocklist-shell', {
    ...adminPageShell({
      title: 'Blocklist',
      adminRoot,
      activeTab: 'blocklist',
      clientModule: adminClientModuleHref('blocklist', adminRoot),
      ...(tabs === undefined ? {} : { tabs }),
    }),
    interactionsHref: `${adminRoot}/interactions`,
    examples: {
      scope: BLOCKLIST_SCOPE_EXAMPLE,
      author: BLOCKLIST_AUTHOR_EXAMPLE,
      extensionWide: BLOCKLIST_EXTENSION_WIDE_SCOPE_EXAMPLE,
    },
  });
}
