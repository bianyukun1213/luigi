import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ENCRYPTION_KEY_ENV } from '../core/credential-cipher.ts';
import { TEST_ENCRYPTION_KEY } from '../fixtures/harness.ts';
import { ConfigurationError, loadConfiguration, loadServiceSettings, parseConfiguration } from './configuration.ts';

const AWS_ENV = {
  AWS_ACCESS_KEY_ID: 'AKIDTESTEXAMPLE',
  AWS_SECRET_ACCESS_KEY: 'SECRETTESTEXAMPLE',
  AWS_SESSION_TOKEN: 'SESSIONTESTEXAMPLE',
};

function text(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ownSites: ['own.example'],
    publicUrl: 'https://luigi.example',
    dataDir: 'data',
    listen: '127.0.0.1:3000',
    adminToken: 'management-secret',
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
    parseConfiguration(input, { env });
  } catch (error) {
    assert.ok(error instanceof ConfigurationError, `expected ConfigurationError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected configuration parsing to fail');
}

test('avatarStorage is absent by default and needs no AWS environment variables', () => {
  const config = parseConfiguration(text(), { env: {} });
  assert.equal(config.avatarStorage, undefined);
  const withNull = parseConfiguration(text({ avatarStorage: null }), { env: {} });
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
    { env: AWS_ENV },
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
    { env: { AWS_ACCESS_KEY_ID: 'key', AWS_SECRET_ACCESS_KEY: 'secret', AWS_SESSION_TOKEN: '   ' } },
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

test('credentials in the JSON document are used and take precedence over the environment', () => {
  const config = parseConfiguration(
    text({
      avatarStorage: validStorage({
        credentials: {
          accessKeyId: 'JSONKEY',
          secretAccessKey: 'JSONSECRET',
          sessionToken: 'JSONSESSION',
        },
      }),
    }),
    { env: AWS_ENV },
  );
  assert.deepEqual(config.avatarStorage?.credentials, {
    accessKeyId: 'JSONKEY',
    secretAccessKey: 'JSONSECRET',
    sessionToken: 'JSONSESSION',
  });

  const fileOnly = parseConfiguration(
    text({
      avatarStorage: validStorage({
        credentials: { accessKeyId: 'FILEKEY', secretAccessKey: 'FILESECRET' },
      }),
    }),
    { env: {} },
  );
  assert.deepEqual(fileOnly.avatarStorage?.credentials, {
    accessKeyId: 'FILEKEY',
    secretAccessKey: 'FILESECRET',
  });

  const noMixedSession = parseConfiguration(
    text({
      avatarStorage: validStorage({
        credentials: { accessKeyId: 'FILEKEY', secretAccessKey: 'FILESECRET' },
      }),
    }),
    { env: AWS_ENV },
  );
  assert.deepEqual(noMixedSession.avatarStorage?.credentials, {
    accessKeyId: 'FILEKEY',
    secretAccessKey: 'FILESECRET',
  });
  assert.equal('sessionToken' in (noMixedSession.avatarStorage?.credentials ?? {}), false);

  const blankSession = parseConfiguration(
    text({
      avatarStorage: validStorage({
        credentials: {
          accessKeyId: 'FILEKEY',
          secretAccessKey: 'FILESECRET',
          sessionToken: '   ',
        },
      }),
    }),
    { env: AWS_ENV },
  );
  assert.deepEqual(blankSession.avatarStorage?.credentials, {
    accessKeyId: 'FILEKEY',
    secretAccessKey: 'FILESECRET',
  });

  const envFallback = parseConfiguration(
    text({ avatarStorage: validStorage({ credentials: null }) }),
    { env: AWS_ENV },
  );
  assert.equal(envFallback.avatarStorage?.credentials.accessKeyId, AWS_ENV.AWS_ACCESS_KEY_ID);
  assert.equal(envFallback.avatarStorage?.credentials.secretAccessKey, AWS_ENV.AWS_SECRET_ACCESS_KEY);
});

test('malformed credentials in the JSON document fail naming the setting without echoing the secret', () => {
  const cases: readonly [string, unknown][] = [
    ['avatarStorage.credentials', 'plain-text'],
    ['avatarStorage.credentials', ['key', 'secret']],
    ['avatarStorage.credentials.accessKeyId', {}],
    ['avatarStorage.credentials.accessKeyId', { accessKeyId: '', secretAccessKey: 's' }],
    ['avatarStorage.credentials.accessKeyId', { accessKeyId: '   ', secretAccessKey: 's' }],
    ['avatarStorage.credentials.accessKeyId', { accessKeyId: 42, secretAccessKey: 's' }],
    ['avatarStorage.credentials.secretAccessKey', { accessKeyId: 'k' }],
    ['avatarStorage.credentials.secretAccessKey', { accessKeyId: 'k', secretAccessKey: '  ' }],
    ['avatarStorage.credentials.secretAccessKey', { accessKeyId: 'k', secretAccessKey: 42 }],
    [
      'avatarStorage.credentials.sessionToken',
      { accessKeyId: 'k', secretAccessKey: 's', sessionToken: 42 },
    ],
    [
      'avatarStorage.credentials.sessiontoken',
      { accessKeyId: 'k', secretAccessKey: 's', sessiontoken: 'typo' },
    ],
    [
      'avatarStorage.credentials.accessKey',
      { accessKey: 'k', accessKeyId: 'k', secretAccessKey: 's' },
    ],
  ];
  for (const [setting, credentials] of cases) {
    const error = parseError(text({ avatarStorage: validStorage({ credentials }) }), {});
    assert.equal(error.setting, setting);
    assert.ok(error.message.includes(setting));
    assert.equal(error.message.includes('SUPERSECRETVALUE'), false);
  }

  const missingAccessKey = parseError(
    text({
      avatarStorage: validStorage({
        credentials: { secretAccessKey: 'SUPERSECRETVALUE' },
      }),
    }),
    {},
  );
  assert.equal(missingAccessKey.setting, 'avatarStorage.credentials.accessKeyId');
  assert.equal(missingAccessKey.message.includes('SUPERSECRETVALUE'), false);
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

test('loadConfiguration and loadServiceSettings pass env through to avatarStorage credentials', () => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-avatar-config-'));
  try {
    const path = join(directory, 'luigi.config.json');
    writeFileSync(path, text({ dataDir: join(directory, 'data'), avatarStorage: validStorage() }), 'utf8');

    const loaded = loadConfiguration(path, AWS_ENV);
    assert.equal(loaded.avatarStorage?.credentials.accessKeyId, AWS_ENV.AWS_ACCESS_KEY_ID);
    assert.equal(loaded.avatarStorage?.publicBaseUrl, 'https://avatars.example.com');

    const env = { ...AWS_ENV, [ENCRYPTION_KEY_ENV]: TEST_ENCRYPTION_KEY };
    const settings = loadServiceSettings(path, env);
    assert.equal(settings.config.avatarStorage?.bucket, 'avatars-bucket');
    assert.equal(settings.credentialCipher.decrypt(settings.credentialCipher.encrypt('x')), 'x');

    assert.throws(
      () => loadServiceSettings(path, { [ENCRYPTION_KEY_ENV]: TEST_ENCRYPTION_KEY }),
      (error: unknown) =>
        error instanceof ConfigurationError &&
        error.setting === 'AWS_ACCESS_KEY_ID' &&
        error.message.includes('AWS_ACCESS_KEY_ID'),
    );
    assert.throws(
      () => loadConfiguration(path, { AWS_ACCESS_KEY_ID: 'key' }),
      (error: unknown) =>
        error instanceof ConfigurationError &&
        error.setting === 'AWS_SECRET_ACCESS_KEY',
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
