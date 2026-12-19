import {
  TelegramCommandMessagesError,
  parseTelegramCommandMessages,
} from './command-messages.ts';

/**
 * Application-specific extension settings validated at the configuration seam.
 *
 * The core configuration parser stays free of application names: it calls this
 * hook with a factory for its own configuration error and the complete setting
 * path travels back verbatim.
 */

export type ExtensionConfigurationErrorFactory = (setting: string, message: string) => Error;

export function validateExtensionSettings(
  extensions: Readonly<Record<string, unknown>>,
  configurationError: ExtensionConfigurationErrorFactory,
): void {
  const telegram = extensions['telegram'];
  const record =
    typeof telegram === 'object' && telegram !== null && !Array.isArray(telegram)
      ? (telegram as Record<string, unknown>)
      : {};
  try {
    parseTelegramCommandMessages(record['commandMessages']);
  } catch (error) {
    if (error instanceof TelegramCommandMessagesError) {
      throw configurationError(error.setting, error.message);
    }
    throw error;
  }
}
