import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createBuiltInExtensionRegistry,
  createExtensionRegistry,
} from '../../src/extensions/index.ts';
import { REQUIRED_COMMAND_MESSAGES, REQUIRED_EXTENSIONS } from '../support/fixtures/command-message-fixtures.ts';

/**
 * Ticket 89: the startup registry contains exactly the enabled extensions.
 * `extensions.<id>.enabled` defaults to true, applies uniformly to `mastodon`,
 * every configured `mastodon-*` alias and `telegram`, and never creates an
 * extension that configuration keys do not name. The documentation registry is
 * independent of deployment configuration.
 */

function mastodonSettings(name: string): Record<string, unknown> {
  return {
    instanceUrl: `https://${name}.example`,
    clientId: `${name}-client`,
  };
}

function redirectOrigin(extension: ReturnType<ReturnType<typeof createExtensionRegistry>['get']>): string | undefined {
  const flow = extension?.credentialFlow;
  if (flow?.kind !== 'redirect') return undefined;
  return new URL(flow.startUrl).origin;
}

test('the default enabled set registers the default Mastodon extension and Telegram with configured aliases in order', () => {
  assert.deepEqual(createExtensionRegistry(REQUIRED_EXTENSIONS).ids(), ['mastodon', 'telegram']);
  const registry = createExtensionRegistry({
    ...REQUIRED_EXTENSIONS,
    mastodon: mastodonSettings('personal'),
    'mastodon-work': mastodonSettings('work'),
  });
  assert.deepEqual(registry.ids(), ['mastodon', 'mastodon-work', 'telegram']);
  assert.equal(redirectOrigin(registry.get('mastodon')), 'https://personal.example');
  assert.equal(redirectOrigin(registry.get('mastodon-work')), 'https://work.example');
  assert.equal(registry.get('mastodon-work')?.displayName, 'Mastodon (work)');
});

test('enabled false removes the default Mastodon, each alias and Telegram, without requiring disabled settings', () => {
  assert.deepEqual(
    createExtensionRegistry({ mastodon: { enabled: false }, telegram: { enabled: false } }).ids(),
    [],
    'disabled Telegram needs no commandMessages and disabled Mastodon needs no credentials to construct the registry',
  );
  const registry = createExtensionRegistry({
    ...REQUIRED_EXTENSIONS,
    mastodon: { ...mastodonSettings('personal'), enabled: true },
    'mastodon-work': { ...mastodonSettings('work'), enabled: false },
    'mastodon-personal': { ...mastodonSettings('other'), enabled: true },
  });
  assert.deepEqual(registry.ids(), ['mastodon', 'mastodon-personal', 'telegram']);
  assert.equal(registry.get('mastodon-work'), undefined);
  assert.equal(redirectOrigin(registry.get('mastodon')), 'https://personal.example');
  assert.equal(redirectOrigin(registry.get('mastodon-personal')), 'https://other.example');

  const defaultOff = createExtensionRegistry({
    ...REQUIRED_EXTENSIONS,
    mastodon: { ...mastodonSettings('personal'), enabled: false },
    'mastodon-work': mastodonSettings('work'),
  });
  assert.deepEqual(defaultOff.ids(), ['mastodon-work', 'telegram']);
  assert.equal(redirectOrigin(defaultOff.get('mastodon-work')), 'https://work.example');

  const telegramOff = createExtensionRegistry({
    ...REQUIRED_EXTENSIONS,
    telegram: { enabled: false },
    'mastodon-work': mastodonSettings('work'),
  });
  assert.deepEqual(telegramOff.ids(), ['mastodon', 'mastodon-work']);
  assert.equal(telegramOff.get('telegram'), undefined);
});

test('enabled never creates an extension from an unknown key and unknown keys stay ignored', () => {
  const registry = createExtensionRegistry({
    mastodon: { enabled: false },
    telegram: { enabled: false },
    'mastodon-missing': { enabled: false },
    unknown: { enabled: true },
    another: { enabled: 'not a boolean' },
  });
  assert.deepEqual(registry.ids(), []);
  assert.equal(registry.get('unknown'), undefined);
  assert.equal(registry.get('another'), undefined);

  const withTelegram = createExtensionRegistry({
    ...REQUIRED_EXTENSIONS,
    mastodon: { enabled: false },
    unknown: { enabled: true },
  });
  assert.deepEqual(withTelegram.ids(), ['telegram'], 'an unknown enabled key never becomes an extension');
});

test('enabled Telegram still requires commandMessages and the flag does not enter the extension options', () => {
  assert.throws(
    () => createExtensionRegistry({ telegram: { enabled: true } }),
    (error: unknown) =>
      error instanceof Error && error.message.includes('extensions.telegram.commandMessages'),
  );
  assert.throws(
    () => createExtensionRegistry({ telegram: { enabled: 'false' } }),
    (error: unknown) =>
      error instanceof Error && /extensions\.telegram\.enabled/.test(error.message),
  );

  const configured = createExtensionRegistry({
    telegram: {
      enabled: true,
      commandMessages: REQUIRED_COMMAND_MESSAGES,
      apiBaseUrl: 'https://bot-api.example',
      unknownOption: 'ignored',
    },
  });
  const telegram = configured.get('telegram');
  assert.ok(telegram !== undefined);
  assert.equal('enabled' in telegram, false, 'the extension object carries no enablement flag');
  assert.equal('unknownOption' in telegram, false, 'only documented extension options are applied');
  assert.equal(telegram.credentialFlow.kind, 'pasteBotToken');
});

test('the documentation registry still registers every built-in extension regardless of deployment settings', () => {
  const registry = createBuiltInExtensionRegistry();
  assert.deepEqual(registry.ids(), ['mastodon', 'telegram']);
  assert.ok(registry.get('telegram')?.admin !== undefined);
  assert.ok(registry.get('mastodon') !== undefined);
});
