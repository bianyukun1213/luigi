import { ExtensionRegistry } from '../extension/registry.ts';
import {
  MASTODON_DISPLAY_NAME,
  MASTODON_EXTENSION_ID,
  isMastodonExtensionId,
  mastodonExtension,
} from './mastodon.ts';
import type { MastodonExtensionOptions } from './mastodon.ts';
import { settingsRecord } from './configuration.ts';
import { telegramExtension } from './telegram.ts';
import type { TelegramExtensionOptions } from './telegram.ts';
import { parseTelegramCommandMessages } from './command-messages.ts';

export {
  TelegramHistoryBundleError,
  parseTelegramHistoryBundle,
  previewTelegramHistoryImport,
  telegramHistoryAuthorIdentity,
  telegramHistoryAuthorNativeId,
  telegramHistoryDialogId,
  telegramHistoryObservations,
} from './telegram-history.ts';
export type {
  ParsedTelegramHistoryBundle,
  TelegramHistoryAvatarAvailability,
  TelegramHistoryAvatarFile,
  TelegramHistoryBundleIssue,
  TelegramHistoryImportPreview,
  TelegramHistoryPlanContext,
  TelegramHistoryRangeCoverage,
} from './telegram-history.ts';

/**
 * The extensions a shipped `luigi serve` process knows.
 *
 * The registry is the single place a built-in silo extension is registered.
 * The core pipeline and this service name none. A caller can supply one
 * extension's settings under its registry key; tests instead pass fixture
 * registries directly through the service options.
 */
export function createExtensionRegistry(
  settings: Readonly<Record<string, unknown>> = {},
): ExtensionRegistry {
  const registry = new ExtensionRegistry();
  const ids = [
    ...new Set([MASTODON_EXTENSION_ID, ...Object.keys(settings).filter(isMastodonExtensionId)]),
  ];
  for (const id of ids) {
    const options = mastodonSettings(settings[id]);
    const displayName =
      id === MASTODON_EXTENSION_ID
        ? MASTODON_DISPLAY_NAME
        : `${MASTODON_DISPLAY_NAME} (${id.slice(MASTODON_EXTENSION_ID.length + 1)})`;
    registry.register(mastodonExtension({ ...options, id, displayName }));
  }
  registry.register(telegramExtension(telegramSettings(settings['telegram'])));
  return registry;
}

function mastodonSettings(value: unknown): MastodonExtensionOptions {
  const record = settingsRecord(value);
  const string = (name: string): string | undefined =>
    typeof record[name] === 'string' ? record[name] : undefined;
  return {
    instanceUrl: string('instanceUrl'),
    clientId: string('clientId'),
    clientSecret: string('clientSecret'),
  };
}

function telegramSettings(value: unknown): TelegramExtensionOptions {
  const record = settingsRecord(value);
  const string = (name: string): string | undefined =>
    typeof record[name] === 'string' ? record[name] : undefined;
  return {
    commandMessages: parseTelegramCommandMessages(record['commandMessages']),
    apiBaseUrl: string('apiBaseUrl'),
  };
}
