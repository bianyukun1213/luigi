import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ENCRYPTION_KEY_ENV } from '../../src/core/credential-cipher.ts';
import { REQUIRED_EXTENSIONS } from '../support/fixtures/command-message-fixtures.ts';
import { TEST_ENCRYPTION_KEY, adminEnvironment } from '../support/harness/harness.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  ConfigurationError,
  loadConfiguration,
  loadServiceSettings,
  parseConfiguration,
} from '../../src/config/configuration.ts';

const ADMIN_ENV = adminEnvironment();
const AWS_ENV = {
  AWS_ACCESS_KEY_ID: 'AKIDTESTEXAMPLE',
  AWS_SECRET_ACCESS_KEY: 'SECRETTESTEXAMPLE',
  AWS_SESSION_TOKEN: 'SESSIONTESTEXAMPLE',
};
const ENV = { ...ADMIN_ENV, ...AWS_ENV };

function text(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ownSites: ['own.example'],
    dataDir: 'data',
    listen: '127.0.0.1:3000',
    publicUrl: 'https://luigi.example',
    extensions: REQUIRED_EXTENSIONS,
    ...overrides,
  });
}

function validStorage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    endpoint: 'https://account.r2.cloudflarestorage.com',
    bucket: 'avatars-bucket',
    publicBaseUrl: 'https://avatars.example.com',
    ...overrides,
  };
}

function parseError(input: string, env: Record<string, string | undefined> = AWS_ENV): ConfigurationError {
  try {
    parseConfiguration(input, { env: { ...ADMIN_ENV, ...env } });
  } catch (error) {
    assert.ok(error instanceof ConfigurationError, `expected ConfigurationError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected configuration parsing to fail');
}

test('avatarStorage is absent by default and needs no AWS environment variables', () => {
  const config = parseConfiguration(text(), { env: ADMIN_ENV });
  assert.equal(config.avatarStorage, undefined);
  const withNull = parseConfiguration(text({ avatarStorage: null }), { env: ADMIN_ENV });
  assert.equal(withNull.avatarStorage, undefined);
});

test('a minimal avatarStorage block validates, fills defaults, normalizes URLs, and reads credentials from env', () => {
  const config = parseConfiguration(
    text({
      avatarStorage: validStorage({
        endpoint: ' https://account.r2.cloudflarestorage.com/ ',
        publicBaseUrl: 'https://avatars.example.com/cdn/avatars///',
      }),
    }),
    { env: ENV },
  );
  assert.deepEqual(config.avatarStorage, {
    endpoint: 'https://account.r2.cloudflarestorage.com',
    bucket: 'avatars-bucket',
    publicBaseUrl: 'https://avatars.example.com/cdn/avatars',
    region: 'auto',
    keyPrefix: 'avatars/',
    forcePathStyle: false,
    credentials: {
      accessKeyId: 'AKIDTESTEXAMPLE',
      secretAccessKey: 'SECRETTESTEXAMPLE',
      sessionToken: 'SESSIONTESTEXAMPLE',
    },
  });
});

test('avatarStorage options override defaults and the session token is optional', () => {
  const config = parseConfiguration(
    text({
      avatarStorage: validStorage({
        region: 'us-east-1',
        keyPrefix: 'media/avatars',
        forcePathStyle: true,
      }),
    }),
    {
      env: {
        ...ADMIN_ENV,
        AWS_ACCESS_KEY_ID: 'key',
        AWS_SECRET_ACCESS_KEY: 'secret',
        AWS_SESSION_TOKEN: '   ',
      },
    },
  );
  assert.equal(config.avatarStorage?.region, 'us-east-1');
  assert.equal(config.avatarStorage?.keyPrefix, 'media/avatars/');
  assert.equal(config.avatarStorage?.forcePathStyle, true);
  assert.deepEqual(config.avatarStorage?.credentials, {
    accessKeyId: 'key',
    secretAccessKey: 'secret',
  });
  assert.equal('sessionToken' in (config.avatarStorage?.credentials ?? {}), false);
});

test('credentials in the JSON document are ignored; the environment is the only source', () => {
  const config = parseConfiguration(
    text({
      avatarStorage: validStorage({
        credentials: { accessKeyId: 'JSONKEY', secretAccessKey: 'JSONSECRET' },
        accessKeyId: 'JSONKEY',
        secretAccessKey: 'JSONSECRET',
      }),
    }),
    { env: ENV },
  );
  assert.equal(config.avatarStorage?.credentials.accessKeyId, AWS_ENV.AWS_ACCESS_KEY_ID);
  assert.equal(config.avatarStorage?.credentials.secretAccessKey, AWS_ENV.AWS_SECRET_ACCESS_KEY);

  const missing = parseError(text({ avatarStorage: validStorage() }), {});
  assert.equal(missing.setting, 'AWS_ACCESS_KEY_ID');
  assert.match(missing.message, /AWS_ACCESS_KEY_ID/);
});

test('missing or blank AWS credentials fail naming the exact environment variable', () => {
  for (const [env, name] of [
    [{}, 'AWS_ACCESS_KEY_ID'],
    [{ AWS_ACCESS_KEY_ID: '   ' }, 'AWS_ACCESS_KEY_ID'],
    [{ AWS_ACCESS_KEY_ID: 'key' }, 'AWS_SECRET_ACCESS_KEY'],
    [{ AWS_ACCESS_KEY_ID: 'key', AWS_SECRET_ACCESS_KEY: '\t' }, 'AWS_SECRET_ACCESS_KEY'],
  ] as const) {
    const error = parseError(text({ avatarStorage: validStorage() }), { ...env });
    assert.equal(error.setting, name);
    assert.match(error.message, new RegExp(name));
  }
});

test('each invalid avatarStorage setting is named in its error', () => {
  const cases: readonly [string, Record<string, unknown>][] = [
    ['avatarStorage.endpoint', { endpoint: undefined }],
    ['avatarStorage.endpoint', { endpoint: '' }],
    ['avatarStorage.endpoint', { endpoint: 'not a url' }],
    ['avatarStorage.endpoint', { endpoint: 'ftp://example.com' }],
    ['avatarStorage.endpoint', { endpoint: 'https://user:pass@example.com' }],
    ['avatarStorage.endpoint', { endpoint: 'https://example.com/?x=1' }],
    ['avatarStorage.bucket', { bucket: undefined }],
    ['avatarStorage.bucket', { bucket: '' }],
    ['avatarStorage.bucket', { bucket: 'has space' }],
    ['avatarStorage.bucket', { bucket: 'has/slash' }],
    ['avatarStorage.bucket', { bucket: 'has..dots' }],
    ['avatarStorage.publicBaseUrl', { publicBaseUrl: undefined }],
    ['avatarStorage.publicBaseUrl', { publicBaseUrl: 'not a url' }],
    ['avatarStorage.publicBaseUrl', { publicBaseUrl: 'ftp://example.com' }],
    ['avatarStorage.publicBaseUrl', { publicBaseUrl: 'https://user:pass@example.com/avatars' }],
    ['avatarStorage.publicBaseUrl', { publicBaseUrl: 'https://example.com/avatars?x=1' }],
    ['avatarStorage.publicBaseUrl', { publicBaseUrl: 'https://example.com/avatars#frag' }],
    ['avatarStorage.region', { region: '' }],
    ['avatarStorage.region', { region: 42 }],
    ['avatarStorage.keyPrefix', { keyPrefix: '' }],
    ['avatarStorage.keyPrefix', { keyPrefix: '/leading' }],
    ['avatarStorage.keyPrefix', { keyPrefix: 'back\\slash' }],
    ['avatarStorage.keyPrefix', { keyPrefix: 'avatars/../escape' }],
    ['avatarStorage.keyPrefix', { keyPrefix: 'avatars?x' }],
    ['avatarStorage.keyPrefix', { keyPrefix: 'avatars#x' }],
    ['avatarStorage.keyPrefix', { keyPrefix: 'with space/' }],
    ['avatarStorage.forcePathStyle', { forcePathStyle: 'yes' }],
  ];
  for (const [setting, override] of cases) {
    const storage = validStorage(override);
    for (const [key, value] of Object.entries(override)) {
      if (value === undefined) delete storage[key];
    }
    const error = parseError(text({ avatarStorage: storage }));
    assert.equal(error.setting, setting, `expected ${setting} for ${JSON.stringify(override)}`);
    assert.match(error.message, new RegExp(setting.replace('.', '\\.')));
  }
});

test('avatarStorage must be a JSON object', () => {
  for (const avatarStorage of ['yes', 42, [], [{ endpoint: 'x' }]]) {
    const error = parseError(text({ avatarStorage }), {});
    assert.equal(error.setting, 'avatarStorage');
    assert.match(error.message, /avatarStorage/);
  }
});

test('loadConfiguration and loadServiceSettings pass env through to avatarStorage credentials', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-avatar-config-'));
  try {
    const path = join(directory, 'luigi.config.json');
    writeFileSync(path, text({ dataDir: join(directory, 'data'), avatarStorage: validStorage() }), 'utf8');

    const loaded = loadConfiguration(path, ENV);
    assert.equal(loaded.avatarStorage?.credentials.accessKeyId, AWS_ENV.AWS_ACCESS_KEY_ID);
    assert.equal(loaded.avatarStorage?.publicBaseUrl, 'https://avatars.example.com');

    const env = { ...ENV, [ENCRYPTION_KEY_ENV]: TEST_ENCRYPTION_KEY };
    const settings = loadServiceSettings(path, env);
    assert.equal(settings.config.avatarStorage?.bucket, 'avatars-bucket');
    assert.equal(settings.credentialCipher.decrypt(settings.credentialCipher.encrypt('x')), 'x');

    assert.throws(
      () =>
        loadServiceSettings(path, {
          ...ADMIN_ENV,
          [ENCRYPTION_KEY_ENV]: TEST_ENCRYPTION_KEY,
        }),
      (error: unknown) =>
        error instanceof ConfigurationError &&
        error.setting === 'AWS_ACCESS_KEY_ID' &&
        error.message.includes('AWS_ACCESS_KEY_ID'),
    );
    assert.throws(
      () => loadConfiguration(path, { ...ADMIN_ENV, AWS_ACCESS_KEY_ID: 'key' }),
      (error: unknown) =>
        error instanceof ConfigurationError &&
        error.setting === 'AWS_SECRET_ACCESS_KEY',
    );
  } finally {
    await removeScratchDirectory(directory);
  }
});
