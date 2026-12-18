import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { ENCRYPTION_KEY_ENV } from '../core/credential-cipher.ts';
import { TEST_ENCRYPTION_KEY } from '../fixtures/harness.ts';
import type { Configuration } from './configuration.ts';
import {
  DEFAULT_CONFIG_PATH,
  ConfigurationError,
  formatClientListenAddress,
  loadConfiguration,
  loadServiceSettings,
  parseConfiguration,
} from './configuration.ts';

/**
 * Ticket 03's configuration seam. Everything here is pure: JSON text in, a
 * validated value or an error naming the setting out.
 */

function valid(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ownSites: ['own.example'],
    publicUrl: 'https://luigi.example',
    dataDir: 'data',
    listen: '127.0.0.1:3000',
    adminToken: 'management-secret',
    ...overrides,
  });
}

function parseError(text: string, options?: Parameters<typeof parseConfiguration>[1]): ConfigurationError {
  try {
    parseConfiguration(text, options);
  } catch (error) {
    assert.ok(error instanceof ConfigurationError, `expected ConfigurationError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected configuration parsing to fail');
}

function validConfig(overrides: Record<string, unknown> = {}): Configuration {
  return parseConfiguration(valid(overrides), { baseDir: '/base' });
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
  for (const setting of ['ownSites', 'publicUrl', 'dataDir', 'listen', 'adminToken']) {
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

test('an invalid publicUrl, dataDir, or adminToken names that setting', () => {
  assert.match(parseError(valid({ publicUrl: 'not a url' })).message, /publicUrl/);
  assert.match(parseError(valid({ publicUrl: 'ftp://own.example' })).message, /publicUrl/);
  assert.match(parseError(valid({ dataDir: '  ' })).message, /dataDir/);
  assert.match(parseError(valid({ adminToken: '' })).message, /adminToken/);
});

test('optional per-extension settings are carried verbatim under their registry ids', () => {
  const extensions = {
    'some-extension': {
      instanceUrl: 'https://instance.example',
      clientId: 'client-id',
      clientSecret: 'client-secret',
    },
  };
  assert.deepEqual(validConfig({ extensions }).extensions, extensions);
  assert.equal(validConfig().extensions, undefined);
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

test('the file is read once, and a missing file is a startup error', () => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-config-'));
  try {
    const path = join(directory, 'custom.json');
    writeFileSync(path, valid({ dataDir: 'inside' }), 'utf8');
    const config = loadConfiguration(path);
    assert.equal(config.dataDir, join(directory, 'inside'));
    assert.equal(config.listen.port, 3000);

    const missing = join(directory, 'absent.json');
    assert.throws(
      () => loadConfiguration(missing),
      (error: unknown) =>
        error instanceof ConfigurationError && /cannot read configuration file/.test(error.message),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the documented default configuration path is a relative file name', () => {
  assert.equal(DEFAULT_CONFIG_PATH, 'luigi.config.json');
});

test('service startup settings validate the key after the configuration', () => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-settings-'));
  try {
    const path = join(directory, 'luigi.config.json');
    writeFileSync(path, valid(), 'utf8');

    const settings = loadServiceSettings(path, { [ENCRYPTION_KEY_ENV]: TEST_ENCRYPTION_KEY });
    assert.equal(settings.config.adminToken, 'management-secret');
    assert.equal(settings.credentialCipher.decrypt(settings.credentialCipher.encrypt('x')), 'x');

    for (const env of [
      {},
      { [ENCRYPTION_KEY_ENV]: 'not-hex' },
      { [ENCRYPTION_KEY_ENV]: 'abcd' },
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
    rmSync(directory, { recursive: true, force: true });
  }
});
