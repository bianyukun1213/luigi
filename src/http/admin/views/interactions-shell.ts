import { renderTemplate } from '../../template-engine.ts';
import { coreAdminPageShell } from '../shell.ts';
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
  return renderTemplate(
    'admin/interactions-shell',
    coreAdminPageShell({
      title: 'Interactions',
      adminRoot,
      activeTab: 'interactions',
      clientModule: 'interactions',
      tabs,
    }),
  );
}

export function renderInteractionDetailShell(
  adminRoot = '/admin',
  tabs?: readonly AdminTab[],
): string {
  return renderTemplate(
    'admin/interaction-detail-shell',
    coreAdminPageShell({
      title: 'Interaction',
      adminRoot,
      activeTab: 'interactions',
      clientModule: 'interactions',
      tabs,
    }),
  );
}
