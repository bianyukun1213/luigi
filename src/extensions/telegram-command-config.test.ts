import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ConfigurationError, parseConfiguration } from '../config/configuration.ts';
import { REQUIRED_COMMAND_MESSAGES } from './command-message-fixtures.ts';

/**
 * Ticket #3: the required `extensions.telegram.commandMessages.default` block
 * is validated at the pure configuration seam. Every failure names the complete
 * setting path, including the language block and field.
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

test('an unknown language key in commandMessages is rejected in this ticket and names its full path', () => {
  for (const key of ['zh', 'Default', 'en-GB']) {
    const messages = validMessages() as unknown as Plain;
    messages[key] = validMessages().default;
    assertSettingError(
      { telegram: { commandMessages: messages } },
      `${PATH}.${key}`,
    );
  }
});
