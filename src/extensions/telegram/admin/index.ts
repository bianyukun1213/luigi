import { fileURLToPath } from 'node:url';

import type {
  ExtensionAdmin,
  ExtensionAdminDeclaration,
  ExtensionAdminPage,
  ExtensionAdminPageDocument,
} from '../../../extension/interface.ts';
import {
  HISTORY_IMPORT_COLLECTION,
  HISTORY_IMPORT_COMMAND,
  HISTORY_IMPORT_EXTENSION_ID,
  HISTORY_IMPORT_LABEL,
} from './names.ts';
import {
  bindTelegramHistoryImportRoutes,
  TELEGRAM_HISTORY_IMPORT_ROUTE_DECLARATIONS,
  TELEGRAM_HISTORY_IMPORT_SCHEMAS,
} from './routes.ts';
import type { TelegramHistoryImportOperations } from './routes.ts';

/** The fixed page id of Telegram's standalone History import admin page. */
export const TELEGRAM_HISTORY_IMPORT_PAGE_ID = 'history-import';

/**
 * Telegram's static admin declaration (ADR-0042): one standalone History
 * import page after Interactions plus its JSON route declarations and reusable
 * schemas. The body holds only empty mount points; the extension's browser
 * module reads accounts and imports through the admin JSON API.
 *
 * This function depends only on the public extension id, so static OpenAPI
 * generation can compose it without constructing a configured extension.
 */
export function telegramAdminDeclaration(
  extensionId = HISTORY_IMPORT_EXTENSION_ID,
): ExtensionAdminDeclaration {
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
    routes: TELEGRAM_HISTORY_IMPORT_ROUTE_DECLARATIONS,
    schemas: TELEGRAM_HISTORY_IMPORT_SCHEMAS,
  };
}

/**
 * Telegram's runtime admin contribution: the shared declaration plus the
 * binding that constructs the preview store and attaches the handlers.
 */
export function telegramAdmin(
  extensionId = HISTORY_IMPORT_EXTENSION_ID,
  operations?: TelegramHistoryImportOperations,
): ExtensionAdmin {
  return {
    declaration: telegramAdminDeclaration(extensionId),
    bind(host) {
      return bindTelegramHistoryImportRoutes(host, operations);
    },
  };
}
