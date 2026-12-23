/**
 * User-facing names of the Telegram history import feature.
 *
 * These values live with the Telegram extension's admin area so the generic
 * administration surface can build resource paths, command lines and messages
 * from the same definitions without naming an application in core code.
 */

/** The silo extension whose connected accounts accept history bundles. */
export const HISTORY_IMPORT_EXTENSION_ID = 'telegram';

/** The CLI command name that owns the `import` subcommand. */
export const HISTORY_IMPORT_COMMAND = 'telegram';

/** The human-facing application name used in operator messages. */
export const HISTORY_IMPORT_LABEL = 'Telegram';

/** The API collection path under `/api/`. */
export const HISTORY_IMPORT_COLLECTION = 'telegram/imports';
