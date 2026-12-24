import type { TelegramCommandMessages } from './command-messages.ts';

/**
 * Shipped operator example settings for the required Telegram command message
 * block. This is production sample configuration: the same `default` text as
 * `luigi.config.example.json`, used by the local demo so a shipped entry point
 * carries its own settings. Test data stays in `command-message-fixtures.ts`.
 */
export const EXAMPLE_COMMAND_MESSAGES: TelegramCommandMessages = {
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
      'Use /help or /start to show this message.',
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

/** The minimal production `extensions` object a parsed configuration needs. */
export const EXAMPLE_EXTENSION_SETTINGS: Readonly<Record<string, unknown>> = {
  telegram: { commandMessages: EXAMPLE_COMMAND_MESSAGES },
};
