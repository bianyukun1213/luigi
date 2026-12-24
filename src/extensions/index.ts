import type { ExtensionAdmin, ExtensionCli, SiloExtension } from '../extension/interface.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import {
  MASTODON_DISPLAY_NAME,
  MASTODON_EXTENSION_ID,
  isMastodonExtensionId,
  mastodonExtension,
} from './mastodon.ts';
import type { MastodonExtensionOptions } from './mastodon.ts';
import { extensionEnabled, settingsRecord } from './configuration.ts';
import { telegramAdmin } from './telegram/admin/index.ts';
import { telegramExtension } from './telegram.ts';
import { telegramCli } from './telegram-cli.ts';
import type { TelegramExtensionOptions } from './telegram.ts';
import { parseTelegramCommandMessages } from './command-messages.ts';

export {
  TelegramHistoryBundleError,
  parseTelegramHistoryBundle,
  summarizeTelegramHistoryBundle,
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
  TelegramHistoryBundleFacts,
  TelegramHistoryRangeCoverage,
} from './telegram-history.ts';

/**
 * One canonical built-in extension definition.
 *
 * The same table entry supplies the static admin and CLI contributions, their
 * runtime wiring, and the hook that creates a configured runtime instance.
 * Both contributions depend only on the canonical extension id and static
 * content.
 */
interface BuiltInExtensionDefinition {
  readonly id: string;
  /** The admin contribution for a canonical or alias instance of this extension. */
  readonly admin?: (extensionId: string) => ExtensionAdmin;
  /** The CLI contribution for a canonical or alias instance of this extension. */
  readonly cli?: ExtensionCli;
  /** Construct one enabled runtime instance for this configured id. */
  // The registry erases the item type once an extension is registered.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  create(extensionId: string, settings: Readonly<Record<string, unknown>>): SiloExtension<any>;
}

const MASTODON_DEFINITION: BuiltInExtensionDefinition = {
  id: MASTODON_EXTENSION_ID,
  create(extensionId, settings) {
    const options = mastodonSettings(settings[extensionId]);
    const displayName =
      extensionId === MASTODON_EXTENSION_ID
        ? MASTODON_DISPLAY_NAME
        : `${MASTODON_DISPLAY_NAME} (${extensionId.slice(MASTODON_EXTENSION_ID.length + 1)})`;
    return mastodonExtension({ ...options, id: extensionId, displayName });
  },
};

const TELEGRAM_DEFINITION: BuiltInExtensionDefinition = {
  id: 'telegram',
  admin: telegramAdmin,
  cli: telegramCli,
  create(_extensionId, settings) {
    return telegramExtension(telegramSettings(settings['telegram']));
  },
};

/** The one table of canonical built-in extensions, in registration order. */
const BUILT_IN_EXTENSION_DEFINITIONS: readonly BuiltInExtensionDefinition[] = [
  MASTODON_DEFINITION,
  TELEGRAM_DEFINITION,
];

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
  for (const definition of BUILT_IN_EXTENSION_DEFINITIONS) {
    const extensionIds =
      definition.id === MASTODON_EXTENSION_ID
        ? [
            ...new Set([
              MASTODON_EXTENSION_ID,
              ...Object.keys(settings).filter(isMastodonExtensionId),
            ]),
          ]
        : [definition.id];
    for (const extensionId of extensionIds) {
      if (!extensionEnabled(extensionId, settings[extensionId])) continue;
      const extension = definition.create(extensionId, settings);
      const admin = definition.admin?.(extensionId);
      registry.register({
        ...extension,
        ...(admin === undefined ? {} : { admin }),
        ...(definition.cli === undefined ? {} : { cli: definition.cli }),
      });
    }
  }
  return registry;
}

/**
 * The static admin declarations of every canonical built-in extension, for
 * OpenAPI generation independent of deployment settings and enabled state.
 *
 * These declarations are pure data. They are derived from the same built-in
 * definition table as the runtime registry, and never require constructing a
 * configured extension instance.
 */
export function builtInExtensionAdminDeclarations(): readonly {
  readonly extensionId: string;
  readonly declaration: ExtensionAdmin['declaration'];
}[] {
  const declarations: Array<{
    readonly extensionId: string;
    readonly declaration: ExtensionAdmin['declaration'];
  }> = [];
  for (const definition of BUILT_IN_EXTENSION_DEFINITIONS) {
    if (definition.admin === undefined) continue;
    const admin = definition.admin(definition.id);
    declarations.push({
      extensionId: definition.id,
      declaration: admin.declaration,
    });
  }
  return declarations;
}

/**
 * The static CLI contributions of every canonical built-in extension, for the
 * invocation resolver's configuration-failure path. These declarations are
 * pure data: they never construct a configured extension instance and come
 * from the same built-in definition table as the runtime registry.
 */
export function builtInExtensionCliDeclarations(): readonly {
  readonly extensionId: string;
  readonly cli: ExtensionCli;
}[] {
  const declarations: Array<{ readonly extensionId: string; readonly cli: ExtensionCli }> = [];
  for (const definition of BUILT_IN_EXTENSION_DEFINITIONS) {
    if (definition.cli === undefined) continue;
    declarations.push({ extensionId: definition.id, cli: definition.cli });
  }
  return declarations;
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
