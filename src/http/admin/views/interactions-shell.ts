import { renderTemplate } from '../../template-engine.ts';
import { adminClientModuleHref, adminPageShell } from '../shell.ts';
import type { AdminTab } from '../shell.ts';

/**
 * The Eta document shells for the Interactions browser client.
 *
 * The server renders navigation and empty mounts; the native module reads
 * the interaction list, the examined window and each detail from the admin JSON
 * API through the existing same-origin cookie.
 */
export function renderInteractionsShell(
  adminRoot = '/admin',
  tabs?: readonly AdminTab[],
): string {
  return renderTemplate('admin/interactions-shell', {
    ...adminPageShell({
      title: 'Interactions',
      adminRoot,
      activeTab: 'interactions',
      clientModule: adminClientModuleHref('interactions', adminRoot),
      ...(tabs === undefined ? {} : { tabs }),
    }),
  });
}

export function renderInteractionDetailShell(
  adminRoot = '/admin',
  tabs?: readonly AdminTab[],
): string {
  return renderTemplate('admin/interaction-detail-shell', {
    ...adminPageShell({
      title: 'Interaction',
      adminRoot,
      activeTab: 'interactions',
      clientModule: adminClientModuleHref('interactions', adminRoot),
      ...(tabs === undefined ? {} : { tabs }),
    }),
  });
}
