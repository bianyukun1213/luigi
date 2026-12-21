import {
  HISTORY_IMPORT_COLLECTION,
  HISTORY_IMPORT_COMMAND,
  HISTORY_IMPORT_EXTENSION_ID,
  HISTORY_IMPORT_LABEL,
} from '../../../extensions/history-import-names.ts';
import { renderTemplate } from '../../template-engine.ts';
import { adminClientModuleHref, adminPageShell } from '../shell.ts';

/**
 * The Eta document shells for the Interactions browser client.
 *
 * The server renders navigation and empty mounts; the native module reads
 * the interaction list, the examined window, the history import accounts and
 * each detail from the admin JSON API through the existing same-origin cookie.
 */
export function renderInteractionsShell(adminRoot = '/admin'): string {
  return renderTemplate('admin/interactions-shell', {
    ...adminPageShell({
      title: 'Interactions',
      adminRoot,
      activeTab: 'interactions',
      clientModule: adminClientModuleHref('interactions', adminRoot),
    }),
    historyImport: {
      collection: HISTORY_IMPORT_COLLECTION,
      extensionId: HISTORY_IMPORT_EXTENSION_ID,
      label: HISTORY_IMPORT_LABEL,
      command: HISTORY_IMPORT_COMMAND,
    },
  });
}

export function renderInteractionDetailShell(adminRoot = '/admin'): string {
  return renderTemplate('admin/interaction-detail-shell', {
    ...adminPageShell({
      title: 'Interaction',
      adminRoot,
      activeTab: 'interactions',
      clientModule: adminClientModuleHref('interactions', adminRoot),
    }),
  });
}
