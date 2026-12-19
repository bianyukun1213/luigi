import type { AccountControlOutcome } from '../extension/interface.ts';

/**
 * Operator-configured text for the Telegram blocklist commands.
 *
 * Ticket #3 validates the required `default` language block only. Optional
 * two-letter language blocks are a later ticket; the parser keeps the language
 * key set in one place so that extension can widen it without changing the
 * per-field validation or the reply selection helper.
 */

export const TELEGRAM_COMMAND_MESSAGES_SETTING = 'extensions.telegram.commandMessages';

export const TELEGRAM_COMMAND_REPLY_KEYS = [
  'webmentionDisabled',
  'webmentionAlreadyDisabled',
  'webmentionEnabled',
  'webmentionAlreadyEnabled',
] as const;

export type TelegramCommandReplyKey = (typeof TELEGRAM_COMMAND_REPLY_KEYS)[number];

export interface TelegramCommandReplies {
  readonly webmentionDisabled: string;
  readonly webmentionAlreadyDisabled: string;
  readonly webmentionEnabled: string;
  readonly webmentionAlreadyEnabled: string;
}

export interface TelegramCommandLanguageBlock {
  readonly menuDescription: string;
  readonly replies: TelegramCommandReplies;
}

export interface TelegramCommandMessages {
  readonly default: TelegramCommandLanguageBlock;
  readonly [languageCode: string]: TelegramCommandLanguageBlock;
}

/** A command-message configuration error naming the complete setting path. */
export class TelegramCommandMessagesError extends Error {
  readonly setting: string;

  constructor(setting: string, message: string) {
    super(message);
    this.name = 'TelegramCommandMessagesError';
    this.setting = setting;
  }
}

/** The outcome keys are stable configuration keys, mapped to their outcome. */
export const TELEGRAM_COMMAND_REPLY_KEY_BY_OUTCOME: Readonly<
  Record<AccountControlOutcome, TelegramCommandReplyKey>
> = {
  newlyDisabled: 'webmentionDisabled',
  alreadyDisabled: 'webmentionAlreadyDisabled',
  newlyEnabled: 'webmentionEnabled',
  alreadyEnabled: 'webmentionAlreadyEnabled',
};

/** The language block keys this ticket accepts; ticket #5 adds optional language codes here. */
function supportedLanguageBlockKeys(): ReadonlySet<string> {
  return new Set(['default']);
}

/**
 * Validate one `commandMessages` value. Strings are kept verbatim: no
 * trimming, interpolation, markup parsing or generated wording happens here.
 */
export function parseTelegramCommandMessages(value: unknown): TelegramCommandMessages {
  const base = TELEGRAM_COMMAND_MESSAGES_SETTING;
  if (value === undefined || value === null) {
    throw new TelegramCommandMessagesError(base, `${base} is required in the configuration`);
  }
  if (!isPlainObject(value)) {
    throw new TelegramCommandMessagesError(
      base,
      `${base} must be an object keyed by language block with a required "default" block`,
    );
  }

  const supported = supportedLanguageBlockKeys();
  for (const key of Object.keys(value)) {
    if (!supported.has(key)) {
      const setting = `${base}.${key}`;
      throw new TelegramCommandMessagesError(
        setting,
        `${setting} is not a recognized language block; supported blocks are ${[...supported].join(', ')}`,
      );
    }
  }
  if (!Object.prototype.hasOwnProperty.call(value, 'default')) {
    const setting = `${base}.default`;
    throw new TelegramCommandMessagesError(setting, `${setting} is required in the configuration`);
  }
  const defaultBlock = parseLanguageBlock(value['default'], `${base}.default`);
  return { default: defaultBlock };
}

function parseLanguageBlock(
  value: unknown,
  path: string,
): TelegramCommandLanguageBlock {
  if (!isPlainObject(value)) {
    throw new TelegramCommandMessagesError(
      path,
      `${path} must be an object with menuDescription and replies`,
    );
  }
  for (const key of Object.keys(value)) {
    if (key !== 'menuDescription' && key !== 'replies') {
      const setting = `${path}.${key}`;
      throw new TelegramCommandMessagesError(
        setting,
        `${setting} is not a recognized command message setting; allowed settings are menuDescription, replies`,
      );
    }
  }
  const menuDescription = parseBoundedText(
    value['menuDescription'],
    `${path}.menuDescription`,
    3,
    256,
  );
  const repliesValue = value['replies'];
  const repliesPath = `${path}.replies`;
  if (!isPlainObject(repliesValue)) {
    throw new TelegramCommandMessagesError(
      repliesPath,
      `${repliesPath} must be an object with the four outcome replies`,
    );
  }
  for (const key of Object.keys(repliesValue)) {
    if (!(TELEGRAM_COMMAND_REPLY_KEYS as readonly string[]).includes(key)) {
      const setting = `${repliesPath}.${key}`;
      throw new TelegramCommandMessagesError(
        setting,
        `${setting} is not a recognized reply key; allowed keys are ${TELEGRAM_COMMAND_REPLY_KEYS.join(', ')}`,
      );
    }
  }
  const replies = {} as Record<TelegramCommandReplyKey, string>;
  for (const key of TELEGRAM_COMMAND_REPLY_KEYS) {
    replies[key] = parseBoundedText(repliesValue[key], `${repliesPath}.${key}`, 1, 4096);
  }
  return {
    menuDescription,
    replies: {
      webmentionDisabled: replies.webmentionDisabled,
      webmentionAlreadyDisabled: replies.webmentionAlreadyDisabled,
      webmentionEnabled: replies.webmentionEnabled,
      webmentionAlreadyEnabled: replies.webmentionAlreadyEnabled,
    },
  };
}

function parseBoundedText(
  value: unknown,
  setting: string,
  minimumLength: number,
  maximumLength: number,
): string {
  if (typeof value !== 'string') {
    throw new TelegramCommandMessagesError(setting, `${setting} must be a string`);
  }
  if (value.trim() === '') {
    throw new TelegramCommandMessagesError(
      setting,
      `${setting} must contain at least one non-whitespace character`,
    );
  }
  const length = Array.from(value).length;
  if (length < minimumLength || length > maximumLength) {
    throw new TelegramCommandMessagesError(
      setting,
      `${setting} must be between ${minimumLength} and ${maximumLength} characters long`,
    );
  }
  return value;
}

/**
 * Select one complete configured language block for a sender's optional
 * Telegram language tag. Lowercase the tag and take its primary subtag before
 * a region or script separator; a missing, unconfigured or unrecognized value
 * selects `default`. Ticket #3 has only `default`, and ticket #5 can plug
 * configured two-letter blocks into this same helper.
 */
export function selectTelegramCommandLanguage(
  messages: TelegramCommandMessages,
  languageCode: string | undefined,
): TelegramCommandLanguageBlock {
  if (typeof languageCode !== 'string') return messages.default;
  const lowered = languageCode.toLowerCase();
  const separator = lowered.search(/[-_]/);
  const primary = separator === -1 ? lowered : lowered.slice(0, separator);
  if (!/^[a-z]{2}$/.test(primary)) return messages.default;
  if (!Object.prototype.hasOwnProperty.call(messages, primary)) return messages.default;
  return messages[primary] ?? messages.default;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
