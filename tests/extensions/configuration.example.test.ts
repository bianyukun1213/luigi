import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  ADMIN_TOKEN_ENV,
  loadServiceSettings,
  parseConfiguration,
} from '../../src/config/configuration.ts';
import { ENCRYPTION_KEY_ENV } from '../../src/core/credential-cipher.ts';
import { TEST_ENCRYPTION_KEY, adminEnvironment } from '../support/harness/harness.ts';
import {
  TELEGRAM_COMMAND_MENU_DESCRIPTION_KEYS,
  TELEGRAM_COMMAND_REPLY_KEYS,
} from '../../src/extensions/command-messages.ts';

const REPO = join(import.meta.dirname, '..', '..');
const SAMPLE_PATH = join(REPO, 'luigi.config.example.json');
const SAMPLE_TEXT = readFileSync(SAMPLE_PATH, 'utf8');
const SAMPLE = JSON.parse(SAMPLE_TEXT) as Record<string, unknown>;

const TOP_LEVEL_KEYS = [
  'ownSites',
  'dataDir',
  'listen',
  'publicUrl',
  'outboundProxy',
  'extensions',
  'avatarStorage',
  'logging',
] as const;
const AVATAR_STORAGE_KEYS = [
  'endpoint',
  'bucket',
  'region',
  'keyPrefix',
  'forcePathStyle',
  'publicBaseUrl',
] as const;
const LOGGING_KEYS = [
  'directory',
  'fileName',
  'level',
  'maxSize',
  'maxFiles',
  'zippedArchive',
] as const;
const MASTODON_SETTINGS = {
  enabled: true,
  instanceUrl: 'https://mastodon.social',
  clientId: 'replace-with-your-application-client-id',
};
const AVATAR_STORAGE_SETTINGS = {
  endpoint: 'https://account-id.r2.cloudflarestorage.com',
  bucket: 'luigi-avatars',
  region: 'auto',
  keyPrefix: 'avatars/',
  forcePathStyle: false,
  publicBaseUrl: 'https://avatars.example.com',
};
const LOGGING_SETTINGS = {
  directory: './data/logs',
  fileName: 'luigi-%DATE%.log',
  level: 'info',
  maxSize: '20m',
  maxFiles: '14d',
  zippedArchive: true,
};

const ENV: Record<string, string> = {
  ...adminEnvironment(),
  [ENCRYPTION_KEY_ENV]: TEST_ENCRYPTION_KEY,
  LUIGI_MASTODON_CLIENT_SECRET: 'sample-mastodon-secret',
  AWS_ACCESS_KEY_ID: 'AKIDSAMPLEEXAMPLE',
  AWS_SECRET_ACCESS_KEY: 'SECRETSAMPLEEXAMPLE',
};

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

test('the starter configuration uses the documented setting order and complete sample values', () => {
  assert.deepEqual(Object.keys(SAMPLE), TOP_LEVEL_KEYS);
  assert.deepEqual(SAMPLE['ownSites'], ['example.com']);
  assert.equal(SAMPLE['dataDir'], './data');
  assert.equal(SAMPLE['listen'], '127.0.0.1:8731');
  assert.equal(SAMPLE['publicUrl'], 'https://luigi.example.com');
  assert.equal(SAMPLE['outboundProxy'], null);

  const extensions = asRecord(SAMPLE['extensions']);
  assert.deepEqual(Object.keys(extensions), ['mastodon', 'telegram']);
  const mastodon = asRecord(extensions['mastodon']);
  assert.deepEqual(Object.keys(mastodon), ['enabled', 'instanceUrl', 'clientId']);
  assert.deepEqual(mastodon, MASTODON_SETTINGS);

  const telegram = asRecord(extensions['telegram']);
  assert.deepEqual(Object.keys(telegram), ['enabled', 'commandMessages']);
  assert.equal(telegram['enabled'], true);
  const commandMessages = asRecord(telegram['commandMessages']);
  assert.deepEqual(Object.keys(commandMessages), ['default', 'en', 'zh', 'ru']);
  for (const [language, blockValue] of Object.entries(commandMessages)) {
    const block = asRecord(blockValue);
    assert.deepEqual(
      Object.keys(block),
      ['menuDescriptions', 'helpText', 'replies'],
      `language block ${language} keeps the documented field order`,
    );
    assert.deepEqual(
      Object.keys(asRecord(block['menuDescriptions'])),
      TELEGRAM_COMMAND_MENU_DESCRIPTION_KEYS,
      `language block ${language} keeps the documented menu order`,
    );
    assert.equal(typeof block['helpText'], 'string');
    assert.deepEqual(
      Object.keys(asRecord(block['replies'])),
      TELEGRAM_COMMAND_REPLY_KEYS,
      `language block ${language} keeps the documented reply order`,
    );
  }

  const avatarStorage = asRecord(SAMPLE['avatarStorage']);
  assert.deepEqual(Object.keys(avatarStorage), AVATAR_STORAGE_KEYS);
  assert.deepEqual(avatarStorage, AVATAR_STORAGE_SETTINGS);

  const logging = asRecord(SAMPLE['logging']);
  assert.deepEqual(Object.keys(logging), LOGGING_KEYS);
  assert.deepEqual(logging, LOGGING_SETTINGS);
});

test('the starter configuration loads and resolves every documented block', () => {
  const settings = loadServiceSettings(SAMPLE_PATH, ENV);
  const config = settings.config;

  assert.deepEqual(config.ownSites, ['example.com']);
  assert.equal(config.dataDir, resolve(REPO, 'data'));
  assert.deepEqual(config.listen, { host: '127.0.0.1', port: 8731 });
  assert.equal(config.publicUrl, 'https://luigi.example.com');
  assert.equal(config.outboundProxy, undefined);

  const extensions = asRecord(config.extensions);
  assert.deepEqual(extensions['telegram'], asRecord(SAMPLE['extensions'])['telegram']);
  assert.deepEqual(extensions['mastodon'], {
    ...MASTODON_SETTINGS,
    clientSecret: ENV.LUIGI_MASTODON_CLIENT_SECRET,
  });

  assert.deepEqual(config.avatarStorage, {
    ...AVATAR_STORAGE_SETTINGS,
    credentials: {
      accessKeyId: ENV.AWS_ACCESS_KEY_ID,
      secretAccessKey: ENV.AWS_SECRET_ACCESS_KEY,
    },
  });
  assert.equal(config.logging.directory, resolve(REPO, 'data', 'logs'));
  assert.equal(config.logging.fileName, 'luigi-%DATE%.log');
  assert.equal(config.logging.level, 'info');
  assert.equal(config.logging.maxSize, '20m');
  assert.equal(config.logging.maxFiles, '14d');
  assert.equal(config.logging.zippedArchive, true);
  assert.equal(config.adminToken, ENV[ADMIN_TOKEN_ENV]);
});

test('validated configuration objects follow the starter file setting order', () => {
  const parsed = parseConfiguration(
    JSON.stringify({ ...SAMPLE, outboundProxy: 'http://proxy:7890' }),
    { baseDir: REPO, env: ENV },
  );

  assert.deepEqual(Object.keys(parsed), [
    ...TOP_LEVEL_KEYS,
    'adminToken',
  ]);
  assert.deepEqual(Object.keys(parsed.avatarStorage ?? {}), [
    ...AVATAR_STORAGE_KEYS,
    'credentials',
  ]);
  assert.deepEqual(Object.keys(parsed.logging), LOGGING_KEYS);
});
