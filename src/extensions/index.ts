import { ExtensionRegistry } from '../extension/registry.ts';
import { MASTODON_DISPLAY_NAME, mastodonExtension } from './mastodon.ts';
import type { MastodonExtensionOptions } from './mastodon.ts';
import { telegramExtension } from './telegram.ts';
import type { TelegramExtensionOptions } from './telegram.ts';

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
  const ids = ['mastodon', ...Object.keys(settings).filter((id) => id.startsWith('mastodon-'))];
  for (const id of ids) {
    const options = mastodonSettings(settings[id]);
    const displayName =
      id === 'mastodon'
        ? MASTODON_DISPLAY_NAME
        : `${MASTODON_DISPLAY_NAME} (${id.slice('mastodon-'.length)})`;
    registry.register(mastodonExtension({ ...options, id, displayName }));
  }
  registry.register(telegramExtension(telegramSettings(settings['telegram'])));
  return registry;
}

function mastodonSettings(value: unknown): MastodonExtensionOptions {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  const record = value as Record<string, unknown>;
  const string = (name: string): string | undefined =>
    typeof record[name] === 'string' ? record[name] : undefined;
  return {
    instanceUrl: string('instanceUrl'),
    clientId: string('clientId'),
    clientSecret: string('clientSecret'),
  };
}

function telegramSettings(value: unknown): TelegramExtensionOptions {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  const record = value as Record<string, unknown>;
  const string = (name: string): string | undefined =>
    typeof record[name] === 'string' ? record[name] : undefined;
  const number = (name: string): number | undefined =>
    typeof record[name] === 'number' ? record[name] : undefined;
  const apiBaseUrl = string('apiBaseUrl') ?? string('baseUrl');
  const longPollTimeoutSeconds = number('longPollTimeoutSeconds');
  const pageSize = number('pageSize');
  return {
    ...(apiBaseUrl === undefined ? {} : { apiBaseUrl }),
    ...(longPollTimeoutSeconds === undefined ? {} : { longPollTimeoutSeconds }),
    ...(pageSize === undefined ? {} : { pageSize }),
  };
}
