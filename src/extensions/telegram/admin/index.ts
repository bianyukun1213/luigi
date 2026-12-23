import { fileURLToPath } from 'node:url';

import type {
  ExtensionAdmin,
  ExtensionAdminPage,
  ExtensionAdminPageDocument,
} from '../../../extension/interface.ts';
import {
  HISTORY_IMPORT_COLLECTION,
  HISTORY_IMPORT_COMMAND,
  HISTORY_IMPORT_EXTENSION_ID,
  HISTORY_IMPORT_LABEL,
} from './names.ts';
import { registerTelegramHistoryImportRoutes } from './routes.ts';

/** The fixed page id of Telegram's standalone History import admin page. */
export const TELEGRAM_HISTORY_IMPORT_PAGE_ID = 'history-import';

/**
 * Telegram's admin contribution (ADR-0042): one standalone History import page
 * after Interactions. The body holds only empty mount points; the extension's
 * browser module reads accounts and imports through the admin JSON API.
 */
export function telegramAdmin(
  extensionId = HISTORY_IMPORT_EXTENSION_ID,
): ExtensionAdmin {
  const page: ExtensionAdminPage = {
    id: TELEGRAM_HISTORY_IMPORT_PAGE_ID,
    label: 'History import',
    after: 'interactions',
    render(): ExtensionAdminPageDocument {
      return {
        title: 'History import',
        body: [
          '<h1>History import</h1>',
          '<p class="intro">Import direct comments from a Telegram history bundle produced by the separate Telegram history exporter. Preview the bundle against a connected Telegram account, then confirm the one-shot import.</p>',
          `<section data-history-import-root data-import-collection="${HISTORY_IMPORT_COLLECTION}" data-import-extension-id="${extensionId}" data-import-label="${HISTORY_IMPORT_LABEL}" data-import-command="${HISTORY_IMPORT_COMMAND}"></section>`,
        ].join(''),
        client: 'history-import.js',
      };
    },
  };
  return {
    directory: fileURLToPath(new URL('./', import.meta.url)),
    pages: [page],
    routes(host) {
      registerTelegramHistoryImportRoutes(host);
    },
  };
}
