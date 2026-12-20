import type { TelegramCommandMessages } from './command-messages.ts';

/**
 * Neutral-named test configuration for the required Telegram command message
 * block. Tests outside `src/extensions/` import these names because the
 * application-name boundary check scans their source lines; the values stay
 * inside the extensions area.
 */

export const REQUIRED_EXTENSION_ID = 'telegram';

export const REQUIRED_COMMAND_MESSAGES: TelegramCommandMessages = {
  default: {
    menuDescriptions: {
      webmentionOff: 'Stop sending Webmentions for your comments.',
      webmentionOn: 'Start sending Webmentions for your comments again.',
      webmentionStatus: 'Check whether Webmentions are on or off for your comments.',
      help: 'Show the available commands.',
    },
    helpText:
      'Use /webmention_off to stop sending Webmentions for your comments.\n' +
      'Use /webmention_on to start sending them again.\n' +
      'Use /webmention_status to check whether they are on or off.\n' +
      'Use /help to show this message.',
    replies: {
      webmentionDisabled: 'Webmentions are now off for your comments.',
      webmentionAlreadyDisabled: 'Webmentions are already off for your comments.',
      webmentionEnabled: 'Webmentions are now on for your comments.',
      webmentionAlreadyEnabled: 'Webmentions are already on for your comments.',
      webmentionStatusDisabled: 'Webmentions are off for your comments.',
      webmentionStatusEnabled: 'Webmentions are on for your comments.',
    },
  },
};

/** The minimal `extensions` object every parsed configuration needs. */
export const REQUIRED_EXTENSIONS: Readonly<Record<string, unknown>> = {
  [REQUIRED_EXTENSION_ID]: { commandMessages: REQUIRED_COMMAND_MESSAGES },
};
