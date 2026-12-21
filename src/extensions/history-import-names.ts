/**
 * User-facing names of the bundle history import feature.
 *
 * These values live in the extensions area so the generic administration
 * surface and CLI can build their resource paths, command line and messages
 * from the same definitions without naming an application in core code.
 */

/** The silo extension whose connected accounts accept history bundles. */
export const HISTORY_IMPORT_EXTENSION_ID = 'telegram';

/** The CLI command name that owns the `import` subcommand. */
export const HISTORY_IMPORT_COMMAND = 'telegram';

/** The human-facing application name used in operator messages. */
export const HISTORY_IMPORT_LABEL = 'Telegram';

/** The API collection segment under `/api/`. */
export const HISTORY_IMPORT_COLLECTION = 'telegram-imports';
