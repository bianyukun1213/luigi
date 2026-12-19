import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ConfigurationError, parseConfiguration } from '../config/configuration.ts';
import { REQUIRED_COMMAND_MESSAGES } from './command-message-fixtures.ts';

/**
 * The required `extensions.telegram.commandMessages.default` block and optional
 * two-letter ISO 639-1 language blocks are validated at the pure configuration
 * seam. Every failure names the complete setting path, including the language
 * block and field.
 */

const PATH = 'extensions.telegram.commandMessages';
const REPLY_KEYS = [
  'webmentionDisabled',
  'webmentionAlreadyDisabled',
  'webmentionEnabled',
  'webmentionAlreadyEnabled',
] as const;

type Plain = Record<string, unknown>;

function validMessages(): {
  default: { menuDescription: string; replies: Record<string, string> };
} {
  return JSON.parse(JSON.stringify(REQUIRED_COMMAND_MESSAGES)) as {
    default: { menuDescription: string; replies: Record<string, string> };
  };
}

function configText(...args: [] | [unknown]): string {
  const extensions: unknown =
    args.length === 0 ? { telegram: { commandMessages: validMessages() } } : args[0];
  return JSON.stringify({
    ownSites: ['own.example'],
    publicUrl: 'https://luigi.example',
    dataDir: 'data',
    listen: '127.0.0.1:3000',
    adminToken: 'management-secret',
    ...(extensions === undefined ? {} : { extensions }),
  });
}

function parseError(extensions: unknown): ConfigurationError {
  try {
    parseConfiguration(configText(extensions));
  } catch (error) {
    assert.ok(
      error instanceof ConfigurationError,
      `expected ConfigurationError, got ${String(error)}`,
    );
    return error;
  }
  assert.fail('expected configuration parsing to fail');
}

function assertSettingError(extensions: unknown, setting: string): void {
  const error = parseError(extensions);
  assert.equal(error.setting, setting);
  assert.ok(
    error.message.includes(setting),
    `message names the complete setting path ${setting}: ${error.message}`,
  );
}

function withDefaultField(name: string, value: unknown): unknown {
  const messages = validMessages() as unknown as { default: Plain };
  messages.default[name] = value;
  return { telegram: { commandMessages: messages } };
}

function withReply(key: string, value: unknown): unknown {
  const messages = validMessages();
  messages.default.replies[key] = value as string;
  return { telegram: { commandMessages: messages } };
}

function withoutReply(key: string): unknown {
  const messages = validMessages() as { default: { replies: Record<string, string> } };
  delete messages.default.replies[key];
  return { telegram: { commandMessages: messages } };
}

function withExtraReply(key: string, value: unknown): unknown {
  const messages = validMessages() as { default: { replies: Record<string, unknown> } };
  messages.default.replies[key] = value;
  return { telegram: { commandMessages: messages } };
}

test('a default-only Telegram command message block is accepted and stored verbatim', () => {
  const messages = validMessages();
  messages.default.menuDescription = '  Use /webmention off or /webmention on.\n*not markdown*  ';
  messages.default.replies['webmentionDisabled'] = '  Off: <b>no markup</b>\nsecond line  ';
  messages.default.replies['webmentionAlreadyDisabled'] = 'Already off.\n\nStill off.';
  messages.default.replies['webmentionEnabled'] = 'On: [plain] *text*';
  messages.default.replies['webmentionAlreadyEnabled'] = 'Already on.';
  const config = parseConfiguration(
    configText({ telegram: { commandMessages: messages } }),
  );
  assert.deepEqual(config.extensions?.['telegram'], { commandMessages: messages });
});

test('commandMessages is required even when no extension settings or no account exists', () => {
  assertSettingError(undefined, PATH);
  assertSettingError({}, PATH);
  assertSettingError({ telegram: {} }, PATH);
  assertSettingError({ telegram: { apiBaseUrl: 'http://127.0.0.1:8081' } }, PATH);
});

test('a malformed commandMessages container names the complete path', () => {
  for (const value of [null, [], 'text', 7, true]) {
    assertSettingError({ telegram: { commandMessages: value } }, PATH);
  }
  for (const telegram of [null, [], 'text', 7]) {
    assertSettingError({ telegram }, PATH);
  }
});

test('the default language block is required and must be an object', () => {
  assertSettingError({ telegram: { commandMessages: {} } }, `${PATH}.default`);
  for (const value of [null, [], 'text', 7, true]) {
    assertSettingError({ telegram: { commandMessages: { default: value } } }, `${PATH}.default`);
  }
});

test('menuDescription is required, non-blank and within the Telegram 3-256 character limit', () => {
  const messages = validMessages() as unknown as { default: Plain };
  delete messages.default['menuDescription'];
  assertSettingError(
    { telegram: { commandMessages: messages } },
    `${PATH}.default.menuDescription`,
  );
  for (const value of [null, 7, true, [], {}, '']) {
    assertSettingError(withDefaultField('menuDescription', value), `${PATH}.default.menuDescription`);
  }
  for (const value of ['   ', '\n\t\n', 'ab', 'a'.repeat(257)]) {
    assertSettingError(withDefaultField('menuDescription', value), `${PATH}.default.menuDescription`);
  }
  for (const value of ['abc', 'a'.repeat(256), '  \npunctuation! é 中文  ']) {
    const config = parseConfiguration(
      configText(withDefaultField('menuDescription', value)),
    );
    const block = (config.extensions?.['telegram'] as Plain)['commandMessages'] as {
      default: { menuDescription: string };
    };
    assert.equal(block.default.menuDescription, value);
  }
});

test('an unknown key in a language block names the complete path', () => {
  assertSettingError(withDefaultField('extra', 'value'), `${PATH}.default.extra`);
});

test('replies is required, must be an object and accepts only the four outcome keys', () => {
  const messages = validMessages() as unknown as { default: Plain };
  delete messages.default['replies'];
  assertSettingError({ telegram: { commandMessages: messages } }, `${PATH}.default.replies`);
  for (const value of [null, [], 'text', 7, true]) {
    assertSettingError(withDefaultField('replies', value), `${PATH}.default.replies`);
  }
  assertSettingError(withExtraReply('unknownOutcome', 'text'), `${PATH}.default.replies.unknownOutcome`);
});

test('each of the four replies is required, non-blank and fits the 4096 character limit', () => {
  for (const key of REPLY_KEYS) {
    const setting = `${PATH}.default.replies.${key}`;
    assertSettingError(withoutReply(key), setting);
    for (const value of [null, 7, true, [], {}, '']) {
      assertSettingError(withReply(key, value), setting);
    }
    for (const value of ['   ', '\n\t\n', 'x'.repeat(4097)]) {
      assertSettingError(withReply(key, value), setting);
    }
    for (const value of ['x', 'x'.repeat(4096), '  \npunctuation! é 中文  ']) {
      const config = parseConfiguration(
        configText(withReply(key, value)),
      );
      const block = (config.extensions?.['telegram'] as Plain)['commandMessages'] as {
        default: { replies: Record<string, string> };
      };
      assert.equal(block.default.replies[key], value);
    }
  }
});

test('optional two-letter language blocks are accepted beside default and stored verbatim', () => {
  const messages = validMessages() as unknown as Plain;
  messages['zh'] = {
    menuDescription: '发送 /webmention off 或 /webmention on。',
    replies: {
      webmentionDisabled: '已关闭。\n第二行',
      webmentionAlreadyDisabled: '本来已关闭。',
      webmentionEnabled: '已开启。',
      webmentionAlreadyEnabled: '本来已开启。',
    },
  };
  messages['en'] = {
    menuDescription: 'Use /webmention off or /webmention on.',
    replies: {
      webmentionDisabled: 'Off.',
      webmentionAlreadyDisabled: 'Already off.',
      webmentionEnabled: 'On.',
      webmentionAlreadyEnabled: 'Already on.',
    },
  };
  const config = parseConfiguration(
    configText({ telegram: { commandMessages: messages } }),
  );
  assert.deepEqual(config.extensions?.['telegram'], { commandMessages: messages });
});

test('every ISO 639-1 two-letter code is accepted as an optional language block', () => {
  // The complete ISO 639-1 code set, independent of the validator's own table.
  const codes = [
    'aa', 'ab', 'ae', 'af', 'ak', 'am', 'an', 'ar', 'as', 'av', 'ay', 'az',
    'ba', 'be', 'bg', 'bh', 'bi', 'bm', 'bn', 'bo', 'br', 'bs',
    'ca', 'ce', 'ch', 'co', 'cr', 'cs', 'cu', 'cv', 'cy',
    'da', 'de', 'dv', 'dz',
    'ee', 'el', 'en', 'eo', 'es', 'et', 'eu',
    'fa', 'ff', 'fi', 'fj', 'fo', 'fr', 'fy',
    'ga', 'gd', 'gl', 'gn', 'gu', 'gv',
    'ha', 'he', 'hi', 'ho', 'hr', 'ht', 'hu', 'hy', 'hz',
    'ia', 'id', 'ie', 'ig', 'ii', 'ik', 'io', 'is', 'it', 'iu',
    'ja', 'jv',
    'ka', 'kg', 'ki', 'kj', 'kk', 'kl', 'km', 'kn', 'ko', 'kr', 'ks', 'ku', 'kv', 'kw', 'ky',
    'la', 'lb', 'lg', 'li', 'ln', 'lo', 'lt', 'lu', 'lv',
    'mg', 'mh', 'mi', 'mk', 'ml', 'mn', 'mr', 'ms', 'mt', 'my',
    'na', 'nb', 'nd', 'ne', 'ng', 'nl', 'nn', 'no', 'nr', 'nv', 'ny',
    'oc', 'oj', 'om', 'or', 'os',
    'pa', 'pi', 'pl', 'ps', 'pt',
    'qu',
    'rm', 'rn', 'ro', 'ru', 'rw',
    'sa', 'sc', 'sd', 'se', 'sg', 'si', 'sk', 'sl', 'sm', 'sn', 'so', 'sq', 'sr', 'ss', 'st', 'su', 'sv', 'sw',
    'ta', 'te', 'tg', 'th', 'ti', 'tk', 'tl', 'tn', 'to', 'tr', 'ts', 'tt', 'tw', 'ty',
    'ug', 'uk', 'ur', 'uz',
    've', 'vi', 'vo',
    'wa', 'wo',
    'xh',
    'yi', 'yo',
    'za', 'zh', 'zu',
  ];
  assert.equal(codes.length, 184);
  for (const code of codes) {
    const messages = validMessages() as unknown as Plain;
    messages[code] = validMessages().default;
    const config = parseConfiguration(
      configText({ telegram: { commandMessages: messages } }),
    );
    const stored = (config.extensions?.['telegram'] as Plain)['commandMessages'] as Plain;
    assert.deepEqual(stored[code], validMessages().default, `${code} is stored`);
  }
});

test('malformed and unknown language keys are rejected with their complete path', () => {
  for (const key of ['english', 'ZH', 'z', 'zh-hans', 'xx', 'Default', 'en-GB', 'zh_Hans']) {
    const messages = validMessages() as unknown as Plain;
    messages[key] = validMessages().default;
    assertSettingError(
      { telegram: { commandMessages: messages } },
      `${PATH}.${key}`,
    );
  }
});

test('an optional language block is all-or-nothing and every error names the complete path', () => {
  const make = (block: unknown): unknown => {
    const messages = validMessages() as unknown as Plain;
    messages['zh'] = block;
    return { telegram: { commandMessages: messages } };
  };
  const zh = () =>
    JSON.parse(JSON.stringify(validMessages().default)) as {
      menuDescription: string;
      replies: Record<string, string>;
    };

  assertSettingError(make(null), `${PATH}.zh`);
  assertSettingError(make([]), `${PATH}.zh`);
  assertSettingError(make('text'), `${PATH}.zh`);

  const noMenu = zh() as unknown as Plain;
  delete noMenu['menuDescription'];
  assertSettingError(make(noMenu), `${PATH}.zh.menuDescription`);
  for (const value of [null, 7, true, [], {}, '', '   ', 'ab', 'a'.repeat(257)]) {
    const block = zh() as unknown as Plain;
    block['menuDescription'] = value;
    assertSettingError(make(block), `${PATH}.zh.menuDescription`);
  }

  const extra = zh() as unknown as Plain;
  extra['extra'] = 'value';
  assertSettingError(make(extra), `${PATH}.zh.extra`);

  const noReplies = zh() as unknown as Plain;
  delete noReplies['replies'];
  assertSettingError(make(noReplies), `${PATH}.zh.replies`);
  for (const value of [null, [], 'text', 7, true]) {
    const block = zh() as unknown as Plain;
    block['replies'] = value;
    assertSettingError(make(block), `${PATH}.zh.replies`);
  }
  const unknownReply = zh() as { replies: Record<string, unknown> };
  unknownReply.replies['unknownOutcome'] = 'text';
  assertSettingError(make(unknownReply), `${PATH}.zh.replies.unknownOutcome`);

  for (const key of REPLY_KEYS) {
    const missing = zh();
    delete missing.replies[key];
    assertSettingError(make(missing), `${PATH}.zh.replies.${key}`);
    for (const value of [null, 7, true, [], {}, '', '   ', 'x'.repeat(4097)]) {
      const block = zh();
      block.replies[key] = value as string;
      assertSettingError(make(block), `${PATH}.zh.replies.${key}`);
    }
  }
});
