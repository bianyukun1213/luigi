import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ConfigurationError,
  parseConfiguration as parseConfigurationBase,
} from '../../src/config/configuration.ts';
import { adminEnvironment } from '../support/harness/harness.ts';
import { REQUIRED_COMMAND_MESSAGES } from '../support/fixtures/command-message-fixtures.ts';

/**
 * The required `extensions.telegram.commandMessages.default` block and optional
 * two-letter ISO 639-1 language blocks are validated at the pure configuration
 * seam. Every failure names the complete setting path, including the language
 * block and field.
 */

const PATH = 'extensions.telegram.commandMessages';
const ADMIN_ENV = adminEnvironment();
const MENU_DESCRIPTION_KEYS = [
  'webmentionOff',
  'webmentionOn',
  'webmentionStatus',
  'help',
] as const;
const REPLY_KEYS = [
  'webmentionDisabled',
  'webmentionAlreadyDisabled',
  'webmentionEnabled',
  'webmentionAlreadyEnabled',
  'webmentionStatusDisabled',
  'webmentionStatusEnabled',
] as const;

type Plain = Record<string, unknown>;
type MessagesShape = {
  default: {
    menuDescriptions: {
      webmentionOff: string;
      webmentionOn: string;
      webmentionStatus: string;
      help: string;
    };
    helpText: string;
    replies: Record<string, string>;
  };
};

function validMessages(): MessagesShape {
  return JSON.parse(JSON.stringify(REQUIRED_COMMAND_MESSAGES)) as MessagesShape;
}

function parseConfiguration(
  text: string,
  options?: Parameters<typeof parseConfigurationBase>[1],
) {
  return parseConfigurationBase(text, { env: ADMIN_ENV, ...options });
}

function configText(...args: [] | [unknown]): string {
  const extensions: unknown =
    args.length === 0 ? { telegram: { commandMessages: validMessages() } } : args[0];
  return JSON.stringify({
    ownSites: ['own.example'],
    dataDir: 'data',
    listen: '127.0.0.1:3000',
    publicUrl: 'https://luigi.example',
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

function defaultBlock(messages: MessagesShape): Plain {
  return messages.default as unknown as Plain;
}

function defaultDescriptions(messages: MessagesShape): Plain {
  return defaultBlock(messages)['menuDescriptions'] as Plain;
}

function withDefaultField(name: string, value: unknown): unknown {
  const messages = validMessages();
  defaultBlock(messages)[name] = value;
  return { telegram: { commandMessages: messages } };
}

function withDescription(key: string, value: unknown): unknown {
  const messages = validMessages();
  defaultDescriptions(messages)[key] = value;
  return { telegram: { commandMessages: messages } };
}

function withoutDescription(key: string): unknown {
  const messages = validMessages();
  delete defaultDescriptions(messages)[key];
  return { telegram: { commandMessages: messages } };
}

function withExtraDescription(key: string, value: unknown): unknown {
  const messages = validMessages();
  defaultDescriptions(messages)[key] = value;
  return { telegram: { commandMessages: messages } };
}

function withReply(key: string, value: unknown): unknown {
  const messages = validMessages();
  messages.default.replies[key] = value as string;
  return { telegram: { commandMessages: messages } };
}

function withoutReply(key: string): unknown {
  const messages = validMessages();
  delete messages.default.replies[key];
  return { telegram: { commandMessages: messages } };
}

function withExtraReply(key: string, value: unknown): unknown {
  const messages = validMessages();
  (messages.default.replies as Record<string, unknown>)[key] = value;
  return { telegram: { commandMessages: messages } };
}

test('a default-only Telegram command message block is accepted and stored verbatim', () => {
  const messages = validMessages();
  messages.default.menuDescriptions.webmentionOff =
    '  Turn /webmention_off on.\n*not markdown*  ';
  messages.default.menuDescriptions.webmentionOn =
    '  Turn /webmention_on on.\n*not markdown*  ';
  messages.default.menuDescriptions.webmentionStatus =
    '  Check /webmention_status.\n*not markdown*  ';
  messages.default.menuDescriptions.help =
    '  Show commands.\n<plain> help text  ';
  messages.default.helpText = '  Line one: /help\nLine two: *not markdown*\n  ';
  messages.default.replies['webmentionDisabled'] = '  Off: <b>no markup</b>\nsecond line  ';
  messages.default.replies['webmentionAlreadyDisabled'] = 'Already off.\n\nStill off.';
  messages.default.replies['webmentionEnabled'] = 'On: [plain] *text*';
  messages.default.replies['webmentionAlreadyEnabled'] = 'Already on.';
  messages.default.replies['webmentionStatusDisabled'] = 'Status off: <b>plain</b>';
  messages.default.replies['webmentionStatusEnabled'] = 'Status on.\nSecond line.';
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

test('menuDescriptions is a required object naming the four commands', () => {
  const messages = validMessages();
  delete defaultBlock(messages)['menuDescriptions'];
  assertSettingError(
    { telegram: { commandMessages: messages } },
    `${PATH}.default.menuDescriptions`,
  );
  for (const value of [null, 7, true, [], 'text']) {
    assertSettingError(
      withDefaultField('menuDescriptions', value),
      `${PATH}.default.menuDescriptions`,
    );
  }
  for (const key of MENU_DESCRIPTION_KEYS) {
    assertSettingError(withoutDescription(key), `${PATH}.default.menuDescriptions.${key}`);
  }
  assertSettingError(
    withExtraDescription('extra', 'Extra description'),
    `${PATH}.default.menuDescriptions.extra`,
  );
  assertSettingError(
    withExtraDescription('WebmentionOff', 'Wrong case'),
    `${PATH}.default.menuDescriptions.WebmentionOff`,
  );
});

test('each menu description is non-blank and within the Telegram 3-256 character limit', () => {
  for (const key of MENU_DESCRIPTION_KEYS) {
    const setting = `${PATH}.default.menuDescriptions.${key}`;
    for (const value of [null, 7, true, [], {}, '', '   ', '\n\t\n', 'ab', 'a'.repeat(257)]) {
      assertSettingError(withDescription(key, value), setting);
    }
    for (const value of ['abc', 'a'.repeat(256), '  \npunctuation! é 中文  ']) {
      const config = parseConfiguration(
        configText(withDescription(key, value)),
      );
      const block = (config.extensions?.['telegram'] as Plain)['commandMessages'] as {
        default: { menuDescriptions: Record<string, string> };
      };
      assert.equal(block.default.menuDescriptions[key], value);
    }
  }
});

test('helpText is required, non-blank, a string, at most 4096 characters and stored verbatim', () => {
  const messages = validMessages();
  delete defaultBlock(messages)['helpText'];
  assertSettingError(
    { telegram: { commandMessages: messages } },
    `${PATH}.default.helpText`,
  );
  for (const value of [null, 7, true, [], {}, '', '   ', '\n\t\n', 'x'.repeat(4097)]) {
    assertSettingError(withDefaultField('helpText', value), `${PATH}.default.helpText`);
  }
  for (const value of ['x', 'x'.repeat(4096), '  Line one\nLine two: *not markdown*  ']) {
    const config = parseConfiguration(configText(withDefaultField('helpText', value)));
    const block = (config.extensions?.['telegram'] as Plain)['commandMessages'] as {
      default: { helpText: string };
    };
    assert.equal(block.default.helpText, value);
  }
});

test('a missing help description names its complete path', () => {
  const messages = validMessages();
  delete defaultDescriptions(messages)['help'];
  assertSettingError(
    { telegram: { commandMessages: messages } },
    `${PATH}.default.menuDescriptions.help`,
  );
});

test('the old singular menuDescription is rejected as an unknown field naming its complete path', () => {
  assertSettingError(
    withDefaultField('menuDescription', 'Use /webmention off or /webmention on.'),
    `${PATH}.default.menuDescription`,
  );
  const onlyOld = validMessages();
  delete defaultBlock(onlyOld)['menuDescriptions'];
  defaultBlock(onlyOld)['menuDescription'] = 'Use /webmention off or /webmention on.';
  assertSettingError(
    { telegram: { commandMessages: onlyOld } },
    `${PATH}.default.menuDescription`,
  );
});

test('an unknown key in a language block names the complete path', () => {
  assertSettingError(withDefaultField('extra', 'value'), `${PATH}.default.extra`);
});

test('replies is required, must be an object and accepts only the six reply keys', () => {
  const messages = validMessages();
  delete defaultBlock(messages)['replies'];
  assertSettingError({ telegram: { commandMessages: messages } }, `${PATH}.default.replies`);
  for (const value of [null, [], 'text', 7, true]) {
    assertSettingError(withDefaultField('replies', value), `${PATH}.default.replies`);
  }
  assertSettingError(withExtraReply('unknownOutcome', 'text'), `${PATH}.default.replies.unknownOutcome`);
});

test('each of the six replies is required, non-blank and fits the 4096 character limit', () => {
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
    menuDescriptions: {
      webmentionOff: '关闭未来评论的 Webmention。',
      webmentionOn: '重新开启未来评论的 Webmention。',
      webmentionStatus: '查询 Webmention 是否开启。',
      help: '查看可用命令。',
    },
    helpText: '使用 /webmention_off 关闭。\n使用 /webmention_on 重新开启。',
    replies: {
      webmentionDisabled: '已关闭。\n第二行',
      webmentionAlreadyDisabled: '本来已关闭。',
      webmentionEnabled: '已开启。',
      webmentionAlreadyEnabled: '本来已开启。',
      webmentionStatusDisabled: '目前关闭。',
      webmentionStatusEnabled: '目前开启。',
    },
  };
  messages['en'] = {
    menuDescriptions: {
      webmentionOff: 'Turn future Webmentions off.',
      webmentionOn: 'Turn future Webmentions on.',
      webmentionStatus: 'Check whether Webmentions are on.',
      help: 'Show the available commands.',
    },
    helpText: 'Use /webmention_off to stop.\nUse /webmention_on to resume.',
    replies: {
      webmentionDisabled: 'Off.',
      webmentionAlreadyDisabled: 'Already off.',
      webmentionEnabled: 'On.',
      webmentionAlreadyEnabled: 'Already on.',
      webmentionStatusDisabled: 'Currently off.',
      webmentionStatusEnabled: 'Currently on.',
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
      menuDescriptions: Record<string, unknown>;
      helpText: unknown;
      replies: Record<string, unknown>;
    };

  assertSettingError(make(null), `${PATH}.zh`);
  assertSettingError(make([]), `${PATH}.zh`);
  assertSettingError(make('text'), `${PATH}.zh`);

  const noMenuDescriptions = zh() as unknown as Plain;
  delete noMenuDescriptions['menuDescriptions'];
  assertSettingError(make(noMenuDescriptions), `${PATH}.zh.menuDescriptions`);
  for (const value of [null, 7, true, [], 'text']) {
    const block = zh() as unknown as Plain;
    block['menuDescriptions'] = value;
    assertSettingError(make(block), `${PATH}.zh.menuDescriptions`);
  }
  for (const key of MENU_DESCRIPTION_KEYS) {
    const missing = zh();
    delete missing.menuDescriptions[key];
    assertSettingError(make(missing), `${PATH}.zh.menuDescriptions.${key}`);
    for (const value of [null, 7, true, [], {}, '', '   ', 'ab', 'a'.repeat(257)]) {
      const block = zh();
      block.menuDescriptions[key] = value;
      assertSettingError(make(block), `${PATH}.zh.menuDescriptions.${key}`);
    }
    for (const value of ['abc', 'a'.repeat(256), '  \npunctuation! é 中文  ']) {
      const block = zh();
      block.menuDescriptions[key] = value;
      const config = parseConfiguration(configText(make(block)));
      const stored = (config.extensions?.['telegram'] as Plain)['commandMessages'] as {
        zh: { menuDescriptions: Record<string, string> };
      };
      assert.equal(stored.zh.menuDescriptions[key], value);
    }
  }
  const unknownMenu = zh();
  unknownMenu.menuDescriptions['extra'] = 'Extra description';
  assertSettingError(make(unknownMenu), `${PATH}.zh.menuDescriptions.extra`);

  const missingHelp = zh();
  delete missingHelp.menuDescriptions['help'];
  assertSettingError(make(missingHelp), `${PATH}.zh.menuDescriptions.help`);
  for (const value of [null, 7, true, [], {}, '', '   ', 'ab', 'a'.repeat(257)]) {
    const block = zh();
    block.menuDescriptions['help'] = value;
    assertSettingError(make(block), `${PATH}.zh.menuDescriptions.help`);
  }
  for (const value of ['abc', 'a'.repeat(256), '  \npunctuation! é 中文  ']) {
    const block = zh();
    block.menuDescriptions['help'] = value;
    const config = parseConfiguration(configText(make(block)));
    const stored = (config.extensions?.['telegram'] as Plain)['commandMessages'] as {
      zh: { menuDescriptions: Record<string, string> };
    };
    assert.equal(stored.zh.menuDescriptions['help'], value);
  }

  const noHelpText = zh();
  delete noHelpText.helpText;
  assertSettingError(make(noHelpText), `${PATH}.zh.helpText`);
  for (const value of [null, 7, true, [], {}, '', '   ', '\n\t\n', 'x'.repeat(4097)]) {
    const block = zh();
    block.helpText = value;
    assertSettingError(make(block), `${PATH}.zh.helpText`);
  }
  for (const value of ['x', 'x'.repeat(4096), '  Line one\n*plain* <help>  ']) {
    const block = zh();
    block.helpText = value;
    const config = parseConfiguration(configText(make(block)));
    const stored = (config.extensions?.['telegram'] as Plain)['commandMessages'] as {
      zh: { helpText: string };
    };
    assert.equal(stored.zh.helpText, value);
  }

  const oldSingular = zh() as unknown as Plain;
  delete oldSingular['menuDescriptions'];
  oldSingular['menuDescription'] = 'Use /webmention off or /webmention on.';
  assertSettingError(make(oldSingular), `${PATH}.zh.menuDescription`);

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
  const unknownReply = zh();
  unknownReply.replies['unknownOutcome'] = 'text';
  assertSettingError(make(unknownReply), `${PATH}.zh.replies.unknownOutcome`);

  for (const key of REPLY_KEYS) {
    const missing = zh();
    delete missing.replies[key];
    assertSettingError(make(missing), `${PATH}.zh.replies.${key}`);
    for (const value of [null, 7, true, [], {}, '', '   ', 'x'.repeat(4097)]) {
      const block = zh();
      block.replies[key] = value;
      assertSettingError(make(block), `${PATH}.zh.replies.${key}`);
    }
  }
});
