import {
  TelegramCommandMessagesError,
  parseTelegramCommandMessages,
} from './command-messages.ts';
import { extensionClientSecretEnvName } from './environment.ts';
import { isMastodonExtensionId } from './mastodon.ts';

/**
 * Application-specific extension settings validated at the configuration seam.
 *
 * The core configuration parser stays free of application names: it calls this
 * hook with a factory for its own configuration error and the complete setting
 * path travels back verbatim.
 */

export type ExtensionConfigurationErrorFactory = (setting: string, message: string) => Error;

export function settingsRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function validateExtensionSettings(
  extensions: Readonly<Record<string, unknown>>,
  configurationError: ExtensionConfigurationErrorFactory,
): void {
  const record = settingsRecord(extensions['telegram']);
  try {
    parseTelegramCommandMessages(record['commandMessages']);
  } catch (error) {
    if (error instanceof TelegramCommandMessagesError) {
      throw configurationError(error.setting, error.message);
    }
    throw error;
  }
}

/**
 * Resolve the environment-only application secrets for configured extensions
 * and return a settings copy carrying them (ADR-0028). The raw value is kept
 * as supplied; only a missing or whitespace-only variable is an error.
 */
export function resolveExtensionSecrets(
  extensions: Readonly<Record<string, unknown>>,
  env: Readonly<Record<string, string | undefined>>,
  configurationError: ExtensionConfigurationErrorFactory,
): Readonly<Record<string, unknown>> {
  const resolved: Record<string, unknown> = { ...extensions };
  for (const [id, value] of Object.entries(extensions)) {
    if (!isMastodonExtensionId(id)) continue;
    const record = settingsRecord(value);
    const variable = extensionClientSecretEnvName(id);
    const raw = env[variable];
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw configurationError(
        variable,
        `${variable} is required in the environment when the ${id} extension is configured`,
      );
    }
    resolved[id] = { ...record, clientSecret: raw };
  }
  return resolved;
}
