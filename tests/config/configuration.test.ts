import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { ENCRYPTION_KEY_ENV } from '../../src/core/credential-cipher.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  REQUIRED_COMMAND_MESSAGES,
  REQUIRED_EXTENSION_ID,
} from '../support/fixtures/command-message-fixtures.ts';
import { TEST_ENCRYPTION_KEY, adminEnvironment } from '../support/harness/harness.ts';
import type { Configuration } from '../../src/config/configuration.ts';
import {
  ADMIN_TOKEN_ENV,
  DEFAULT_CONFIG_PATH,
  ConfigurationError,
  formatClientListenAddress,
  loadConfiguration,
  loadServiceSettings,
  parseConfiguration,
} from '../../src/config/configuration.ts';

const ADMIN_ENV = adminEnvironment();

/**
 * Ticket 03's configuration seam. Everything here is pure: JSON text in, a
 * validated value or an error naming the setting out.
 */

function valid(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ownSites: ['own.example'],
    dataDir: 'data',
    listen: '127.0.0.1:3000',
    publicUrl: 'https://luigi.example',
    extensions: {
      [REQUIRED_EXTENSION_ID]: { commandMessages: REQUIRED_COMMAND_MESSAGES },
    },
    ...overrides,
  });
}

function parseError(text: string, options?: Parameters<typeof parseConfiguration>[1]): ConfigurationError {
  try {
    parseConfiguration(text, { env: ADMIN_ENV, ...options });
  } catch (error) {
    assert.ok(error instanceof ConfigurationError, `expected ConfigurationError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected configuration parsing to fail');
}

function validConfig(overrides: Record<string, unknown> = {}): Configuration {
  return parseConfiguration(valid(overrides), { baseDir: '/base', env: ADMIN_ENV });
}

test('a complete configuration is validated and canonicalized', () => {
  const config = validConfig({
    ownSites: ['https://Own.Example/post/1', 'second.example.', 'own.example'],
    publicUrl: 'https://Public.Example/luigi/',
    dataDir: 'var/luigi',
    listen: '127.0.0.1:4010',
  });

  assert.deepEqual(config.ownSites, ['own.example', 'second.example']);
  assert.equal(config.publicUrl, 'https://public.example/luigi');
  assert.equal(config.dataDir, resolve('/base', 'var', 'luigi'));
  assert.deepEqual(config.listen, { host: '127.0.0.1', port: 4010 });
  assert.equal(config.adminToken, 'management-secret');
});

test('publicUrl keeps a subdirectory, drops trailing slashes, and rejects query, fragment, or credentials', () => {
  assert.equal(validConfig({ publicUrl: 'https://example.com/luigi/' }).publicUrl, 'https://example.com/luigi');
  assert.equal(
    validConfig({ publicUrl: 'https://example.com/apps/luigi///' }).publicUrl,
    'https://example.com/apps/luigi',
  );
  assert.equal(validConfig({ publicUrl: 'https://example.com/' }).publicUrl, 'https://example.com');

  for (const publicUrl of [
    'https://example.com/luigi?preview=1',
    'https://example.com/luigi#section',
    'https://user:secret@example.com/luigi',
  ]) {
    const error = parseError(valid({ publicUrl }));
    assert.equal(error.setting, 'publicUrl');
    assert.match(error.message, /publicUrl/);
    assert.match(error.message, /query|fragment|credentials/i);
  }
});

test('publicUrl rejects a raw semicolon pathname while accepting its percent-encoded form', () => {
  const error = parseError(valid({ publicUrl: 'https://example.com/a;b/luigi' }));
  assert.equal(error.setting, 'publicUrl');
  assert.match(error.message, /semicolon|%3B/i);
  assert.equal(
    validConfig({ publicUrl: 'https://example.com/a%3Bb/luigi' }).publicUrl,
    'https://example.com/a%3Bb/luigi',
  );
});

test('IPv6 loopback and localhost are accepted listen addresses', () => {
  assert.deepEqual(validConfig({ listen: '[::1]:4010' }).listen, { host: '::1', port: 4010 });
  assert.deepEqual(validConfig({ listen: 'localhost:4010' }).listen, {
    host: 'localhost',
    port: 4010,
  });
  assert.equal(validConfig({ listen: '127.0.0.1:0' }).listen.port, 0);
});

test('invalid JSON is a startup error naming the configuration file', () => {
  const error = parseError('{ not json', { configPath: '/tmp/luigi.json' });
  assert.match(error.message, /invalid JSON/i);
  assert.match(error.message, /luigi\.json/);
});

test('the document must be a JSON object', () => {
  assert.match(parseError('[]').message, /JSON object/i);
  assert.match(parseError('null').message, /JSON object/i);
});

test('each missing required setting is named in the error', () => {
  for (const setting of ['ownSites', 'publicUrl', 'dataDir', 'listen']) {
    const without = JSON.parse(valid()) as Record<string, unknown>;
    delete without[setting];
    const error = parseError(JSON.stringify(without));
    assert.equal(error.setting, setting);
    assert.match(error.message, new RegExp(setting));
  }
});

test('an empty or unusable ownSites names ownSites', () => {
  const empty = parseError(valid({ ownSites: [] }));
  assert.equal(empty.setting, 'ownSites');
  assert.match(empty.message, /ownSites/);

  const notArray = parseError(valid({ ownSites: 'own.example' }));
  assert.match(notArray.message, /ownSites/);

  const invalidDomain = parseError(valid({ ownSites: ['own.example', ''] }));
  assert.match(invalidDomain.message, /ownSites/);
});

test('listen accepts any host name or IP literal for the deployment network', () => {
  for (const [listen, host] of [
    ['0.0.0.0:3000', '0.0.0.0'],
    ['192.168.1.5:3000', '192.168.1.5'],
    ['10.10.0.5:3000', '10.10.0.5'],
    ['100.64.0.5:3000', '100.64.0.5'],
    ['8.8.8.8:3000', '8.8.8.8'],
    ['example.com:3000', 'example.com'],
    ['Luigi.Internal.:3000', 'luigi.internal'],
    ['[::]:3000', '::'],
    ['[fd12:3456::5]:3000', 'fd12:3456::5'],
    ['[2606:4700:4700::1111]:3000', '2606:4700:4700::1111'],
  ] as const) {
    assert.deepEqual(validConfig({ listen }).listen, { host, port: 3000 });
  }
});

test('an unspecified listener gives local clients a loopback address', () => {
  assert.equal(formatClientListenAddress({ host: '0.0.0.0', port: 8731 }), '127.0.0.1:8731');
  assert.equal(formatClientListenAddress({ host: '::', port: 8731 }), '[::1]:8731');
  assert.equal(
    formatClientListenAddress({ host: '192.168.1.5', port: 8731 }),
    '192.168.1.5:8731',
  );
  assert.equal(
    formatClientListenAddress({ host: 'luigi.internal', port: 8731 }),
    'luigi.internal:8731',
  );
});

test('a malformed listen address fails naming listen', () => {
  for (const listen of ['3000', '127.0.0.1', '127.0.0.1:notaport', '127.0.0.1:70000', '']) {
    const error = parseError(valid({ listen }));
    assert.equal(error.setting, 'listen');
  }
});

test('an invalid publicUrl or dataDir names that setting', () => {
  assert.match(parseError(valid({ publicUrl: 'not a url' })).message, /publicUrl/);
  assert.match(parseError(valid({ publicUrl: 'ftp://own.example' })).message, /publicUrl/);
  assert.match(parseError(valid({ dataDir: '  ' })).message, /dataDir/);
});

test('the management token comes only from LUIGI_ADMIN_TOKEN in the environment', () => {
  const config = parseConfiguration(valid(), {
    baseDir: '/base',
    env: { [ADMIN_TOKEN_ENV]: '  environment-secret  ' },
  });
  assert.equal(config.adminToken, '  environment-secret  ');

  for (const env of [{}, { [ADMIN_TOKEN_ENV]: '' }, { [ADMIN_TOKEN_ENV]: '   ' }]) {
    const error = parseError(valid(), { env });
    assert.equal(error.setting, ADMIN_TOKEN_ENV);
    assert.match(error.message, /LUIGI_ADMIN_TOKEN/);
  }
});

test('a JSON adminToken field is ignored in favour of the environment', () => {
  const config = parseConfiguration(valid({ adminToken: 'from-json' }), { env: ADMIN_ENV });
  assert.equal(config.adminToken, 'management-secret');
});

test('optional per-extension settings are carried verbatim under their registry ids', () => {
  const extensions = {
    [REQUIRED_EXTENSION_ID]: { commandMessages: REQUIRED_COMMAND_MESSAGES },
    'some-extension': {
      instanceUrl: 'https://instance.example',
      clientId: 'client-id',
    },
  };
  assert.deepEqual(validConfig({ extensions }).extensions, extensions);
  assert.deepEqual(validConfig().extensions, {
    [REQUIRED_EXTENSION_ID]: { commandMessages: REQUIRED_COMMAND_MESSAGES },
  });
  const error = parseError(valid({ extensions: ['not', 'an', 'object'] }));
  assert.equal(error.setting, 'extensions');
  assert.match(error.message, /extensions/);
});

test('outboundProxy is an optional HTTP proxy origin', () => {
  assert.equal(validConfig().outboundProxy, undefined);
  assert.equal(validConfig({ outboundProxy: null }).outboundProxy, undefined);
  assert.deepEqual(validConfig({ outboundProxy: 'http://proxy:7890' }).outboundProxy, {
    host: 'proxy',
    port: 7890,
  });
  assert.deepEqual(validConfig({ outboundProxy: ' http://Proxy.Internal:7890/ ' }).outboundProxy, {
    host: 'proxy.internal',
    port: 7890,
  });
  assert.deepEqual(validConfig({ outboundProxy: 'http://proxy' }).outboundProxy, {
    host: 'proxy',
    port: 80,
  });
  assert.deepEqual(validConfig({ outboundProxy: 'http://[::1]:7890' }).outboundProxy, {
    host: '::1',
    port: 7890,
  });
});

test('an unusable outboundProxy names outboundProxy', () => {
  for (const outboundProxy of [
    7890,
    '',
    '   ',
    'proxy:7890',
    'socks5://proxy:7890',
    'https://proxy:7890',
    'http://user:secret@proxy:7890',
    'http://proxy:7890/path',
    'http://proxy:7890?x=1',
    'http://proxy:7890#x',
    'http://proxy:0',
    'http://:7890',
  ]) {
    const error = parseError(valid({ outboundProxy }));
    assert.equal(error.setting, 'outboundProxy', `for ${JSON.stringify(outboundProxy)}`);
    assert.match(error.message, /outboundProxy/);
  }
});

test('logging defaults to a timestamped rotating file under the data directory', () => {
  const config = validConfig();
  assert.deepEqual(config.logging, {
    directory: resolve('/base', 'data', 'logs'),
    fileName: 'luigi-%DATE%.log',
    level: 'info',
    maxSize: '20m',
    maxFiles: '14d',
    zippedArchive: true,
  });

  const dataDirectory = resolve('/base', 'var', 'luigi');
  const fromAbsoluteDataDir = validConfig({ dataDir: dataDirectory });
  assert.equal(fromAbsoluteDataDir.logging.directory, resolve(dataDirectory, 'logs'));
  assert.deepEqual(validConfig({ logging: {} }).logging, config.logging);
});

test('logging overrides are validated, normalized, and resolve a relative directory from the config directory', () => {
  const config = validConfig({
    logging: {
      directory: 'var/logs',
      fileName: 'service-%DATE%.txt',
      level: 'debug',
      maxSize: '0.5k',
      maxFiles: '7d',
      zippedArchive: false,
    },
  });
  assert.deepEqual(config.logging, {
    directory: resolve('/base', 'var', 'logs'),
    fileName: 'service-%DATE%.txt',
    level: 'debug',
    maxSize: '0.5k',
    maxFiles: '7d',
    zippedArchive: false,
  });

  assert.equal(
    validConfig({ logging: { directory: '/elsewhere/logs' } }).logging.directory,
    resolve('/elsewhere/logs'),
  );
  assert.equal(validConfig({ logging: { maxSize: '20M' } }).logging.maxSize, '20m');
  assert.equal(validConfig({ logging: { maxFiles: 5 } }).logging.maxFiles, '5');
  assert.equal(validConfig({ logging: { maxFiles: '7D' } }).logging.maxFiles, '7d');
  assert.equal(validConfig({ logging: { level: 'warn' } }).logging.level, 'warn');
});

test('a logging block that is not an object names logging', () => {
  for (const logging of [null, [], 'info', 5, true]) {
    const error = parseError(valid({ logging }));
    assert.equal(error.setting, 'logging', `for ${JSON.stringify(logging)}`);
    assert.match(error.message, /logging/);
  }
});

test('each invalid logging field names its setting path', () => {
  const invalid: readonly (readonly [string, unknown])[] = [
    ['logging.directory', ''],
    ['logging.directory', '   '],
    ['logging.directory', 42],
    ['logging.directory', null],
    ['logging.fileName', ''],
    ['logging.fileName', 'luigi.log'],
    ['logging.fileName', '../luigi-%DATE%.log'],
    ['logging.fileName', 'nested/luigi-%DATE%.log'],
    ['logging.fileName', 'nested\\luigi-%DATE%.log'],
    ['logging.fileName', '/absolute/luigi-%DATE%.log'],
    ['logging.fileName', 'C:\\absolute\\luigi-%DATE%.log'],
    ['logging.fileName', 'luigi-%DATE%.log/'],
    ['logging.fileName', 42],
    ['logging.level', 'trace'],
    ['logging.level', 'INFO'],
    ['logging.level', ''],
    ['logging.level', 1],
    ['logging.maxSize', ''],
    ['logging.maxSize', '20'],
    ['logging.maxSize', '0k'],
    ['logging.maxSize', '0.0m'],
    ['logging.maxSize', 'many'],
    ['logging.maxSize', '1.5m'],
    ['logging.maxSize', '20x'],
    ['logging.maxSize', 1024],
    ['logging.maxSize', null],
    ['logging.maxFiles', ''],
    ['logging.maxFiles', '0'],
    ['logging.maxFiles', '0d'],
    ['logging.maxFiles', '-1'],
    ['logging.maxFiles', '1.5d'],
    ['logging.maxFiles', 'forever'],
    ['logging.maxFiles', 0],
    ['logging.maxFiles', -2],
    ['logging.maxFiles', 1.5],
    ['logging.maxFiles', false],
    ['logging.zippedArchive', 'true'],
    ['logging.zippedArchive', 1],
    ['logging.zippedArchive', null],
  ];
  for (const [setting, value] of invalid) {
    const field = setting.slice('logging.'.length);
    const error = parseError(valid({ logging: { [field]: value } }));
    assert.equal(error.setting, setting, `for ${setting}=${JSON.stringify(value)}`);
    assert.match(
      error.message,
      new RegExp(setting.replace('.', '\\.')),
      `message for ${setting}=${JSON.stringify(value)} names the setting`,
    );
  }
});

test('unknown logging keys are rejected instead of silently using a default', () => {
  for (const key of ['maxfile', 'levle', 'directoryy', 'zipped']) {
    const error = parseError(valid({ logging: { [key]: 'typo', level: 'info' } }));
    assert.equal(error.setting, `logging.${key}`);
    assert.ok(
      error.message.includes(`logging.${key}`),
      `message names the unknown setting path: ${error.message}`,
    );
    assert.match(error.message, /unknown|recognized|unsupported/i);
  }
});

test('the file is read once, and a missing file is a startup error', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-config-'));
  try {
    const path = join(directory, 'custom.json');
    writeFileSync(path, valid({ dataDir: 'inside' }), 'utf8');
    const config = loadConfiguration(path, ADMIN_ENV);
    assert.equal(config.dataDir, join(directory, 'inside'));
    assert.equal(config.listen.port, 3000);

    const missing = join(directory, 'absent.json');
    assert.throws(
      () => loadConfiguration(missing),
      (error: unknown) =>
        error instanceof ConfigurationError && /cannot read configuration file/.test(error.message),
    );
  } finally {
    await removeScratchDirectory(directory);
  }
});

test('the documented default configuration path is a relative file name', () => {
  assert.equal(DEFAULT_CONFIG_PATH, 'luigi.config.json');
});

test('service startup settings validate the key after the configuration', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-settings-'));
  try {
    const path = join(directory, 'luigi.config.json');
    writeFileSync(path, valid(), 'utf8');

    const settings = loadServiceSettings(path, {
      ...ADMIN_ENV,
      [ENCRYPTION_KEY_ENV]: TEST_ENCRYPTION_KEY,
    });
    assert.equal(settings.config.adminToken, 'management-secret');
    assert.equal(settings.credentialCipher.decrypt(settings.credentialCipher.encrypt('x')), 'x');

    for (const env of [
      ADMIN_ENV,
      { ...ADMIN_ENV, [ENCRYPTION_KEY_ENV]: 'not-hex' },
      { ...ADMIN_ENV, [ENCRYPTION_KEY_ENV]: 'abcd' },
    ]) {
      assert.throws(
        () => loadServiceSettings(path, env),
        (error: unknown) =>
          error instanceof Error &&
          error.name === 'EncryptionKeyError' &&
          error.message.includes(ENCRYPTION_KEY_ENV),
      );
    }
  } finally {
    await removeScratchDirectory(directory);
  }
});
