import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ConfigurationError,
  loadConfiguration,
  loadServiceSettings,
  parseConfiguration,
} from '../../src/config/configuration.ts';
import { ENCRYPTION_KEY_ENV } from '../../src/core/credential-cipher.ts';
import { REQUIRED_COMMAND_MESSAGES } from '../support/fixtures/command-message-fixtures.ts';
import { TEST_ENCRYPTION_KEY, adminEnvironment } from '../support/harness/harness.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

/**
 * Ticket 89: `extensions.<id>.enabled` is a startup configuration switch,
 * default true, for the default Mastodon extension, every configured
 * `mastodon-*` alias and Telegram. A disabled extension skips its settings
 * validation and deployment-secret requirement; configuration keys still decide
 * which extensions exist.
 */

const ADMIN_ENV = adminEnvironment();

function configText(extensions: Record<string, unknown>): string {
  return JSON.stringify({
    ownSites: ['example.test'],
    dataDir: 'data',
    listen: '127.0.0.1:3000',
    publicUrl: 'https://public.example',
    extensions,
  });
}

function parseError(text: string, env: Record<string, string | undefined> = ADMIN_ENV): ConfigurationError {
  try {
    parseConfiguration(text, { env });
  } catch (error) {
    assert.ok(error instanceof ConfigurationError, `expected ConfigurationError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected configuration parsing to fail');
}

async function writeConfig(t: { after(fn: () => void | Promise<void>): void }, extensions: Record<string, unknown>): Promise<string> {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-config-enabled-'));
  t.after(() => removeScratchDirectory(directory));
  const path = join(directory, 'luigi.config.json');
  writeFileSync(path, configText(extensions), 'utf8');
  return path;
}

function serviceEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    ...ADMIN_ENV,
    [ENCRYPTION_KEY_ENV]: TEST_ENCRYPTION_KEY,
    ...extra,
  };
}

test('enabled defaults to true and a real boolean is accepted for mastodon, aliases and telegram', () => {
  const defaulted = parseConfiguration(configText({ telegram: { commandMessages: REQUIRED_COMMAND_MESSAGES } }), {
    env: ADMIN_ENV,
  });
  assert.deepEqual(defaulted.extensions, { telegram: { commandMessages: REQUIRED_COMMAND_MESSAGES } });
  assert.equal(defaulted.extensions?.['telegram'] && 'enabled' in (defaulted.extensions['telegram'] as object), false);

  const explicit = {
    mastodon: { enabled: true, instanceUrl: 'https://mastodon.example', clientId: 'default-client' },
    'mastodon-work': { enabled: false, instanceUrl: 'https://work.example', clientId: 'work-client' },
    telegram: { enabled: true, commandMessages: REQUIRED_COMMAND_MESSAGES },
  };
  const parsed = parseConfiguration(configText(explicit), { env: ADMIN_ENV });
  assert.deepEqual(parsed.extensions, explicit, 'enabled stays part of the validated configuration verbatim');
});

test('enabled must be a real boolean for a known extension block and names the setting path', () => {
  for (const id of ['mastodon', 'mastodon-work', 'telegram']) {
    for (const enabled of ['false', 0, 1, null, {}, []]) {
      const extensions = {
        ...(id === 'telegram'
          ? { telegram: { enabled, commandMessages: REQUIRED_COMMAND_MESSAGES } }
          : { [id]: { enabled } }),
      };
      const error = parseError(configText(extensions));
      assert.equal(error.setting, `extensions.${id}.enabled`, `${id}: ${JSON.stringify(enabled)}`);
      assert.match(error.message, /extensions\..*\.enabled/);
      assert.match(error.message, /true or false/);
    }
  }
});

test('unknown extension keys and their enabled values stay ignored', () => {
  const extensions = {
    telegram: { commandMessages: REQUIRED_COMMAND_MESSAGES },
    mystery: { enabled: 'not a boolean', commandMessages: 'ignored' },
  };
  const parsed = parseConfiguration(configText(extensions), { env: ADMIN_ENV });
  assert.deepEqual(parsed.extensions, extensions);
});

test('a disabled Telegram needs no commandMessages while an enabled or default Telegram still requires it', async (t) => {
  const disabled = { telegram: { enabled: false } };
  const configPath = await writeConfig(t, disabled);
  assert.deepEqual(loadConfiguration(configPath, ADMIN_ENV).extensions, disabled);

  for (const extensions of [
    { telegram: { enabled: true } },
    { telegram: {} },
    {},
  ]) {
    const error = parseError(configText(extensions));
    assert.equal(error.setting, 'extensions.telegram.commandMessages');
    assert.match(error.message, /extensions\.telegram\.commandMessages/);
  }
  const noBlockError = parseError(
    JSON.stringify({
      ownSites: ['example.test'],
      dataDir: 'data',
      listen: '127.0.0.1:3000',
      publicUrl: 'https://public.example',
    }),
  );
  assert.equal(
    noBlockError.setting,
    'extensions.telegram.commandMessages',
    'the default-enabled Telegram still requires commandMessages when its block is absent',
  );

  // The whole settings loader skips the disabled block's required settings too.
  const disabledPath = await writeConfig(t, { telegram: { enabled: false } });
  const settings = loadServiceSettings(disabledPath, serviceEnv());
  assert.deepEqual(settings.config.extensions, disabled);
});

test('a disabled Mastodon id skips its deployment secret while an enabled one still requires its own variable', async (t) => {
  const telegram = { commandMessages: REQUIRED_COMMAND_MESSAGES };
  const disabled = {
    telegram,
    mastodon: { enabled: false, instanceUrl: 'https://mastodon.example', clientId: 'default-client' },
    'mastodon-work': { enabled: false, instanceUrl: 'https://work.example', clientId: 'work-client' },
  };
  const disabledPath = await writeConfig(t, disabled);
  const settings = loadServiceSettings(
    disabledPath,
    serviceEnv({ LUIGI_MASTODON_CLIENT_SECRET: 'not-resolved-for-a-disabled-extension' }),
  );
  assert.deepEqual(settings.config.extensions, disabled, 'disabled blocks keep their settings without a resolved secret');
});

test('the alias without its secret fails naming the alias variable, and an enabled alias resolves its own secret', async (t) => {
  const extensions = {
    telegram: { commandMessages: REQUIRED_COMMAND_MESSAGES },
    mastodon: { enabled: false, instanceUrl: 'https://mastodon.example', clientId: 'default-client' },
    'mastodon-work': { instanceUrl: 'https://work.example', clientId: 'work-client' },
  };
  const configPath = await writeConfig(t, extensions);
  try {
    loadServiceSettings(configPath, serviceEnv({ LUIGI_MASTODON_CLIENT_SECRET: 'default-secret' }));
    assert.fail('expected the enabled alias to require its own secret');
  } catch (error) {
    assert.ok(error instanceof ConfigurationError);
    assert.equal(error.setting, 'LUIGI_MASTODON_WORK_CLIENT_SECRET');
    assert.match(error.message, /LUIGI_MASTODON_WORK_CLIENT_SECRET/);
  }

  const resolved = loadServiceSettings(
    configPath,
    serviceEnv({
      LUIGI_MASTODON_CLIENT_SECRET: 'default-secret',
      LUIGI_MASTODON_WORK_CLIENT_SECRET: '  work-secret  ',
    }),
  );
  assert.equal(
    (resolved.config.extensions?.['mastodon-work'] as Record<string, unknown>)['clientSecret'],
    '  work-secret  ',
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(resolved.config.extensions?.['mastodon'], 'clientSecret'),
    false,
    'a disabled Mastodon id resolves no secret even when its variable is present',
  );
});
