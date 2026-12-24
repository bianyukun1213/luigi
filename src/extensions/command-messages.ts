import type { AccountControlOutcome, AccountStatus } from '../extension/interface.ts';

/**
 * Operator-configured text for the Telegram private-chat commands: the menu
 * descriptions for `/webmention_off`, `/webmention_on`, `/webmention_status`
 * and `/help`, the read-only help reply (also sent by the hidden `/start`
 * command), the two read-only status replies and the four blocklist-command
 * confirmations.
 *
 * `default` is required. Beside it, an operator may supply complete blocks
 * keyed by any two-letter lowercase ISO 639-1 language code. Every block is
 * validated with the same per-field rules, and a selected block is always used
 * whole.
 */

export const TELEGRAM_COMMAND_MESSAGES_SETTING = 'extensions.telegram.commandMessages';

export const TELEGRAM_COMMAND_REPLY_KEYS = [
  'webmentionDisabled',
  'webmentionAlreadyDisabled',
  'webmentionEnabled',
  'webmentionAlreadyEnabled',
  'webmentionStatusDisabled',
  'webmentionStatusEnabled',
] as const;

export type TelegramCommandReplyKey = (typeof TELEGRAM_COMMAND_REPLY_KEYS)[number];

/**
 * The managed Telegram private-chat command menu in registration order: the
 * Bot API command name without its slash, the menu-description configuration
 * key and the recognized verb. Menu registration and the required
 * menu-description keys iterate this table in this order.
 */
export const TELEGRAM_COMMANDS = [
  { command: 'webmention_off', descriptionKey: 'webmentionOff', verb: 'off' },
  { command: 'webmention_on', descriptionKey: 'webmentionOn', verb: 'on' },
  { command: 'webmention_status', descriptionKey: 'webmentionStatus', verb: 'status' },
  { command: 'help', descriptionKey: 'help', verb: 'help' },
] as const;

export type TelegramCommandVerb = (typeof TELEGRAM_COMMANDS)[number]['verb'];

/**
 * The recognized private-chat commands that are never registered in a
 * Telegram menu. `/start` is the message a Telegram client sends when the
 * user first opens the bot; it behaves exactly as `/help` and ignores all
 * trailing text (such as a t.me deep-link payload). Its reply text and any
 * menu wording come from the existing `help` fields, so it adds no
 * configuration.
 */
export const TELEGRAM_HIDDEN_COMMANDS = [
  { command: 'start', verb: 'help', ignoresTrailingText: true },
] as const;

/**
 * The complete recognized private-chat command vocabulary: the managed menu
 * commands followed by the hidden commands. Command recognition iterates only
 * this table; `TELEGRAM_COMMANDS` alone drives menu registration.
 */
export const TELEGRAM_RECOGNIZED_COMMANDS = [
  ...TELEGRAM_COMMANDS.map((entry) => ({
    command: entry.command,
    verb: entry.verb,
    ignoresTrailingText: false,
  })),
  ...TELEGRAM_HIDDEN_COMMANDS,
] as const;

export type TelegramCommandMenuDescriptionKey =
  (typeof TELEGRAM_COMMANDS)[number]['descriptionKey'];

export const TELEGRAM_COMMAND_MENU_DESCRIPTION_KEYS: readonly TelegramCommandMenuDescriptionKey[] =
  TELEGRAM_COMMANDS.map((entry) => entry.descriptionKey);

export interface TelegramCommandMenuDescriptions {
  readonly webmentionOff: string;
  readonly webmentionOn: string;
  readonly webmentionStatus: string;
  readonly help: string;
}

export interface TelegramCommandReplies {
  readonly webmentionDisabled: string;
  readonly webmentionAlreadyDisabled: string;
  readonly webmentionEnabled: string;
  readonly webmentionAlreadyEnabled: string;
  readonly webmentionStatusDisabled: string;
  readonly webmentionStatusEnabled: string;
}

export interface TelegramCommandLanguageBlock {
  readonly menuDescriptions: TelegramCommandMenuDescriptions;
  readonly helpText: string;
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

/** The read-only account-status keys are stable configuration keys, mapped to their status. */
export const TELEGRAM_COMMAND_STATUS_REPLY_KEY_BY_STATUS: Readonly<
  Record<AccountStatus, TelegramCommandReplyKey>
> = {
  disabled: 'webmentionStatusDisabled',
  enabled: 'webmentionStatusEnabled',
};

/** The complete ISO 639-1 two-letter language code set. */
export const ISO_639_1_LANGUAGE_CODES: readonly string[] = [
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

function supportedLanguageBlockKeys(): ReadonlySet<string> {
  return new Set(['default', ...ISO_639_1_LANGUAGE_CODES]);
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
        `${setting} is not a recognized language block; use "default" or a two-letter lowercase ISO 639-1 language code`,
      );
    }
  }
  if (!Object.prototype.hasOwnProperty.call(value, 'default')) {
    const setting = `${base}.default`;
    throw new TelegramCommandMessagesError(setting, `${setting} is required in the configuration`);
  }
  const parsed: Record<string, TelegramCommandLanguageBlock> = {};
  for (const key of Object.keys(value)) {
    parsed[key] = parseLanguageBlock(value[key], `${base}.${key}`);
  }
  return parsed as unknown as TelegramCommandMessages;
}

function parseLanguageBlock(
  value: unknown,
  path: string,
): TelegramCommandLanguageBlock {
  if (!isPlainObject(value)) {
    throw new TelegramCommandMessagesError(
      path,
      `${path} must be an object with menuDescriptions, helpText and replies`,
    );
  }
  for (const key of Object.keys(value)) {
    if (key !== 'menuDescriptions' && key !== 'helpText' && key !== 'replies') {
      const setting = `${path}.${key}`;
      throw new TelegramCommandMessagesError(
        setting,
        `${setting} is not a recognized command message setting; allowed settings are menuDescriptions, helpText, replies`,
      );
    }
  }
  const menuDescriptionsValue = value['menuDescriptions'];
  const menuDescriptionsPath = `${path}.menuDescriptions`;
  if (!isPlainObject(menuDescriptionsValue)) {
    throw new TelegramCommandMessagesError(
      menuDescriptionsPath,
      `${menuDescriptionsPath} must be an object with the four command descriptions`,
    );
  }
  for (const key of Object.keys(menuDescriptionsValue)) {
    if (!(TELEGRAM_COMMAND_MENU_DESCRIPTION_KEYS as readonly string[]).includes(key)) {
      const setting = `${menuDescriptionsPath}.${key}`;
      throw new TelegramCommandMessagesError(
        setting,
        `${setting} is not a recognized menu description key; allowed keys are ${TELEGRAM_COMMAND_MENU_DESCRIPTION_KEYS.join(', ')}`,
      );
    }
  }
  const menuDescriptions = {} as Record<TelegramCommandMenuDescriptionKey, string>;
  for (const key of TELEGRAM_COMMAND_MENU_DESCRIPTION_KEYS) {
    menuDescriptions[key] = parseBoundedText(
      menuDescriptionsValue[key],
      `${menuDescriptionsPath}.${key}`,
      3,
      256,
    );
  }
  const helpText = parseBoundedText(value['helpText'], `${path}.helpText`, 1, 4096);
  const repliesValue = value['replies'];
  const repliesPath = `${path}.replies`;
  if (!isPlainObject(repliesValue)) {
    throw new TelegramCommandMessagesError(
      repliesPath,
      `${repliesPath} must be an object with the six replies`,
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
    menuDescriptions: {
      webmentionOff: menuDescriptions.webmentionOff,
      webmentionOn: menuDescriptions.webmentionOn,
      webmentionStatus: menuDescriptions.webmentionStatus,
      help: menuDescriptions.help,
    },
    helpText,
    replies: {
      webmentionDisabled: replies.webmentionDisabled,
      webmentionAlreadyDisabled: replies.webmentionAlreadyDisabled,
      webmentionEnabled: replies.webmentionEnabled,
      webmentionAlreadyEnabled: replies.webmentionAlreadyEnabled,
      webmentionStatusDisabled: replies.webmentionStatusDisabled,
      webmentionStatusEnabled: replies.webmentionStatusEnabled,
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
 * selects `default`.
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
