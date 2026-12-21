/**
 * Generic names for the shipped bundle history import runtime.
 *
 * The core administration surface and CLI import through this module so the
 * application-specific bundle adapter stays inside the extensions area. The
 * values and types are the production adapter's own objects, unchanged.
 */

export {
  TelegramHistoryBundleError as HistoryImportBundleError,
  parseTelegramHistoryBundle as parseHistoryImportBundle,
  previewTelegramHistoryImport as previewHistoryImport,
  telegramHistoryObservations as historyImportObservations,
} from './telegram-history.ts';
export type {
  ParsedTelegramHistoryBundle as ParsedHistoryImport,
  TelegramHistoryImportPreview as HistoryImportPreview,
  TelegramHistoryPlanContext as HistoryImportPlanContext,
} from './telegram-history.ts';
export { TELEGRAM_HISTORY_MAX_COMPRESSED_BYTES as HISTORY_IMPORT_MAX_COMPRESSED_BYTES } from './telegram-history-bundle/zip-reader.ts';
