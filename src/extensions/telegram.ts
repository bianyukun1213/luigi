import { AVATAR_MAX_BYTES, SiloError, siloItemId } from '../extension/interface.ts';
import { errorText, fetchAvatarBytes, retryAfterMs, trimmedText } from './avatar-download.ts';
import type {
  AccountControlOutcome,
  AccountControlRequest,
  AccountStatus,
  AccountStatusRequest,
  AuthorAvatar,
  AuthorProfile,
  AuthorProfileResult,
  Capabilities,
  Classification,
  ConfiguredReplyRequest,
  CredentialFlow,
  DeferredAvatarResult,
  ErrorDisposition,
  ExtensionContext,
  FetchResult,
  FetchStreamEntry,
  Fetched,
  ItemAvailability,
  LinkRef,
  LossWindow,
  NormalizedItem,
  PollBounds,
  PollContext,
  SiloExtension,
  SiloIdentity,
  SiloItemId,
} from '../extension/interface.ts';
import {
  TELEGRAM_COMMANDS,
  TELEGRAM_RECOGNIZED_COMMANDS,
  TELEGRAM_COMMAND_REPLY_KEY_BY_OUTCOME,
  TELEGRAM_COMMAND_STATUS_REPLY_KEY_BY_STATUS,
  parseTelegramCommandMessages,
  selectTelegramCommandLanguage,
} from './command-messages.ts';
import { telegramAdmin } from './telegram/admin/index.ts';
import type {
  TelegramCommandLanguageBlock,
  TelegramCommandMessages,
  TelegramCommandVerb,
} from './command-messages.ts';

/**
 * The built-in Telegram extension.
 *
 * The Bot API has no history or per-message lookup for a bot and no way to
 * enumerate reactions on a channel post. This extension therefore only reads
 * updates delivered while the bot is running: channel posts and comments in
 * the channel's linked discussion group. Its cursor carries the update offset,
 * the recent channel-post snapshots needed to normalize a comment, and the
 * links from discussion messages back to their channel post. All of that is
 * persisted by the core, so this object holds no state between calls.
 */

export const TELEGRAM_EXTENSION_ID = 'telegram';
export const TELEGRAM_DISPLAY_NAME = 'Telegram';
export const TELEGRAM_DEFAULT_API_BASE_URL = 'https://api.telegram.org';
export const TELEGRAM_REGISTRATION_URL = 'https://t.me/BotFather';
export const TELEGRAM_UPDATE_RETENTION_MS = 24 * 60 * 60 * 1_000;
export const TELEGRAM_LOSS_REASON =
  'Telegram cannot recover updates older than its 24-hour retention window; ' +
  'comments in this gap may be lost.';
export const TELEGRAM_POLL_BOUNDS: PollBounds = {
  minMs: 2_000,
  maxMs: 5 * 60_000,
};
export const TELEGRAM_CAPABILITIES: Capabilities = {
  /*
   * LIVE VERIFICATION PENDING: no real channel was available. The Bot API
   * documents no reactor-list method for a channel post, so it is declared
   * unsupported and this extension contains no reaction-list call. The open
   * question about whether a 403 BROADCAST_FORBIDDEN on that method is scoped
   * to a channel peer or to channel-originated messages through any peer was
   * not tested and must be recorded here after a live-channel check.
   */
  canEnumerateReactions: false,
  // The Bot API exposes no history or back-fill method to a bot account.
  canBackfillHistory: false,
  // There is no per-message lookup on the Bot API, so the core keeps the
  // stored snapshot of a source-page interaction.
  supportsSingleItemFetch: false,
  // Telegram accepts the extension-wide blocklist scope `telegram:*` in
  // operator management; every broadcast channel shares that one entry.
  supportsExtensionWideBlocklist: true,
};

export const DEFAULT_TELEGRAM_LONG_POLL_SECONDS = 10;
const DEFAULT_PAGE_SIZE = 100;
const MAX_TRACKED_POSTS = 200;
const MAX_TRACKED_LINKS = 5_000;
const MAX_TRACKED_THREADS = 5_000;
const TELEGRAM_WEB_HOSTS: readonly string[] = [
  't.me',
  'www.t.me',
  'telegram.me',
  'www.telegram.me',
  'telegram.dog',
];

export interface TelegramUser {
  readonly id: number;
  readonly is_bot?: boolean;
  readonly first_name?: string;
  readonly last_name?: string;
  readonly username?: string;
  /** Telegram's optional IETF language tag for the user's Telegram language setting. */
  readonly language_code?: string;
}

/**
 * One downloadable size of a user's profile photo, as the Bot API lists it.
 * The file path is not known until `getFile` is called with the file id.
 */
export interface TelegramPhotoSize {
  readonly file_id: string;
  readonly file_unique_id?: string;
  readonly width?: number;
  readonly height?: number;
  readonly file_size?: number;
}

/**
 * The two downloadable chat photo file ids the Bot API attaches to a chat.
 * A chat photo is addressed directly by file id; there is no listing call.
 */
export interface TelegramChatPhoto {
  readonly small_file_id?: string;
  readonly big_file_id?: string;
}

/** A Telegram sticker attachment. This extension never archives it. */
export interface TelegramSticker {
  readonly file_id: string;
  readonly file_unique_id?: string;
  readonly type?: string;
  readonly width?: number;
  readonly height?: number;
  readonly is_animated?: boolean;
  readonly is_video?: boolean;
  readonly file_size?: number;
}

/** A Telegram document attachment. This extension never archives it. */
export interface TelegramDocument {
  readonly file_id: string;
  readonly file_unique_id?: string;
  readonly file_name?: string;
  readonly mime_type?: string;
  readonly file_size?: number;
}

/** A Telegram video attachment. This extension never archives it. */
export interface TelegramVideo {
  readonly file_id: string;
  readonly file_unique_id?: string;
  readonly width?: number;
  readonly height?: number;
  readonly duration?: number;
  readonly file_name?: string;
  readonly mime_type?: string;
  readonly file_size?: number;
}

export interface TelegramChat {
  readonly id: number;
  readonly type: string;
  readonly title?: string;
  readonly username?: string;
  readonly is_forum?: boolean;
  readonly photo?: TelegramChatPhoto;
}

export interface TelegramMessageEntity {
  readonly type: string;
  readonly offset: number;
  readonly length: number;
  readonly url?: string;
}

export interface TelegramMessageOrigin {
  readonly type?: string;
  readonly date?: number;
  readonly chat?: TelegramChat;
  readonly message_id?: number;
  readonly sender_chat?: TelegramChat;
  readonly sender_user?: TelegramUser;
}

export interface TelegramExternalReplyInfo {
  readonly origin?: TelegramMessageOrigin;
  readonly chat?: TelegramChat;
  readonly message_id?: number;
}

export interface TelegramMessage {
  readonly message_id: number;
  readonly date: number;
  readonly chat: TelegramChat;
  readonly from?: TelegramUser;
  readonly sender_chat?: TelegramChat;
  readonly text?: string;
  readonly caption?: string;
  readonly entities?: readonly TelegramMessageEntity[];
  readonly caption_entities?: readonly TelegramMessageEntity[];
  readonly photo?: readonly TelegramPhotoSize[];
  readonly sticker?: TelegramSticker;
  readonly document?: TelegramDocument;
  readonly video?: TelegramVideo;
  readonly message_thread_id?: number;
  readonly is_topic_message?: boolean;
  readonly is_automatic_forward?: boolean;
  readonly reply_to_message?: TelegramMessage;
  readonly external_reply?: TelegramExternalReplyInfo;
  readonly forward_origin?: TelegramMessageOrigin;
  /** Legacy Bot API forwarding markers; any one of them marks a forwarded copy. */
  readonly forward_from?: TelegramUser;
  readonly forward_from_chat?: TelegramChat;
  readonly forward_sender_name?: string;
  readonly forward_date?: number;
}

export interface TelegramUpdate {
  readonly update_id: number;
  readonly message?: TelegramMessage;
  readonly edited_message?: TelegramMessage;
  readonly channel_post?: TelegramMessage;
  readonly edited_channel_post?: TelegramMessage;
  readonly [key: string]: unknown;
}

/**
 * The part of a channel post needed later to normalize a direct comment and to
 * resolve any discussion comment to its channel post for routing and dropped
 * accounting. Storing it in the cursor is what lets a reply resolve without
 * fetching history.
 */
export interface TelegramPostSnapshot {
  readonly channelChatId: number;
  readonly channelMessageId: number;
  readonly channelUsername?: string;
  readonly date: number;
  readonly text?: string;
  readonly caption?: string;
  readonly entities?: readonly TelegramMessageEntity[];
  readonly captionEntities?: readonly TelegramMessageEntity[];
}

export type TelegramItem =
  | { readonly kind: 'channel-post'; readonly post: TelegramPostSnapshot }
  | {
      readonly kind: 'comment';
      readonly message: TelegramMessage;
      readonly subject: TelegramPostSnapshot;
      /**
       * Whether the message's immediate native reply target identifies the
       * subject channel post: the post itself, its automatic-forward copy, or
       * an external reply whose channel origin is that post. Derived during
       * update routing from the native parent fields; stored links and thread
       * membership never set it.
       */
      readonly direct: boolean;
      /**
       * The author's avatar candidate, fetched during `fetchItems` through the
       * injected Bot API client. Absent when there is no usable photo.
       */
      readonly avatar?: AuthorAvatar;
    };

export interface TelegramExtensionOptions {
  /**
   * Required operator-configured command text: the `default` language block
   * and any optional two-letter language blocks. Each block supplies its menu
   * descriptions and all four confirmation replies. No wording is built into
   * this extension.
   */
  readonly commandMessages: TelegramCommandMessages;
  /** The Bot API origin. Overridable for tests or a local Bot API server. */
  readonly apiBaseUrl?: string;
  /**
   * Long-poll timeout in seconds. Capped at 10 so the request settles inside
   * the injected HTTP client's default timeout.
   */
  readonly longPollTimeoutSeconds?: number;
  /** Maximum updates requested per poll, between 1 and 100. */
  readonly pageSize?: number;
  /** The extension's clock, injectable for deterministic cursor timing in tests. */
  readonly now?: () => Date;
  readonly id?: string;
  readonly displayName?: string;
}

interface TelegramCursorState {
  readonly version: 1;
  /** The first update identifier not yet consumed. */
  nextOffset?: number;
  /** When the previous successful poll started. */
  polledAt?: string;
  /** Poll gaps that exceeded retention, retained until an identifier discontinuity confirms them. */
  readonly pendingOutages: Array<{ readonly from: string; readonly to: string }>;
  readonly posts: Record<string, TelegramPostSnapshot>;
  /** Discussion-group message key -> channel-post key (auto-forwards and comments). */
  readonly links: Record<string, string>;
  /** Discussion-group thread key -> channel-post key. */
  readonly threads: Record<string, string>;
}

/**
 * The credential instructions shown before the token prompt. The Bot API
 * delivers channel posts and linked-group comments only to a bot that is a
 * member with administrator status in both places.
 */
export const TELEGRAM_CREDENTIAL_HINT =
  'Create a bot with @BotFather, add it to your channel and to the linked discussion group ' +
  'as a member, and make it an administrator in both. It needs channel administrator ' +
  'status to receive channel posts and discussion-group administrator status to receive ' +
  'comments. Then paste the bot token supplied by @BotFather.';

export function telegramExtension(
  options: TelegramExtensionOptions,
): SiloExtension<TelegramItem> {
  const apiBase = normalizedApiBase(options.apiBaseUrl);
  const commandMessages = parseTelegramCommandMessages(options.commandMessages);
  const id = options.id ?? TELEGRAM_EXTENSION_ID;
  const displayName = options.displayName ?? TELEGRAM_DISPLAY_NAME;
  const longPollTimeoutSeconds = clampInteger(
    options.longPollTimeoutSeconds,
    DEFAULT_TELEGRAM_LONG_POLL_SECONDS,
    0,
    10,
  );
  const pageSize = clampInteger(options.pageSize, DEFAULT_PAGE_SIZE, 1, 100);
  const now = options.now ?? (() => new Date());
  const registrationKeys: readonly string[] = [
    'default',
    ...Object.keys(commandMessages).filter((code) => code !== 'default'),
  ];

  const credentialFlow: CredentialFlow = {
    kind: 'pasteBotToken',
    label: 'Telegram bot token',
    hint: TELEGRAM_CREDENTIAL_HINT,
    registrationUrl: TELEGRAM_REGISTRATION_URL,
  };

  /**
   * Send one private-chat command reply selected from the localized block
   * named by the opaque reply reference. Missing references and send failures
   * are logged with the caller's labels and metadata; failure diagnostics are
   * redacted against the bot token and never fail the poll.
   */
  async function sendTelegramCommandReply(
    ctx: ExtensionContext,
    credential: string,
    replyRef: string | undefined,
    selectText: (block: TelegramCommandLanguageBlock) => string,
    warnings: { readonly missingReference: string; readonly failed: string },
    fields: Record<string, unknown>,
  ): Promise<void> {
    const reply = parseTelegramCommandReplyRef(replyRef);
    if (reply === undefined) {
      ctx.logger.warn(warnings.missingReference, fields);
      return;
    }
    try {
      const block = selectTelegramCommandLanguage(commandMessages, reply.languageCode);
      await telegramCall(ctx, apiBase, credential, 'sendMessage', {
        chat_id: reply.chatId,
        text: selectText(block),
      });
    } catch (error) {
      ctx.logger.warn(warnings.failed, {
        ...fields,
        error: redactSecret(errorText(error), credential),
      });
    }
  }

  return {
    id,
    displayName,
    credentialFlow,
    capabilities: TELEGRAM_CAPABILITIES,
    pollBounds: TELEGRAM_POLL_BOUNDS,
    pollingMode: 'long-poll',
    admin: telegramAdmin(id),

    async deriveIdentity(ctx: ExtensionContext, credential: string): Promise<SiloIdentity> {
      const result = await telegramCall(ctx, apiBase, credential, 'getMe');
      const id = isRecord(result) ? result['id'] : undefined;
      const keys = typeof id === 'number' ? telegramAuthorKeys('private', id) : undefined;
      if (keys === undefined) {
        throw new Error('Telegram getMe returned no bot identity');
      }
      const user = result as unknown as TelegramUser;
      const username = nonEmptyString(user.username);
      const fullName = [nonEmptyString(user.first_name), nonEmptyString(user.last_name)]
        .filter((part): part is string => part !== undefined)
        .join(' ');
      const display = username === undefined ? fullName : `@${username}`;
      return {
        accountId: keys.authorIdentity,
        displayName: display === '' ? `Telegram bot ${user.id}` : display,
        ...(username === undefined ? {} : { profileUrl: `https://t.me/${username}` }),
      };
    },

    async fetchItems(
      ctx: PollContext,
      identity: SiloIdentity,
      credential: string,
    ): Promise<FetchResult<TelegramItem>> {
      void identity;
      const pollStarted = now();
      const state = parseCursor(ctx.cursor);
      if (state.polledAt !== undefined) {
        const previous = Date.parse(state.polledAt);
        if (
          Number.isFinite(previous) &&
          pollStarted.getTime() - previous > TELEGRAM_UPDATE_RETENTION_MS
        ) {
          // At recovery, Telegram still holds the most recent 24 hours of
          // updates; the unrecoverable part ends at that retention cutoff.
          const lostUntil = Math.min(
            pollStarted.getTime(),
            Math.max(previous, pollStarted.getTime() - TELEGRAM_UPDATE_RETENTION_MS),
          );
          state.pendingOutages.push({
            from: new Date(previous).toISOString(),
            to: new Date(lostUntil).toISOString(),
          });
        }
      }

      const params: Record<string, string | number> = {
        limit: pageSize,
        timeout: longPollTimeoutSeconds,
      };
      if (state.nextOffset !== undefined) {
        params['offset'] = state.nextOffset;
      }
      const rawUpdates = await telegramCall(ctx, apiBase, credential, 'getUpdates', params);
      if (!Array.isArray(rawUpdates)) {
        throw new SiloError('Telegram getUpdates returned a non-list result', 502);
      }
      const updates = uniqueUpdates(rawUpdates);
      const expectedBefore = state.nextOffset;
      const eligible =
        expectedBefore === undefined
          ? updates
          : updates.filter((update) => update.update_id >= expectedBefore);

      let discontinuity = false;
      if (expectedBefore !== undefined) {
        let expected = expectedBefore;
        for (const update of eligible) {
          if (update.update_id < expected) continue;
          if (update.update_id > expected) {
            discontinuity = true;
            break;
          }
          expected = update.update_id + 1;
        }
      }

      // `items` is the deduped latest observation per item id for callers that
      // read the item list. `stream` keeps every ordinary observation at its
      // own ascending update position: a repeated itemId (for example an
      // original comment and its later edit in one batch) is evaluated once
      // before and once after any command that falls between the two updates.
      const items = new Map<string, Fetched<TelegramItem>>();
      const stream: FetchStreamEntry<TelegramItem>[] = [];
      const addItem = (entry: Fetched<TelegramItem> | undefined): void => {
        if (entry === undefined) return;
        items.set(String(entry.itemId), entry);
        stream.push({ kind: 'item', item: entry });
      };
      let botUsernamePromise: Promise<string | undefined> | undefined;
      const botUsername = (): Promise<string | undefined> => {
        botUsernamePromise ??= fetchTelegramBotUsername(ctx, apiBase, credential);
        return botUsernamePromise;
      };
      let latestUpdateId = expectedBefore === undefined ? undefined : expectedBefore - 1;
      for (const update of eligible) {
        latestUpdateId =
          latestUpdateId === undefined
            ? update.update_id
            : Math.max(latestUpdateId, update.update_id);
        if (update.channel_post !== undefined) {
          addItem(recordChannelPost(state, update.channel_post));
        }
        if (update.edited_channel_post !== undefined) {
          addItem(recordChannelPost(state, update.edited_channel_post));
        }
        if (update.message !== undefined) {
          const message = update.message;
          if (isRecord(message.chat) && message.chat.type === 'private') {
            // An eligible private command becomes a control request or a
            // configured help reply and never an item. Every other private
            // message (ignored text, invalid command text, forwarded copies and
            // so on) stays silent as control input and keeps whatever ordinary
            // comment path it had before.
            const command = await telegramCommandRequest(message, botUsername);
            if (command !== undefined) {
              stream.push(command);
            } else {
              addItem(recordMessage(state, message));
            }
          } else {
            addItem(recordMessage(state, message));
          }
        }
        if (update.edited_message !== undefined) {
          addItem(recordMessage(state, update.edited_message));
        }
      }

      // Avatars are fetched here, during the fetch phase, through the injected
      // client, and only when the core says avatar storage is configured. A
      // photo lookup or download failure leaves the item's text profile intact
      // and never fails the poll. Text profiles are independent of this flag.
      if (ctx.avatarsEnabled === true) {
        const avatars = createTelegramAvatarResolver(ctx, apiBase, credential);
        for (let index = 0; index < stream.length; index += 1) {
          const entry = stream[index];
          if (entry?.kind !== 'item') continue;
          const item = entry.item.item;
          if (item.kind !== 'comment' || !item.direct) continue;
          // The resolver caches each author, so repeated occurrences of one
          // author's comments reuse a single Bot API lookup and download.
          const avatar = await avatars.resolve(item.message);
          if (avatar === undefined) continue;
          stream[index] = {
            kind: 'item',
            item: { itemId: entry.item.itemId, item: { ...item, avatar } },
          };
          const latest = items.get(String(entry.item.itemId));
          if (latest !== undefined && latest.item.kind === 'comment') {
            items.set(String(entry.item.itemId), {
              itemId: latest.itemId,
              item: { ...latest.item, avatar },
            });
          }
        }
      }

      const hasNewUpdate =
        latestUpdateId !== undefined &&
        (expectedBefore === undefined || latestUpdateId >= expectedBefore);
      if (hasNewUpdate && latestUpdateId !== undefined) {
        state.nextOffset = latestUpdateId + 1;
      }

      const lossWindows: LossWindow[] = [];
      // With no earlier update id there is no sequence to compare, but a
      // successful poll before a gap longer than retention is still enough to
      // know that whatever arrived in between is gone. With a baseline, only
      // an identifier discontinuity confirms the loss.
      const outageConfirmed =
        expectedBefore === undefined ? hasNewUpdate : discontinuity;
      if (outageConfirmed && state.pendingOutages.length > 0) {
        for (const pending of state.pendingOutages) {
          const from = new Date(pending.from);
          const to = new Date(pending.to);
          if (
            Number.isFinite(from.getTime()) &&
            Number.isFinite(to.getTime()) &&
            from.getTime() <= to.getTime()
          ) {
            lossWindows.push({ from, to, reason: TELEGRAM_LOSS_REASON });
          }
        }
        state.pendingOutages.length = 0;
      } else if (hasNewUpdate && !discontinuity) {
        state.pendingOutages.length = 0;
      }

      boundCursorState(state);
      state.polledAt = pollStarted.toISOString();
      return {
        items: [...items.values()],
        stream,
        nextCursor: JSON.stringify(state),
        ...(lossWindows.length === 0 ? {} : { lossWindows }),
      };
    },

    async fetchItem(
      ctx: ExtensionContext,
      identity: SiloIdentity,
      itemId: SiloItemId,
      credential: string,
    ): Promise<ItemAvailability<TelegramItem>> {
      void ctx;
      void identity;
      void itemId;
      void credential;
      /*
       * INTENTIONALLY NO NETWORK CALL. The Bot API has no history or message
       * lookup for a bot, and this extension declares no single-item fetch, so
       * the core serves the stored source-page snapshot. This is also where the
       * open TDLib question belongs: it is NOT LIVE-VERIFIED here whether a
       * TDLib bot account may call the history methods that MTProto marks
       * user-only. No TDLib client is used by this extension.
       */
      return { kind: 'unavailable' };
    },

    async fetchAvatar(
      ctx: ExtensionContext,
      identity: SiloIdentity,
      authorIdentity: string,
      descriptor: string,
      credential: string,
    ): Promise<DeferredAvatarResult> {
      void identity;
      void authorIdentity;
      if (ctx.avatarsEnabled !== true) return { kind: 'unavailable' };
      const parsed = parseTelegramAvatarDescriptor(descriptor);
      if (parsed === undefined) return { kind: 'unavailable' };
      try {
        const attempt =
          parsed.kind === 'user'
            ? await fetchTelegramUserAvatar(ctx, apiBase, credential, parsed.userId)
            : parsed.kind === 'file'
              ? await fetchTelegramChatPhotoAvatar(ctx, apiBase, credential, [parsed.fileId])
              : await fetchTelegramChatAvatar(ctx, apiBase, credential, parsed.chatId);
        if (attempt.kind === 'bytes') {
          return { kind: 'bytes', bytes: attempt.bytes, mediaType: attempt.mediaType };
        }
        if (attempt.kind === 'transient') throw attempt.error;
        return { kind: 'unavailable' };
      } catch (error) {
        if (error instanceof SiloError) throw error;
        // Any diagnostic that names a request could carry the token-bearing
        // Bot API URL, so the message is redacted before the core stores it.
        throw new SiloError(
          `Telegram avatar fetch failed: ${redactSecret(errorText(error), credential)}`,
          503,
        );
      }
    },

    async fetchAuthorProfile(
      ctx: ExtensionContext,
      identity: SiloIdentity,
      authorNativeId: string,
      credential: string,
    ): Promise<AuthorProfileResult> {
      void identity;
      // Every canonical kind is looked up by `getChat` with its Bot API dialog
      // id. Malformed or legacy bare numeric native ids name no author, so
      // they make no request and answer permanently unavailable.
      const author = parseTelegramAuthorNativeId(authorNativeId);
      if (author === undefined) return { kind: 'unavailable' };

      let chat: unknown;
      try {
        chat = await telegramCall(ctx, apiBase, credential, 'getChat', {
          chat_id: author.dialogId,
        });
      } catch (error) {
        // Only a definitive missing chat or account, blocked user or removed
        // bot is permanent. Everything else stays a thrown, sanitized
        // SiloError the core retries.
        if (telegramAuthorLookupIsUnavailable(error)) return { kind: 'unavailable' };
        throw error;
      }
      let profile: AuthorProfile;
      let photo: unknown;
      if (author.kind === 'private') {
        if (
          !isRecord(chat) ||
          !isSafeInteger(chat['id']) ||
          chat['id'] !== author.dialogId ||
          chat['type'] !== 'private'
        ) {
          throw new SiloError('Telegram author lookup returned no private user chat', 502);
        }
        const user: TelegramUser = {
          id: author.dialogId,
          ...(typeof chat['is_bot'] === 'boolean' ? { is_bot: chat['is_bot'] } : {}),
          ...(typeof chat['first_name'] === 'string' ? { first_name: chat['first_name'] } : {}),
          ...(typeof chat['last_name'] === 'string' ? { last_name: chat['last_name'] } : {}),
          ...(typeof chat['username'] === 'string' ? { username: chat['username'] } : {}),
        };
        profile = telegramUserAuthorProfile(user);
        photo = chat['photo'];
      } else {
        // A group, supergroup or channel lookup requires the returned
        // ChatFullInfo id and type to agree with the author key and a text
        // title; a mismatch or malformed answer is retryable and writes no
        // profile fields.
        const title = isRecord(chat) ? chat['title'] : undefined;
        const username = isRecord(chat) ? chat['username'] : undefined;
        if (
          !isRecord(chat) ||
          !isSafeInteger(chat['id']) ||
          chat['id'] !== author.dialogId ||
          chat['type'] !== author.kind ||
          typeof title !== 'string' ||
          (username !== undefined && typeof username !== 'string')
        ) {
          throw new SiloError(
            `Telegram author lookup returned a chat that does not match ${authorNativeId} (502)`,
            502,
          );
        }
        profile = telegramChatAuthorProfile({
          title,
          ...(username === undefined ? {} : { username }),
        });
        photo = chat['photo'];
      }
      // With avatar storage unconfigured no photo, file or download request is
      // made. The private chat photo, or the user profile photo listing when
      // omitted, is the user fallback; chat kinds take only the returned
      // ChatFullInfo photo, so a missing photo keeps the last uploaded avatar.
      if (ctx.avatarsEnabled !== true) return { kind: 'ok', profile };
      const avatar =
        author.kind === 'private'
          ? await resolveTelegramAuthorLookupAvatar(
              ctx,
              apiBase,
              credential,
              author.dialogId,
              photo,
            )
          : await resolveTelegramChatAuthorLookupAvatar(
              ctx,
              apiBase,
              credential,
              author.dialogId,
              photo,
            );
      return {
        kind: 'ok',
        profile: avatar === undefined ? profile : { ...profile, avatar },
      };
    },

    async writeAccountControlConfirmation(
      ctx: ExtensionContext,
      identity: SiloIdentity,
      request: AccountControlRequest,
      outcome: AccountControlOutcome,
      credential: string,
    ): Promise<void> {
      void identity;
      await sendTelegramCommandReply(
        ctx,
        credential,
        request.replyRef,
        (block) => block.replies[TELEGRAM_COMMAND_REPLY_KEY_BY_OUTCOME[outcome]],
        {
          missingReference: 'Telegram command confirmation has no valid reply reference',
          failed: 'Telegram command confirmation failed',
        },
        { authorIdentity: request.authorIdentity, outcome },
      );
    },

    async writeAccountStatusReply(
      ctx: ExtensionContext,
      identity: SiloIdentity,
      request: AccountStatusRequest,
      status: AccountStatus,
      credential: string,
    ): Promise<void> {
      void identity;
      await sendTelegramCommandReply(
        ctx,
        credential,
        request.replyRef,
        (block) => block.replies[TELEGRAM_COMMAND_STATUS_REPLY_KEY_BY_STATUS[status]],
        {
          missingReference: 'Telegram status reply has no valid reply reference',
          failed: 'Telegram status reply failed',
        },
        { authorIdentity: request.authorIdentity, status },
      );
    },

    async writeConfiguredReply(
      ctx: ExtensionContext,
      identity: SiloIdentity,
      request: ConfiguredReplyRequest,
      credential: string,
    ): Promise<void> {
      void identity;
      if (request.replyKind !== 'help') {
        ctx.logger.warn('Telegram configured reply has an unknown reply kind', {
          authorIdentity: request.authorIdentity,
          replyKind: request.replyKind,
        });
        return;
      }
      await sendTelegramCommandReply(
        ctx,
        credential,
        request.replyRef,
        (block) => block.helpText,
        {
          missingReference: 'Telegram help reply has no valid reply reference',
          failed: 'Telegram help reply failed',
        },
        { authorIdentity: request.authorIdentity, replyKind: 'help' },
      );
    },

    desiredRegistrations(identity: SiloIdentity): readonly string[] {
      void identity;
      return registrationKeys;
    },

    async applyRegistration(
      ctx: ExtensionContext,
      identity: SiloIdentity,
      key: string,
      desired: boolean,
      credential: string,
    ): Promise<void> {
      void identity;
      const scope = JSON.stringify({ type: 'all_private_chats' });
      if (desired) {
        let block: TelegramCommandLanguageBlock | undefined;
        if (key === 'default') {
          block = commandMessages.default;
        } else if (/^[a-z]{2}$/.test(key) && Object.prototype.hasOwnProperty.call(commandMessages, key)) {
          block = commandMessages[key];
        }
        if (block === undefined) {
          throw new SiloError(`Telegram command menu language "${key}" is not configured`, 400);
        }
        const commands = JSON.stringify(
          TELEGRAM_COMMANDS.map((entry) => ({
            command: entry.command,
            description: block.menuDescriptions[entry.descriptionKey],
          })),
        );
        const params: Record<string, string | number> = { scope, commands };
        if (key !== 'default') params['language_code'] = key;
        const result = await telegramCall(ctx, apiBase, credential, 'setMyCommands', params);
        if (result !== true) {
          throw new SiloError('Telegram setMyCommands returned an unexpected result', 502);
        }
        return;
      }
      // The fallback list is always reasserted by configuration and is never
      // removed. Dedicated language lists may be removed after configuration
      // drops them and the durable registration record asks for cleanup.
      if (key === 'default') return;
      if (!/^[a-z]{2}$/.test(key)) {
        throw new SiloError(`Telegram command menu language "${key}" is invalid`, 400);
      }
      const result = await telegramCall(ctx, apiBase, credential, 'deleteMyCommands', {
        scope,
        language_code: key,
      });
      if (result !== true) {
        throw new SiloError('Telegram deleteMyCommands returned an unexpected result', 502);
      }
    },

    classify: telegramClassify,
    normalize: telegramNormalize,

    canonicalizeSiloUrl(url: string): SiloItemId | null {
      const canonical = canonicalizeTelegramUrl(url);
      return canonical === null ? null : siloItemId(canonical);
    },

    expandLinkUrl(url: string, identity: SiloIdentity): string | null {
      void identity;
      return expandTelegramLinkUrl(url);
    },

    classifyError(error: unknown): ErrorDisposition {
      if (!(error instanceof SiloError)) return 'transient';
      switch (error.status) {
        case 401:
        case 403:
          return 'disable';
        case 420:
        case 429:
          return 'rateLimited';
        case 408:
        case 409:
        case 425:
          return 'transient';
        default:
          return error.status >= 500 ? 'transient' : 'permanent';
      }
    },
  };
}

/**
 * Pure classification: channel posts are the account's silo posts, regardless
 * of their content. Only direct comments — comments whose immediate parent is
 * the tracked channel post — are replies; text and caption content play no
 * part. Everything else — nested replies and comments without reliable
 * immediate parent evidence — classifies as nothing.
 */
export function telegramClassify(
  item: TelegramItem,
  identity: SiloIdentity,
): Classification {
  void identity;
  if (item.kind === 'channel-post') return 'silo-post';
  if (item.kind === 'comment' && item.direct) return 'in-reply-to';
  return null;
}

/**
 * Pure normalization over the fetched shape. A comment's subject post and the
 * comment itself were attached by the poll, so no network is available or needed
 * here. The channel post link is the reply-to link so an imported mapping from
 * that post can reach the own-site post; links in the subject post stay in
 * the interaction as the same in-body links a receiver needs to verify.
 */
export function telegramNormalize(
  item: TelegramItem,
  identity: SiloIdentity,
): NormalizedItem {
  void identity;
  if (item.kind === 'channel-post') {
    const post = item.post;
    return {
      authorIdentity: `telegram:channel:${post.channelChatId}`,
      channelKey: `channel:${post.channelChatId}`,
      body: contentText(post),
      siloPermalink: channelPostUrl(post),
      publishedAt: new Date(post.date * 1_000),
      links: postLinks(post),
      isPublic: telegramInteractionIsPublic(),
    };
  }

  const message = item.message;
  const links = dedupeLinks([
    { url: channelPostUrl(item.subject), role: 'reply-to' },
    ...postLinks(item.subject),
    ...messageLinks(message),
  ]);
  const profile = telegramAuthorProfile(message);
  const avatar = item.avatar;
  const authorNativeId = telegramAuthorNativeId(message);
  const hasProfile =
    profile.displayName !== undefined ||
    profile.handle !== undefined ||
    profile.profileUrl !== undefined ||
    avatar !== undefined;
  return {
    authorIdentity: telegramAuthorIdentity(message),
    ...(authorNativeId === undefined ? {} : { authorNativeId }),
    // Every comment resolved against this subject shares the subject channel
    // post's channel chat id for channel-scoped bookkeeping. The discussion
    // group's own chat id is not the channel scope.
    channelKey: `channel:${item.subject.channelChatId}`,
    ...(hasProfile
      ? {
          authorProfile: {
            ...profile,
            ...(avatar === undefined ? {} : { avatar }),
          },
        }
      : {}),
    body: contentText(message),
    siloPermalink: messageUrl(message),
    publishedAt: new Date(message.date * 1_000),
    links,
    isPublic: telegramInteractionIsPublic(),
  };
}

/**
 * The Bot API exposes no visibility flag for a channel post or a comment in the
 * channel's linked discussion group. Those are the only items this extension
 * normalizes, and their comments are the public discussion displayed under the
 * post; the extension therefore reports them as public to the core.
 */
function telegramInteractionIsPublic(): boolean {
  return true;
}

/**
 * Canonical key for a t.me post/message URL. The Bot API gives every message a
 * channel-global (username) or internal (private `t.me/c/...`) address; those
 * two spellings are kept distinct so a mapping written either way resolves.
 */
export function canonicalizeTelegramUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (!TELEGRAM_WEB_HOSTS.includes(host)) {
    return null;
  }
  let segments: string[];
  try {
    segments = parsed.pathname
      .split('/')
      .filter((part) => part !== '')
      .map((part) => decodeURIComponent(part));
  } catch {
    return null;
  }
  if (segments.length === 3 && segments[0] === 'c') {
    const internal = segments[1];
    const messageId = segments[2];
    if (internal !== undefined && messageId !== undefined && /^\d+$/.test(internal) && /^\d+$/.test(messageId)) {
      return `telegram:c:${internal}:${messageId}`;
    }
    return null;
  }
  if (segments.length === 2) {
    const username = segments[0];
    const messageId = segments[1];
    if (
      username !== undefined &&
      messageId !== undefined &&
      /^[A-Za-z][A-Za-z0-9_]{1,}$/.test(username) &&
      /^\d+$/.test(messageId)
    ) {
      return `telegram:@${username.toLowerCase()}:${messageId}`;
    }
  }
  return null;
}

/**
 * Read the destination of a Telegram Instant View link wrapper (ADR-0033).
 * The wrapper is an absolute http(s) URL on one of Telegram's web hosts whose
 * path is `/iv`, with a non-empty `url` query parameter naming an absolute
 * http(s) destination. `rhash` and every other query parameter play no part,
 * and exactly one layer is read: the trimmed decoded value is returned as is,
 * with no network request and no recursive unwrapping.
 */
export function expandTelegramLinkUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!TELEGRAM_WEB_HOSTS.includes(parsed.hostname.toLowerCase())) return null;
  if (!/^\/iv\/*$/.test(parsed.pathname)) return null;
  // Read the raw query instead of `searchParams`: form decoding turns a literal
  // `+` in the destination into a space, while the destination is percent
  // encoded and must keep its own characters.
  let raw: string | undefined;
  const query = parsed.search.startsWith('?') ? parsed.search.slice(1) : parsed.search;
  for (const pair of query.split('&')) {
    const separator = pair.indexOf('=');
    const name = separator === -1 ? pair : pair.slice(0, separator);
    if (name !== 'url') continue;
    raw = separator === -1 ? '' : pair.slice(separator + 1);
    break;
  }
  if (raw === undefined) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const destination = decoded.trim();
  if (destination === '') return null;
  let destinationUrl: URL;
  try {
    destinationUrl = new URL(destination);
  } catch {
    return null;
  }
  if (destinationUrl.protocol !== 'http:' && destinationUrl.protocol !== 'https:') return null;
  return destination;
}

// -- update processing --------------------------------------------------------

function recordChannelPost(
  state: TelegramCursorState,
  message: TelegramMessage,
): Fetched<TelegramItem> | undefined {
  const snapshot = snapshotFromChannelMessage(message);
  if (snapshot === undefined) return undefined;
  const key = keyOf(snapshot.channelChatId, snapshot.channelMessageId);
  state.posts[key] = snapshot;
  return {
    itemId: siloItemId(`channel-post:${key}`),
    item: { kind: 'channel-post', post: snapshot },
  };
}

function recordMessage(
  state: TelegramCursorState,
  message: TelegramMessage,
): Fetched<TelegramItem> | undefined {
  if (message.is_automatic_forward === true) {
    registerAutomaticForward(state, message);
    return undefined;
  }
  const nativeParentKeys = parseNativeParentKeys(state, message);
  const subject = resolveCommentSubject(state, message, nativeParentKeys);
  if (subject === undefined) return undefined;
  const key = keyOf(message.chat.id, message.message_id);
  state.links[key] = subject.key;
  registerThread(state, message, subject.key);
  const reply = message.reply_to_message;
  if (reply?.is_automatic_forward === true) {
    // Preserve the existing bookkeeping order: the automatic-forward target's
    // link and thread are recorded again after this comment's own.
    registerAutomaticForward(state, reply);
  }
  const direct = isDirectCommentReply(nativeParentKeys, subject.key);
  return {
    itemId: siloItemId(`comment:${key}`),
    item: { kind: 'comment', message, subject: subject.snapshot, direct },
  };
}

// -- private-chat commands ---------------------------------------------------

interface TelegramCommandReplyRef {
  readonly chatId: number;
  readonly languageCode?: string;
}

function telegramCommandReplyRef(chatId: number, languageCode: unknown): string {
  return JSON.stringify({
    chatId,
    ...(typeof languageCode === 'string' ? { languageCode } : {}),
  });
}

function parseTelegramCommandReplyRef(raw: string | undefined): TelegramCommandReplyRef | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const chatId = parsed['chatId'];
  if (!isSafeInteger(chatId) || chatId === 0) return undefined;
  const languageCode = parsed['languageCode'];
  return {
    chatId,
    ...(typeof languageCode === 'string' ? { languageCode } : {}),
  };
}

async function fetchTelegramBotUsername(
  ctx: ExtensionContext,
  apiBase: string,
  credential: string,
): Promise<string | undefined> {
  const result = await telegramCall(ctx, apiBase, credential, 'getMe');
  if (!isRecord(result)) return undefined;
  const username = result['username'];
  return typeof username === 'string' && username !== '' ? username : undefined;
}

function isEligibleCommandMessage(
  message: TelegramMessage,
): message is TelegramMessage & { readonly from: TelegramUser; readonly text: string } {
  if (!isRecord(message.chat) || message.chat.type !== 'private') return false;
  if (!isSafeInteger(message.chat.id)) return false;
  if (!isRecord(message.from) || !isSafeInteger(message.from.id)) return false;
  if (message.from.is_bot === true) return false;
  if (
    message.forward_origin !== undefined ||
    message.forward_from !== undefined ||
    message.forward_from_chat !== undefined ||
    message.forward_sender_name !== undefined ||
    message.forward_date !== undefined ||
    message.is_automatic_forward === true
  ) {
    return false;
  }
  return typeof message.text === 'string';
}

function asciiLowercase(value: string): string {
  return value.replace(/[A-Z]/g, (character) =>
    String.fromCharCode(character.charCodeAt(0) + ('a'.charCodeAt(0) - 'A'.charCodeAt(0))),
  );
}

function telegramCommandTokens(text: string): readonly string[] {
  const trimmed = text.trim();
  return trimmed === '' ? [] : trimmed.split(/\s+/);
}

function commandTokenMayCarryBotUsername(token: string, tokenCount: number): boolean {
  const lowered = asciiLowercase(token);
  return TELEGRAM_RECOGNIZED_COMMANDS.some((entry) => {
    if (tokenCount !== 1 && !entry.ignoresTrailingText) return false;
    const command = `/${entry.command}`;
    return lowered.startsWith(`${command}@`) && lowered.length > command.length + 1;
  });
}

function recognizedTelegramCommandVerb(
  tokens: readonly string[],
  botUsername: string | undefined,
): TelegramCommandVerb | undefined {
  const commandToken = tokens[0] ?? '';
  const loweredCommand = asciiLowercase(commandToken);
  for (const entry of TELEGRAM_RECOGNIZED_COMMANDS) {
    // Only the hidden commands accept text after the command token.
    if (tokens.length !== 1 && !entry.ignoresTrailingText) continue;
    const command = `/${entry.command}`;
    if (loweredCommand === command) return entry.verb;
    if (!loweredCommand.startsWith(`${command}@`)) continue;
    const suffix = commandToken.slice(command.length + 1);
    if (suffix === '') continue;
    if (botUsername === undefined) continue;
    if (asciiLowercase(suffix) !== asciiLowercase(botUsername)) continue;
    return entry.verb;
  }
  return undefined;
}

type TelegramCommandStreamEntry = Exclude<FetchStreamEntry<never>, { readonly kind: 'item' }>;

async function telegramCommandRequest(
  message: TelegramMessage,
  botUsername: () => Promise<string | undefined>,
): Promise<TelegramCommandStreamEntry | undefined> {
  if (!isEligibleCommandMessage(message)) return undefined;
  const tokens = telegramCommandTokens(message.text);
  if (tokens.length === 0) return undefined;
  // Only the command token can carry a bot username suffix. Text after it is
  // considered only for the hidden commands that ignore trailing text.
  const needsUsername = commandTokenMayCarryBotUsername(tokens[0] ?? '', tokens.length);
  const username = needsUsername ? await botUsername() : undefined;
  const verb = recognizedTelegramCommandVerb(tokens, username);
  if (verb === undefined) return undefined;
  const authorIdentity = telegramAuthorKeys('private', message.from.id)?.authorIdentity;
  if (authorIdentity === undefined) return undefined;
  const replyRef = telegramCommandReplyRef(message.chat.id, message.from.language_code);
  if (verb === 'help') {
    return {
      kind: 'configured-reply',
      request: { authorIdentity, replyKind: 'help', replyRef },
    };
  }
  if (verb === 'status') {
    return {
      kind: 'account-status',
      request: { authorIdentity, replyRef },
    };
  }
  return {
    kind: 'account-control',
    request: {
      authorIdentity,
      intent: verb === 'off' ? 'disable' : 'enable',
      replyRef,
    },
  };
}

interface ResolvedSubject {
  readonly key: string;
  readonly snapshot: TelegramPostSnapshot;
}

/**
 * The native parent evidence a message supplies, parsed once for both routing
 * and directness. `routingKeys` are keys to try when locating the subject,
 * including a non-channel external origin that routing still accepts.
 * `channelPostKeys` holds only the channel-post keys named by native fields;
 * directness compares those against the resolved subject. A reply target
 * that is not channel-shaped may use `replyLinkLookupKey` for routing's
 * stored-link fallback, which is never directness evidence.
 */
interface NativeParentKeys {
  readonly supplied: number;
  readonly routingKeys: readonly string[];
  readonly channelPostKeys: readonly string[];
  readonly replyLinkLookupKey?: string;
}

/**
 * Parse the message's immediate native parent fields. Automatic-forward reply
 * targets register their canonical channel-post key, link and thread here
 * through the existing registration path.
 */
function parseNativeParentKeys(
  state: TelegramCursorState,
  message: TelegramMessage,
): NativeParentKeys {
  const routingKeys: string[] = [];
  const channelPostKeys: string[] = [];
  let supplied = 0;
  let replyLinkLookupKey: string | undefined;

  const external = message.external_reply;
  if (external !== undefined) {
    supplied += 1;
    const parsed = parseExternalReplyKey(external);
    if (parsed !== undefined) {
      routingKeys.push(parsed.key);
      if (parsed.isChannelPost) channelPostKeys.push(parsed.key);
    }
  }

  const reply = message.reply_to_message;
  if (reply !== undefined) {
    supplied += 1;
    if (reply.is_automatic_forward === true) {
      const key = registerAutomaticForward(state, reply);
      if (key !== undefined) {
        routingKeys.push(key);
        channelPostKeys.push(key);
      }
    } else {
      const replySnapshot = snapshotFromChannelMessage(reply);
      if (replySnapshot !== undefined) {
        const key = keyOf(replySnapshot.channelChatId, replySnapshot.channelMessageId);
        if (state.posts[key] === undefined) state.posts[key] = replySnapshot;
        routingKeys.push(key);
        channelPostKeys.push(key);
      } else {
        replyLinkLookupKey = keyOf(reply.chat.id, reply.message_id);
      }
    }
  }

  return {
    supplied,
    routingKeys,
    channelPostKeys,
    ...(replyLinkLookupKey === undefined ? {} : { replyLinkLookupKey }),
  };
}

interface ParsedExternalReplyKey {
  readonly key: string;
  readonly isChannelPost: boolean;
}

/**
 * The post key an external reply's origin names. Routing accepts a key from a
 * chat of any type; only a channel-shaped chat is channel-post evidence for
 * directness. The fallback to the external reply's own chat and message id
 * covers the Bot API shape that omits `origin`.
 */
function parseExternalReplyKey(
  external: TelegramExternalReplyInfo,
): ParsedExternalReplyKey | undefined {
  const origin = external.origin;
  if (origin?.type === 'channel' && isRecord(origin.chat) && isSafeInteger(origin.message_id)) {
    return { key: keyOf(origin.chat.id, origin.message_id), isChannelPost: true };
  }
  const originChat = origin?.chat ?? external.chat;
  const originMessageId = origin?.message_id ?? external.message_id;
  if (isRecord(originChat) && isSafeInteger(originChat.id) && isSafeInteger(originMessageId)) {
    return {
      key: keyOf(originChat.id, originMessageId),
      isChannelPost: originChat.type === 'channel',
    };
  }
  return undefined;
}

/**
 * Find the channel post a discussion-group message belongs to.
 *
 * The Bot API documentation says `message_thread_id` is for supergroups and
 * forum topics; it does not state whether a linked discussion group populates
 * it for a comment. This has NOT been verified against a live channel in this
 * environment. The code therefore never assumes it: it first follows an
 * automatic forward / external reply / stored parent comment, and uses
 * `message_thread_id` only as an additional lookup when Telegram supplied it.
 * Both routes yield this same single message identifier, so a comment reachable
 * both ways is still one item. A live-channel check must record the observed
 * value at this use site. This resolves the discussion subject for every
 * comment; it never establishes that the comment is a direct comment.
 */
function resolveCommentSubject(
  state: TelegramCursorState,
  message: TelegramMessage,
  nativeParentKeys: NativeParentKeys,
): ResolvedSubject | undefined {
  const keys = [...nativeParentKeys.routingKeys];
  if (nativeParentKeys.replyLinkLookupKey !== undefined) {
    const linked = state.links[nativeParentKeys.replyLinkLookupKey];
    if (linked !== undefined) keys.push(linked);
  }

  for (const key of keys) {
    const snapshot = state.posts[key];
    if (snapshot !== undefined) return { key, snapshot };
  }

  const threadId = message.message_thread_id;
  if (isSafeInteger(threadId)) {
    let fromThread =
      state.threads[keyOf(message.chat.id, threadId)] ??
      state.links[keyOf(message.chat.id, threadId)];
    if (fromThread === undefined) {
      // Another possible Bot API spelling: the thread identifier is the
      // original channel-post id rather than the id of its automatic forward.
      // Only accept it when it names exactly one post in the stored cursor.
      const byChannelMessage = Object.entries(state.posts).filter(
        ([, post]) => post.channelMessageId === threadId,
      );
      if (byChannelMessage.length === 1) fromThread = byChannelMessage[0]?.[0];
    }
    if (fromThread !== undefined) {
      const snapshot = state.posts[fromThread];
      if (snapshot !== undefined) return { key: fromThread, snapshot };
    }
  }
  const known = state.links[keyOf(message.chat.id, message.message_id)];
  if (known !== undefined) {
    const snapshot = state.posts[known];
    if (snapshot !== undefined) return { key: known, snapshot };
  }
  return undefined;
}

/**
 * Whether every immediate native parent field the message supplies identifies
 * the resolved channel post, with at least one such field present. A supplied
 * parent that points at another discussion message, an unknown message, or a
 * different channel post makes the comment nested. Thread membership and
 * stored links are deliberately not consulted here.
 */
function isDirectCommentReply(
  nativeParentKeys: NativeParentKeys,
  subjectKey: string,
): boolean {
  return (
    nativeParentKeys.supplied > 0 &&
    nativeParentKeys.channelPostKeys.length === nativeParentKeys.supplied &&
    nativeParentKeys.channelPostKeys.every((key) => key === subjectKey)
  );
}

function registerAutomaticForward(
  state: TelegramCursorState,
  message: TelegramMessage,
): string | undefined {
  const origin = message.forward_origin;
  if (origin?.type === 'channel' && isRecord(origin.chat) && isSafeInteger(origin.message_id)) {
    const key = keyOf(origin.chat.id, origin.message_id);
    if (state.posts[key] === undefined && isRecord(origin.chat)) {
      const snapshot = snapshotFromForwardedMessage(message, origin.chat, origin);
      if (snapshot !== undefined) state.posts[key] = snapshot;
    }
    state.links[keyOf(message.chat.id, message.message_id)] = key;
    registerThread(state, message, key);
    return key;
  }

  // Some server builds may omit forward_origin on an automatic forward. Match
  // its unchanged content to a channel post already in the cursor if possible.
  const sender = message.sender_chat;
  if (sender?.type === 'channel') {
    const body = contentText(message);
    let best: { key: string; distance: number } | undefined;
    for (const [key, post] of Object.entries(state.posts)) {
      if (post.channelChatId !== sender.id || contentText(post) !== body) continue;
      const distance = Math.abs(post.date - message.date);
      if (best === undefined || distance < best.distance) best = { key, distance };
    }
    if (best !== undefined) {
      state.links[keyOf(message.chat.id, message.message_id)] = best.key;
      registerThread(state, message, best.key);
      return best.key;
    }
  }
  return undefined;
}

function registerThread(
  state: TelegramCursorState,
  message: TelegramMessage,
  post: string,
): void {
  if (!isSafeInteger(message.message_thread_id)) return;
  state.threads[keyOf(message.chat.id, message.message_thread_id)] = post;
}

function uniqueUpdates(raw: readonly unknown[]): TelegramUpdate[] {
  const byId = new Map<number, TelegramUpdate>();
  for (const value of raw) {
    if (!isRecord(value) || !isSafeInteger(value['update_id'])) continue;
    const update = value as unknown as TelegramUpdate;
    byId.set(update.update_id, update);
  }
  return [...byId.values()].sort((left, right) => left.update_id - right.update_id);
}

// -- snapshots and links ------------------------------------------------------

function snapshotFromChannelMessage(message: TelegramMessage): TelegramPostSnapshot | undefined {
  if (!isRecord(message.chat)) return undefined;
  if (message.chat.type !== 'channel') return undefined;
  return snapshotFields(
    message.chat.id,
    message.message_id,
    message.chat.username,
    message.date,
    message,
  );
}

function snapshotFromForwardedMessage(
  message: TelegramMessage,
  channel: TelegramChat,
  origin: TelegramMessageOrigin,
): TelegramPostSnapshot | undefined {
  const channelId = isSafeInteger(channel.id) ? channel.id : undefined;
  const channelMessageId = isSafeInteger(origin.message_id) ? origin.message_id : undefined;
  const date = isSafeInteger(origin.date)
    ? origin.date
    : isSafeInteger(message.date)
      ? message.date
      : undefined;
  if (channelId === undefined || channelMessageId === undefined || date === undefined) {
    return undefined;
  }
  const username = nonEmptyString(channel.username) ?? nonEmptyString(message.sender_chat?.username);
  return snapshotFields(channelId, channelMessageId, username, date, message);
}

function snapshotFields(
  channelChatId: number,
  channelMessageId: number,
  channelUsername: string | undefined,
  date: number,
  message: TelegramMessage,
): TelegramPostSnapshot | undefined {
  if (!isSafeInteger(channelChatId) || !isSafeInteger(channelMessageId) || !isSafeInteger(date)) {
    return undefined;
  }
  const username = nonEmptyString(channelUsername);
  const text = stringOrUndefined(message.text);
  const caption = stringOrUndefined(message.caption);
  const entities = cleanEntities(message.entities);
  const captionEntities = cleanEntities(message.caption_entities);
  return {
    channelChatId,
    channelMessageId,
    ...(username === undefined ? {} : { channelUsername: username }),
    date,
    ...(text === undefined ? {} : { text }),
    ...(caption === undefined ? {} : { caption }),
    ...(entities === undefined ? {} : { entities }),
    ...(captionEntities === undefined ? {} : { captionEntities }),
  };
}

function cleanEntities(value: unknown): readonly TelegramMessageEntity[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entities: TelegramMessageEntity[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) continue;
    if (
      typeof raw['type'] !== 'string' ||
      !isSafeInteger(raw['offset']) ||
      !isSafeInteger(raw['length']) ||
      (raw['offset'] as number) < 0 ||
      (raw['length'] as number) <= 0
    ) {
      continue;
    }
    const url = nonEmptyString(raw['url']);
    entities.push({
      type: raw['type'],
      offset: raw['offset'] as number,
      length: raw['length'] as number,
      ...(url === undefined ? {} : { url }),
    });
  }
  return entities.length === 0 ? undefined : entities;
}

function keyOf(chatId: number, id: number): string {
  return `${chatId}:${id}`;
}

// -- pure normalization helpers ----------------------------------------------

/** The single content rule for channel posts, automatic forwards and comments. */
function contentText(content: { readonly text?: string; readonly caption?: string }): string {
  return content.text ?? content.caption ?? '';
}

function messageLinks(message: TelegramMessage): LinkRef[] {
  return extractLinks(
    [
      { text: message.text, entities: message.entities },
      { text: message.caption, entities: message.caption_entities },
    ],
    'in-body',
  );
}

function postLinks(post: TelegramPostSnapshot): LinkRef[] {
  return extractLinks(
    [
      { text: post.text, entities: post.entities },
      { text: post.caption, entities: post.captionEntities },
    ],
    'in-body',
  );
}

function extractLinks(
  parts: readonly { readonly text: string | undefined; readonly entities: readonly TelegramMessageEntity[] | undefined }[],
  role: LinkRef['role'],
): LinkRef[] {
  const links: LinkRef[] = [];
  for (const part of parts) {
    if (part.text === undefined || part.entities === undefined) continue;
    for (const entity of part.entities) {
      let url: string | undefined;
      if (entity.type === 'text_link') {
        url = nonEmptyString(entity.url);
      } else if (entity.type === 'url') {
        url = nonEmptyString(part.text.slice(entity.offset, entity.offset + entity.length));
      }
      if (url !== undefined) links.push({ url, role });
    }
  }
  return links;
}

function dedupeLinks(links: readonly LinkRef[]): LinkRef[] {
  const byUrl = new Map<string, LinkRef>();
  for (const link of links) {
    if (link.url === '') continue;
    if (!byUrl.has(link.url)) byUrl.set(link.url, link);
  }
  return [...byUrl.values()];
}

function channelPostUrl(post: TelegramPostSnapshot): string {
  return `${chatBaseUrl(post.channelChatId, post.channelUsername)}/${post.channelMessageId}`;
}

function messageUrl(message: TelegramMessage): string {
  return `${chatBaseUrl(message.chat.id, message.chat.username)}/${message.message_id}`;
}

function chatBaseUrl(chatId: number, username: string | undefined): string {
  const name = nonEmptyString(username);
  if (name !== undefined) return `https://t.me/${name}`;
  const raw = String(chatId);
  const internal = raw.startsWith('-100')
    ? raw.slice('-100'.length)
    : raw.startsWith('-')
      ? raw.slice(1)
      : raw;
  return `https://t.me/c/${internal}`;
}

type TelegramEffectiveSender =
  | { readonly kind: 'user'; readonly user: TelegramUser }
  | { readonly kind: 'chat'; readonly chat: TelegramChat };

/** The four Bot API chat kinds that can be an effective Telegram sender. */
export type TelegramAuthorKind = 'private' | 'group' | 'supergroup' | 'channel';

export interface TelegramAuthorKeys {
  readonly authorNativeId: string;
  readonly authorIdentity: string;
}

/**
 * The one shared sender-to-key interpretation for every Telegram author path:
 * live observation, history import, author native-id parsing and connected silo
 * account identity derivation. A Bot API dialog id becomes `<kind>:<dialog id>`
 * as the native id, and the comparable author identity prefixes that with
 * `telegram:`. The bot's silo account identity takes the `authorIdentity` of
 * kind `private` with its user id.
 */
export function telegramAuthorKeys(
  kind: TelegramAuthorKind,
  dialogId: number,
): TelegramAuthorKeys | undefined {
  if (!isSafeInteger(dialogId) || dialogId === 0) return undefined;
  if (kind === 'private' ? dialogId <= 0 : dialogId >= 0) return undefined;
  const authorNativeId = `${kind}:${dialogId}`;
  return { authorNativeId, authorIdentity: `telegram:${authorNativeId}` };
}

export interface TelegramParsedAuthorNativeId {
  readonly kind: TelegramAuthorKind;
  readonly dialogId: number;
}

/**
 * Parse one canonical Telegram author native id (`private:<user id>`,
 * `group:<dialog id>`, `supergroup:<dialog id>` or `channel:<dialog id>`).
 * Non-canonical spellings and legacy bare numeric ids are not accepted.
 */
export function parseTelegramAuthorNativeId(
  raw: string,
): TelegramParsedAuthorNativeId | undefined {
  const match = /^(private|group|supergroup|channel):(-?[1-9][0-9]*)$/.exec(raw);
  if (match === null) return undefined;
  const kind = match[1] as TelegramAuthorKind;
  const dialogId = Number(match[2]);
  if (!Number.isSafeInteger(dialogId) || String(dialogId) !== match[2]) return undefined;
  const keys = telegramAuthorKeys(kind, dialogId);
  if (keys === undefined || keys.authorNativeId !== raw) return undefined;
  return { kind, dialogId };
}

function telegramChatAuthorKind(type: string | undefined): TelegramAuthorKind | undefined {
  return type === 'group' || type === 'supergroup' || type === 'channel' ? type : undefined;
}

/**
 * The one effective-sender rule for a message's author, shared by identity,
 * native id, text profile and avatar resolution. The Bot API states that a
 * message sent on behalf of a chat carries the real sender in `sender_chat`,
 * while `from` may hold a backward-compatible placeholder user. `sender_chat`
 * therefore wins whenever it names a chat; `from` is used only when it is
 * absent.
 */
function telegramEffectiveSender(message: TelegramMessage): TelegramEffectiveSender | undefined {
  if (isRecord(message.sender_chat) && isSafeInteger(message.sender_chat.id)) {
    // A sender chat is valid only when it names one of the three chat kinds
    // and its Bot API dialog id has the negative chat spelling.
    if (
      telegramChatAuthorKind(message.sender_chat.type) === undefined ||
      message.sender_chat.id >= 0
    ) {
      return undefined;
    }
    return { kind: 'chat', chat: message.sender_chat as unknown as TelegramChat };
  }
  if (isRecord(message.from) && isSafeInteger(message.from.id) && message.from.id > 0) {
    return { kind: 'user', user: message.from as unknown as TelegramUser };
  }
  return undefined;
}

function telegramEffectiveSenderKeys(
  sender: TelegramEffectiveSender,
): TelegramAuthorKeys | undefined {
  if (sender.kind === 'user') return telegramAuthorKeys('private', sender.user.id);
  const kind = telegramChatAuthorKind(sender.chat.type);
  return kind === undefined ? undefined : telegramAuthorKeys(kind, sender.chat.id);
}

function telegramMessageAuthorKeys(message: TelegramMessage): TelegramAuthorKeys | undefined {
  const sender = telegramEffectiveSender(message);
  return sender === undefined ? undefined : telegramEffectiveSenderKeys(sender);
}

function telegramAuthorIdentity(message: TelegramMessage): string {
  return telegramMessageAuthorKeys(message)?.authorIdentity ?? 'telegram:unknown';
}

/**
 * The stable native id for one effective sender: `private:`, `group:`,
 * `supergroup:` or `channel:` followed by its Bot API dialog id.
 */
function telegramAuthorNativeId(message: TelegramMessage): string | undefined {
  return telegramMessageAuthorKeys(message)?.authorNativeId;
}

// -- author profiles and avatars ----------------------------------------------

/**
 * The author's presentation snapshot, mapped purely from the fetched message.
 * The effective sender is `sender_chat` when present and `from` otherwise,
 * matching the author-identity rule. Every value is plain silo text; an empty
 * value is left absent so the source page can fall through display name,
 * handle, author identity.
 */
export function telegramAuthorProfile(message: TelegramMessage): AuthorProfile {
  const sender = telegramEffectiveSender(message);
  if (sender === undefined) return {};
  if (sender.kind === 'user') return telegramUserAuthorProfile(sender.user);
  return telegramChatAuthorProfile(sender.chat);
}

/**
 * One Telegram chat's presentation fields. The same pure mapping serves a
 * comment's `sender_chat` and a group, supergroup or channel chat returned by
 * `getChat`, so a refresh changes nothing about how title, handle and profile
 * URL fall back.
 */
function telegramChatAuthorProfile(chat: {
  readonly title?: string;
  readonly username?: string;
}): AuthorProfile {
  const displayName = trimmedText(chat.title);
  const username = trimmedText(chat.username);
  return {
    ...(displayName === undefined ? {} : { displayName }),
    ...(username === undefined
      ? {}
      : { handle: `@${username}`, profileUrl: `https://t.me/${username}` }),
  };
}

/**
 * One Telegram user's presentation fields. The same pure mapping serves a
 * comment's `from` user and a private chat returned by `getChat`, so a refresh
 * changes nothing about how display name, handle and profile URL fall back.
 */
function telegramUserAuthorProfile(user: TelegramUser): AuthorProfile {
  const firstName = trimmedText(user.first_name);
  const lastName = trimmedText(user.last_name);
  const displayName = [firstName, lastName]
    .filter((part): part is string => part !== undefined)
    .join(' ');
  const username = trimmedText(user.username);
  return {
    ...(displayName === '' ? {} : { displayName }),
    ...(username === undefined
      ? {}
      : { handle: `@${username}`, profileUrl: `https://t.me/${username}` }),
  };
}

/**
 * Whether a `getChat` failure is the Bot API permanently reporting the user or
 * chat gone, blocked, deactivated, or removed from the chat. Invalid tokens and
 * permissions stay thrown, as do transient server and rate-limit failures.
 */
function telegramAuthorLookupIsUnavailable(error: unknown): boolean {
  if (!(error instanceof SiloError)) return false;
  if (error.status === 404 || error.status === 410) return true;
  const description = error.message.toLowerCase();
  const definitivelyGone =
    description.includes('chat not found') ||
    description.includes('chat_not_found') ||
    description.includes('channel_not_found') ||
    description.includes('user not found') ||
    description.includes('user is deactivated') ||
    description.includes('user_deactivated') ||
    description.includes('bot was kicked from') ||
    description.includes('bot was removed from') ||
    description.includes('bot is not a member') ||
    description.includes('bot_removed_from_chat');
  if (error.status === 400) {
    return definitivelyGone;
  }
  if (error.status === 403) {
    return (
      definitivelyGone ||
      description.includes('bot was blocked by the user') ||
      description.includes("bot can't initiate conversation with a user")
    );
  }
  return false;
}

/**
 * A credential-free, extension-owned retry value. It names only what the
 * deferred lookup needs: a sender user id to re-list photos for, a chat photo
 * file id to ask the Bot API about again, or a sender chat id whose
 * `getChat` ChatFullInfo must be fetched again for its photo file ids. The bot
 * token never enters it.
 */
type TelegramAvatarDescriptor =
  | { readonly kind: 'user'; readonly userId: number }
  | { readonly kind: 'file'; readonly fileId: string }
  | { readonly kind: 'chat'; readonly chatId: number };

function telegramUserAvatarDescriptor(userId: number): string {
  return JSON.stringify({ kind: 'user', userId });
}

function telegramFileAvatarDescriptor(fileId: string): string {
  return JSON.stringify({ kind: 'file', fileId });
}

function telegramChatAvatarDescriptor(chatId: number): string {
  return JSON.stringify({ kind: 'chat', chatId });
}

function parseTelegramAvatarDescriptor(raw: string): TelegramAvatarDescriptor | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (parsed['kind'] === 'user') {
    const userId = parsed['userId'];
    return isSafeInteger(userId) && userId > 0 ? { kind: 'user', userId } : undefined;
  }
  if (parsed['kind'] === 'file') {
    const fileId = parsed['fileId'];
    return typeof fileId === 'string' && fileId.trim() !== ''
      ? { kind: 'file', fileId }
      : undefined;
  }
  if (parsed['kind'] === 'chat') {
    const chatId = parsed['chatId'];
    return isSafeInteger(chatId) && chatId !== 0 ? { kind: 'chat', chatId } : undefined;
  }
  return undefined;
}

/**
 * Outcome of one avatar resolution attempt. `transient` carries the
 * credential-free descriptor to persist and the sanitized error the deferred
 * operation throws; `absent` means no usable photo exists for this observation.
 */
type TelegramAvatarAttempt =
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array; readonly mediaType: string }
  | { readonly kind: 'transient'; readonly descriptor: string; readonly error: unknown }
  | { readonly kind: 'absent' };

type TelegramFileCandidate =
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array; readonly mediaType: string }
  | { readonly kind: 'transient'; readonly error: unknown }
  | { readonly kind: 'permanent' };

/** The photo sizes of one profile photo, largest first. */
function telegramPhotoCandidates(rawPhoto: unknown): TelegramPhotoSize[] {
  if (!Array.isArray(rawPhoto)) return [];
  const candidates: TelegramPhotoSize[] = [];
  for (const raw of rawPhoto) {
    if (!isRecord(raw)) continue;
    const fileId = nonEmptyString(raw['file_id']);
    if (fileId === undefined) continue;
    candidates.push(raw as unknown as TelegramPhotoSize);
  }
  const fileSizeOf = (size: TelegramPhotoSize): number | undefined =>
    nonNegativeFinite(size.file_size);
  const areaOf = (size: TelegramPhotoSize): number =>
    dimension(size.width) * dimension(size.height);
  candidates.sort((left, right) => {
    const leftSize = fileSizeOf(left);
    const rightSize = fileSizeOf(right);
    if (leftSize !== undefined && rightSize !== undefined && leftSize !== rightSize) {
      return rightSize - leftSize;
    }
    if (leftSize !== undefined && rightSize === undefined) return -1;
    if (leftSize === undefined && rightSize !== undefined) return 1;
    const area = areaOf(right) - areaOf(left);
    if (area !== 0) return area;
    const width = dimension(right.width) - dimension(left.width);
    if (width !== 0) return width;
    const height = dimension(right.height) - dimension(left.height);
    if (height !== 0) return height;
    return 0;
  });
  return candidates;
}

function dimension(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function telegramChatPhotoFileIds(photo: unknown): string[] {
  if (!isRecord(photo)) return [];
  const ids: string[] = [];
  for (const raw of [photo['big_file_id'], photo['small_file_id']]) {
    const fileId = nonEmptyString(raw);
    if (fileId !== undefined && !ids.includes(fileId)) ids.push(fileId);
  }
  return ids;
}

/** Whether a failed Bot API call may succeed later or is permanently useless. */
function avatarFailureIsPermanent(error: unknown): boolean {
  if (!(error instanceof SiloError)) return false;
  return error.status === 400 || error.status === 404 || error.status === 410;
}

/** `getFile` followed by the binary download from the configured Bot API base. */
async function fetchTelegramFileCandidate(
  ctx: ExtensionContext,
  apiBase: string,
  credential: string,
  fileId: string,
  declaredFileSize: number | undefined,
): Promise<TelegramFileCandidate> {
  if (declaredFileSize !== undefined && declaredFileSize > AVATAR_MAX_BYTES) {
    return { kind: 'permanent' };
  }
  let rawFile: unknown;
  try {
    rawFile = await telegramCall(ctx, apiBase, credential, 'getFile', { file_id: fileId });
  } catch (error) {
    return avatarFailureIsPermanent(error)
      ? { kind: 'permanent' }
      : { kind: 'transient', error };
  }
  if (!isRecord(rawFile)) {
    return {
      kind: 'transient',
      error: new SiloError('Telegram getFile returned a malformed response', 502),
    };
  }
  const serverSize = nonNegativeFinite(rawFile['file_size']);
  if (serverSize !== undefined && serverSize > AVATAR_MAX_BYTES) {
    return { kind: 'permanent' };
  }
  const filePath = nonEmptyString(rawFile['file_path']);
  if (filePath === undefined) return { kind: 'permanent' };

  const downloadUrl = `${apiBase}/file/bot${credential}/${filePath.replace(/^\/+/, '')}`;
  const outcome = await fetchAvatarBytes(ctx, downloadUrl, {
    operation: 'Telegram avatar download',
    transientStatus: (status) => status !== 400 && status !== 404 && status !== 410,
    redact: (text) => redactSecret(text, credential),
  });
  if (outcome.kind === 'bytes') {
    return { kind: 'bytes', bytes: outcome.bytes, mediaType: outcome.mediaType };
  }
  if (outcome.kind === 'permanent') return { kind: 'permanent' };
  return { kind: 'transient', error: outcome.error };
}

/** List a user's current profile photo, then try its sizes largest first. */
async function fetchTelegramUserAvatar(
  ctx: ExtensionContext,
  apiBase: string,
  credential: string,
  userId: number,
): Promise<TelegramAvatarAttempt> {
  const descriptor = telegramUserAvatarDescriptor(userId);
  let listing: unknown;
  try {
    listing = await telegramCall(ctx, apiBase, credential, 'getUserProfilePhotos', {
      user_id: userId,
      limit: 1,
      offset: 0,
    });
  } catch (error) {
    return avatarFailureIsPermanent(error)
      ? { kind: 'absent' }
      : { kind: 'transient', descriptor, error };
  }
  if (!isRecord(listing)) {
    return {
      kind: 'transient',
      descriptor,
      error: new SiloError('Telegram getUserProfilePhotos returned a malformed response', 502),
    };
  }
  const photos = Array.isArray(listing['photos']) ? listing['photos'] : undefined;
  if (photos === undefined || photos.length === 0) return { kind: 'absent' };
  const candidates = telegramPhotoCandidates(photos[0]);
  if (candidates.length === 0) return { kind: 'absent' };

  let sawTransient = false;
  let firstTransientError: unknown;
  for (const candidate of candidates) {
    const fileId = nonEmptyString(candidate.file_id);
    if (fileId === undefined) continue;
    const outcome = await fetchTelegramFileCandidate(
      ctx,
      apiBase,
      credential,
      fileId,
      nonNegativeFinite(candidate.file_size),
    );
    if (outcome.kind === 'bytes') {
      return { kind: 'bytes', bytes: outcome.bytes, mediaType: outcome.mediaType };
    }
    if (outcome.kind === 'transient' && !sawTransient) {
      sawTransient = true;
      firstTransientError = outcome.error;
    }
  }
  return sawTransient
    ? { kind: 'transient', descriptor, error: firstTransientError }
    : { kind: 'absent' };
}

/** Try the chat photo's big then small file id, using each file id directly. */
async function fetchTelegramChatPhotoAvatar(
  ctx: ExtensionContext,
  apiBase: string,
  credential: string,
  fileIds: readonly string[],
): Promise<TelegramAvatarAttempt> {
  let sawTransient = false;
  let transientDescriptor: string | undefined;
  let firstTransientError: unknown;
  const seen = new Set<string>();
  for (const raw of fileIds) {
    const fileId = nonEmptyString(raw);
    if (fileId === undefined || seen.has(fileId)) continue;
    seen.add(fileId);
    const outcome = await fetchTelegramFileCandidate(ctx, apiBase, credential, fileId, undefined);
    if (outcome.kind === 'bytes') {
      return { kind: 'bytes', bytes: outcome.bytes, mediaType: outcome.mediaType };
    }
    if (outcome.kind === 'transient' && !sawTransient) {
      sawTransient = true;
      transientDescriptor = telegramFileAvatarDescriptor(fileId);
      firstTransientError = outcome.error;
    }
  }
  return sawTransient && transientDescriptor !== undefined
    ? { kind: 'transient', descriptor: transientDescriptor, error: firstTransientError }
    : { kind: 'absent' };
}

/**
 * Ask the Bot API for a sender chat's ChatFullInfo and download its photo.
 * The Bot API Chat object embedded in `sender_chat` has no photo field, so
 * `getChat` is the authoritative source. A transient getChat failure is
 * retried later through a credential-free chat descriptor, which calls
 * `getChat` again with the account's then-current credential.
 */
async function fetchTelegramChatAvatar(
  ctx: ExtensionContext,
  apiBase: string,
  credential: string,
  chatId: number,
): Promise<TelegramAvatarAttempt> {
  const descriptor = telegramChatAvatarDescriptor(chatId);
  let chat: unknown;
  try {
    chat = await telegramCall(ctx, apiBase, credential, 'getChat', { chat_id: chatId });
  } catch (error) {
    return avatarFailureIsPermanent(error)
      ? { kind: 'absent' }
      : { kind: 'transient', descriptor, error };
  }
  if (!isRecord(chat)) {
    return {
      kind: 'transient',
      descriptor,
      error: new SiloError('Telegram getChat returned a malformed response', 502),
    };
  }
  const fileIds = telegramChatPhotoFileIds(chat['photo']);
  if (fileIds.length === 0) return { kind: 'absent' };
  return fetchTelegramChatPhotoAvatar(ctx, apiBase, credential, fileIds);
}

/**
 * A Chat object embedded in a message normally carries no photo. If a server
 * includes one on the sender_chat object (or the message's chat is that same
 * chat), use its file ids; otherwise the caller asks `getChat` for the
 * ChatFullInfo photo.
 */
function embeddedSenderChatPhotoIds(
  message: TelegramMessage,
  senderChat: TelegramChat,
  chatId: number,
): string[] {
  const senderPhoto = telegramChatPhotoFileIds(senderChat.photo);
  if (senderPhoto.length > 0) return senderPhoto;
  return isRecord(message.chat) && message.chat.id === chatId
    ? telegramChatPhotoFileIds(message.chat.photo)
    : [];
}

interface TelegramAvatarResolver {
  resolve(message: TelegramMessage): Promise<AuthorAvatar | undefined>;
}

type TelegramAvatarAttemptOutcome = TelegramAvatarAttempt | { readonly kind: 'failed' };

/**
 * Settle one avatar attempt without failing the observation. An unexpected
 * throw is logged with the credential scrubbed; `absent` and `failed` both
 * leave the text profile intact.
 */
async function settleTelegramAvatarAttempt(
  ctx: ExtensionContext,
  credential: string,
  subject: string,
  attempt: Promise<TelegramAvatarAttempt>,
): Promise<TelegramAvatarAttemptOutcome> {
  try {
    return await attempt;
  } catch (error) {
    ctx.logger.warn('Telegram avatar lookup failed', {
      subject,
      error: redactSecret(errorText(error), credential),
    });
    return { kind: 'failed' };
  }
}

/** Carry a fetch-phase avatar attempt into the existing AuthorAvatar shape. */
function authorAvatarFromAttempt(
  outcome: TelegramAvatarAttemptOutcome,
): AuthorAvatar | undefined {
  if (outcome.kind === 'bytes') {
    return { kind: 'bytes', bytes: outcome.bytes, mediaType: outcome.mediaType };
  }
  if (outcome.kind === 'transient') {
    return { kind: 'descriptor', descriptor: outcome.descriptor };
  }
  return undefined;
}

/**
 * Resolve the avatar candidate for an author profile lookup. The private
 * chat's own photo file ids win when `getChat` returned them; otherwise the
 * user profile photo listing is used. Only called while avatar storage is
 * configured, through the injected client.
 */
async function resolveTelegramAuthorLookupAvatar(
  ctx: ExtensionContext,
  apiBase: string,
  credential: string,
  userId: number,
  rawPhoto: unknown,
): Promise<AuthorAvatar | undefined> {
  const subject = `user:${userId}`;
  const fileIds = telegramChatPhotoFileIds(rawPhoto);
  const attempt =
    fileIds.length > 0
      ? fetchTelegramChatPhotoAvatar(ctx, apiBase, credential, fileIds)
      : fetchTelegramUserAvatar(ctx, apiBase, credential, userId);
  return resolveTelegramLookupAvatar(ctx, credential, subject, attempt);
}

/**
 * Resolve a group, supergroup or channel's author avatar candidate from the
 * returned ChatFullInfo photo only. No user profile photo listing exists for a
 * chat identity, and an absent photo yields no candidate so the core preserves
 * the last uploaded avatar. Only called while avatar storage is configured.
 */
async function resolveTelegramChatAuthorLookupAvatar(
  ctx: ExtensionContext,
  apiBase: string,
  credential: string,
  chatId: number,
  rawPhoto: unknown,
): Promise<AuthorAvatar | undefined> {
  const fileIds = telegramChatPhotoFileIds(rawPhoto);
  if (fileIds.length === 0) return undefined;
  const subject = `chat:${chatId}`;
  const attempt = fetchTelegramChatPhotoAvatar(ctx, apiBase, credential, fileIds);
  return resolveTelegramLookupAvatar(ctx, credential, subject, attempt);
}

/** Settle one lookup avatar attempt into the `AuthorAvatar` seam shape. */
async function resolveTelegramLookupAvatar(
  ctx: ExtensionContext,
  credential: string,
  subject: string,
  attempt: Promise<TelegramAvatarAttempt>,
): Promise<AuthorAvatar | undefined> {
  return authorAvatarFromAttempt(
    await settleTelegramAvatarAttempt(ctx, credential, subject, attempt),
  );
}

/**
 * Resolves each commenter's avatar once per fetch call through the injected
 * client. Any failure is caught here: the poll records and delivers the
 * comment regardless, and the item carries a descriptor when a later retry
 * could still succeed.
 */
function createTelegramAvatarResolver(
  ctx: ExtensionContext,
  apiBase: string,
  credential: string,
): TelegramAvatarResolver {
  const byUser = new Map<number, Promise<AuthorAvatar | undefined>>();
  const byChatPhoto = new Map<string, Promise<AuthorAvatar | undefined>>();

  const toAvatar = async (
    subject: string,
    attempt: Promise<TelegramAvatarAttempt>,
  ): Promise<AuthorAvatar | undefined> => {
    const outcome = await settleTelegramAvatarAttempt(ctx, credential, subject, attempt);
    const avatar = authorAvatarFromAttempt(outcome);
    if (avatar === undefined && outcome.kind === 'absent') {
      ctx.logger.warn('Telegram account has no usable avatar', { subject });
    }
    return avatar;
  };

  return {
    resolve(message: TelegramMessage): Promise<AuthorAvatar | undefined> {
      const sender = telegramEffectiveSender(message);
      if (sender === undefined) return Promise.resolve(undefined);
      if (sender.kind === 'chat') {
        const chatId = sender.chat.id;
        const embedded = embeddedSenderChatPhotoIds(message, sender.chat, chatId);
        const key = String(chatId);
        let pending = byChatPhoto.get(key);
        if (pending === undefined) {
          pending = toAvatar(
            `chat:${chatId}`,
            embedded.length > 0
              ? fetchTelegramChatPhotoAvatar(ctx, apiBase, credential, embedded)
              : fetchTelegramChatAvatar(ctx, apiBase, credential, chatId),
          );
          byChatPhoto.set(key, pending);
        }
        return pending;
      }
      const userId = sender.user.id;
      let pending = byUser.get(userId);
      if (pending === undefined) {
        pending = toAvatar(
          `user:${userId}`,
          fetchTelegramUserAvatar(ctx, apiBase, credential, userId),
        );
        byUser.set(userId, pending);
      }
      return pending;
    },
  };
}

// -- cursor serialization -----------------------------------------------------

function emptyCursorState(): TelegramCursorState {
  return { version: 1, pendingOutages: [], posts: {}, links: {}, threads: {} };
}

function parseCursor(raw: string | undefined): TelegramCursorState {
  if (raw === undefined || raw === '') return emptyCursorState();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyCursorState();
  }
  if (!isRecord(parsed) || parsed['version'] !== 1) return emptyCursorState();
  const state = emptyCursorState();
  if (isSafeInteger(parsed['nextOffset']) && (parsed['nextOffset'] as number) >= 0) {
    state.nextOffset = parsed['nextOffset'] as number;
  }
  if (typeof parsed['polledAt'] === 'string' && Number.isFinite(Date.parse(parsed['polledAt']))) {
    state.polledAt = parsed['polledAt'];
  }
  if (Array.isArray(parsed['pendingOutages'])) {
    for (const pending of parsed['pendingOutages']) {
      if (
        isRecord(pending) &&
        typeof pending['from'] === 'string' &&
        typeof pending['to'] === 'string' &&
        Number.isFinite(Date.parse(pending['from'])) &&
        Number.isFinite(Date.parse(pending['to']))
      ) {
        state.pendingOutages.push({ from: pending['from'], to: pending['to'] });
      }
    }
  }
  if (isRecord(parsed['posts'])) {
    for (const [key, value] of Object.entries(parsed['posts'])) {
      const snapshot = parseSnapshot(value);
      if (snapshot !== undefined) state.posts[key] = snapshot;
    }
  }
  copyStringMap(parsed['links'], state.links);
  copyStringMap(parsed['threads'], state.threads);
  return state;
}

function parseSnapshot(raw: unknown): TelegramPostSnapshot | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    !isSafeInteger(raw['channelChatId']) ||
    !isSafeInteger(raw['channelMessageId']) ||
    !isSafeInteger(raw['date'])
  ) {
    return undefined;
  }
  const username = nonEmptyString(raw['channelUsername']);
  const text = stringOrUndefined(raw['text']);
  const caption = stringOrUndefined(raw['caption']);
  const entities = cleanEntities(raw['entities']);
  const captionEntities = cleanEntities(raw['captionEntities']);
  return {
    channelChatId: raw['channelChatId'] as number,
    channelMessageId: raw['channelMessageId'] as number,
    ...(username === undefined ? {} : { channelUsername: username }),
    date: raw['date'] as number,
    ...(text === undefined ? {} : { text }),
    ...(caption === undefined ? {} : { caption }),
    ...(entities === undefined ? {} : { entities }),
    ...(captionEntities === undefined ? {} : { captionEntities }),
  };
}

function copyStringMap(raw: unknown, target: Record<string, string>): void {
  if (!isRecord(raw)) return;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') target[key] = value;
  }
}

/**
 * Keep the routing snapshots that must live in the cursor from growing without
 * bound. Newest entries win; when an unreferenced channel post is evicted its
 * old reply links are removed with it. A pruned root only affects replies to
 * very old discussions, which the no-history Bot API could not resolve anew.
 */
function boundCursorState(state: TelegramCursorState): void {
  trimOldest(state.links, MAX_TRACKED_LINKS);
  trimOldest(state.threads, MAX_TRACKED_THREADS);
  const referenced = new Set([
    ...Object.values(state.links),
    ...Object.values(state.threads),
  ]);
  let excess = Object.keys(state.posts).length - MAX_TRACKED_POSTS;
  for (const key of Object.keys(state.posts)) {
    if (excess <= 0) break;
    if (referenced.has(key)) continue;
    delete state.posts[key];
    excess -= 1;
  }
  const postKeys = Object.keys(state.posts);
  if (postKeys.length > MAX_TRACKED_POSTS) {
    const keep = new Set(postKeys.slice(-MAX_TRACKED_POSTS));
    for (const key of postKeys) {
      if (!keep.has(key)) delete state.posts[key];
    }
    for (const [link, post] of Object.entries(state.links)) {
      if (!keep.has(post)) delete state.links[link];
    }
    for (const [thread, post] of Object.entries(state.threads)) {
      if (!keep.has(post)) delete state.threads[thread];
    }
  }
}

function trimOldest(map: Record<string, string>, limit: number): void {
  const keys = Object.keys(map);
  for (let index = 0; index < keys.length - limit; index += 1) {
    delete map[keys[index] as string];
  }
}

// -- HTTP ---------------------------------------------------------------------

async function telegramCall(
  ctx: ExtensionContext,
  apiBase: string,
  credential: string,
  method:
    | 'getMe'
    | 'getUpdates'
    | 'getUserProfilePhotos'
    | 'getFile'
    | 'getChat'
    | 'sendMessage'
    | 'setMyCommands'
    | 'deleteMyCommands',
  params: Readonly<Record<string, string | number>> = {},
): Promise<unknown> {
  if (!/^[A-Za-z0-9_.:-]+$/.test(credential)) {
    throw new SiloError('Telegram bot token is malformed', 401);
  }
  const form = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) form.set(name, String(value));
  let response: Response;
  try {
    response = await ctx.fetch(`${apiBase}/bot${credential}/${method}`, {
      method: 'POST',
      headers: { accept: 'application/json' },
      body: form,
      signal: ctx.signal,
    });
  } catch (error) {
    if (error instanceof SiloError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    // The token is part of the Bot API URL, so a transport error could echo it.
    // The account's disabled/error state is persisted and shown, so redact it.
    throw new SiloError(
      `Telegram ${method} request failed: ${redactSecret(detail, credential)}`,
      503,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new SiloError(
      `Telegram ${method} returned a non-JSON response (HTTP ${response.status})`,
      response.ok ? 502 : response.status,
      retryAfterMs(response.headers.get('retry-after')),
    );
  }
  if (!isRecord(payload)) {
    throw new SiloError(
      `Telegram ${method} returned a malformed response`,
      response.ok ? 502 : response.status,
    );
  }
  if (!response.ok || payload['ok'] !== true) {
    const code =
      isSafeInteger(payload['error_code']) && (payload['error_code'] as number) > 0
        ? (payload['error_code'] as number)
        : response.ok
          ? 502
          : response.status;
    const description =
      typeof payload['description'] === 'string' && payload['description'] !== ''
        ? `: ${redactSecret(payload['description'], credential)}`
        : '';
    const parameters = isRecord(payload['parameters']) ? payload['parameters'] : undefined;
    const retrySeconds = parameters?.['retry_after'];
    const retryFromBody =
      typeof retrySeconds === 'number' && Number.isFinite(retrySeconds) && retrySeconds >= 0
        ? retrySeconds * 1_000
        : undefined;
    throw new SiloError(
      `Telegram ${method} answered ${code}${description}`,
      code,
      retryFromBody ?? retryAfterMs(response.headers.get('retry-after')),
    );
  }
  return payload['result'];
}

function redactSecret(text: string, secret: string): string {
  let redacted = text.split(secret).join('[redacted]');
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret) redacted = redacted.split(encoded).join('[redacted]');
  return redacted;
}

function normalizedApiBase(value: string | undefined): string {
  const raw = value ?? TELEGRAM_DEFAULT_API_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Telegram apiBaseUrl must be an absolute http(s) URL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Telegram apiBaseUrl must be an absolute http(s) URL: ${raw}`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

function clampInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
