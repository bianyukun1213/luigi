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
    },
    replies: {
      webmentionDisabled: 'Webmentions are now off for your comments.',
      webmentionAlreadyDisabled: 'Webmentions are already off for your comments.',
      webmentionEnabled: 'Webmentions are now on for your comments.',
      webmentionAlreadyEnabled: 'Webmentions are already on for your comments.',
    },
  },
};

/** The minimal `extensions` object every parsed configuration needs. */
export const REQUIRED_EXTENSIONS: Readonly<Record<string, unknown>> = {
  [REQUIRED_EXTENSION_ID]: { commandMessages: REQUIRED_COMMAND_MESSAGES },
};
