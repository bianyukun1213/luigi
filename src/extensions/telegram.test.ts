import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { renderSourcePageHtml } from '../http/source-page-renderer.ts';
import { runCli } from '../cli.ts';
import { parseConfiguration } from '../config/configuration.ts';
import { isLoopbackAddress } from '../core/address-guard.ts';
import { AVATAR_MAX_BYTES, inspectAvatarImage } from '../core/avatar.ts';
import type { AvatarUploader, AvatarUploadInput } from '../core/avatar-storage.ts';
import { formatChannelScope, resolveChannelScope } from '../core/blocklist.ts';
import { Pipeline } from '../core/pipeline.ts';
import { SiloError, siloItemId } from '../extension/interface.ts';
import type { ExtensionContext, SiloIdentity } from '../extension/interface.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import { jpegBytes, pngBytes } from '../fixtures/avatar-images.ts';
import { hasElementWithClass } from '../fixtures/html-dom.ts';
import { CollectingLogger, FakeClock, ScriptedTransport, settle } from '../fixtures/test-doubles.ts';
import {
  adminEnvironment,
  countingIds,
  serviceEnvironment,
  testCredentialCipher,
} from '../fixtures/harness.ts';
import { startServer } from '../fixtures/local-server.ts';
import type { LocalServer, RecordedRequest } from '../fixtures/local-server.ts';
import { AdminSurface } from '../http/admin.ts';
import { LuigiHttpServer } from '../http/http-server.ts';
import { InMemoryRepository } from '../repository/memory.ts';
import { SqliteRepository } from '../repository/sqlite.ts';
import { PollScheduler } from '../scheduling/poll-scheduler.ts';
import type { WaitUntil } from '../scheduling/scheduled-loop.ts';
import { startService } from '../service/service.ts';
import { REQUIRED_COMMAND_MESSAGES, REQUIRED_EXTENSIONS } from './command-message-fixtures.ts';
import { createExtensionRegistry } from './index.ts';
import {
  TELEGRAM_CAPABILITIES,
  TELEGRAM_LOSS_REASON,
  TELEGRAM_POLL_BOUNDS,
  TELEGRAM_UPDATE_RETENTION_MS,
  canonicalizeTelegramUrl,
  telegramAuthorProfile,
  telegramExtension,
  telegramNormalize,
} from './telegram.ts';
import type {
  TelegramChat,
  TelegramChatPhoto,
  TelegramDocument,
  TelegramMessage,
  TelegramMessageEntity,
  TelegramPhotoSize,
  TelegramSticker,
  TelegramUpdate,
  TelegramUser,
  TelegramVideo,
} from './telegram.ts';

/**
 * Ticket 12: the Telegram extension's pure rules, its long-poll cursor, and
 * the full connect/poll/Webmention/admin path. No real channel is contacted:
 * the local server reproduces the Bot API shapes this extension consumes.
 */

const TOKEN = '123456:TEST-bot-token';
const BOT: TelegramUser = {
  id: 900,
  is_bot: true,
  first_name: 'Luigi',
  username: 'luigi_test_bot',
};
/** The silo account identity `deriveIdentity` returns for `BOT`. */
const BOT_IDENTITY: SiloIdentity = {
  accountId: 'telegram:private:900',
  displayName: '@luigi_test_bot',
};
const BOB: TelegramUser = {
  id: 501,
  is_bot: false,
  first_name: 'Bob',
  username: 'bob',
};
const CAROL: TelegramUser = {
  id: 502,
  is_bot: false,
  first_name: 'Carol',
  username: 'carol',
};
const NINA: TelegramUser = {
  id: 707,
  is_bot: false,
  first_name: 'Nina',
  username: 'nina',
};
const CHANNEL: TelegramChat = {
  id: -1001111,
  type: 'channel',
  title: 'Own Channel',
  username: 'own_channel',
};
const GROUP: TelegramChat = {
  id: -1002222,
  type: 'supergroup',
  title: 'Own Channel Discussion',
};
const OWN_POST_URL = 'https://own.example/posts/1';
const LOGGER = { debug(): void {}, warn(): void {} };
const ROTATED_TOKEN = '654321:ROTATED-bot-token';
const TELEGRAM_AUTHOR_ADMIN_TOKEN = 'telegram-author-refresh-admin-token';
const AWS_ENV = {
  ...adminEnvironment(TELEGRAM_AUTHOR_ADMIN_TOKEN),
  AWS_ACCESS_KEY_ID: 'AKIATESTEXAMPLE',
  AWS_SECRET_ACCESS_KEY: 'SECRETTESTEXAMPLE',
  AWS_SESSION_TOKEN: 'TOKEN-TEST-EXAMPLE-VALUE',
} as const;

interface FakeTelegramFile {
  readonly filePath: string;
  readonly bytes: Uint8Array;
  readonly contentType?: string;
  /** When set, `getFile` reports this size instead of the byte length. */
  readonly fileSize?: number;
}

interface FakeTelegramState {
  token: string;
  readonly me: TelegramUser;
  updates: TelegramUpdate[];
  rejectToken: boolean;
  forcedError?: {
    readonly method: string;
    readonly status: number;
    readonly body?: unknown;
    remaining: number;
  };
  /** `getUserProfilePhotos` result per user id. Missing users have no photo. */
  photosByUser: Record<string, TelegramPhotoSize[][]>;
  /** `getChat` result photo per chat id; a missing entry answers ChatFullInfo without a photo. */
  chatPhotos: Record<string, TelegramChatPhoto>;
  /**
   * `getChat` results for numeric user ids (private chats). The fields are the
   * user fields of a Bot API ChatFullInfo; an absent entry keeps the generic
   * channel-shaped result existing tests use for sender chats.
   */
  userChats: Record<
    string,
    {
      readonly first_name?: string;
      readonly last_name?: string;
      readonly username?: string;
      readonly is_bot?: boolean;
      readonly type?: string;
      readonly photo?: TelegramChatPhoto;
    }
  >;
  /**
   * `getChat` results for negative dialog ids (groups, supergroups and
   * channels), keyed by the requested chat id. Any omitted field keeps the
   * generic `channel` result existing tests use.
   */
  chatInfos: Record<
    string,
    {
      readonly id?: number;
      readonly type?: string;
      readonly title?: string;
      readonly username?: string;
      readonly photo?: TelegramChatPhoto;
    }
  >;
  /**
   * Complete `getChat` results, letting a test supply a malformed non-record
   * answer that `chatInfos` cannot express.
   */
  chatResults: Record<string, unknown>;
  /** `getFile` result and downloadable bytes per file id. */
  files: Record<string, FakeTelegramFile>;
  /** A failing binary download, optionally limited to one file path. */
  downloadError?: {
    readonly status: number;
    remaining: number;
    readonly filePath?: string;
  };
}

interface ApiCall {
  readonly method: string;
  readonly params: URLSearchParams;
}

interface DownloadCall {
  readonly token: string;
  readonly filePath: string;
}

interface FakeTelegram {
  readonly server: LocalServer;
  readonly state: FakeTelegramState;
  readonly calls: ApiCall[];
  readonly downloads: DownloadCall[];
}

function respondJson(
  response: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(payload));
}

async function startFakeTelegram(
  t: TestContext,
  overrides: Partial<FakeTelegramState> = {},
): Promise<FakeTelegram> {
  const state: FakeTelegramState = {
    token: TOKEN,
    me: BOT,
    updates: [],
    rejectToken: false,
    photosByUser: {},
    chatPhotos: {},
    userChats: {},
    chatInfos: {},
    chatResults: {},
    files: {},
    ...overrides,
  };
  const calls: ApiCall[] = [];
  const downloads: DownloadCall[] = [];
  let origin = '';
  const server = await startServer((request, response) => {
    const parsedPath = new URL(request.path, origin || 'http://localhost').pathname;
    const downloadMatch = /^\/file\/bot([^/]+)\/(.+)$/.exec(parsedPath);
    if (request.method === 'GET' && downloadMatch !== null) {
      let fileToken: string;
      let filePath: string;
      try {
        fileToken = decodeURIComponent(downloadMatch[1] ?? '');
        filePath = downloadMatch[2] ?? '';
      } catch {
        respondJson(response, 400, { ok: false, error_code: 400, description: 'Bad Request' });
        return;
      }
      downloads.push({ token: fileToken, filePath });
      if (state.rejectToken || fileToken !== state.token) {
        respondJson(response, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
        return;
      }
      const downloadFailure = state.downloadError;
      if (
        downloadFailure !== undefined &&
        downloadFailure.remaining > 0 &&
        (downloadFailure.filePath === undefined || downloadFailure.filePath === filePath)
      ) {
        downloadFailure.remaining -= 1;
        respondJson(response, downloadFailure.status, {
          ok: false,
          error_code: downloadFailure.status,
          description: 'forced download failure',
        });
        return;
      }
      const file = Object.values(state.files).find((entry) => entry.filePath === filePath);
      if (file === undefined) {
        respondJson(response, 404, { ok: false, error_code: 404, description: 'Not Found' });
        return;
      }
      response.writeHead(200, {
        'content-type': file.contentType ?? 'image/png',
        'content-length': String(file.bytes.byteLength),
      });
      response.end(Buffer.from(file.bytes));
      return;
    }
    if (request.method !== 'POST') {
      respondJson(response, 405, { ok: false, error_code: 405, description: 'Method not allowed' });
      return;
    }
    const path = new URL(request.path, origin).pathname;
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(path);
    if (match === null) {
      respondJson(response, 404, { ok: false, error_code: 404, description: 'Not Found' });
      return;
    }
    let token: string;
    try {
      token = decodeURIComponent(match[1] ?? '');
    } catch {
      token = '';
    }
    const method = match[2] ?? '';
    const params = new URLSearchParams(request.body);
    calls.push({ method, params });

    if (state.rejectToken || token !== state.token) {
      respondJson(response, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
      return;
    }
    const forced = state.forcedError;
    if (forced !== undefined && forced.remaining > 0 && forced.method === method) {
      forced.remaining -= 1;
      respondJson(
        response,
        forced.status,
        forced.body ?? { ok: false, error_code: forced.status, description: 'forced failure' },
      );
      return;
    }
    if (method === 'getMe') {
      respondJson(response, 200, { ok: true, result: state.me });
      return;
    }
    if (method === 'getUpdates') {
      const offsetText = params.get('offset');
      const offset = offsetText === null ? undefined : Number(offsetText);
      const limitText = params.get('limit');
      const limit = limitText === null ? 100 : Number(limitText);
      const updates = state.updates
        .filter(
          (update) =>
            offset === undefined || !Number.isFinite(offset) || update.update_id >= offset,
        )
        .sort((left, right) => left.update_id - right.update_id)
        .slice(0, Number.isFinite(limit) ? limit : 100);
      respondJson(response, 200, { ok: true, result: updates });
      return;
    }
    if (method === 'getUserProfilePhotos') {
      const userId = params.get('user_id') ?? '';
      const photos = state.photosByUser[userId] ?? [];
      respondJson(response, 200, {
        ok: true,
        result: { total_count: photos.length, photos },
      });
      return;
    }
    if (method === 'getChat') {
      const chatIdText = params.get('chat_id') ?? '';
      const chatId = Number(chatIdText);
      if (chatIdText === '' || !Number.isSafeInteger(chatId) || chatId === 0) {
        respondJson(response, 400, {
          ok: false,
          error_code: 400,
          description: 'Bad Request: chat_id is empty',
        });
        return;
      }
      const userChat = state.userChats[chatIdText];
      if (userChat !== undefined) {
        const photo = userChat.photo ?? state.chatPhotos[chatIdText];
        respondJson(response, 200, {
          ok: true,
          result: {
            id: chatId,
            type: 'private',
            ...userChat,
            ...(photo === undefined ? {} : { photo }),
          },
        });
        return;
      }
      if (Object.hasOwn(state.chatResults, chatIdText)) {
        respondJson(response, 200, { ok: true, result: state.chatResults[chatIdText] });
        return;
      }
      const chatInfo = state.chatInfos[chatIdText];
      if (chatInfo !== undefined) {
        const photo = chatInfo.photo ?? state.chatPhotos[chatIdText];
        respondJson(response, 200, {
          ok: true,
          result: {
            id: chatId,
            type: 'channel',
            title: 'Chat info',
            ...chatInfo,
            ...(photo === undefined ? {} : { photo }),
          },
        });
        return;
      }
      const photo = state.chatPhotos[chatIdText];
      respondJson(response, 200, {
        ok: true,
        result: {
          id: chatId,
          type: 'channel',
          title: 'Chat info',
          ...(photo === undefined ? {} : { photo }),
        },
      });
      return;
    }
    if (method === 'getFile') {
      const fileId = params.get('file_id') ?? '';
      const file = state.files[fileId];
      if (file === undefined) {
        respondJson(response, 400, {
          ok: false,
          error_code: 400,
          description: 'Bad Request: invalid file_id',
        });
        return;
      }
      respondJson(response, 200, {
        ok: true,
        result: {
          file_id: fileId,
          file_size: file.fileSize ?? file.bytes.byteLength,
          file_path: file.filePath,
        },
      });
      return;
    }
    if (method === 'sendMessage') {
      const chatIdText = params.get('chat_id') ?? '';
      const text = params.get('text');
      if (chatIdText === '' || text === null) {
        respondJson(response, 400, {
          ok: false,
          error_code: 400,
          description: 'Bad Request: chat_id and text are required',
        });
        return;
      }
      respondJson(response, 200, {
        ok: true,
        result: {
          message_id: 1,
          date: 1,
          chat: { id: Number(chatIdText), type: 'private' },
          text,
        },
      });
      return;
    }
    if (method === 'setMyCommands' || method === 'deleteMyCommands') {
      respondJson(response, 200, { ok: true, result: true });
      return;
    }
    // Any other Bot API method is recorded above and refused.
    respondJson(response, 400, {
      ok: false,
      error_code: 400,
      description: `unexpected Bot API method ${method}`,
    });
  });
  origin = server.origin;
  t.after(() => server.close());
  return { server, state, calls, downloads };
}

function context(): ExtensionContext {
  return {
    fetch: globalThis.fetch,
    signal: new AbortController().signal,
    logger: LOGGER,
    avatarsEnabled: true,
  };
}

function localExtension(
  fake: FakeTelegram,
  now: () => Date = () => new Date(),
): ReturnType<typeof telegramExtension> {
  return telegramExtension({
    apiBaseUrl: fake.server.origin,
    longPollTimeoutSeconds: 0,
    now,
    commandMessages: REQUIRED_COMMAND_MESSAGES,
  });
}

function entityFor(text: string, url: string, type: 'url' | 'text_link' = 'url'): TelegramMessageEntity[] {
  const offset = text.indexOf(url);
  assert.ok(offset >= 0, `the fixture text contains ${url}`);
  return [
    {
      type,
      offset,
      length: url.length,
      ...(type === 'text_link' ? { url } : {}),
    },
  ];
}

function wrapperFor(destination: string, rhash: string): string {
  return `https://t.me/iv?url=${encodeURIComponent(destination)}&rhash=${rhash}`;
}

function linkedLabelEntity(text: string, label: string, url: string): TelegramMessageEntity {
  const offset = text.indexOf(label);
  assert.ok(offset >= 0, `the fixture text contains the label ${label}`);
  return { type: 'text_link', offset, length: label.length, url };
}

function channelPostMessage(id = 10, overrides: Partial<TelegramMessage> = {}): TelegramMessage {
  const text = `A new article: ${OWN_POST_URL}`;
  return {
    message_id: id,
    date: 1_000,
    chat: CHANNEL,
    sender_chat: CHANNEL,
    text,
    entities: entityFor(text, OWN_POST_URL),
    ...overrides,
  };
}

function autoForwardCopy(id = 500, postId = 10): TelegramMessage {
  const post = channelPostMessage(postId);
  return {
    message_id: id,
    date: 1_001,
    chat: GROUP,
    sender_chat: CHANNEL,
    is_automatic_forward: true,
    forward_origin: {
      type: 'channel',
      date: post.date,
      chat: CHANNEL,
      message_id: postId,
    },
    text: post.text,
    entities: post.entities,
  };
}

function directCommentMessage(
  id = 501,
  overrides: Partial<TelegramMessage> = {},
): TelegramMessage {
  const text = 'Thanks! My notes are at https://example.org/notes/1';
  return {
    message_id: id,
    date: 1_002,
    chat: GROUP,
    from: BOB,
    text,
    entities: entityFor(text, 'https://example.org/notes/1'),
    reply_to_message: autoForwardCopy(),
    message_thread_id: 500,
    ...overrides,
  };
}

function photoAttachment(fileId: string): TelegramPhotoSize[] {
  return [
    {
      file_id: fileId,
      file_unique_id: `${fileId}-unique`,
      width: 1280,
      height: 720,
      file_size: 123_456,
    },
  ];
}

function stickerAttachment(fileId: string): TelegramSticker {
  return {
    file_id: fileId,
    file_unique_id: `${fileId}-unique`,
    type: 'regular',
    width: 512,
    height: 512,
    is_animated: false,
    is_video: false,
    file_size: 22_000,
  };
}

function documentAttachment(fileId: string): TelegramDocument {
  return {
    file_id: fileId,
    file_unique_id: `${fileId}-unique`,
    file_name: 'notes.pdf',
    mime_type: 'application/pdf',
    file_size: 45_000,
  };
}

function videoAttachment(fileId: string): TelegramVideo {
  return {
    file_id: fileId,
    file_unique_id: `${fileId}-unique`,
    width: 1280,
    height: 720,
    duration: 12,
    file_name: 'clip.mp4',
    mime_type: 'video/mp4',
    file_size: 345_000,
  };
}

function discussionMessage(
  id = 501,
  overrides: Partial<TelegramMessage> = {},
): TelegramMessage {
  return {
    message_id: id,
    date: 1_002,
    chat: GROUP,
    from: BOB,
    text: 'Thanks!',
    ...overrides,
  };
}

function nestedReplyMessage(id = 502): TelegramMessage {
  return {
    message_id: id,
    date: 1_003,
    chat: GROUP,
    from: CAROL,
    text: 'A reply nested under the first comment.',
    reply_to_message: discussionMessage(501),
    message_thread_id: 500,
  };
}

function replyToCommentMessage(
  id: number,
  parent: TelegramMessage,
  overrides: Partial<TelegramMessage> = {},
): TelegramMessage {
  return {
    message_id: id,
    date: 1_003,
    chat: GROUP,
    from: CAROL,
    text: 'A reply nested under another comment.',
    reply_to_message: parent,
    message_thread_id: 500,
    ...overrides,
  };
}

function standardUpdates(): TelegramUpdate[] {
  const nestedWithOwnLink = `A nested reply mentioning ${OWN_POST_URL}`;
  return [
    { update_id: 101, channel_post: channelPostMessage() },
    { update_id: 102, message: directCommentMessage() },
    { update_id: 103, message: nestedReplyMessage() },
    {
      update_id: 104,
      message: {
        message_id: 503,
        date: 1_004,
        chat: GROUP,
        from: BOT,
        text: 'A direct reply written by the bot itself.',
        reply_to_message: autoForwardCopy(),
        message_thread_id: 500,
      },
    },
    {
      update_id: 105,
      message: {
        message_id: 504,
        date: 1_005,
        chat: GROUP,
        from: BOB,
        text: 'A comment that only carries the thread identifier.',
        message_thread_id: 10,
      },
    },
    {
      update_id: 106,
      message: {
        message_id: 600,
        date: 1_006,
        chat: GROUP,
        from: BOB,
        text: 'Ordinary chatter unrelated to a channel post.',
      },
    },
    {
      update_id: 107,
      message: {
        ...nestedReplyMessage(505),
        text: nestedWithOwnLink,
        entities: entityFor(nestedWithOwnLink, OWN_POST_URL),
      },
    },
    {
      update_id: 108,
      message: replyToCommentMessage(506, discussionMessage(501), {
        from: BOT,
        text: 'A nested reply written by the bot itself.',
      }),
    },
  ];
}

interface BotCommentFixture {
  readonly updates: TelegramUpdate[];
  readonly text: string | undefined;
  readonly caption: string;
}

/**
 * Bot-authored comments shared by the admission and avatar tests: a direct
 * comment with text, one with a photo caption, a nested reply, an optional
 * deeper reply, a thread-only comment and a contentless photo comment.
 */
function botCommentFixture(options: { includeDeeperReply?: boolean } = {}): BotCommentFixture {
  const botDirectReply = directCommentMessage(503, { from: BOT });
  const botDiscussion = discussionMessage(503, {
    from: BOT,
    text: botDirectReply.text,
    entities: botDirectReply.entities,
  });
  const nested = replyToCommentMessage(505, botDiscussion, {
    from: BOT,
    text: 'A nested reply written by the bot itself.',
  });
  const caption = 'A bot caption on a photo comment.';
  const updates: TelegramUpdate[] = [
    { update_id: 101, channel_post: channelPostMessage() },
    { update_id: 102, message: botDirectReply },
    {
      update_id: 103,
      message: directCommentMessage(504, {
        from: BOT,
        text: undefined,
        caption,
        caption_entities: [],
        entities: [],
        photo: photoAttachment('bot-caption-photo'),
      }),
    },
    { update_id: 104, message: nested },
  ];
  if (options.includeDeeperReply === true) {
    updates.push({
      update_id: 101 + updates.length,
      message: replyToCommentMessage(506, nested, {
        from: BOT,
        text: 'A deeper reply written by the bot itself.',
      }),
    });
  }
  updates.push({
    update_id: 101 + updates.length,
    message: {
      message_id: 507,
      date: 1_003,
      chat: GROUP,
      from: BOT,
      text: 'A bot comment that only carries the thread identifier.',
      message_thread_id: 10,
    },
  });
  updates.push({
    update_id: 101 + updates.length,
    message: directCommentMessage(508, {
      from: BOT,
      text: undefined,
      caption: undefined,
      entities: [],
      photo: photoAttachment('bot-contentless-photo'),
    }),
  });
  return { updates, text: botDirectReply.text, caption };
}

const USER_PERSONAL: TelegramUser = {
  id: 777,
  is_bot: false,
  first_name: 'Olivia',
  username: 'user_personal',
};
const SECOND_CHANNEL: TelegramChat = {
  id: -1005555,
  type: 'channel',
  title: 'Second Channel',
  username: 'second_channel',
};
const SECOND_OWN_POST_URL = 'https://own.example/posts/2';

function secondChannelPostMessage(id = 20): TelegramMessage {
  const text = `A second article: ${SECOND_OWN_POST_URL}`;
  return {
    message_id: id,
    date: 1_000,
    chat: SECOND_CHANNEL,
    sender_chat: SECOND_CHANNEL,
    text,
    entities: entityFor(text, SECOND_OWN_POST_URL),
  };
}

function secondChannelCommentMessage(
  id: number,
  overrides: Partial<TelegramMessage> = {},
): TelegramMessage {
  const post = secondChannelPostMessage();
  const forward: TelegramMessage = {
    message_id: 600,
    date: 1_001,
    chat: GROUP,
    sender_chat: SECOND_CHANNEL,
    is_automatic_forward: true,
    forward_origin: {
      type: 'channel',
      date: post.date,
      chat: SECOND_CHANNEL,
      message_id: post.message_id,
    },
    text: post.text,
    entities: post.entities,
  };
  return directCommentMessage(id, {
    reply_to_message: forward,
    message_thread_id: 600,
    ...overrides,
  });
}

function pipelineFor(
  options: {
    readonly repo: InMemoryRepository | SqliteRepository;
    readonly clock: FakeClock;
    readonly transport: ScriptedTransport;
    readonly registry: ExtensionRegistry;
    readonly mintOpaqueId?: () => string;
    readonly logger?: CollectingLogger;
    readonly avatarStorage?: AvatarUploader;
  },
): Pipeline {
  return new Pipeline({
    repo: options.repo,
    registry: options.registry,
    transport: options.transport,
    credentialCipher: testCredentialCipher(),
    sourcePageRenderer: renderSourcePageHtml,
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock: options.clock,
    logger: options.logger ?? new CollectingLogger(),
    fetch: globalThis.fetch,
    ...(options.avatarStorage === undefined ? {} : { avatarStorage: options.avatarStorage }),
    mintOpaqueId: options.mintOpaqueId ?? countingIds('opaque'),
  });
}

test('the Telegram extension declares a paste-bot-token flow with admin instructions, no reactions or backfill, and its error mapping', () => {
  const extension = telegramExtension({ commandMessages: REQUIRED_COMMAND_MESSAGES });
  assert.equal(extension.id, 'telegram');
  assert.equal(extension.displayName, 'Telegram');
  assert.equal(extension.credentialFlow.kind, 'pasteBotToken');
  if (extension.credentialFlow.kind !== 'pasteBotToken') return;
  assert.match(extension.credentialFlow.label, /bot token/i);
  assert.equal(extension.credentialFlow.registrationUrl, 'https://t.me/BotFather');
  assert.match(extension.credentialFlow.hint ?? '', /channel/i);
  assert.match(extension.credentialFlow.hint ?? '', /linked discussion group/i);
  assert.match(extension.credentialFlow.hint ?? '', /member/i);
  assert.match(extension.credentialFlow.hint ?? '', /administrator/i);
  assert.deepEqual(extension.capabilities, TELEGRAM_CAPABILITIES);
  assert.equal(extension.capabilities.canEnumerateReactions, false);
  assert.equal(extension.capabilities.canBackfillHistory, false);
  assert.equal(extension.capabilities.supportsSingleItemFetch, false);
  assert.equal(
    extension.capabilities.supportsExtensionWideBlocklist,
    true,
    'Telegram accepts the extension-wide blocklist scope telegram:*',
  );
  assert.deepEqual(extension.pollBounds, TELEGRAM_POLL_BOUNDS);
  assert.ok(TELEGRAM_POLL_BOUNDS.minMs < TELEGRAM_POLL_BOUNDS.maxMs);
  assert.equal(
    extension.pollingMode,
    'long-poll',
    'Telegram keeps a getUpdates long poll re-armed for prompt private-chat replies',
  );

  assert.equal(extension.classifyError(new SiloError('unauthorized', 401)), 'disable');
  assert.equal(extension.classifyError(new SiloError('forbidden', 403)), 'disable');
  assert.equal(extension.classifyError(new SiloError('rate limit', 429)), 'rateLimited');
  assert.equal(extension.classifyError(new SiloError('flood wait', 420)), 'rateLimited');
  assert.equal(extension.classifyError(new SiloError('timeout', 408)), 'transient');
  assert.equal(extension.classifyError(new SiloError('conflict', 409)), 'transient');
  assert.equal(extension.classifyError(new SiloError('server error', 500)), 'transient');
  assert.equal(extension.classifyError(new SiloError('bad request', 400)), 'permanent');
  assert.equal(extension.classifyError(new SiloError('not found', 404)), 'permanent');
  assert.equal(extension.classifyError(new Error('connection reset')), 'transient');
});

test('the bot token derives the bot identity, is used only through the injected client, and is not repeated in errors', async (t) => {
  const fake = await startFakeTelegram(t);
  const extension = localExtension(fake);
  const identity = await extension.deriveIdentity(context(), TOKEN);
  assert.equal(identity.accountId, 'telegram:private:900');
  assert.equal(identity.displayName, '@luigi_test_bot');
  assert.equal(identity.profileUrl, 'https://t.me/luigi_test_bot');
  assert.equal(fake.calls[0]?.method, 'getMe');
  assert.equal(fake.server.requests[0]?.headers.authorization, undefined);

  await assert.rejects(
    () => extension.deriveIdentity(context(), '000:not-this-token'),
    (error: unknown) =>
      error instanceof SiloError &&
      error.status === 401 &&
      extension.classifyError(error) === 'disable' &&
      !error.message.includes('000:not-this-token'),
  );
  const requestsBeforeMalformed = fake.server.requests.length;
  await assert.rejects(
    () => extension.deriveIdentity(context(), 'malformed/token?leak=1'),
    (error: unknown) => error instanceof SiloError && error.status === 401,
  );
  assert.equal(fake.server.requests.length, requestsBeforeMalformed);
  const failingFetch: typeof globalThis.fetch = async (input) => {
    throw new Error(`request to ${String(input)} failed with ${TOKEN}`);
  };
  await assert.rejects(
    () => extension.deriveIdentity({ ...context(), fetch: failingFetch }, TOKEN),
    (error: unknown) =>
      error instanceof SiloError &&
      error.status === 503 &&
      extension.classifyError(error) === 'transient' &&
      !error.message.includes(TOKEN) &&
      !error.message.includes(encodeURIComponent(TOKEN)),
  );
});

test('a malformed or non-positive bot id fails the bot identity and stores no account', async (t) => {
  const scenarios: readonly { readonly name: string; readonly me: TelegramUser }[] = [
    { name: 'a zero bot id', me: { ...BOT, id: 0 } },
    { name: 'a negative bot id', me: { ...BOT, id: -900 } },
    { name: 'a non-integer bot id', me: { ...BOT, id: 900.5 } },
    { name: 'a non-numeric bot id', me: { ...BOT, id: '900' as unknown as number } },
    { name: 'a missing bot id', me: { ...BOT, id: undefined as unknown as number } },
    { name: 'a non-object bot result', me: null as unknown as TelegramUser },
  ];
  for (const scenario of scenarios) {
    const fake = await startFakeTelegram(t, { me: scenario.me });
    const extension = localExtension(fake);
    const invalidIdentity = (error: unknown): boolean =>
      error instanceof Error && error.message === 'Telegram getMe returned no bot identity';
    await assert.rejects(
      () => extension.deriveIdentity(context(), TOKEN),
      invalidIdentity,
      scenario.name,
    );

    const clock = new FakeClock('2026-01-03T00:00:00.000Z');
    const registry = new ExtensionRegistry();
    registry.register(extension);
    const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
    const pipeline = pipelineFor({
      repo,
      clock,
      transport: new ScriptedTransport(),
      registry,
    });
    await assert.rejects(
      () => pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN }),
      invalidIdentity,
      scenario.name,
    );
    assert.equal((await repo.listSiloAccounts()).length, 0, scenario.name);
  }
});

test('a direct comment normalizes as a reply to the channel post links while nested and thread-only comments classify as nothing', async (t) => {
  const fake = await startFakeTelegram(t, { updates: standardUpdates() });
  const extension = localExtension(fake);
  const identity: SiloIdentity = await extension.deriveIdentity(context(), TOKEN);
  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  const comments = fetched.items.filter((entry) => entry.item.kind === 'comment');
  assert.deepEqual(
    comments.map((entry) => String(entry.itemId)).sort(),
    [
      'comment:-1002222:501',
      'comment:-1002222:502',
      'comment:-1002222:503',
      'comment:-1002222:504',
      'comment:-1002222:505',
      'comment:-1002222:506',
    ],
  );
  assert.equal(
    fetched.items.some((entry) => String(entry.itemId) === 'comment:-1002222:600'),
    false,
    'unrelated group chatter is ignored',
  );
  assert.equal(
    fetched.items.filter((entry) => String(entry.itemId) === 'comment:-1002222:501').length,
    1,
    'one message reachable by both reply_to_message and message_thread_id is still one item',
  );
  const byId = new Map(comments.map((entry) => [String(entry.itemId), entry] as const));
  assert.equal(extension.classify(byId.get('comment:-1002222:501')!.item, identity), 'in-reply-to');
  assert.equal(extension.classify(byId.get('comment:-1002222:503')!.item, identity), 'in-reply-to');
  for (const excluded of ['502', '504', '505', '506']) {
    assert.equal(
      extension.classify(byId.get(`comment:-1002222:${excluded}`)!.item, identity),
      null,
      `comment ${excluded} is not a direct comment`,
    );
  }

  const direct = byId.get('comment:-1002222:501');
  assert.ok(direct !== undefined);
  const directNormalized = extension.normalize(direct.item, identity);
  assert.equal(directNormalized.isPublic, true);
  assert.deepEqual(directNormalized.links, [
    { url: 'https://t.me/own_channel/10', role: 'reply-to' },
    { url: OWN_POST_URL, role: 'in-body' },
    { url: 'https://example.org/notes/1', role: 'in-body' },
  ]);
  assert.equal(directNormalized.authorIdentity, 'telegram:private:501');
  assert.equal(directNormalized.authorNativeId, 'private:501');
  assert.equal(directNormalized.body, 'Thanks! My notes are at https://example.org/notes/1');
  assert.equal(directNormalized.publishedAt.toISOString(), new Date(1_002_000).toISOString());

  const channelPost = fetched.items.find((entry) => entry.item.kind === 'channel-post');
  assert.ok(channelPost !== undefined);
  assert.equal(extension.classify(channelPost.item, identity), 'silo-post');
  assert.equal(
    extension.normalize(channelPost.item, identity).siloPermalink,
    'https://t.me/own_channel/10',
  );

  const cursor = fetched.nextCursor ?? '';
  assert.equal(JSON.parse(cursor).nextOffset, 109);
  const callsBeforeSecond = fake.calls.filter((call) => call.method === 'getUpdates').length;
  const second = await extension.fetchItems(
    { ...context(), cursor },
    identity,
    TOKEN,
  );
  assert.deepEqual(second.items, []);
  const updateCalls = fake.calls.filter((call) => call.method === 'getUpdates');
  assert.equal(updateCalls.length, callsBeforeSecond + 1);
  assert.equal(updateCalls.at(-1)?.params.get('offset'), '109');
  assert.equal(updateCalls.at(-1)?.params.get('timeout'), '0');
});

test('Telegram classifies only comments whose immediate native parent is the channel post as in-reply-to', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: directCommentMessage(501) },
      { update_id: 103, message: nestedReplyMessage(502) },
      {
        update_id: 104,
        message: {
          message_id: 504,
          date: 1_005,
          chat: GROUP,
          from: BOB,
          text: 'A comment that only carries the thread identifier.',
          message_thread_id: 10,
        },
      },
    ],
  });
  const extension = localExtension(fake);
  const identity = await extension.deriveIdentity(context(), TOKEN);
  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  const byId = new Map(
    fetched.items.map((entry) => [String(entry.itemId), entry.item] as const),
  );
  const direct = byId.get('comment:-1002222:501');
  const nested = byId.get('comment:-1002222:502');
  const threadOnly = byId.get('comment:-1002222:504');
  assert.ok(direct !== undefined && nested !== undefined && threadOnly !== undefined);
  assert.equal(extension.classify(direct, identity), 'in-reply-to');
  assert.equal(extension.classify(nested, identity), null);
  assert.equal(extension.classify(threadOnly, identity), null);
  const channelPost = byId.get('channel-post:-1001111:10');
  assert.ok(channelPost !== undefined);
  assert.equal(extension.classify(channelPost, identity), 'silo-post');
});

test('a private non-command message that resolves a stored channel post through its native reply still becomes an ordinary comment', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      {
        update_id: 102,
        message: {
          message_id: 520,
          date: 1_002,
          chat: { id: 501, type: 'private' },
          from: BOB,
          text: 'A private note that is not a command, replying to the tracked post.',
          reply_to_message: channelPostMessage(),
        },
      },
    ],
  });
  const extension = localExtension(fake);
  const identity: SiloIdentity = await extension.deriveIdentity(context(), TOKEN);
  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  const comment = fetched.items.find(
    (entry) => String(entry.itemId) === 'comment:501:520',
  );
  assert.ok(
    comment !== undefined,
    'the private non-command message stays on the ordinary comment path',
  );
  assert.equal(extension.classify(comment.item, identity), 'in-reply-to');
  const normalized = extension.normalize(comment.item, identity);
  assert.equal(
    normalized.body,
    'A private note that is not a command, replying to the tracked post.',
  );
  assert.equal(normalized.authorIdentity, 'telegram:private:501');
  assert.ok(
    normalized.links.some(
      (link) => link.url === 'https://t.me/own_channel/10' && link.role === 'reply-to',
    ),
    'the private comment keeps the resolved channel post as its reply-to link',
  );
  assert.equal(JSON.parse(fetched.nextCursor ?? '{}').nextOffset, 103);
});

test('a recognized /help is a configured-reply stream entry at its ascending update position and never an ordinary item', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      {
        update_id: 102,
        message: {
          message_id: 520,
          date: 1_002,
          chat: { id: 501, type: 'private' },
          from: { ...BOB, language_code: 'zh-hans' },
          text: '/help',
        },
      },
      {
        update_id: 103,
        message: {
          message_id: 521,
          date: 1_003,
          chat: { id: 502, type: 'private' },
          from: { ...CAROL, language_code: 'en-GB' },
          text: '/help@luigi_test_bot',
        },
      },
    ],
  });
  const extension = localExtension(fake);
  const identity: SiloIdentity = await extension.deriveIdentity(context(), TOKEN);
  const getMeAfterConnect = fake.calls.filter((call) => call.method === 'getMe').length;
  assert.equal(getMeAfterConnect, 1);

  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  assert.deepEqual(
    (fetched.stream ?? []).map((entry) => entry.kind),
    ['item', 'configured-reply', 'configured-reply'],
    'each help request keeps its own ascending update position in the stream',
  );
  assert.deepEqual(
    fetched.items.map((entry) => entry.item.kind),
    ['channel-post'],
    'recognized help commands never appear in the ordinary item list',
  );
  assert.equal(
    fake.calls.filter((call) => call.method === 'getMe').length,
    getMeAfterConnect + 1,
    'a bare /help makes no getMe call; the suffixed token fetches the username once for the batch',
  );
  const firstReply = fetched.stream?.[1];
  assert.ok(firstReply !== undefined && firstReply.kind === 'configured-reply');
  assert.equal(firstReply.request.authorIdentity, 'telegram:private:501');
  assert.equal(firstReply.request.replyKind, 'help');
  assert.deepEqual(JSON.parse(firstReply.request.replyRef ?? '{}'), {
    chatId: 501,
    languageCode: 'zh-hans',
  });
  const secondReply = fetched.stream?.[2];
  assert.ok(secondReply !== undefined && secondReply.kind === 'configured-reply');
  assert.equal(secondReply.request.authorIdentity, 'telegram:private:502');
  assert.equal(secondReply.request.replyKind, 'help');
  assert.deepEqual(JSON.parse(secondReply.request.replyRef ?? '{}'), {
    chatId: 502,
    languageCode: 'en-GB',
  });

  await extension.writeConfiguredReply?.(context(), identity, firstReply.request, TOKEN);
  await extension.writeConfiguredReply?.(context(), identity, secondReply.request, TOKEN);
  const sends = fake.calls.filter((call) => call.method === 'sendMessage');
  assert.equal(sends.length, 2);
  for (const send of sends) {
    assert.deepEqual([...send.params.keys()].sort(), ['chat_id', 'text']);
    assert.equal(send.params.get('text'), REQUIRED_COMMAND_MESSAGES.default.helpText);
    assert.equal(send.params.has('parse_mode'), false);
  }
  assert.deepEqual(
    sends.map((send) => send.params.get('chat_id')),
    ['501', '502'],
  );
});

test('a recognized /webmention_status is an account-status stream entry and its write-back sends the configured status reply', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      {
        update_id: 101,
        message: {
          message_id: 530,
          date: 1_002,
          chat: { id: 501, type: 'private' },
          from: { ...BOB, language_code: 'zh-hans' },
          text: '/webmention_status',
        },
      },
      {
        update_id: 102,
        message: {
          message_id: 531,
          date: 1_003,
          chat: { id: 502, type: 'private' },
          from: { ...CAROL, language_code: 'en-GB' },
          text: '/webmention_status@luigi_test_bot',
        },
      },
    ],
  });
  const extension = localExtension(fake);
  const identity: SiloIdentity = await extension.deriveIdentity(context(), TOKEN);

  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  assert.deepEqual(
    (fetched.stream ?? []).map((entry) => entry.kind),
    ['account-status', 'account-status'],
    'status requests keep their own ascending update positions',
  );
  assert.deepEqual(fetched.items, [], 'recognized status commands never become ordinary items');
  const first = fetched.stream?.[0];
  assert.ok(first !== undefined && first.kind === 'account-status');
  assert.equal(first.request.authorIdentity, 'telegram:private:501');
  assert.deepEqual(JSON.parse(first.request.replyRef ?? '{}'), {
    chatId: 501,
    languageCode: 'zh-hans',
  });
  const second = fetched.stream?.[1];
  assert.ok(second !== undefined && second.kind === 'account-status');
  assert.equal(second.request.authorIdentity, 'telegram:private:502');
  assert.deepEqual(JSON.parse(second.request.replyRef ?? '{}'), {
    chatId: 502,
    languageCode: 'en-GB',
  });

  await extension.writeAccountStatusReply?.(context(), identity, first.request, 'disabled', TOKEN);
  await extension.writeAccountStatusReply?.(context(), identity, second.request, 'enabled', TOKEN);
  const sends = fake.calls.filter((call) => call.method === 'sendMessage');
  assert.equal(sends.length, 2);
  for (const send of sends) {
    assert.deepEqual([...send.params.keys()].sort(), ['chat_id', 'text']);
    assert.equal(send.params.has('parse_mode'), false);
  }
  assert.deepEqual(
    sends.map((send) => [send.params.get('chat_id'), send.params.get('text')]),
    [
      ['501', REQUIRED_COMMAND_MESSAGES.default.replies.webmentionStatusDisabled],
      ['502', REQUIRED_COMMAND_MESSAGES.default.replies.webmentionStatusEnabled],
    ],
  );
});

test('Telegram classifies replies to the channel post itself, its automatic-forward copy, and a channel-origin external reply as direct comments', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      {
        update_id: 102,
        message: {
          message_id: 520,
          date: 1_010,
          chat: GROUP,
          from: BOB,
          text: 'A reply to the channel post itself.',
          reply_to_message: channelPostMessage(),
          message_thread_id: 10,
        },
      },
      { update_id: 103, message: directCommentMessage(501) },
      {
        update_id: 104,
        message: {
          message_id: 521,
          date: 1_011,
          chat: GROUP,
          from: CAROL,
          text: 'An external reply to the channel origin.',
          external_reply: {
            origin: { type: 'channel', date: 1_000, chat: CHANNEL, message_id: 10 },
            chat: CHANNEL,
            message_id: 10,
          },
          message_thread_id: 500,
        },
      },
      {
        update_id: 105,
        message: {
          message_id: 522,
          date: 1_012,
          chat: GROUP,
          from: BOB,
          text: 'Both native parent fields identify the channel post.',
          reply_to_message: autoForwardCopy(),
          external_reply: {
            origin: { type: 'channel', date: 1_000, chat: CHANNEL, message_id: 10 },
          },
          message_thread_id: 500,
        },
      },
      {
        update_id: 106,
        message: {
          message_id: 523,
          date: 1_013,
          chat: GROUP,
          from: CAROL,
          text: 'An external reply without an origin names the channel chat and post.',
          external_reply: { chat: CHANNEL, message_id: 10 },
          message_thread_id: 500,
        },
      },
    ],
  });
  const extension = localExtension(fake);
  const identity: SiloIdentity = await extension.deriveIdentity(context(), TOKEN);
  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  const comments = fetched.items.filter((entry) => entry.item.kind === 'comment');
  const byId = new Map(comments.map((entry) => [String(entry.itemId), entry.item] as const));
  assert.deepEqual(
    comments.map((entry) => String(entry.itemId)).sort(),
    [
      'comment:-1002222:501',
      'comment:-1002222:520',
      'comment:-1002222:521',
      'comment:-1002222:522',
      'comment:-1002222:523',
    ],
  );
  assert.equal(
    fetched.items.filter((entry) => String(entry.itemId) === 'comment:-1002222:520').length,
    1,
    'a reply and thread identifier naming the same comment still yield one item',
  );
  for (const id of ['501', '520', '521', '522', '523']) {
    const item = byId.get(`comment:-1002222:${id}`);
    assert.ok(item !== undefined, `the poll produced comment ${id}`);
    assert.equal(extension.classify(item, identity), 'in-reply-to', `comment ${id}`);
    const normalized = extension.normalize(item, identity);
    assert.equal(normalized.isPublic, true);
    assert.ok(
      normalized.links.some(
        (link) => link.url === 'https://t.me/own_channel/10' && link.role === 'reply-to',
      ),
      `comment ${id} carries the channel post URL as its reply-to link`,
    );
  }
  const channelPost = fetched.items.find((entry) => entry.item.kind === 'channel-post');
  assert.ok(channelPost !== undefined);
  assert.equal(extension.classify(channelPost.item, identity), 'silo-post');
  assert.equal(JSON.parse(fetched.nextCursor ?? '{}').nextOffset, 107);
});

test('Telegram classifies nested replies at every depth, thread-only comments, and conflicting or unknown immediate parents as nothing while still resolving the channel post', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: directCommentMessage(501) },
      { update_id: 103, message: nestedReplyMessage(502) },
    ],
  });
  const extension = localExtension(fake);
  const identity: SiloIdentity = await extension.deriveIdentity(context(), TOKEN);
  const first = await extension.fetchItems(context(), identity, TOKEN);
  assert.equal(
    extension.classify(
      first.items.find((entry) => String(entry.itemId) === 'comment:-1002222:501')!.item,
      identity,
    ),
    'in-reply-to',
  );
  assert.equal(
    extension.classify(
      first.items.find((entry) => String(entry.itemId) === 'comment:-1002222:502')!.item,
      identity,
    ),
    null,
  );
  const firstCursor = first.nextCursor ?? '';
  const parsedFirst = JSON.parse(firstCursor) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsedFirst).sort(), [
    'links',
    'nextOffset',
    'pendingOutages',
    'polledAt',
    'posts',
    'threads',
    'version',
  ]);
  assert.equal(parsedFirst.version, 1);
  assert.equal(parsedFirst.nextOffset, 104);
  const firstLinks = parsedFirst.links as Record<string, string>;
  const firstThreads = parsedFirst.threads as Record<string, string>;
  assert.equal(
    firstLinks['-1002222:502'],
    '-1001111:10',
    'an excluded nested reply is still recorded in the routing links',
  );
  assert.equal(
    firstThreads['-1002222:500'],
    '-1001111:10',
    'the excluded nested reply still registers its discussion thread',
  );

  fake.state.updates.push(
    {
      update_id: 104,
      message: replyToCommentMessage(503, discussionMessage(502, { from: CAROL })),
    },
    {
      update_id: 105,
      message: replyToCommentMessage(504, discussionMessage(503, { from: CAROL })),
    },
    {
      update_id: 106,
      message: {
        message_id: 505,
        date: 1_006,
        chat: GROUP,
        from: BOB,
        text: 'An external reply to another discussion message.',
        external_reply: {
          origin: { type: 'user', date: 1_002, sender_user: BOB },
          chat: GROUP,
          message_id: 501,
        },
        message_thread_id: 500,
      },
    },
    {
      update_id: 107,
      message: replyToCommentMessage(506, {
        message_id: 999,
        date: 1_002,
        chat: GROUP,
        from: BOB,
        text: 'A parent the routing state never saw.',
      }),
    },
    {
      update_id: 108,
      message: {
        message_id: 507,
        date: 1_007,
        chat: GROUP,
        from: BOB,
        text: 'A comment that only carries a mapped thread identifier.',
        message_thread_id: 500,
      },
    },
    {
      update_id: 109,
      message: {
        message_id: 508,
        date: 1_008,
        chat: GROUP,
        from: BOB,
        text: 'A direct reply field conflicts with a discussion-message external reply.',
        reply_to_message: autoForwardCopy(),
        external_reply: {
          origin: { type: 'user', date: 1_002, sender_user: BOB },
          chat: GROUP,
          message_id: 501,
        },
        message_thread_id: 500,
      },
    },
    {
      update_id: 110,
      message: {
        message_id: 509,
        date: 1_009,
        chat: GROUP,
        from: BOB,
        text: 'A nested reply field conflicts with a channel-origin external reply.',
        reply_to_message: discussionMessage(501),
        external_reply: {
          origin: { type: 'channel', date: 1_000, chat: CHANNEL, message_id: 10 },
        },
        message_thread_id: 500,
      },
    },
    {
      update_id: 111,
      message: {
        message_id: 510,
        date: 1_011,
        chat: GROUP,
        from: BOB,
        text: 'A direct reply field conflicts with a different channel post.',
        reply_to_message: autoForwardCopy(),
        external_reply: {
          origin: {
            type: 'channel',
            date: 1_000,
            chat: { id: -1009999, type: 'channel', title: 'Other Channel' },
            message_id: 10,
          },
        },
        message_thread_id: 500,
      },
    },
    {
      update_id: 112,
      edited_message: {
        ...nestedReplyMessage(502),
        text: 'An edited nested reply is judged from its new observation.',
        date: 1_012,
      },
    },
  );
  const later = await extension.fetchItems(
    { ...context(), cursor: firstCursor },
    identity,
    TOKEN,
  );
  const laterById = new Map(
    later.items
      .filter((entry) => entry.item.kind === 'comment')
      .map((entry) => [String(entry.itemId), entry.item] as const),
  );
  const expectedLater = ['502', '503', '504', '505', '506', '507', '508', '509', '510'];
  assert.deepEqual(
    [...laterById.keys()].map((id) => id.split(':')[2]).sort(),
    expectedLater,
    'every nested, thread-only, conflicting, and edited comment still reaches classification',
  );
  for (const id of expectedLater) {
    const item = laterById.get(`comment:-1002222:${id}`);
    assert.ok(item !== undefined);
    assert.equal(extension.classify(item, identity), null, `comment ${id}`);
    const normalized = extension.normalize(item, identity);
    assert.ok(
      normalized.links.some(
        (link) => link.url === 'https://t.me/own_channel/10' && link.role === 'reply-to',
      ),
      `comment ${id} still resolves to the channel post`,
    );
  }
  const parsedLater = JSON.parse(later.nextCursor ?? '') as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsedLater).sort(), Object.keys(parsedFirst).sort());
  assert.equal(parsedLater.version, 1);
  assert.equal(parsedLater.nextOffset, 113);
  const laterLinks = parsedLater.links as Record<string, string>;
  assert.equal(
    laterLinks['-1002222:504'],
    '-1001111:10',
    'the excluded grandchild is recorded so its own descendants still resolve',
  );
});

test('a direct Telegram comment that links to the own site delivers that target while a nested reply with the same link is dropped', async (t) => {
  const directLink = 'https://own.example/posts/direct-link';
  const plainPost = channelPostMessage(10, {
    text: 'A channel post with no link in it.',
    entities: [],
  });
  const plainForward = {
    ...autoForwardCopy(500, 10),
    text: plainPost.text ?? '',
    entities: [],
  };
  const directText = `Our silo post is ${directLink}`;
  const directMessage = directCommentMessage(501, {
    text: directText,
    entities: entityFor(directText, directLink),
    reply_to_message: plainForward,
  });
  const nestedText = `A nested reply also linking ${directLink}`;
  const nestedMessage = replyToCommentMessage(
    502,
    discussionMessage(501, { from: BOB, text: directText, entities: entityFor(directText, directLink) }),
    { text: nestedText, entities: entityFor(nestedText, directLink) },
  );
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: plainPost },
      { update_id: 102, message: directMessage },
      { update_id: 103, message: nestedMessage },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const extension = localExtension(fake, () => clock.now());
  const registry = new ExtensionRegistry();
  registry.register(extension);
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const pipeline = pipelineFor({ repo, clock, transport, registry, logger });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.siloPosts, 1);
  assert.equal(poll.created, 1);
  assert.equal(poll.dropped, 1);
  assert.equal(poll.suppressed, 0);
  assert.equal(transport.requests.length, 1);
  assert.equal(transport.requests[0]?.target, directLink);
  const interaction = await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:501');
  assert.ok(interaction !== undefined);
  assert.ok(
    interaction.links.some((link) => link.url === directLink && link.role === 'in-body'),
    'the direct comment keeps its own-site body link',
  );
  const page = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const [target] = await repo.listTargets(page.id);
  assert.equal(target?.targetUrl, directLink);
  assert.equal(target?.state, 'sent');
  assert.equal(await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:502'), undefined);
  assert.equal(
    logger.entries.filter((entry) => entry.message === 'item classified as nothing').length,
    1,
  );
});

test('a direct Telegram comment under an Instant View channel post delivers a Webmention to the decoded own-site target and renders an exact-match link', async (t) => {
  const destination = 'https://own.example/posts/instant-view?ref=telegram#notes';
  const wrapper = `https://t.me/iv?url=${encodeURIComponent(destination)}&rhash=template-1`;
  const postText = `New article: ${wrapper}`;
  const post = channelPostMessage(10, {
    text: postText,
    entities: entityFor(postText, wrapper),
  });
  const comment = directCommentMessage(501, {
    text: 'Great article!',
    entities: [],
  });
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: post },
      { update_id: 102, message: comment },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const { repo, transport, pipeline, account } = await telegramPipelineHarness(fake, clock);
  const poll = await pipeline.recordPoll(account.id);

  assert.equal(poll.siloPosts, 1);
  assert.equal(poll.created, 1);
  assert.equal(poll.updated, 0);
  assert.equal(poll.dropped, 0);
  assert.equal(poll.suppressed, 0);
  assert.equal(poll.sourcePagesMinted.length, 1);
  assert.equal(poll.targetsCreated.length, 1);
  assert.equal(poll.delivery.attempted, 1);

  const siloPost = await repo.findSiloPostBySiloItem(account.id, 'channel-post:-1001111:10');
  assert.ok(siloPost !== undefined);
  assert.equal(siloPost.siloItemId, 'channel-post:-1001111:10');
  assert.equal(
    await repo.findSourcePageByInteraction(siloPost.id),
    undefined,
    'the channel post stays a silo post with no source page',
  );
  const interaction = await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:501');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.type, 'in-reply-to');
  assert.deepEqual(
    interaction.links,
    [
      { url: 'https://t.me/own_channel/10', role: 'reply-to' },
      { url: wrapper, role: 'in-body' },
    ],
    'the stored interaction keeps the published Instant View wrapper',
  );
  const page = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  assert.equal(page.state, 'live');
  const targets = await repo.listTargets(page.id);
  assert.equal(targets.length, 1);
  const [target] = targets;
  assert.equal(target?.targetUrl, destination);
  assert.equal(target?.state, 'sent');
  assert.equal(target?.attempts, 1);
  assert.equal(transport.requests.length, 1);
  assert.equal(transport.requests[0]?.target, destination);
  assert.ok(transport.requests[0]?.source.endsWith(`/i/${page.opaqueId}`));
  assert.equal(transport.requests[0]?.source, `https://luigi.example/i/${page.opaqueId}`);

  const rendered = await pipeline.renderSourcePage(page.opaqueId);
  assert.equal(rendered?.statusCode, 200);
  const html = rendered?.html ?? '';
  assert.ok(
    html.includes(`<a class="u-in-reply-to" href="${destination}">`),
    'the served source page contains an exact-match link to the decoded destination',
  );
  assert.equal(html.includes(wrapper), false, 'the published wrapper is not the rendered target');
  assert.equal(html.includes(encodeURIComponent(destination)), false);

  // Replaying unchanged content duplicates nothing.
  fake.state.updates.push({ update_id: 103, message: comment });
  const replay = await pipeline.recordPoll(account.id);
  assert.equal(replay.created, 0);
  assert.equal(replay.updated, 0);
  assert.equal(transport.requests.length, 1);
  assert.deepEqual(await repo.listTargets(page.id), targets);

  // An edit changes the stored body while the inherited wrapper still reaches
  // the same target, page URL and row.
  fake.state.updates.push({
    update_id: 104,
    edited_message: { ...comment, text: 'Edited appreciation!', date: 1_010 },
  });
  const edited = await pipeline.recordPoll(account.id);
  assert.equal(edited.updated, 1);
  assert.equal(transport.requests.length, 2);
  assert.equal(transport.requests[1]?.target, destination);
  const editedInteraction = await repo.findInteractionBySiloItem(
    account.id,
    'comment:-1002222:501',
  );
  assert.ok(editedInteraction !== undefined);
  assert.equal(editedInteraction.id, interaction.id);
  assert.equal(editedInteraction.body, 'Edited appreciation!');
  assert.notEqual(editedInteraction.contentHash, interaction.contentHash);
  assert.deepEqual(editedInteraction.links, interaction.links);
  const editedPage = await repo.findSourcePageByInteraction(editedInteraction.id);
  assert.equal(editedPage?.opaqueId, page.opaqueId);
  const editedTargets = await repo.listTargets(page.id);
  assert.equal(editedTargets.length, 1);
  assert.equal(editedTargets[0]?.id, target?.id);
  assert.equal(editedTargets[0]?.targetUrl, destination);
  assert.equal(editedTargets[0]?.attempts, 2);
  assert.deepEqual(edited.targetsCreated, []);
});

test('plain and Instant View links to the same own-site post merge into one target row while a wrapper to a foreign site produces no target', async (t) => {
  const destination = 'https://own.example/posts/merged?ref=iv#top';
  const foreignDestination = 'https://friend.example/posts/not-owned';
  const postWrapperA = wrapperFor(destination, 'post-a');
  const postWrapperB = wrapperFor(destination, 'post-b');
  const commentWrapperC = wrapperFor(destination, 'comment-c');
  const captionWrapperD = wrapperFor(destination, 'caption-d');
  const foreignWrapper = wrapperFor(foreignDestination, 'foreign');

  const postText = `Read ${postWrapperA} and the follow-up`;
  const post = channelPostMessage(10, {
    text: postText,
    entities: [
      ...entityFor(postText, postWrapperA),
      linkedLabelEntity(postText, 'the follow-up', postWrapperB),
    ],
  });
  const commentText = `Plain ${destination} and wrapped ${commentWrapperC}`;
  const combinedComment = directCommentMessage(501, {
    text: commentText,
    entities: [
      ...entityFor(commentText, destination),
      ...entityFor(commentText, commentWrapperC),
    ],
  });
  const caption = `Caption-only comment: ${captionWrapperD}`;
  const captionComment = directCommentMessage(504, {
    text: undefined,
    entities: [],
    caption,
    caption_entities: entityFor(caption, captionWrapperD),
    photo: photoAttachment('instant-view-caption-delivery'),
  });
  const nestedText = `Nested reply linking ${destination}`;
  const nested = replyToCommentMessage(
    503,
    discussionMessage(501, {
      from: BOB,
      text: commentText,
      entities: entityFor(commentText, destination),
    }),
    { text: nestedText, entities: entityFor(nestedText, destination) },
  );
  const foreignPostText = `Somewhere else: ${foreignWrapper}`;
  const foreignPost = channelPostMessage(11, {
    text: foreignPostText,
    entities: entityFor(foreignPostText, foreignWrapper),
  });
  const foreignComment = directCommentMessage(502, {
    text: 'Interesting link.',
    entities: [],
    reply_to_message: autoForwardCopy(510, 11),
    message_thread_id: 510,
  });

  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: post },
      { update_id: 102, message: combinedComment },
      { update_id: 103, channel_post: foreignPost },
      { update_id: 104, message: foreignComment },
      { update_id: 105, message: captionComment },
      { update_id: 106, message: nested },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const { repo, transport, pipeline, account } = await telegramPipelineHarness(fake, clock);
  const poll = await pipeline.recordPoll(account.id);

  assert.equal(poll.siloPosts, 2);
  assert.equal(poll.created, 3, 'two direct comments under the own post and one under the foreign post');
  assert.equal(poll.dropped, 1, 'the nested reply stays a non-interaction');
  assert.equal(poll.suppressed, 0);
  assert.equal(poll.sourcePagesMinted.length, 2, 'only interactions with an own-site target mint pages');
  assert.equal(poll.targetsCreated.length, 2);
  assert.equal(poll.delivery.attempted, 2);
  assert.equal(transport.requests.length, 2);
  assert.deepEqual(
    transport.requests.map((request) => request.target),
    [destination, destination],
  );
  assert.equal(
    transport.requests.some((request) => request.target === foreignDestination),
    false,
  );

  const combined = await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:501');
  assert.ok(combined !== undefined);
  assert.deepEqual(combined.links, [
    { url: 'https://t.me/own_channel/10', role: 'reply-to' },
    { url: postWrapperA, role: 'in-body' },
    { url: postWrapperB, role: 'in-body' },
    { url: destination, role: 'in-body' },
    { url: commentWrapperC, role: 'in-body' },
  ]);
  const combinedPage = await repo.findSourcePageByInteraction(combined.id);
  assert.ok(combinedPage !== undefined);
  const combinedTargets = await repo.listTargets(combinedPage.id);
  assert.equal(combinedTargets.length, 1, 'plain and wrapper links to one destination produce one target row');
  assert.equal(combinedTargets[0]?.targetUrl, destination);
  assert.equal(combinedTargets[0]?.state, 'sent');
  assert.equal(combinedTargets[0]?.attempts, 1);
  const combinedHtml = (await pipeline.renderSourcePage(combinedPage.opaqueId))?.html ?? '';
  assert.equal(
    combinedHtml.split(`<a class="u-in-reply-to" href="${destination}">`).length - 1,
    1,
    'the destination is linked exactly once as the primary target',
  );
  assert.equal(combinedHtml.includes('u-mention'), false);
  assert.equal(combinedHtml.includes('href="https://t.me/iv'), false);

  const captioned = await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:504');
  assert.ok(captioned !== undefined);
  assert.equal(captioned.type, 'in-reply-to');
  assert.equal(captioned.body, caption);
  assert.deepEqual(captioned.links, [
    { url: 'https://t.me/own_channel/10', role: 'reply-to' },
    { url: postWrapperA, role: 'in-body' },
    { url: postWrapperB, role: 'in-body' },
    { url: captionWrapperD, role: 'in-body' },
  ]);
  const captionedPage = await repo.findSourcePageByInteraction(captioned.id);
  assert.ok(captionedPage !== undefined);
  const captionedTargets = await repo.listTargets(captionedPage.id);
  assert.equal(captionedTargets.length, 1);
  assert.equal(captionedTargets[0]?.targetUrl, destination);
  assert.equal(captionedTargets[0]?.state, 'sent');
  const captionedHtml = (await pipeline.renderSourcePage(captionedPage.opaqueId))?.html ?? '';
  assert.ok(captionedHtml.includes(`href="${destination}"`));
  assert.ok(captionedHtml.includes(`<div class="e-content">${caption.replaceAll('&', '&amp;')}</div>`));

  const foreign = await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:502');
  assert.ok(foreign !== undefined);
  assert.equal(foreign.type, 'in-reply-to');
  assert.deepEqual(foreign.links, [
    { url: 'https://t.me/own_channel/11', role: 'reply-to' },
    { url: foreignWrapper, role: 'in-body' },
  ]);
  assert.equal(
    await repo.findSourcePageByInteraction(foreign.id),
    undefined,
    'a wrapper to a foreign destination produces no target or source page',
  );
  assert.equal(
    await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:503'),
    undefined,
    'a nested reply carrying a wrapper stays nothing',
  );
  const foreignSiloPost = await repo.findSiloPostBySiloItem(account.id, 'channel-post:-1001111:11');
  assert.ok(foreignSiloPost !== undefined);
  assert.equal(await repo.findSourcePageByInteraction(foreignSiloPost.id), undefined);
});

test('startup recalculation resolves stored Telegram Instant View wrappers, promotes targetless interactions, adds missing targets and keeps existing rows, tombstones, delivery state and mapping triggers', async (t) => {
  const promoteDestination = 'https://own.example/posts/promote?ref=iv#start';
  const existingPlainDestination = 'https://own.example/posts/existing-plain';
  const addedDestination = 'https://own.example/posts/added?ref=iv#later';
  const tombstonePlainDestination = 'https://own.example/posts/tombstoned-plain';
  const tombstoneDestination = 'https://own.example/posts/tombstoned-wrapped';
  const mappedDestination = 'https://own.example/posts/mapped?ref=iv#same';
  const promoteWrapper = wrapperFor(promoteDestination, 'promote');
  const addedWrapper = wrapperFor(addedDestination, 'added');
  const tombstoneWrapper = wrapperFor(tombstoneDestination, 'tombstone');
  const mappedWrapper = wrapperFor(mappedDestination, 'mapped');

  const promotePostText = `Read ${promoteWrapper}`;
  const promotePost = channelPostMessage(10, {
    text: promotePostText,
    entities: entityFor(promotePostText, promoteWrapper),
  });
  const existingPostText = `Plain ${existingPlainDestination}`;
  const existingPost = channelPostMessage(11, {
    text: existingPostText,
    entities: entityFor(existingPostText, existingPlainDestination),
  });
  const tombstonePostText = `Plain ${tombstonePlainDestination}`;
  const tombstonePost = channelPostMessage(12, {
    text: tombstonePostText,
    entities: entityFor(tombstonePostText, tombstonePlainDestination),
  });
  const mappedPostText = `Mapped ${mappedWrapper}`;
  const mappedPost = channelPostMessage(13, {
    text: mappedPostText,
    entities: entityFor(mappedPostText, mappedWrapper),
  });

  const promoteComment = directCommentMessage(501, {
    text: 'Lovely post!',
    entities: [],
  });
  const addedText = `Also wrapped ${addedWrapper}`;
  const existingComment = directCommentMessage(502, {
    text: addedText,
    entities: entityFor(addedText, addedWrapper),
    reply_to_message: autoForwardCopy(511, 11),
    message_thread_id: 511,
  });
  const tombstoneText = `Wrapped ${tombstoneWrapper}`;
  const tombstoneComment = directCommentMessage(503, {
    text: tombstoneText,
    entities: entityFor(tombstoneText, tombstoneWrapper),
    reply_to_message: autoForwardCopy(512, 12),
    message_thread_id: 512,
  });
  const mappedComment = directCommentMessage(504, {
    text: 'Mapped thanks.',
    entities: [],
    reply_to_message: autoForwardCopy(513, 13),
    message_thread_id: 513,
  });
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: promotePost },
      { update_id: 102, message: promoteComment },
      { update_id: 103, channel_post: existingPost },
      { update_id: 104, message: existingComment },
      { update_id: 105, channel_post: tombstonePost },
      { update_id: 106, message: tombstoneComment },
      { update_id: 107, channel_post: mappedPost },
      { update_id: 108, message: mappedComment },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const mintOpaqueId = countingIds('opaque');

  // The first process behaves like a Telegram extension from before ticket
  // #30: it stores the published wrapper links but cannot expand them.
  const legacyExtension = localExtension(fake, () => clock.now());
  delete legacyExtension.expandLinkUrl;
  const legacyRegistry = new ExtensionRegistry();
  legacyRegistry.register(legacyExtension);
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const firstTransport = new ScriptedTransport();
  const firstPipeline = pipelineFor({
    repo,
    clock,
    transport: firstTransport,
    registry: legacyRegistry,
    mintOpaqueId,
  });
  const account = await firstPipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  await firstPipeline.importSyndicationMappings([
    { siloCopyUrl: 'https://t.me/own_channel/13', ownSiteUrl: mappedDestination },
  ]);
  const initial = await firstPipeline.recordPoll(account.id);

  assert.equal(initial.siloPosts, 4);
  assert.equal(initial.created, 4);
  assert.equal(initial.dropped, 0);
  assert.equal(initial.sourcePagesMinted.length, 3);
  assert.equal(initial.targetsCreated.length, 3);
  assert.equal(firstTransport.requests.length, 3);
  assert.deepEqual(
    firstTransport.requests.map((request) => request.target).sort(),
    [existingPlainDestination, tombstonePlainDestination, mappedDestination].sort(),
    'the mapping trigger compares the raw channel-post URL even while the wrapper cannot expand',
  );

  const promoted = await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:501');
  const existing = await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:502');
  const tombstoned = await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:503');
  const mapped = await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:504');
  assert.ok(
    promoted !== undefined &&
      existing !== undefined &&
      tombstoned !== undefined &&
      mapped !== undefined,
  );
  assert.deepEqual(promoted.links, [
    { url: 'https://t.me/own_channel/10', role: 'reply-to' },
    { url: promoteWrapper, role: 'in-body' },
  ]);
  assert.deepEqual(existing.links, [
    { url: 'https://t.me/own_channel/11', role: 'reply-to' },
    { url: existingPlainDestination, role: 'in-body' },
    { url: addedWrapper, role: 'in-body' },
  ]);
  assert.deepEqual(mapped.links, [
    { url: 'https://t.me/own_channel/13', role: 'reply-to' },
    { url: mappedWrapper, role: 'in-body' },
  ]);
  assert.equal(
    await repo.findSourcePageByInteraction(promoted.id),
    undefined,
    'the wrapper-only interaction starts targetless with its wrapper link stored',
  );

  const existingPage = await repo.findSourcePageByInteraction(existing.id);
  assert.ok(existingPage !== undefined);
  const originalExistingTargets = await repo.listTargets(existingPage.id);
  assert.equal(originalExistingTargets.length, 1);
  const originalExistingTarget = originalExistingTargets[0];
  assert.ok(originalExistingTarget !== undefined);
  assert.equal(originalExistingTarget.targetUrl, existingPlainDestination);
  assert.equal(originalExistingTarget.state, 'sent');
  assert.equal(originalExistingTarget.attempts, 1);

  const tombstonePage = await repo.findSourcePageByInteraction(tombstoned.id);
  assert.ok(tombstonePage !== undefined);
  const originalTombstoneTargets = await repo.listTargets(tombstonePage.id);
  assert.equal(originalTombstoneTargets.length, 1);
  assert.equal(originalTombstoneTargets[0]?.targetUrl, tombstonePlainDestination);
  assert.equal(originalTombstoneTargets[0]?.state, 'sent');
  const storedTombstone = {
    ...tombstonePage,
    state: 'tombstone' as const,
    tombstoneCause: 'silo-deleted' as const,
  };
  await repo.updateSourcePage(storedTombstone);

  const mappedPage = await repo.findSourcePageByInteraction(mapped.id);
  assert.ok(mappedPage !== undefined);
  const originalMappedTargets = await repo.listTargets(mappedPage.id);
  assert.equal(originalMappedTargets.length, 1);
  assert.equal(originalMappedTargets[0]?.targetUrl, mappedDestination);
  assert.equal(originalMappedTargets[0]?.state, 'sent');
  assert.equal(originalMappedTargets[0]?.attempts, 1);

  // A new process starts over the same records with the real Telegram
  // extension, which can now expand the stored wrapper links.
  const secondTransport = new ScriptedTransport();
  const resolvingExtension = localExtension(fake, () => clock.now());
  const resolvingRegistry = new ExtensionRegistry();
  resolvingRegistry.register(resolvingExtension);
  const secondPipeline = pipelineFor({
    repo,
    clock,
    transport: secondTransport,
    registry: resolvingRegistry,
    mintOpaqueId,
  });
  await secondPipeline.recalculateTargetsForRecordedInteractions();
  assert.equal(secondTransport.requests.length, 0, 'recalculation itself delivers nothing');

  const promotedAfter = await repo.getInteraction(promoted.id);
  assert.ok(promotedAfter !== undefined);
  assert.deepEqual(
    promotedAfter.links,
    [
      { url: 'https://t.me/own_channel/10', role: 'reply-to' },
      { url: promoteWrapper, role: 'in-body' },
    ],
    'recalculation leaves the stored published wrapper link untouched',
  );
  const promotedPage = await repo.findSourcePageByInteraction(promotedAfter.id);
  assert.ok(promotedPage !== undefined);
  assert.equal(promotedPage.state, 'live');
  assert.equal(promotedPage.opaqueId, 'opaque-4');
  const promotedTargets = await repo.listTargets(promotedPage.id);
  assert.equal(promotedTargets.length, 1);
  assert.equal(promotedTargets[0]?.targetUrl, promoteDestination);
  assert.equal(promotedTargets[0]?.state, 'unsent');
  assert.equal(promotedTargets[0]?.attempts, 0);

  assert.deepEqual(
    await repo.findSourcePageByInteraction(existing.id),
    existingPage,
    'the existing live page and its permanent URL stay unchanged',
  );
  const expandedTargets = await repo.listTargets(existingPage.id);
  assert.equal(expandedTargets.length, 2);
  const oldExistingTarget = expandedTargets.find((target) => target.id === originalExistingTarget.id);
  assert.deepEqual(oldExistingTarget, originalExistingTarget, 'the existing target row is untouched');
  const addedTarget = expandedTargets.find((target) => target.targetUrl === addedDestination);
  assert.ok(addedTarget !== undefined);
  assert.notEqual(addedTarget.id, originalExistingTarget.id);
  assert.equal(addedTarget.state, 'unsent');
  assert.equal(addedTarget.attempts, 0);

  assert.deepEqual(
    await repo.findSourcePageByInteraction(tombstoned.id),
    storedTombstone,
    'the tombstoned page stays tombstoned',
  );
  assert.deepEqual(
    await repo.listTargets(tombstonePage.id),
    originalTombstoneTargets,
    'a tombstoned page gains no target from a resolved wrapper',
  );
  assert.deepEqual(
    await repo.findSourcePageByInteraction(mapped.id),
    mappedPage,
    'the mapped page keeps its permanent URL',
  );
  assert.deepEqual(
    await repo.listTargets(mappedPage.id),
    originalMappedTargets,
    'the mapped target and the resolved direct target naming the same URL merge into the existing row',
  );
  assert.deepEqual(
    (await repo.getInteraction(mapped.id))?.links,
    [
      { url: 'https://t.me/own_channel/13', role: 'reply-to' },
      { url: mappedWrapper, role: 'in-body' },
    ],
  );

  // Ordinary pending delivery sends only the newly created targets.
  await secondPipeline.deliverPending();
  assert.deepEqual(
    secondTransport.requests.map((request) => [request.source, request.target]).sort(),
    [
      [`https://luigi.example/i/${existingPage.opaqueId}`, addedDestination],
      [`https://luigi.example/i/${promotedPage.opaqueId}`, promoteDestination],
    ].sort(),
  );
  const promotedDelivered = await repo.listTargets(promotedPage.id);
  assert.equal(promotedDelivered[0]?.state, 'sent');
  assert.equal(promotedDelivered[0]?.attempts, 1);
  const existingAfterDelivery = await repo.listTargets(existingPage.id);
  assert.deepEqual(
    existingAfterDelivery.find((target) => target.id === originalExistingTarget.id),
    originalExistingTarget,
    'the existing sent target keeps its delivery state',
  );
  const addedDelivered = existingAfterDelivery.find((target) => target.id === addedTarget.id);
  assert.equal(addedDelivered?.state, 'sent');
  assert.equal(addedDelivered?.attempts, 1);
  assert.deepEqual(await repo.listTargets(tombstonePage.id), originalTombstoneTargets);
  assert.deepEqual(await repo.listTargets(mappedPage.id), originalMappedTargets);
  assert.equal(
    secondTransport.requests.some(
      (request) =>
        request.target === existingPlainDestination ||
        request.target === tombstonePlainDestination ||
        request.target === mappedDestination,
    ),
    false,
    'existing sent targets, tombstoned targets and the merged mapped target are not delivered again',
  );

  const renderedPromoted = await secondPipeline.renderSourcePage(promotedPage.opaqueId);
  assert.ok(renderedPromoted !== undefined);
  assert.ok(
    renderedPromoted.html.includes(`href="${promoteDestination}"`),
    'the promoted page links to the decoded destination exactly',
  );
  assert.equal(renderedPromoted.html.includes('t.me/iv'), false);
  const renderedExisting = await secondPipeline.renderSourcePage(existingPage.opaqueId);
  assert.ok(renderedExisting !== undefined);
  assert.ok(renderedExisting.html.includes(`href="${existingPlainDestination}"`));
  assert.ok(renderedExisting.html.includes(`href="${addedDestination}"`));
  await settle();

  // Recalculating again with the same resolving extension duplicates nothing.
  const existingTargetsBefore = await repo.listTargets(existingPage.id);
  const promotedPageBefore = await repo.findSourcePageByInteraction(promoted.id);
  const mappedTargetsBefore = await repo.listTargets(mappedPage.id);
  await secondPipeline.recalculateTargetsForRecordedInteractions();
  await secondPipeline.deliverPending();
  assert.equal(secondTransport.requests.length, 2);
  assert.deepEqual(await repo.findSourcePageByInteraction(promoted.id), promotedPageBefore);
  assert.deepEqual(await repo.listTargets(existingPage.id), existingTargetsBefore);
  assert.deepEqual(await repo.listTargets(mappedPage.id), mappedTargetsBefore);
  assert.deepEqual(await repo.findSourcePageByInteraction(tombstoned.id), storedTombstone);
});

test('Telegram comments and channel posts carry the subject channel chat id as the native channel key', async (t) => {
  const CHANNEL_TWO: TelegramChat = {
    id: -1003333,
    type: 'channel',
    title: 'Second Channel',
    username: 'second_channel',
  };
  const secondPost = channelPostMessage(20, {
    chat: CHANNEL_TWO,
    sender_chat: CHANNEL_TWO,
    text: `Another article: ${OWN_POST_URL}`,
    entities: entityFor(`Another article: ${OWN_POST_URL}`, OWN_POST_URL),
  });
  const secondForward = {
    ...autoForwardCopy(600, 20),
    sender_chat: CHANNEL_TWO,
    forward_origin: {
      type: 'channel' as const,
      date: secondPost.date,
      chat: CHANNEL_TWO,
      message_id: 20,
    },
  };
  const secondChannelComment: TelegramMessage = {
    message_id: 601,
    date: 1_007,
    chat: GROUP,
    from: CAROL,
    text: 'A comment under the second channel post.',
    reply_to_message: secondForward,
    message_thread_id: 600,
  };
  const fake = await startFakeTelegram(t, {
    updates: [
      ...standardUpdates(),
      { update_id: 109, channel_post: secondPost },
      { update_id: 110, message: secondChannelComment },
    ],
  });
  const extension = localExtension(fake);
  const identity: SiloIdentity = await extension.deriveIdentity(context(), TOKEN);
  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  const normalizedFor = (itemId: string): ReturnType<typeof extension.normalize> => {
    const entry = fetched.items.find((candidate) => String(candidate.itemId) === itemId);
    assert.ok(entry !== undefined, `the poll produced ${itemId}`);
    return extension.normalize(entry.item, identity);
  };

  // The comments live in the linked discussion group, but their channel scope
  // comes from the subject channel post: its channel chat id, not the group's.
  assert.equal(normalizedFor('comment:-1002222:501').channelKey, 'channel:-1001111');
  assert.equal(normalizedFor('comment:-1002222:503').channelKey, 'channel:-1001111');
  assert.equal(normalizedFor('channel-post:-1001111:10').channelKey, 'channel:-1001111');
  for (const excluded of ['502', '504', '505', '506']) {
    const entry = fetched.items.find(
      (candidate) => String(candidate.itemId) === `comment:-1002222:${excluded}`,
    );
    assert.ok(entry !== undefined, `the poll produced comment ${excluded}`);
    assert.equal(extension.classify(entry.item, identity), null);
  }

  // Two channels served by the same bot get independent native keys.
  assert.equal(normalizedFor('channel-post:-1003333:20').channelKey, 'channel:-1003333');
  assert.equal(normalizedFor('comment:-1002222:601').channelKey, 'channel:-1003333');
  assert.notEqual(
    normalizedFor('comment:-1002222:501').channelKey,
    normalizedFor('comment:-1002222:601').channelKey,
  );
  // The core resolves the canonical management scope from the extension id and
  // the normalized key, independent of the bot account.
  assert.equal(
    formatChannelScope(
      resolveChannelScope('telegram', identity.accountId, normalizedFor('comment:-1002222:501').channelKey),
    ),
    'telegram:channel:-1001111',
  );
  assert.equal(
    formatChannelScope(
      resolveChannelScope('telegram', identity.accountId, normalizedFor('comment:-1002222:503').channelKey),
    ),
    'telegram:channel:-1001111',
  );
});

test('Telegram URLs canonicalize only t.me post links, in public and private spellings', () => {
  assert.equal(
    canonicalizeTelegramUrl('https://t.me/Own_Channel/10?single#x'),
    'telegram:@own_channel:10',
  );
  assert.equal(canonicalizeTelegramUrl('https://www.t.me/own_channel/10/'), 'telegram:@own_channel:10');
  assert.equal(canonicalizeTelegramUrl('https://t.me/c/1111/10'), 'telegram:c:1111:10');
  assert.equal(canonicalizeTelegramUrl('https://telegram.me/own_channel/10'), 'telegram:@own_channel:10');
  assert.equal(canonicalizeTelegramUrl('https://example.com/@own_channel/10'), null);
  assert.equal(canonicalizeTelegramUrl('https://t.me/own_channel'), null);
  assert.equal(canonicalizeTelegramUrl('https://t.me/+invite'), null);
  assert.equal(canonicalizeTelegramUrl('not a url'), null);
});

test('Telegram Instant View links expand to the decoded destination on every recognized web host and scheme', () => {
  const extension = telegramExtension({ commandMessages: REQUIRED_COMMAND_MESSAGES });
  const identity: SiloIdentity = BOT_IDENTITY;
  const expandLinkUrl = extension.expandLinkUrl;
  assert.ok(expandLinkUrl !== undefined, 'Telegram exposes the optional link wrapper expansion');
  const expand = (url: string): string | null => expandLinkUrl.call(extension, url, identity);
  const destination = 'https://own.example/posts/1?ref=iv&lang=en#section';
  const encoded = encodeURIComponent(destination);
  for (const scheme of ['http', 'https']) {
    for (const host of ['t.me', 'www.t.me', 'telegram.me', 'www.telegram.me', 'telegram.dog']) {
      for (const path of ['/iv', '/iv/', '/iv///']) {
        const wrapper = `${scheme}://${host}${path}?url=${encoded}`;
        assert.equal(expand(wrapper), destination, wrapper);
      }
    }
  }
});

test('Telegram Instant View expansion ignores rhash and unrelated parameters, trims the decoded destination and unwraps one layer only', () => {
  const extension = telegramExtension({ commandMessages: REQUIRED_COMMAND_MESSAGES });
  const identity: SiloIdentity = BOT_IDENTITY;
  const expandLinkUrl = extension.expandLinkUrl;
  assert.ok(expandLinkUrl !== undefined);
  const expand = (url: string): string | null => expandLinkUrl.call(extension, url, identity);
  const destination = 'https://own.example/posts/1?q=a%20b+c&flag=1#frag';
  const encoded = encodeURIComponent(destination);

  assert.equal(expand(`https://t.me/iv?url=${encoded}`), destination);
  assert.equal(expand(`https://t.me/iv?url=${encoded}&rhash=abc`), destination);
  assert.equal(expand(`https://t.me/iv?rhash=abc&url=${encoded}`), destination);
  assert.equal(expand(`https://t.me/iv?url=${encoded}&rhash=template&utm_source=telegram&other=x`), destination);
  assert.equal(expand(`https://t.me/iv?url=%20%0A${encoded}%09`), destination);
  assert.equal(
    expand(`https://t.me/iv?url=${encodeURIComponent(`  ${destination}\n`)}`),
    destination,
    'surrounding whitespace is trimmed from the decoded value',
  );
  assert.equal(expand(destination), null, 'a plain own-site link is not a wrapper');

  const inner = `https://t.me/iv?url=${encoded}&rhash=inner`;
  const outer = `https://t.me/iv?url=${encodeURIComponent(inner)}&rhash=outer`;
  assert.equal(expand(outer), inner, 'only one layer is read; the inner wrapper is returned unchanged');
  assert.equal(expand(inner), destination, 'the inner wrapper itself resolves on its own');
});

test('Telegram Instant View expansion returns null for malformed wrappers and non-http(s) destinations', () => {
  const extension = telegramExtension({ commandMessages: REQUIRED_COMMAND_MESSAGES });
  const identity: SiloIdentity = BOT_IDENTITY;
  const expandLinkUrl = extension.expandLinkUrl;
  assert.ok(expandLinkUrl !== undefined);
  const expand = (url: string): string | null => expandLinkUrl.call(extension, url, identity);
  const encoded = encodeURIComponent('https://own.example/posts/1');
  const rejected = [
    `https://example.com/iv?url=${encoded}`,
    `https://sub.t.me/iv?url=${encoded}`,
    `https://t.me.evil.example/iv?url=${encoded}`,
    `https://t.me/ivx?url=${encoded}`,
    `https://t.me/iv/post?url=${encoded}`,
    `https://t.me/IV?url=${encoded}`,
    `https://t.me/iv?rhash=abc`,
    'https://t.me/iv',
    'https://t.me/iv?url=',
    'https://t.me/iv?url=%20%0A',
    'https://t.me/iv?url',
    'https://t.me/iv?url=%E0%A4%A',
    'https://t.me/iv?url=https%3A%2F%2Fown.example%2Fposts%2F%ZZ',
    `ftp://t.me/iv?url=${encoded}`,
    `tg://iv?url=${encoded}`,
    `https://t.me/iv?url=${encodeURIComponent('/posts/1')}`,
    `https://t.me/iv?url=${encodeURIComponent('posts/1')}`,
    `https://t.me/iv?url=${encodeURIComponent('//own.example/posts/1')}`,
    `https://t.me/iv?url=${encodeURIComponent('ftp://own.example/posts/1')}`,
    `https://t.me/iv?url=${encodeURIComponent('mailto:someone@own.example')}`,
    `https://t.me/iv?url=${encodeURIComponent('javascript:alert(1)')}`,
    `https://t.me/iv?url=${encodeURIComponent('tg://resolve?domain=own.example')}`,
    `https://t.me/iv?url=${encodeURIComponent('not a url')}`,
    'not a url',
    '',
    'https://[bad/iv',
  ];
  for (const url of rejected) {
    assert.equal(expand(url), null, JSON.stringify(url));
  }
});

test('Telegram Instant View expansion percent-decodes the url query value and preserves a literal plus', () => {
  const extension = telegramExtension({ commandMessages: REQUIRED_COMMAND_MESSAGES });
  const identity: SiloIdentity = BOT_IDENTITY;
  const expandLinkUrl = extension.expandLinkUrl;
  assert.ok(expandLinkUrl !== undefined);
  const expand = (url: string): string | null => expandLinkUrl.call(extension, url, identity);

  const literalPlusDestination = 'https://own.example/posts/1?q=a+b';
  assert.equal(
    expand(
      `https://t.me/iv?url=${encodeURIComponent('https://own.example/posts/1?q=a')}+b&lang=en&rhash=t`,
    ),
    literalPlusDestination,
    'a literal + in the wrapper query stays a + in the destination query',
  );
  assert.equal(
    expand(`https://t.me/iv?url=https://own.example/posts/1?q=a+b&rhash=t`),
    'https://own.example/posts/1?q=a+b',
    'an unencoded + inside the url parameter is preserved',
  );

  const encodedPlusDestination = 'https://own.example/posts/1?q=a+b';
  assert.equal(
    expand(`https://t.me/iv?url=${encodeURIComponent(encodedPlusDestination)}&rhash=t`),
    encodedPlusDestination,
    'an encoded %2B decodes to a + in the destination',
  );
  assert.equal(
    expand('https://t.me/iv?url=https%3A%2F%2Fown.example%2Fposts%2F1%3Fq%3Da%2Bb'),
    encodedPlusDestination,
  );

  assert.equal(expand('https://t.me/iv?url=%E0%A4%A'), null, 'malformed percent-encoding returns null');
  assert.equal(expand('https://t.me/iv?url=%ZZ'), null, 'an invalid escape returns null');
});

test('Telegram normalization keeps published Instant View wrapper URLs from text and captions, url and text_link entities, comment bodies and the subject post', async (t) => {
  const destinations = {
    subjectText: 'https://own.example/posts/iv-subject-text?ref=channel#part',
    subjectCaption: 'https://own.example/posts/iv-subject-caption?ref=channel#part',
    commentText: 'https://own.example/posts/iv-comment-text?ref=body#part',
    commentLabel: 'https://own.example/posts/iv-comment-label?ref=body#part',
    captionText: 'https://own.example/posts/iv-caption-text?ref=body#part',
    captionLabel: 'https://own.example/posts/iv-caption-label?ref=body#part',
  };
  const wrappers = {
    subjectText: wrapperFor(destinations.subjectText, 'subject-text'),
    subjectCaption: wrapperFor(destinations.subjectCaption, 'subject-caption'),
    commentText: wrapperFor(destinations.commentText, 'comment-text'),
    commentLabel: wrapperFor(destinations.commentLabel, 'comment-label'),
    captionText: wrapperFor(destinations.captionText, 'caption-text'),
    captionLabel: wrapperFor(destinations.captionLabel, 'caption-label'),
  };
  const postText = `Channel post: ${wrappers.subjectText}`;
  const postCaption = 'Channel caption links to a labelled review';
  const post = channelPostMessage(10, {
    text: postText,
    entities: entityFor(postText, wrappers.subjectText),
    caption: postCaption,
    caption_entities: [linkedLabelEntity(postCaption, 'a labelled review', wrappers.subjectCaption)],
  });
  const commentText = `Comment body: ${wrappers.commentText} and a labelled note`;
  const textComment = directCommentMessage(501, {
    text: commentText,
    entities: [
      ...entityFor(commentText, wrappers.commentText),
      linkedLabelEntity(commentText, 'a labelled note', wrappers.commentLabel),
    ],
  });
  const caption = `Caption body: ${wrappers.captionText} and another label`;
  const captionComment = directCommentMessage(502, {
    text: undefined,
    entities: [],
    caption,
    caption_entities: [
      ...entityFor(caption, wrappers.captionText),
      linkedLabelEntity(caption, 'another label', wrappers.captionLabel),
    ],
    photo: photoAttachment('instant-view-caption-photo'),
  });
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: post },
      { update_id: 102, message: textComment },
      { update_id: 103, message: captionComment },
    ],
  });
  const extension = localExtension(fake);
  const identity: SiloIdentity = await extension.deriveIdentity(context(), TOKEN);
  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  const byId = new Map(
    fetched.items.map((entry) => [String(entry.itemId), entry.item] as const),
  );
  const postItem = byId.get('channel-post:-1001111:10');
  const textItem = byId.get('comment:-1002222:501');
  const captionItem = byId.get('comment:-1002222:502');
  assert.ok(postItem !== undefined && textItem !== undefined && captionItem !== undefined);

  assert.equal(extension.classify(postItem, identity), 'silo-post');
  assert.equal(extension.classify(textItem, identity), 'in-reply-to');
  assert.equal(extension.classify(captionItem, identity), 'in-reply-to');

  const expandLinkUrl = extension.expandLinkUrl;
  assert.ok(expandLinkUrl !== undefined);
  for (const [key, wrapper] of Object.entries(wrappers)) {
    assert.equal(
      expandLinkUrl.call(extension, wrapper, identity),
      destinations[key as keyof typeof destinations],
      `${key} wrapper resolves from the normalized published URL`,
    );
  }

  const normalizedText = extension.normalize(textItem, identity);
  assert.deepEqual(normalizedText.links, [
    { url: 'https://t.me/own_channel/10', role: 'reply-to' },
    { url: wrappers.subjectText, role: 'in-body' },
    { url: wrappers.subjectCaption, role: 'in-body' },
    { url: wrappers.commentText, role: 'in-body' },
    { url: wrappers.commentLabel, role: 'in-body' },
  ]);
  const normalizedCaption = extension.normalize(captionItem, identity);
  assert.equal(normalizedCaption.body, caption);
  assert.deepEqual(normalizedCaption.links, [
    { url: 'https://t.me/own_channel/10', role: 'reply-to' },
    { url: wrappers.subjectText, role: 'in-body' },
    { url: wrappers.subjectCaption, role: 'in-body' },
    { url: wrappers.captionText, role: 'in-body' },
    { url: wrappers.captionLabel, role: 'in-body' },
  ]);
});

test('an outage after a successful empty first poll still records its loss window when updates resume', async (t) => {
  const fake = await startFakeTelegram(t);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const extension = localExtension(fake, () => clock.now());
  const identity = await extension.deriveIdentity(context(), TOKEN);
  const empty = await extension.fetchItems(context(), identity, TOKEN);
  assert.deepEqual(empty.items, []);
  const startedAt = clock.now();
  assert.ok(empty.nextCursor !== undefined);

  clock.advance(TELEGRAM_UPDATE_RETENTION_MS + 60_000);
  const recoveredAt = clock.now();
  fake.state.updates = [{ update_id: 500, channel_post: channelPostMessage() }];
  const recovered = await extension.fetchItems(
    { ...context(), cursor: empty.nextCursor },
    identity,
    TOKEN,
  );
  assert.equal(recovered.items.length, 1);
  assert.equal(recovered.lossWindows?.length, 1);
  assert.equal(recovered.lossWindows?.[0]?.from.toISOString(), startedAt.toISOString());
  assert.equal(
    recovered.lossWindows?.[0]?.to.toISOString(),
    new Date(recoveredAt.getTime() - TELEGRAM_UPDATE_RETENTION_MS).toISOString(),
  );
  assert.equal(recovered.lossWindows?.[0]?.reason, TELEGRAM_LOSS_REASON);
});

test('the routing snapshots carried in the cursor stay bounded and keep the newest channel posts', async (t) => {
  const updates: TelegramUpdate[] = Array.from({ length: 250 }, (_, index) => ({
    update_id: 100 + index,
    channel_post: channelPostMessage(index + 1, {
      text: `Channel post number ${index + 1}`,
      entities: [],
    }),
  }));
  const fake = await startFakeTelegram(t, { updates });
  const extension = telegramExtension({
    apiBaseUrl: fake.server.origin,
    longPollTimeoutSeconds: 0,
    pageSize: 100,
    commandMessages: REQUIRED_COMMAND_MESSAGES,
  });
  const identity = await extension.deriveIdentity(context(), TOKEN);
  let cursor: string | undefined;
  for (let poll = 0; poll < 4; poll += 1) {
    const fetched = await extension.fetchItems(
      { ...context(), ...(cursor === undefined ? {} : { cursor }) },
      identity,
      TOKEN,
    );
    cursor = fetched.nextCursor;
  }
  const state = JSON.parse(cursor ?? '{}') as {
    posts: Record<string, unknown>;
    nextOffset: number;
  };
  assert.ok(Object.keys(state.posts).length <= 200);
  assert.equal(Object.keys(state.posts).length, 200);
  assert.ok(Object.hasOwn(state.posts, '-1001111:250'), 'the newest post snapshot survives');
  assert.equal(Object.hasOwn(state.posts, '-1001111:1'), false, 'the oldest snapshot is evicted');
  assert.equal(state.nextOffset, 350);
});

test('a mixed Telegram poll records and delivers direct comments by any author while excluded comments are dropped and logged', async (t) => {
  const fake = await startFakeTelegram(t, { updates: standardUpdates() });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const extension = localExtension(fake, () => clock.now());
  const registry = new ExtensionRegistry();
  registry.register(extension);
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const pipeline = pipelineFor({
    repo,
    clock,
    transport,
    registry,
    logger,
    mintOpaqueId: countingIds('opaque'),
  });

  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  assert.equal(account.identity.accountId, 'telegram:private:900');
  assert.equal(testCredentialCipher().decrypt(account.credential), TOKEN);

  const first = await pipeline.recordPoll(account.id);
  assert.equal(first.siloPosts, 1);
  assert.equal(first.updated, 0);
  assert.equal(first.created, 2, 'the direct human and direct bot comments become interactions');
  assert.equal(first.dropped, 4, 'the nested, deeper, thread-only, and bot-nested comments are discarded');
  assert.equal(first.suppressed, 0);
  const interactions = await repo.listInteractions(account.id);
  const siloPost = await repo.findSiloPostBySiloItem(account.id, 'channel-post:-1001111:10');
  assert.ok(siloPost !== undefined);
  assert.equal(siloPost.siloItemId, 'channel-post:-1001111:10');
  assert.equal(
    await repo.findSourcePageByInteraction(siloPost.id),
    undefined,
    'a channel post remains a silo post and creates no source page',
  );
  assert.equal(interactions.length, 2);
  const interaction = interactions.find((entry) => entry.siloItemId === 'comment:-1002222:501');
  const botInteraction = interactions.find((entry) => entry.siloItemId === 'comment:-1002222:503');
  assert.ok(interaction !== undefined && botInteraction !== undefined);
  assert.equal(interaction.type, 'in-reply-to');
  assert.equal(interaction.authorIdentity, 'telegram:private:501');
  assert.equal(botInteraction.type, 'in-reply-to');
  assert.equal(botInteraction.authorIdentity, 'telegram:private:900');
  assert.equal(botInteraction.body, 'A direct reply written by the bot itself.');
  const humanAuthor = await repo.findAuthorByNativeId('telegram', 'private:501');
  const botAuthor = await repo.findAuthorByNativeId('telegram', 'private:900');
  assert.ok(humanAuthor !== undefined && botAuthor !== undefined);
  assert.equal(interaction.authorId, humanAuthor.id);
  assert.equal(botAuthor.authorIdentity, 'telegram:private:900');
  assert.equal(botAuthor.displayName, 'Luigi');
  assert.equal(botAuthor.handle, '@luigi_test_bot');
  assert.equal(botInteraction.authorId, botAuthor.id);
  assert.equal(
    interactions.some((interaction) => interaction.authorIdentity === 'telegram:private:900'),
    true,
    'the direct bot comment is an ordinary stored interaction',
  );
  assert.equal(transport.requests.length, 2);
  assert.ok(transport.requests.every((request) => request.target === OWN_POST_URL));
  const page = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  assert.equal(page.opaqueId, 'opaque-1', 'excluded comments consume no opaque source-page identifier');
  const botPage = await repo.findSourcePageByInteraction(botInteraction.id);
  assert.ok(botPage !== undefined);
  assert.equal(botPage.opaqueId, 'opaque-2');
  const rendered = await pipeline.renderSourcePage(page.opaqueId);
  assert.equal(rendered?.statusCode, 200);
  assert.ok(hasElementWithClass(rendered?.html ?? '', 'u-in-reply-to'));
  assert.ok((rendered?.html ?? '').includes(OWN_POST_URL));
  const renderedBot = await pipeline.renderSourcePage(botPage.opaqueId);
  assert.equal(renderedBot?.statusCode, 200);
  assert.ok(hasElementWithClass(renderedBot?.html ?? '', 'u-in-reply-to'));
  assert.ok((renderedBot?.html ?? '').includes(OWN_POST_URL));
  assert.ok((renderedBot?.html ?? '').includes('A direct reply written by the bot itself.'));

  const excluded = ['502', '504', '505', '506'];
  for (const id of excluded) {
    assert.equal(
      await repo.findInteractionBySiloItem(account.id, `comment:-1002222:${id}`),
      undefined,
      `excluded comment ${id} has no durable interaction`,
    );
  }
  assert.equal(first.sourcePagesMinted.length, 2);
  assert.equal(first.sourcePagesMinted[0]?.opaqueId, 'opaque-1');
  assert.equal(first.sourcePagesMinted[1]?.opaqueId, 'opaque-2');
  assert.equal(first.targetsCreated.length, 2);
  assert.ok(first.targetsCreated.every((target) => target.targetUrl === OWN_POST_URL));
  assert.deepEqual(await repo.listDueAvatarJobs(clock.now()), [], 'no avatar job is created');

  const droppedLogs = logger.entries.filter(
    (entry) => entry.message === 'item classified as nothing',
  );
  assert.deepEqual(
    droppedLogs.map((entry) => (entry.data as { siloItemId: string }).siloItemId).sort(),
    excluded.map((id) => `comment:-1002222:${id}`).sort(),
  );
  for (const entry of droppedLogs) {
    const data = entry.data as Record<string, unknown>;
    assert.equal(entry.level, 'info');
    assert.equal(data.siloAccountId, account.id);
    assert.equal(data.extensionId, 'telegram');
    assert.equal(data.reason, 'the extension classified the item as nothing to propagate');
  }

  assert.deepEqual(pipeline.examinedWithoutWebmention(), []);
  const refusalLogs = logger.entries.filter(
    (entry) => entry.message === 'interaction produces no Webmention',
  );
  assert.equal(refusalLogs.length, 0);
  assert.deepEqual(
    [...new Set(fake.calls.map((call) => call.method))].sort(),
    ['getMe', 'getUpdates', 'setMyCommands'],
    'connect registers the private menu; without avatar storage the poll performs no photo lookup or file call, and never enumerates reactions or history',
  );
  assert.equal(fake.downloads.length, 0);
  const requestsBeforeStoredRender = fake.calls.length;
  assert.equal(
    await extension.fetchItem(
      context(),
      account.identity,
      siloItemId('comment:-1002222:501'),
      TOKEN,
    ).then((result) => result.kind),
    'unavailable',
  );
  assert.equal(fake.calls.length, requestsBeforeStoredRender);
  const firstPage = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(firstPage !== undefined);
  const renderedAgain = await pipeline.renderSourcePage(firstPage.opaqueId);
  assert.equal(renderedAgain?.statusCode, 200);
  assert.equal(fake.calls.length, requestsBeforeStoredRender, 'rendering does not fetch the Bot API');

  const transportBeforeQuiet = transport.requests.length;
  const second = await pipeline.recordPoll(account.id);
  assert.equal(second.created, 0);
  assert.equal(second.updated, 0);
  assert.equal(transport.requests.length, transportBeforeQuiet);
});

test('Telegram admits direct bot-authored comments with text, caption or no content and drops nested, deeper and thread-only bot comments', async (t) => {
  const botComments = botCommentFixture({ includeDeeperReply: true });
  const fake = await startFakeTelegram(t, { updates: botComments.updates });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const { repo, transport, logger, pipeline, account } = await telegramPipelineHarness(
    fake,
    clock,
  );
  assert.deepEqual(await pipeline.blocklist.list(), [], 'no blocklist entry is seeded');

  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.siloPosts, 1);
  assert.equal(poll.created, 3, 'the bot text, caption and contentless photo comments become interactions');
  assert.equal(poll.dropped, 3, 'nested, deeper and thread-only comments are dropped');
  assert.equal(poll.suppressed, 0);
  assert.equal(poll.sourcePagesMinted.length, 3);
  assert.equal(poll.targetsCreated.length, 3);
  assert.equal(transport.requests.length, 3);
  assert.ok(transport.requests.every((request) => request.target === OWN_POST_URL));

  const interactions = await repo.listInteractions(account.id);
  const siloPost = await repo.findSiloPostBySiloItem(account.id, 'channel-post:-1001111:10');
  assert.ok(siloPost !== undefined);
  assert.equal(siloPost.siloItemId, 'channel-post:-1001111:10');
  assert.equal(await repo.findSourcePageByInteraction(siloPost.id), undefined);
  assert.deepEqual(
    interactions.map((entry) => entry.siloItemId).sort(),
    ['comment:-1002222:503', 'comment:-1002222:504', 'comment:-1002222:508'],
  );
  const author = await repo.findAuthorByNativeId('telegram', 'private:900');
  assert.ok(author !== undefined, 'the bot has an ordinary author record');
  assert.equal(author.authorIdentity, 'telegram:private:900');
  assert.equal(author.displayName, 'Luigi');
  assert.equal(author.handle, '@luigi_test_bot');
  assert.equal((await repo.listAuthors()).length, 1, 'both bot comments share one author record');

  const expectedBodies = new Map([
    ['comment:-1002222:503', botComments.text],
    ['comment:-1002222:504', botComments.caption],
    ['comment:-1002222:508', ''],
  ]);
  for (const interaction of interactions) {
    assert.equal(interaction.type, 'in-reply-to');
    assert.equal(interaction.authorIdentity, 'telegram:private:900');
    assert.equal(interaction.authorId, author.id);
    assert.equal(interaction.body, expectedBodies.get(interaction.siloItemId));
    const page = await repo.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    assert.equal(page.state, 'live');
    assert.deepEqual(
      (await repo.listTargets(page.id)).map((target) => target.targetUrl),
      [OWN_POST_URL],
    );
    const rendered = await pipeline.renderSourcePage(page.opaqueId);
    assert.equal(rendered?.statusCode, 200);
    assert.ok(hasElementWithClass(rendered?.html ?? '', 'u-in-reply-to'));
    assert.ok((rendered?.html ?? '').includes(interaction.body));
    if (interaction.siloItemId === 'comment:-1002222:508') {
      assert.ok(rendered?.html.includes('<div class="e-content"></div>'));
    }
  }

  for (const excluded of ['505', '506', '507']) {
    assert.equal(
      await repo.findInteractionBySiloItem(account.id, `comment:-1002222:${excluded}`),
      undefined,
      `excluded bot comment ${excluded} has no interaction or page`,
    );
  }
  assert.deepEqual(pipeline.examinedWithoutWebmention(), []);
  const dropLogs = logger.entries
    .filter((entry) => entry.message === 'item classified as nothing')
    .map((entry) => (entry.data as { siloItemId: string }).siloItemId)
    .sort();
  assert.deepEqual(dropLogs, [
    'comment:-1002222:505',
    'comment:-1002222:506',
    'comment:-1002222:507',
  ]);
  assert.equal(
    logger.entries.some((entry) => entry.message === 'interaction produces no Webmention'),
    false,
  );
  assert.deepEqual(
    [...new Set(fake.calls.map((call) => call.method))].sort(),
    ['getMe', 'getUpdates', 'setMyCommands'],
    'connect registers the private menu; without avatar storage no photo or file lookup happens for the bot comment',
  );
});

test('a bot-authored Telegram direct comment resolves the bot avatar through the ordinary lookup and renders it on its source page', async (t) => {
  const botBytes = pngBytes(91);
  const fake = await startFakeTelegram(t, { updates: botCommentFixture().updates });
  addUserPhoto(fake, BOT.id, [
    {
      fileId: 'bot-profile-photo',
      filePath: 'photos/bot_avatar.png',
      bytes: botBytes,
      width: 640,
      height: 640,
    },
  ]);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const uploader = new FakeAvatarUploader();
  const { repo, transport, logger, pipeline, account } = await telegramPipelineHarness(
    fake,
    clock,
    { avatarStorage: uploader },
  );

  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.siloPosts, 1);
  assert.equal(poll.created, 3, 'the bot text, caption and contentless photo comments become interactions');
  assert.equal(poll.dropped, 2, 'nested and thread-only bot comments are dropped');
  assert.equal(poll.suppressed, 0);
  assert.equal(transport.requests.length, 3);

  const botAuthor = await repo.findAuthorByNativeId('telegram', 'private:900');
  assert.ok(botAuthor !== undefined, 'the bot has an ordinary author record');
  assert.equal(botAuthor.authorIdentity, 'telegram:private:900');
  assert.equal(botAuthor.displayName, 'Luigi');
  const interactions = await repo.listInteractions(account.id);
  assert.deepEqual(
    interactions.map((entry) => entry.siloItemId).sort(),
    ['comment:-1002222:503', 'comment:-1002222:504', 'comment:-1002222:508'],
  );
  for (const interaction of interactions) {
    assert.equal(interaction.type, 'in-reply-to');
    assert.equal(interaction.authorIdentity, 'telegram:private:900');
    assert.equal(interaction.authorId, botAuthor.id);
  }
  for (const excluded of ['505', '507']) {
    assert.equal(
      await repo.findInteractionBySiloItem(account.id, `comment:-1002222:${excluded}`),
      undefined,
      `excluded bot comment ${excluded} has no interaction or avatar work`,
    );
  }

  assert.deepEqual(
    fake.calls
      .filter((call) => call.method === 'getUserProfilePhotos')
      .map((call) => call.params.get('user_id')),
    ['900'],
    'the direct bot comment resolves the bot profile photo once through the ordinary lookup',
  );
  assert.deepEqual(
    fake.calls.filter((call) => call.method === 'getFile').map((call) => call.params.get('file_id')),
    ['bot-profile-photo'],
  );
  assert.deepEqual(
    fake.downloads.map((call) => call.filePath),
    ['photos/bot_avatar.png'],
  );
  const job = await repo.getAvatarJob(botAuthor.id);
  assert.ok(job !== undefined, 'the bot author owns one ordinary avatar job');
  assert.equal(job.mode, 'upload');
  assert.equal(job.mediaType, 'image/png');
  assert.deepEqual(Buffer.from(job.bytes ?? []), Buffer.from(botBytes));

  const upload = await pipeline.runAvatarJobs();
  assert.equal(upload.succeeded, 1);
  assert.equal(upload.failed, 0);
  assert.equal(uploader.uploads.length, 1, 'the bot avatar is uploaded once for every page');
  assert.deepEqual(Buffer.from(uploader.uploads[0]!.bytes), Buffer.from(botBytes));
  assert.equal(await repo.getAvatarJob(botAuthor.id), undefined);
  for (const interaction of interactions) {
    const stored = await repo.getInteraction(interaction.id);
    assert.ok(stored?.authorAvatarUrl !== undefined);
    const page = await repo.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    const rendered = await pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.ok(
      rendered.html.includes(`<img class="u-photo" src="${stored.authorAvatarUrl}" alt="">`),
      'the source page renders the stored bot avatar',
    );
    assert.ok(rendered.html.includes('Luigi</a>'));
  }
  assert.equal(transport.requests.length, 3, 'avatar lookup and upload never redeliver the Webmentions');
  const allLogs = JSON.stringify(logger.entries);
  assert.equal(allLogs.includes(TOKEN), false);
  assert.equal(allLogs.includes('/file/bot'), false);
});

test('Telegram blocklist entries for the bot and personal identities suppress only new comments in their own channel scope', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, channel_post: secondChannelPostMessage() },
      { update_id: 103, message: directCommentMessage(503, { from: BOT }) },
      { update_id: 104, message: directCommentMessage(510, { from: USER_PERSONAL }) },
      { update_id: 105, message: secondChannelCommentMessage(520, { from: BOT }) },
      { update_id: 106, message: secondChannelCommentMessage(521, { from: USER_PERSONAL }) },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const { repo, transport, logger, pipeline, account } = await telegramPipelineHarness(
    fake,
    clock,
  );
  await pipeline.blocklist.add({
    scope: 'telegram:channel:-1001111',
    authorIdentity: 'telegram:private:900',
  });

  const first = await pipeline.recordPoll(account.id);
  assert.equal(first.siloPosts, 2);
  assert.equal(first.created, 3, 'the personal comment in channel one and both comments in channel two are admitted');
  assert.equal(first.suppressed, 1, 'only the bot comment in channel one is blocklisted');
  assert.equal(first.dropped, 0);
  assert.equal(first.sourcePagesMinted.length, 3);
  assert.equal(first.targetsCreated.length, 3);
  assert.equal(transport.requests.length, 3);
  assert.deepEqual(
    transport.requests.map((request) => request.target).sort(),
    [OWN_POST_URL, SECOND_OWN_POST_URL, SECOND_OWN_POST_URL].sort(),
  );
  const admissions = await repo.listInteractions(account.id);
  assert.deepEqual(
    admissions.map((entry) => entry.siloItemId).sort(),
    ['comment:-1002222:510', 'comment:-1002222:520', 'comment:-1002222:521'],
  );
  const secondChannelBot = admissions.find((entry) => entry.siloItemId === 'comment:-1002222:520');
  assert.ok(secondChannelBot !== undefined);
  assert.equal(secondChannelBot.authorIdentity, 'telegram:private:900');
  assert.equal(secondChannelBot.type, 'in-reply-to');
  const secondChannelBotPage = await repo.findSourcePageByInteraction(secondChannelBot.id);
  assert.ok(secondChannelBotPage !== undefined);
  assert.deepEqual(
    (await repo.listTargets(secondChannelBotPage.id)).map((target) => target.targetUrl),
    [SECOND_OWN_POST_URL],
  );
  assert.equal(
    await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:503'),
    undefined,
  );

  let examined = pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 1);
  assert.equal(examined[0]?.siloItemId, 'comment:-1002222:503');
  assert.equal(examined[0]?.authorIdentity, 'telegram:private:900');
  assert.equal(examined[0]?.reason, 'author is blocklisted for this channel');
  assert.equal(examined[0]?.channelScope, 'telegram:channel:-1001111');
  const refusalLogs = () =>
    logger.entries.filter((entry) => entry.message === 'interaction produces no Webmention');
  assert.equal(refusalLogs().length, 1);
  const firstRefusal = refusalLogs()[0]?.data as Record<string, unknown>;
  assert.equal(firstRefusal.siloItemId, 'comment:-1002222:503');
  assert.equal(firstRefusal.authorIdentity, 'telegram:private:900');
  assert.equal(firstRefusal.reason, 'author is blocklisted for this channel');
  assert.equal(firstRefusal.channelScope, 'telegram:channel:-1001111');
  assert.equal(JSON.stringify(examined).includes('own action'), false);
  assert.equal(JSON.stringify(logger.entries).includes('own action'), false);

  // Listing the user's personal numeric identity makes that author independent
  // of the bot identity in the same channel scope.
  await pipeline.blocklist.add({
    scope: 'telegram:channel:-1001111',
    authorIdentity: 'telegram:private:777',
  });
  fake.state.updates.push(
    { update_id: 107, message: directCommentMessage(511, { from: BOT }) },
    { update_id: 108, message: directCommentMessage(512, { from: USER_PERSONAL }) },
    { update_id: 109, message: secondChannelCommentMessage(522, { from: BOT }) },
    { update_id: 110, message: secondChannelCommentMessage(523, { from: USER_PERSONAL }) },
  );
  const second = await pipeline.recordPoll(account.id);
  assert.equal(second.siloPosts, 0);
  assert.equal(second.created, 2, 'both comments in the other channel scope are still admitted');
  assert.equal(second.suppressed, 2, 'both listed identities are suppressed in channel one');
  assert.equal(second.sourcePagesMinted.length, 2);
  assert.equal(second.targetsCreated.length, 2);
  assert.equal(transport.requests.length, 5);
  assert.ok(
    transport.requests.slice(3).every((request) => request.target === SECOND_OWN_POST_URL),
  );
  const afterSecond = await repo.listInteractions(account.id);
  assert.deepEqual(
    afterSecond.map((entry) => entry.siloItemId).sort(),
    [
      'comment:-1002222:510',
      'comment:-1002222:520',
      'comment:-1002222:521',
      'comment:-1002222:522',
      'comment:-1002222:523',
    ],
  );
  for (const id of ['503', '511', '512']) {
    assert.equal(
      await repo.findInteractionBySiloItem(account.id, `comment:-1002222:${id}`),
      undefined,
      `blocklisted comment ${id} has no interaction`,
    );
  }
  examined = pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 3);
  for (const [id, authorIdentity] of [
    ['comment:-1002222:511', 'telegram:private:900'],
    ['comment:-1002222:512', 'telegram:private:777'],
  ] as const) {
    const entry = examined.find((item) => item.siloItemId === id);
    assert.ok(entry !== undefined);
    assert.equal(entry.authorIdentity, authorIdentity);
    assert.equal(entry.reason, 'author is blocklisted for this channel');
    assert.equal(entry.channelScope, 'telegram:channel:-1001111');
  }
  assert.equal(refusalLogs().length, 3);
  assert.equal(JSON.stringify(examined).includes('own action'), false);
  assert.equal(JSON.stringify(logger.entries).includes('own action'), false);
});

test('a stored Telegram bot blocklist entry survives reopening SQLite and suppresses a new bot comment with no record, page, target, author or delivery', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [{ update_id: 101, channel_post: channelPostMessage() }],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const directory = mkdtempSync(join(tmpdir(), 'luigi-telegram-blocklist-'));
  const newId = countingIds('rec');
  let repo = new SqliteRepository({
    dataDirectory: directory,
    clock,
    newId,
  });
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const mintOpaqueId = countingIds('opaque');
  t.after(async () => {
    await repo.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const registry = new ExtensionRegistry();
  registry.register(localExtension(fake, () => clock.now()));
  let pipeline = pipelineFor({ repo, clock, transport, registry, logger, mintOpaqueId });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const saved = await pipeline.blocklist.add({
    scope: 'telegram:channel:-1001111',
    authorIdentity: 'telegram:private:900',
  });
  const initial = await pipeline.recordPoll(account.id);
  assert.equal(initial.siloPosts, 1);
  assert.equal(initial.created, 0);
  assert.equal(initial.suppressed, 0);
  await repo.close();

  repo = new SqliteRepository({
    dataDirectory: directory,
    clock,
    newId,
  });
  const restartedRegistry = new ExtensionRegistry();
  restartedRegistry.register(localExtension(fake, () => clock.now()));
  pipeline = pipelineFor({
    repo,
    clock,
    transport,
    registry: restartedRegistry,
    logger,
    mintOpaqueId,
  });
  assert.deepEqual(await pipeline.blocklist.list(), [saved]);

  fake.state.updates.push(
    { update_id: 102, message: directCommentMessage(503, { from: BOT }) },
    { update_id: 103, message: directCommentMessage(510, { from: USER_PERSONAL }) },
  );
  const afterReopen = await pipeline.recordPoll(account.id);
  assert.equal(afterReopen.siloPosts, 0);
  assert.equal(afterReopen.created, 1, 'the personal comment is admitted');
  assert.equal(afterReopen.suppressed, 1, 'the bot comment is still refused by the stored entry');
  assert.equal(afterReopen.sourcePagesMinted.length, 1);
  assert.equal(afterReopen.targetsCreated.length, 1);
  assert.equal(transport.requests.length, 1);
  assert.equal(transport.requests[0]?.target, OWN_POST_URL);
  assert.equal(
    await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:503'),
    undefined,
  );
  const personal = await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:510');
  assert.ok(personal !== undefined);
  assert.equal(personal.authorIdentity, 'telegram:private:777');
  assert.deepEqual(
    (await repo.listAuthors()).map((author) => [author.authorNativeId, author.authorIdentity]),
    [['private:777', 'telegram:private:777']],
    'the blocked bot observation creates no author record',
  );
  assert.equal(await repo.findAuthorByNativeId('telegram', 'private:900'), undefined);
  assert.deepEqual(await repo.listDueAvatarJobs(clock.now()), [], 'no avatar job is created');
  const examined = pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 1);
  assert.equal(examined[0]?.siloItemId, 'comment:-1002222:503');
  assert.equal(examined[0]?.authorIdentity, 'telegram:private:900');
  assert.equal(examined[0]?.reason, 'author is blocklisted for this channel');
  assert.equal(examined[0]?.channelScope, 'telegram:channel:-1001111');
  const refusalLogs = logger.entries.filter(
    (entry) => entry.message === 'interaction produces no Webmention',
  );
  assert.equal(refusalLogs.length, 1);
  const refusal = refusalLogs[0]?.data as Record<string, unknown>;
  assert.equal(refusal.siloItemId, 'comment:-1002222:503');
  assert.equal(refusal.authorIdentity, 'telegram:private:900');
  assert.equal(refusal.reason, 'author is blocklisted for this channel');
  assert.equal(refusal.channelScope, 'telegram:channel:-1001111');
  assert.equal(JSON.stringify(examined).includes('own action'), false);
  assert.equal(JSON.stringify(logger.entries).includes('own action'), false);

  // Listing the personal identity affects only later personal observations;
  // the interaction recorded before the entry stays untouched.
  await pipeline.blocklist.add({
    scope: 'telegram:channel:-1001111',
    authorIdentity: 'telegram:private:777',
  });
  fake.state.updates.push({
    update_id: 104,
    message: directCommentMessage(511, { from: USER_PERSONAL }),
  });
  const personalBlocked = await pipeline.recordPoll(account.id);
  assert.equal(personalBlocked.created, 0);
  assert.equal(personalBlocked.suppressed, 1);
  assert.equal(personalBlocked.sourcePagesMinted.length, 0);
  assert.equal(transport.requests.length, 1);
  assert.equal(
    await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:511'),
    undefined,
  );
  assert.deepEqual(
    await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:510'),
    personal,
  );
});

test('a replay of the same comment updates nothing and sends nothing twice', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: directCommentMessage() },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const extension = localExtension(fake, () => clock.now());
  const registry = new ExtensionRegistry();
  registry.register(extension);
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const transport = new ScriptedTransport();
  const pipeline = pipelineFor({ repo, clock, transport, registry });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const first = await pipeline.recordPoll(account.id);
  assert.equal(first.created, 1);
  assert.equal(transport.requests.length, 1);

  fake.state.updates.push({
    update_id: 103,
    message: directCommentMessage(501),
  });
  const second = await pipeline.recordPoll(account.id);
  assert.equal(second.created, 0);
  assert.equal(second.updated, 0);
  assert.equal((await repo.listInteractions(account.id)).length, 1);
  assert.equal(transport.requests.length, 1);
});

test('a mapping import promotes a targetless comment on its channel-post URL even when the post links nowhere on the own site', async (t) => {
  const plainPost = channelPostMessage(10, {
    text: 'A channel post with no own-site link in it.',
    entities: [],
  });
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: plainPost },
      { update_id: 102, message: directCommentMessage() },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const extension = localExtension(fake, () => clock.now());
  const registry = new ExtensionRegistry();
  registry.register(extension);
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const transport = new ScriptedTransport();
  const pipeline = pipelineFor({ repo, clock, transport, registry });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const first = await pipeline.recordPoll(account.id);
  assert.equal(first.created, 1);
  assert.equal(transport.requests.length, 0, 'no own-site link means no target yet');

  await pipeline.importSyndicationMappings([
    {
      siloCopyUrl: 'https://t.me/own_channel/10',
      ownSiteUrl: 'https://own.example/posts/mapped',
    },
  ]);
  const interaction = (await repo.listInteractions(account.id))[0];
  assert.ok(interaction !== undefined);
  const page = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined, 'the import promotes the targetless interaction');
  assert.equal(page.state, 'live');
  const [firstTarget] = await repo.listTargets(page.id);
  assert.equal(firstTarget?.targetUrl, 'https://own.example/posts/mapped');
  assert.equal(firstTarget?.state, 'sent');
  assert.equal(firstTarget?.attempts, 1);
  assert.equal(transport.requests.length, 1);
  assert.equal(transport.requests[0]?.target, 'https://own.example/posts/mapped');

  // A later edit re-notifies the one existing target and keeps the same page
  // URL and target row.
  fake.state.updates.push({
    update_id: 103,
    edited_message: {
      ...directCommentMessage(),
      text: 'Edited after the mapping import.',
      entities: [],
      date: 1_010,
    },
  });
  const promoted = await pipeline.recordPoll(account.id);
  assert.equal(promoted.updated, 1);
  assert.deepEqual(promoted.sourcePagesMinted, []);
  assert.equal(transport.requests.length, 2);
  assert.equal(transport.requests[0]?.target, 'https://own.example/posts/mapped');
  const afterEdit = await repo.findSourcePageByInteraction(interaction.id);
  assert.equal(afterEdit?.opaqueId, page.opaqueId);
  const targets = await repo.listTargets(page.id);
  assert.equal(targets.length, 1);
  assert.equal(targets[0]?.id, firstTarget?.id);
  assert.equal(targets[0]?.targetUrl, 'https://own.example/posts/mapped');
  assert.equal(targets[0]?.state, 'sent');
  assert.equal(targets[0]?.attempts, 2);
});

test('a restart resumes from the persisted update offset and processes only updates that were not already handled', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: directCommentMessage() },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const directory = mkdtempSync(join(tmpdir(), 'luigi-telegram-restart-'));
  let repo = new SqliteRepository({ dataDirectory: directory, clock, newId: countingIds('rec') });
  const transport = new ScriptedTransport();
  const mintOpaqueId = countingIds('opaque');
  t.after(async () => {
    await repo.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const registry = new ExtensionRegistry();
  registry.register(localExtension(fake, () => clock.now()));
  let pipeline = pipelineFor({ repo, clock, transport, registry, mintOpaqueId });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const first = await pipeline.recordPoll(account.id);
  assert.equal(first.created, 1);
  assert.equal(transport.requests.length, 1);
  const cursor = (await repo.getSiloAccount(account.id))?.cursor ?? '';
  assert.equal(JSON.parse(cursor).nextOffset, 103);

  await repo.close();
  repo = new SqliteRepository({ dataDirectory: directory, clock, newId: countingIds('rec') });
  const restartedRegistry = new ExtensionRegistry();
  restartedRegistry.register(localExtension(fake, () => clock.now()));
  pipeline = pipelineFor({ repo, clock, transport, registry: restartedRegistry, mintOpaqueId });

  const quiet = await pipeline.recordPoll(account.id);
  assert.equal(quiet.created, 0);
  assert.equal(transport.requests.length, 1, 'already processed updates are not replayed');
  assert.equal(fake.calls.at(-1)?.method, 'getUpdates');
  assert.equal(fake.calls.at(-1)?.params.get('offset'), '103');

  fake.state.updates.push({ update_id: 103, message: directCommentMessage(505) });
  const resumed = await pipeline.recordPoll(account.id);
  assert.equal(resumed.created, 1);
  assert.equal(transport.requests.length, 2);
  const resumedUpdateCalls = fake.calls.filter((call) => call.method === 'getUpdates');
  assert.equal(resumedUpdateCalls.at(-1)?.params.get('offset'), '103');
  assert.equal(JSON.parse((await repo.getSiloAccount(account.id))?.cursor ?? '{}').nextOffset, 104);
});

test('an outage longer than retention records a loss window that survives restart and is visible on the account page and API', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: directCommentMessage() },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const directory = mkdtempSync(join(tmpdir(), 'luigi-telegram-outage-'));
  let repo = new SqliteRepository({ dataDirectory: directory, clock, newId: countingIds('rec') });
  let http: LuigiHttpServer | undefined;
  t.after(async () => {
    await http?.close();
    await repo.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const registry = new ExtensionRegistry();
  registry.register(localExtension(fake, () => clock.now()));
  const transport = new ScriptedTransport();
  let pipeline = pipelineFor({ repo, clock, transport, registry });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const first = await pipeline.recordPoll(account.id);
  assert.equal(first.created, 1);
  assert.equal((await repo.getSiloAccount(account.id))?.lossWindows, undefined);

  const previousPoll = clock.now();
  clock.advance(TELEGRAM_UPDATE_RETENTION_MS + 60 * 60 * 1_000);
  const recoveredAt = clock.now();
  // The server discarded the old queue; the next surviving update has a jumped id.
  fake.state.updates = [{ update_id: 200, message: directCommentMessage(506) }];
  const recovered = await pipeline.recordPoll(account.id);
  assert.equal(recovered.created, 1);
  const afterRecovery = await repo.getSiloAccount(account.id);
  assert.equal(afterRecovery?.lossWindows?.length, 1);
  const [loss] = afterRecovery?.lossWindows ?? [];
  assert.ok(loss !== undefined);
  assert.equal(loss.from.toISOString(), previousPoll.toISOString());
  const lostUntil = new Date(recoveredAt.getTime() - TELEGRAM_UPDATE_RETENTION_MS);
  assert.equal(loss.to.toISOString(), lostUntil.toISOString());
  assert.ok(
    loss.to.getTime() < recoveredAt.getTime(),
    'updates Telegram retained for the recovery poll are outside the loss window',
  );
  assert.equal(loss.reason, TELEGRAM_LOSS_REASON);

  let localBaseUrl = '';
  const admin = new AdminSurface({
    pipeline,
    repository: repo,
    registry,
    token: 'telegram-admin-token',
    ownSites: ['own.example'],
    localBaseUrl: () => localBaseUrl,
  });
  http = new LuigiHttpServer({
    pipeline,
    host: '127.0.0.1',
    port: 0,
    admin,
  });
  const bound = await http.start();
  localBaseUrl = `http://127.0.0.1:${bound.port}`;
  const entry = await fetch(
    `${localBaseUrl}/admin?token=${encodeURIComponent('telegram-admin-token')}`,
    { redirect: 'manual' },
  );
  assert.equal(entry.status, 302);
  const cookie = (entry.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const page = await fetch(`${localBaseUrl}/admin`, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /data-accounts-root/);
  assert.match(html, /\/admin\/client\/accounts\.js/);
  assert.equal(html.includes(TELEGRAM_LOSS_REASON), false, 'the shell carries no account data');
  const listed = await fetch(`${localBaseUrl}/admin/api/silo-accounts`, {
    headers: { authorization: 'Bearer telegram-admin-token' },
  });
  assert.equal(listed.status, 200);
  const payload = (await listed.json()) as {
    items: {
      identity: { accountId: string; displayName: string };
      lossWindows?: { from: string; to: string; reason: string }[];
    }[];
  };
  assert.equal(payload.items[0]?.identity.accountId, 'telegram:private:900');
  assert.deepEqual(payload.items[0]?.lossWindows, [
    {
      from: previousPoll.toISOString(),
      to: lostUntil.toISOString(),
      reason: TELEGRAM_LOSS_REASON,
    },
  ]);
  const beforeNext = (await repo.getSiloAccount(account.id))?.lossWindows?.length;
  clock.advance(TELEGRAM_POLL_BOUNDS.minMs);
  await pipeline.recordPoll(account.id);
  assert.equal((await repo.getSiloAccount(account.id))?.lossWindows?.length, beforeNext);

  await http.close();
  http = undefined;
  await repo.close();
  repo = new SqliteRepository({ dataDirectory: directory, clock, newId: countingIds('rec') });
  const persisted = await repo.getSiloAccount(account.id);
  assert.deepEqual(persisted?.lossWindows, afterRecovery?.lossWindows);
  const restarted = pipelineFor({ repo, clock, transport, registry });
  assert.equal(await restarted.deliverPending().then((run) => run.attempted), 0);
});

test('a rate limit backs the Telegram account off and a revoked token disables it', async (t) => {
  const fake = await startFakeTelegram(t);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const extension = localExtension(fake, () => clock.now());
  const registry = new ExtensionRegistry();
  registry.register(extension);
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const transport = new ScriptedTransport();
  const pipeline = pipelineFor({ repo, clock, transport, registry });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const scheduler = new PollScheduler({
    repo,
    registry,
    clock,
    poll: (id) => pipeline.recordPoll(id),
    random: () => 0.5,
  });

  const first = await scheduler.tick(clock.now());
  assert.equal(first.runs[0]?.outcome, 'quiet');
  const firstInterval = TELEGRAM_POLL_BOUNDS.minMs;
  const afterFirst = await repo.getSiloAccount(account.id);
  assert.equal(
    afterFirst?.pollIntervalMs,
    firstInterval,
    'a quiet long poll stays at the floor while it is listening',
  );
  assert.ok(afterFirst?.nextPollAt !== undefined);

  fake.state.forcedError = {
    method: 'getUpdates',
    status: 429,
    body: {
      ok: false,
      error_code: 429,
      description: 'Too Many Requests: retry after 30',
      parameters: { retry_after: 30 },
    },
    remaining: 1,
  };
  clock.set(afterFirst.nextPollAt);
  const rateLimited = await scheduler.tick(clock.now());
  assert.equal(rateLimited.runs[0]?.outcome, 'rate-limited');
  const afterLimit = await repo.getSiloAccount(account.id);
  assert.equal(afterLimit?.pollIntervalMs, 30_000);
  assert.equal(afterLimit?.disabledAt, undefined);
  assert.ok(afterLimit?.nextPollAt !== undefined);

  clock.set(afterLimit.nextPollAt);
  fake.state.rejectToken = true;
  const revoked = await scheduler.tick(clock.now());
  assert.equal(revoked.runs[0]?.outcome, 'disabled');
  const disabled = await repo.getSiloAccount(account.id);
  assert.ok(disabled?.disabledAt !== undefined);
  assert.match(disabled?.disabledReason ?? '', /401/);
  const callsBefore = fake.calls.length;
  clock.advance(10 * 60_000);
  const afterDisabled = await scheduler.tick(clock.now());
  assert.equal(afterDisabled.runs.length, 0);
  assert.equal(fake.calls.length, callsBefore);
});

test('Telegram long polling re-arms promptly after a quiet poll so a private command is answered', async (t) => {
  const fake = await startFakeTelegram(t);
  const clock = new FakeClock('2026-01-04T00:00:00.000Z');
  const extension = localExtension(fake, () => clock.now());
  const registry = new ExtensionRegistry();
  registry.register(extension);
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const transport = new ScriptedTransport();
  const pipeline = pipelineFor({ repo, clock, transport, registry });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const scheduler = new PollScheduler({
    repo,
    registry,
    clock,
    poll: (id) => pipeline.recordPoll(id),
    random: () => 0.5,
  });

  const quiet = await scheduler.tick(clock.now());
  assert.equal(quiet.runs[0]?.outcome, 'quiet');
  const afterQuiet = await repo.getSiloAccount(account.id);
  assert.ok(afterQuiet?.nextPollAt !== undefined);
  assert.ok(
    afterQuiet.nextPollAt.getTime() - clock.now().getTime() <= 2_500,
    `a quiet Telegram long poll must re-arm within one short gap, scheduler chose ${afterQuiet.nextPollAt?.toISOString()}`,
  );

  fake.state.updates.push({
    update_id: 1,
    message: {
      message_id: 801,
      date: 1_100,
      chat: { id: 501, type: 'private' },
      from: BOB,
      text: '/help',
    },
  });
  clock.set(afterQuiet.nextPollAt);
  const answered = await scheduler.tick(clock.now());
  assert.equal(answered.runs[0]?.outcome, 'quiet');
  const sends = fake.calls.filter((call) => call.method === 'sendMessage');
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.params.get('chat_id'), '501');
  assert.equal(sends[0]?.params.get('text'), REQUIRED_COMMAND_MESSAGES.default.helpText);
});

test('the CLI connects a Telegram bot through the declared paste-bot-token flow and shows the group/admin instructions before reading the token', async (t) => {
  const fake = await startFakeTelegram(t);
  const directory = mkdtempSync(join(tmpdir(), 'luigi-telegram-cli-'));
  const dataDirectory = join(directory, 'data');
  const adminToken = 'telegram-cli-management-token';
  const registry = new ExtensionRegistry();
  registry.register(
    telegramExtension({
      apiBaseUrl: fake.server.origin,
      longPollTimeoutSeconds: 0,
      commandMessages: REQUIRED_COMMAND_MESSAGES,
    }),
  );
  const service = await startService({
    config: parseConfiguration(
      JSON.stringify({
        ownSites: ['own.example'],
        publicUrl: 'https://luigi.example',
        dataDir: dataDirectory,
        listen: '127.0.0.1:0',
        extensions: REQUIRED_EXTENSIONS,
      }),
      { baseDir: directory, env: adminEnvironment(adminToken) },
    ),
    credentialCipher: testCredentialCipher(),
    registry,
    transport: new ScriptedTransport(),
    fetch: globalThis.fetch,
    deliveryIntervalMs: 1_000,
  });
  t.after(async () => {
    await service.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  const clientConfigPath = join(directory, 'client.json');
  writeFileSync(
    clientConfigPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://luigi.example',
      dataDir: dataDirectory,
      listen: `127.0.0.1:${service.address.port}`,
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );

  let stdout = '';
  let stderr = '';
  const code = await runCli(['connect', 'telegram', '--config', clientConfigPath], {
    cwd: directory,
    env: serviceEnvironment(adminToken),
    stdin: `${TOKEN}\n`,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  assert.equal(code, 0, stderr);
  assert.match(stdout, /Telegram bot token/);
  assert.match(stdout, /channel/i);
  assert.match(stdout, /linked discussion group/i);
  assert.match(stdout, /administrator/i);
  assert.match(stdout, /member/i);
  assert.match(stdout, /https:\/\/t\.me\/BotFather/);
  assert.ok(stdout.indexOf('https://t.me/BotFather') < stdout.indexOf('Telegram bot token:'));
  assert.match(stdout, /connected telegram telegram:private:900/);

  const [account] = await service.repository.listSiloAccounts();
  assert.ok(account !== undefined);
  assert.equal(account.extensionId, 'telegram');
  assert.equal(account.identity.accountId, 'telegram:private:900');
  assert.equal(account.identity.displayName, '@luigi_test_bot');
  assert.equal(testCredentialCipher().decrypt(account.credential), TOKEN);
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if ((await service.repository.getSiloAccount(account.id))?.lastPolledAt !== undefined) break;
    await delay(10);
  }
  assert.ok((await service.repository.getSiloAccount(account.id))?.lastPolledAt !== undefined);
  assert.ok(fake.calls.some((call) => call.method === 'getUpdates'));

  let oldStdout = '';
  let oldStderr = '';
  const oldCode = await runCli(
    ['disconnect', 'telegram:900', '--config', clientConfigPath],
    {
      cwd: directory,
      env: serviceEnvironment(adminToken),
      stdout: (text) => {
        oldStdout += text;
      },
      stderr: (text) => {
        oldStderr += text;
      },
    },
  );
  assert.equal(oldCode, 1);
  assert.equal(oldStdout, '');
  assert.equal(oldStderr, 'luigi: no silo account matches telegram:900\n');
  const stillConnected = await service.repository.getSiloAccount(account.id);
  assert.equal(
    stillConnected?.disabledAt,
    undefined,
    'the old numeric identity selects no account',
  );
  assert.equal(stillConnected?.credential, account.credential);

  let disconnectStdout = '';
  let disconnectStderr = '';
  const disconnectCode = await runCli(
    ['disconnect', 'telegram:private:900', '--config', clientConfigPath],
    {
      cwd: directory,
      env: serviceEnvironment(adminToken),
      stdout: (text) => {
        disconnectStdout += text;
      },
      stderr: (text) => {
        disconnectStderr += text;
      },
    },
  );
  assert.equal(disconnectCode, 0, disconnectStderr);
  assert.equal(
    disconnectStdout,
    `disconnected telegram telegram:private:900 (@luigi_test_bot, account ${account.id})\n`,
  );
  const disconnected = await service.repository.getSiloAccount(account.id);
  assert.equal(disconnected?.credential, '');
  assert.ok(disconnected?.disabledAt instanceof Date);
});

// -- ticket 04: author profiles and avatars ----------------------------------

class FakeAvatarUploader implements AvatarUploader {
  readonly uploads: AvatarUploadInput[] = [];
  readonly #base: string;

  constructor(base = 'https://bucket-eo.hollisdevhub.com/avatars') {
    this.#base = base;
  }

  publicUrl(key: string): string {
    return `${this.#base}/${key}`;
  }

  async upload(input: AvatarUploadInput): Promise<{ url: string }> {
    this.uploads.push({ ...input, bytes: Uint8Array.from(input.bytes) });
    return { url: this.publicUrl(input.key) };
  }
}

interface PhotoFileFixture {
  readonly fileId: string;
  readonly filePath: string;
  readonly bytes: Uint8Array;
  readonly width?: number;
  readonly height?: number;
  /** Size advertised by getUserProfilePhotos. */
  readonly fileSize?: number;
  /** Size advertised by getFile, when it should differ from the byte length. */
  readonly serverFileSize?: number;
  readonly contentType?: string;
}

function addUserPhoto(
  fake: FakeTelegram,
  userId: number,
  files: readonly PhotoFileFixture[],
): void {
  fake.state.photosByUser[String(userId)] = [
    files.map((file) => ({
      file_id: file.fileId,
      ...(file.width === undefined ? {} : { width: file.width }),
      ...(file.height === undefined ? {} : { height: file.height }),
      ...(file.fileSize === undefined ? {} : { file_size: file.fileSize }),
    })),
  ];
  for (const file of files) {
    fake.state.files[file.fileId] = {
      filePath: file.filePath,
      bytes: file.bytes,
      ...(file.contentType === undefined ? {} : { contentType: file.contentType }),
      ...(file.serverFileSize === undefined ? {} : { fileSize: file.serverFileSize }),
    };
  }
}

const ANNOUNCEMENT_CHAT: TelegramChat = {
  id: -1003333,
  type: 'channel',
  title: ' Announcements ',
  username: 'announce',
};

function senderChatCommentMessage(
  id = 601,
  senderChat: TelegramChat = ANNOUNCEMENT_CHAT,
): TelegramMessage {
  return {
    message_id: id,
    date: 1_002,
    chat: GROUP,
    sender_chat: senderChat,
    text: 'An announcement comment without a user author.',
    reply_to_message: autoForwardCopy(),
    message_thread_id: 500,
  };
}

function singleCommentUpdates(from: TelegramUser, id = 801): TelegramUpdate[] {
  return [
    { update_id: 101, channel_post: channelPostMessage() },
    {
      update_id: 102,
      message: directCommentMessage(id, { from }),
    },
  ];
}

function recordingContext(fetchImpl: typeof globalThis.fetch = globalThis.fetch): {
  readonly ctx: ExtensionContext;
  readonly warns: { message: string; data: unknown }[];
} {
  const warns: { message: string; data: unknown }[] = [];
  return {
    ctx: {
      fetch: fetchImpl,
      signal: new AbortController().signal,
      logger: {
        debug() {},
        warn(message, data) {
          warns.push({ message, data });
        },
      },
      avatarsEnabled: true,
    },
    warns,
  };
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  what: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(15);
  }
}

test('Telegram comment authors map display name, @username handle and t.me profile URL purely, with absent missing fields and sender_chat precedence', () => {
  const identity: SiloIdentity = BOT_IDENTITY;
  const subject = {
    channelChatId: -1001111,
    channelMessageId: 10,
    channelUsername: 'own_channel',
    date: 1_000,
    text: 'A channel post',
  };
  const base: TelegramMessage = {
    message_id: 501,
    date: 1_002,
    chat: GROUP,
    text: 'A comment',
  };

  const cases: {
    readonly name: string;
    readonly message: TelegramMessage;
    readonly authorIdentity: string;
    readonly authorNativeId?: string;
    readonly expected: Record<string, unknown> | undefined;
  }[] = [
    {
      name: 'first and last name with username',
      message: {
        ...base,
        from: { id: 601, first_name: ' Alice ', last_name: ' Smith ', username: 'Alice_User' },
      },
      authorIdentity: 'telegram:private:601',
      authorNativeId: 'private:601',
      expected: {
        displayName: 'Alice Smith',
        handle: '@Alice_User',
        profileUrl: 'https://t.me/Alice_User',
      },
    },
    {
      name: 'first name only without username has no handle or link',
      message: { ...base, from: { id: 602, first_name: 'Bob' } },
      authorIdentity: 'telegram:private:602',
      authorNativeId: 'private:602',
      expected: { displayName: 'Bob' },
    },
    {
      name: 'last name only with blank first name',
      message: { ...base, from: { id: 603, first_name: '   ', last_name: 'Jones' } },
      authorIdentity: 'telegram:private:603',
      authorNativeId: 'private:603',
      expected: { displayName: 'Jones' },
    },
    {
      name: 'username only leaves the display name for the renderer fallback',
      message: { ...base, from: { id: 604, username: 'handle_only' } },
      authorIdentity: 'telegram:private:604',
      authorNativeId: 'private:604',
      expected: { handle: '@handle_only', profileUrl: 'https://t.me/handle_only' },
    },
    {
      name: 'no name fields and no username leaves the profile empty',
      message: { ...base, from: { id: 605 } },
      authorIdentity: 'telegram:private:605',
      authorNativeId: 'private:605',
      expected: undefined,
    },
    {
      name: 'bot author with no sender_chat keeps the user profile',
      message: {
        ...base,
        from: { id: 606, is_bot: true, first_name: 'Luigi', username: 'luigi_test_bot' },
      },
      authorIdentity: 'telegram:private:606',
      authorNativeId: 'private:606',
      expected: {
        displayName: 'Luigi',
        handle: '@luigi_test_bot',
        profileUrl: 'https://t.me/luigi_test_bot',
      },
    },
    {
      name: 'sender_chat title and username',
      message: {
        ...base,
        sender_chat: { id: -1003333, type: 'supergroup', title: ' Announcements ', username: 'announce' },
      },
      authorIdentity: 'telegram:supergroup:-1003333',
      authorNativeId: 'supergroup:-1003333',
      expected: {
        displayName: 'Announcements',
        handle: '@announce',
        profileUrl: 'https://t.me/announce',
      },
    },
    {
      name: 'sender_chat without username has title only',
      message: {
        ...base,
        sender_chat: { id: -1003334, type: 'channel', title: 'Channel Name' },
      },
      authorIdentity: 'telegram:channel:-1003334',
      authorNativeId: 'channel:-1003334',
      expected: { displayName: 'Channel Name' },
    },
    {
      name: 'sender_chat with username only',
      message: {
        ...base,
        sender_chat: { id: -1003335, type: 'channel', username: 'chan' },
      },
      authorIdentity: 'telegram:channel:-1003335',
      authorNativeId: 'channel:-1003335',
      expected: { handle: '@chan', profileUrl: 'https://t.me/chan' },
    },
    {
      name: 'basic group sender_chat title',
      message: {
        ...base,
        sender_chat: { id: -2000000003, type: 'group', title: 'Basic Group' },
      },
      authorIdentity: 'telegram:group:-2000000003',
      authorNativeId: 'group:-2000000003',
      expected: { displayName: 'Basic Group' },
    },
  ];

  for (const scenario of cases) {
    const normalized = telegramNormalize(
      { kind: 'comment', message: scenario.message, subject, direct: true },
      identity,
    );
    assert.equal(normalized.authorIdentity, scenario.authorIdentity, scenario.name);
    assert.equal(normalized.authorNativeId, scenario.authorNativeId, scenario.name);
    assert.deepEqual(normalized.authorProfile, scenario.expected, scenario.name);
    assert.equal(
      JSON.stringify(normalized).includes('data:image'),
      false,
      `${scenario.name}: pure normalization carries no image data`,
    );
  }

  // Bot API Message semantics: `sender_chat` is the effective author whenever
  // it is present, and `from` is the backward-compatible placeholder user. This
  // is the observed comment 52 from a linked discussion group.
  const comment52Message: TelegramMessage = {
    message_id: 52,
    date: 1_797_845_015,
    chat: {
      id: -1005935775419,
      type: 'supergroup',
      title: 'h2l_comments',
      username: 'h2l_comments',
    },
    from: {
      id: 136817688,
      is_bot: true,
      first_name: 'Channel',
      username: 'Channel_Bot',
    },
    sender_chat: {
      id: -1002771961083,
      type: 'channel',
      title: 'His 2nd Life',
      username: 'his2ndlife',
    },
    text: 'test2',
    reply_to_message: {
      message_id: 50,
      date: 1_797_845_000,
      chat: { id: -1005935775419, type: 'supergroup', title: 'h2l_comments' },
    },
  };
  const comment52 = telegramNormalize(
    { kind: 'comment', message: comment52Message, subject, direct: true },
    identity,
  );
  assert.equal(comment52.authorIdentity, 'telegram:channel:-1002771961083');
  assert.equal(comment52.authorNativeId, 'channel:-1002771961083');
  assert.deepEqual(comment52.authorProfile, {
    displayName: 'His 2nd Life',
    handle: '@his2ndlife',
    profileUrl: 'https://t.me/his2ndlife',
  });
  assert.equal(comment52.body, 'test2');

  // `sender_chat` wins over a placeholder `from` for identity, native id and
  // text profile alike.
  const both = telegramNormalize(
    {
      kind: 'comment',
      message: {
        ...base,
        from: { id: 610, first_name: 'User' },
        sender_chat: { id: -1009999, type: 'channel', title: 'Chat' },
      },
      subject,
      direct: true,
    },
    identity,
  );
  assert.equal(both.authorIdentity, 'telegram:channel:-1009999');
  assert.equal(both.authorNativeId, 'channel:-1009999');
  assert.deepEqual(both.authorProfile, { displayName: 'Chat' });

  // An anonymous group administrator's group `sender_chat` wins over the
  // placeholder `from` user.
  const anonymousAdmin = telegramNormalize(
    {
      kind: 'comment',
      message: {
        ...base,
        from: { id: 612, is_bot: true, first_name: 'GroupAnonymousBot', username: 'GroupAnonymousBot' },
        sender_chat: { id: -1008888, type: 'supergroup', title: 'Discussion Group' },
      },
      subject,
      direct: true,
    },
    identity,
  );
  assert.equal(anonymousAdmin.authorIdentity, 'telegram:supergroup:-1008888');
  assert.equal(anonymousAdmin.authorNativeId, 'supergroup:-1008888');
  assert.deepEqual(anonymousAdmin.authorProfile, { displayName: 'Discussion Group' });

  // Downloaded avatar bytes ride on the item into normalization.
  const avatarBytes = pngBytes(71);
  const withAvatar = telegramNormalize(
    {
      kind: 'comment',
      message: { ...base, from: { id: 611, first_name: 'Photo Person' } },
      subject,
      direct: true,
      avatar: { kind: 'bytes', bytes: avatarBytes, mediaType: 'image/png' },
    },
    identity,
  );
  assert.deepEqual(withAvatar.authorProfile, {
    displayName: 'Photo Person',
    avatar: { kind: 'bytes', bytes: avatarBytes, mediaType: 'image/png' },
  });
  assert.equal(withAvatar.authorNativeId, 'private:611');

  // Channel posts remain silo posts with their existing identity and no profile.
  const post = telegramNormalize({ kind: 'channel-post', post: subject }, identity);
  assert.equal(post.authorIdentity, 'telegram:channel:-1001111');
  assert.equal(post.authorProfile, undefined);
  assert.equal(post.authorNativeId, undefined);
  const channelComment = telegramNormalize(
    {
      kind: 'comment',
      message: {
        ...base,
        sender_chat: { id: -1003333, type: 'channel', title: 'Announcements' },
      },
      subject,
      direct: true,
    },
    identity,
  );
  assert.equal(channelComment.authorNativeId, 'channel:-1003333');

  // Two sender kinds with the same numeric dialog id stay separate authors,
  // and a rename keeps the native id and identity stable.
  const sameIdSupergroup = telegramNormalize(
    {
      kind: 'comment',
      message: {
        ...base,
        sender_chat: { id: -1003333, type: 'supergroup', title: 'Announcements' },
      },
      subject,
      direct: true,
    },
    identity,
  );
  assert.equal(sameIdSupergroup.authorNativeId, 'supergroup:-1003333');
  assert.equal(sameIdSupergroup.authorIdentity, 'telegram:supergroup:-1003333');
  assert.notEqual(sameIdSupergroup.authorIdentity, channelComment.authorIdentity);
  const sameNameOtherChannel = telegramNormalize(
    {
      kind: 'comment',
      message: {
        ...base,
        sender_chat: { id: -1003334, type: 'channel', title: 'Announcements' },
      },
      subject,
      direct: true,
    },
    identity,
  );
  assert.equal(sameNameOtherChannel.authorNativeId, 'channel:-1003334');
  assert.notEqual(sameNameOtherChannel.authorIdentity, channelComment.authorIdentity);

  const renamed = telegramNormalize(
    {
      kind: 'comment',
      message: {
        ...base,
        sender_chat: { id: -1003333, type: 'channel', title: 'Renamed Channel', username: 'renamed' },
      },
      subject,
      direct: true,
    },
    identity,
  );
  assert.equal(renamed.authorNativeId, channelComment.authorNativeId);
  assert.equal(renamed.authorIdentity, channelComment.authorIdentity);
  assert.deepEqual(renamed.authorProfile, {
    displayName: 'Renamed Channel',
    handle: '@renamed',
    profileUrl: 'https://t.me/renamed',
  });

  // No valid effective sender keeps the unknown fallback and has no author key.
  for (const invalidSender of [
    {},
    { from: { id: 0, first_name: 'Zero' } },
    { sender_chat: { id: 123, type: 'channel', title: 'Positive Channel' } },
    { sender_chat: { id: -1003333, type: 'private', title: 'Not a chat sender' } },
  ]) {
    const unknown = telegramNormalize(
      {
        kind: 'comment',
        message: { ...base, ...invalidSender },
        subject,
        direct: true,
      },
      identity,
    );
    assert.equal(unknown.authorIdentity, 'telegram:unknown');
    assert.equal(unknown.authorNativeId, undefined);
    assert.equal(unknown.authorProfile, undefined);
  }

  // The exported mapping function is pure and agrees with normalize.
  assert.deepEqual(telegramAuthorProfile(cases[0]!.message), {
    displayName: 'Alice Smith',
    handle: '@Alice_User',
    profileUrl: 'https://t.me/Alice_User',
  });
  assert.deepEqual(telegramAuthorProfile(comment52Message), {
    displayName: 'His 2nd Life',
    handle: '@his2ndlife',
    profileUrl: 'https://t.me/his2ndlife',
  });
});

test('Telegram comments render text profiles and sender_chat attribution on the source page, with identity fallback and no broken image', async (t) => {
  const chatBytes = pngBytes(41);
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: directCommentMessage(501, { from: { id: 701, first_name: 'Dana', last_name: 'Dee', username: 'dana_dee' } }) },
      { update_id: 103, message: directCommentMessage(502, { from: CAROL }) },
      { update_id: 104, message: directCommentMessage(504, { from: { id: 703, username: 'justhandle' } }) },
      { update_id: 105, message: senderChatCommentMessage(601) },
      { update_id: 106, message: directCommentMessage(505, { from: { id: 704 } }) },
      { update_id: 107, message: directCommentMessage(506, { from: BOT }) },
      {
        update_id: 108,
        message: replyToCommentMessage(507, discussionMessage(501), { from: NINA }),
      },
      {
        update_id: 109,
        message: {
          message_id: 508,
          date: 1_005,
          chat: GROUP,
          from: { id: 708, username: 'threadonly' },
          text: 'A comment that only carries the thread identifier.',
          message_thread_id: 10,
        },
      },
      {
        update_id: 110,
        message: replyToCommentMessage(509, discussionMessage(501), {
          from: BOT,
          text: 'A nested reply written by the bot itself.',
        }),
      },
    ],
  });
  fake.state.files['chat-big'] = {
    filePath: 'photos/chat_big.png',
    bytes: chatBytes,
    contentType: 'image/png',
  };
  fake.state.files['chat-small'] = {
    filePath: 'photos/chat_small.png',
    bytes: pngBytes(42),
    contentType: 'image/png',
  };
  // The Bot API Chat object in sender_chat carries no photo; ChatFullInfo from
  // getChat is where the chat photo file ids really live.
  fake.state.chatPhotos[String(ANNOUNCEMENT_CHAT.id)] = {
    big_file_id: 'chat-big',
    small_file_id: 'chat-small',
  };
  // CAROL, 701, 703, 704, 707 and 708 have no photos.
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  const extension = localExtension(fake, () => clock.now());
  registry.register(extension);
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const uploader = new FakeAvatarUploader();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    sourcePageRenderer: renderSourcePageHtml,
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger,
    fetch: globalThis.fetch,
    avatarStorage: uploader,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.siloPosts, 1);
  assert.equal(poll.created, 6, 'the direct comments, including sender_chat and the bot, become interactions');
  assert.equal(poll.dropped, 3, 'the nested, thread-only, and bot-nested comments are discarded');
  assert.equal(poll.suppressed, 0);
  assert.equal(transport.requests.length, 6, 'every direct comment is delivered immediately');

  const interactions = await repo.listInteractions(account.id);
  const byItem = new Map(interactions.map((entry) => [entry.siloItemId, entry]));
  const direct = byItem.get('comment:-1002222:501');
  const carol = byItem.get('comment:-1002222:502');
  const handleOnly = byItem.get('comment:-1002222:504');
  const senderChat = byItem.get('comment:-1002222:601');
  const nameless = byItem.get('comment:-1002222:505');
  const botComment = byItem.get('comment:-1002222:506');
  assert.ok(
    direct !== undefined &&
      carol !== undefined &&
      handleOnly !== undefined &&
      senderChat !== undefined &&
      nameless !== undefined &&
      botComment !== undefined,
  );
  for (const excluded of ['507', '508', '509']) {
    assert.equal(
      byItem.get(`comment:-1002222:${excluded}`),
      undefined,
      `excluded comment ${excluded} has no stored interaction, page, or profile`,
    );
  }

  assert.equal(direct.authorIdentity, 'telegram:private:701');
  assert.equal(direct.authorDisplayName, 'Dana Dee');
  assert.equal(direct.authorHandle, '@dana_dee');
  assert.equal(direct.authorProfileUrl, 'https://t.me/dana_dee');

  assert.equal(carol.authorIdentity, 'telegram:private:502');
  assert.equal(carol.authorDisplayName, 'Carol');
  assert.equal(carol.authorHandle, '@carol');
  assert.equal(carol.authorProfileUrl, 'https://t.me/carol');

  assert.equal(handleOnly.authorIdentity, 'telegram:private:703');
  assert.equal(handleOnly.authorDisplayName, undefined);
  assert.equal(handleOnly.authorHandle, '@justhandle');
  assert.equal(handleOnly.authorProfileUrl, 'https://t.me/justhandle');

  assert.equal(senderChat.authorIdentity, 'telegram:channel:-1003333');
  assert.equal(senderChat.authorDisplayName, 'Announcements');
  assert.equal(senderChat.authorHandle, '@announce');
  assert.equal(senderChat.authorProfileUrl, 'https://t.me/announce');
  assert.ok(senderChat.authorId !== undefined, 'a channel sender gets a shared author record');
  assert.equal(senderChat.authorAvatarUrl, undefined, 'the uploaded avatar URL follows the avatar job');
  assert.equal(chatBytes.byteLength > 0, true);
  // The sender chat's ChatFullInfo came from getChat, then the big chat photo
  // was fetched, so the small one was never requested.
  const fileLookups = fake.calls.filter((call) => call.method === 'getFile');
  assert.deepEqual(
    fileLookups.map((call) => call.params.get('file_id')),
    ['chat-big'],
  );
  const chatLookups = fake.calls.filter((call) => call.method === 'getChat');
  assert.deepEqual(
    chatLookups.map((call) => call.params.get('chat_id')),
    [String(ANNOUNCEMENT_CHAT.id)],
    'only the sender_chat attribution asks getChat for the chat photo',
  );
  assert.deepEqual(
    fake.downloads.map((call) => call.filePath),
    ['photos/chat_big.png'],
  );

  assert.equal(nameless.authorIdentity, 'telegram:private:704');
  assert.equal(nameless.authorDisplayName, undefined);
  assert.equal(nameless.authorHandle, undefined);
  assert.equal(nameless.authorProfileUrl, undefined);
  assert.equal(botComment.authorIdentity, 'telegram:private:900');
  assert.equal(botComment.authorDisplayName, 'Luigi');
  assert.equal(botComment.authorHandle, '@luigi_test_bot');
  assert.equal(botComment.authorProfileUrl, 'https://t.me/luigi_test_bot');
  const authors = await repo.listAuthors();
  assert.deepEqual(
    authors.map((author) => author.authorNativeId).sort(),
    ['channel:-1003333', 'private:502', 'private:701', 'private:703', 'private:704', 'private:900'],
    'every recorded direct comment sender, including the channel, creates a shared author',
  );
  const channelAuthor = authors.find((author) => author.authorNativeId === 'channel:-1003333');
  assert.ok(channelAuthor !== undefined);
  assert.equal(channelAuthor.authorIdentity, 'telegram:channel:-1003333');
  for (const author of authors) {
    if (author.id === channelAuthor.id) {
      const job = await repo.getAvatarJob(author.id);
      assert.ok(job !== undefined);
      assert.equal(job.mode, 'upload');
      assert.deepEqual(Buffer.from(job.bytes ?? []), Buffer.from(chatBytes));
    } else {
      assert.equal(await repo.getAvatarJob(author.id), undefined, 'no user has an avatar photo here');
    }
  }
  assert.deepEqual(
    (await repo.listDueAvatarJobs(clock.now())).map((job) => job.authorId),
    [channelAuthor.id],
    'the channel sender queues ordinary author avatar work',
  );

  const page = async (interactionId: string) => {
    const stored = await repo.findSourcePageByInteraction(interactionId);
    assert.ok(stored !== undefined);
    const rendered = await pipeline.renderSourcePage(stored.opaqueId);
    assert.ok(rendered !== undefined);
    return { page: stored, rendered };
  };

  const directPage = await page(direct.id);
  assert.ok(
    directPage.rendered.html.includes(
      '<a class="u-url p-name" href="https://t.me/dana_dee">Dana Dee</a> <span class="p-nickname">@dana_dee</span>',
    ),
  );
  assert.ok(directPage.rendered.html.includes('<title>Interaction from Dana Dee</title>'));
  assert.equal(directPage.rendered.html.includes('<img'), false, 'no avatar yet, no broken image');

  const carolPage = await page(carol.id);
  assert.ok(
    carolPage.rendered.html.includes(
      '<a class="u-url p-name" href="https://t.me/carol">Carol</a> <span class="p-nickname">@carol</span>',
    ),
  );
  assert.ok(carolPage.rendered.html.includes('<span class="p-nickname">@carol</span>'));

  const handleOnlyPage = await page(handleOnly.id);
  assert.ok(
    handleOnlyPage.rendered.html.includes(
      '<a class="u-url p-name" href="https://t.me/justhandle">@justhandle</a>',
    ),
    'a username-only author falls back to the handle as visible name',
  );
  assert.equal(hasElementWithClass(handleOnlyPage.rendered.html, 'p-nickname'), false);

  const namelessPage = await page(nameless.id);
  assert.ok(namelessPage.rendered.html.includes('<span class="p-name">telegram:private:704</span>'));
  assert.ok(namelessPage.rendered.html.includes('<title>Interaction from telegram:private:704</title>'));
  assert.equal(hasElementWithClass(namelessPage.rendered.html, 'p-nickname'), false);

  const chatPageBefore = await page(senderChat.id);
  assert.ok(chatPageBefore.rendered.html.includes('Announcements'));
  assert.ok(chatPageBefore.rendered.html.includes('<span class="p-nickname">@announce</span>'));
  assert.equal(chatPageBefore.rendered.html.includes('<img'), false);

  const summary = await pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 1);
  assert.equal(summary.succeeded, 1);
  assert.equal(uploader.uploads.length, 1);
  const chatPageAfter = await page(senderChat.id);
  assert.notEqual(chatPageAfter.rendered.etag, chatPageBefore.rendered.etag);
  const channelAuthorAfter = await repo.getAuthor(channelAuthor.id);
  assert.ok(channelAuthorAfter?.avatarUrl !== undefined);
  assert.ok(
    chatPageAfter.rendered.html.includes(
      `<img class="u-photo" src="${channelAuthorAfter.avatarUrl}" alt="">`,
    ),
    'the uploaded channel avatar reaches its live source page',
  );
  assert.equal(transport.requests.length, 6, 'avatar upload never redelivers Webmentions');

  // Only the user and chat photo lookups this poll needed were made.
  const userLookups = fake.calls
    .filter((call) => call.method === 'getUserProfilePhotos')
    .map((call) => call.params.get('user_id'));
  assert.deepEqual(
    [...new Set(userLookups)].sort(),
    ['502', '701', '703', '704', '900'],
    'each avatar-resolved direct commenter is listed once, including the connected bot; excluded nested commenters are skipped',
  );
  const allLogs = JSON.stringify(logger.entries);
  assert.equal(allLogs.includes(TOKEN), false);
  assert.equal(allLogs.includes('/file/bot'), false);
});

test('Telegram live comments from channels, supergroups, basic groups and users create one typed shared author per sender with avatars on every live page', async (t) => {
  const ALPHA_CHANNEL: TelegramChat = {
    id: -1007777001,
    type: 'channel',
    title: 'Alpha Channel',
    username: 'alpha_channel',
  };
  const ALPHA_RENAMED: TelegramChat = {
    id: ALPHA_CHANNEL.id,
    type: 'channel',
    title: 'Alpha Renamed',
    username: 'alpha_renamed',
  };
  const ANON_SUPERGROUP: TelegramChat = {
    id: -1007777002,
    type: 'supergroup',
    title: 'Anon Supergroup',
    username: 'anon_group',
  };
  const ANON_RENAMED: TelegramChat = {
    id: ANON_SUPERGROUP.id,
    type: 'supergroup',
    title: 'Anon Renamed',
    username: 'anon_group',
  };
  const BASIC_GROUP: TelegramChat = { id: -2000000003, type: 'group', title: 'Basic Group' };
  const NESTED_CHANNEL: TelegramChat = { id: -1007777003, type: 'channel', title: 'Nested Channel' };
  const BLOCKED_CHANNEL: TelegramChat = { id: -1007777004, type: 'channel', title: 'Blocked Channel' };
  const alphaBytes = pngBytes(211);
  const anonBytes = jpegBytes(212);
  const basicBytes = pngBytes(213);

  const anonymousAdminFollowUp = senderChatCommentMessage(708, ANON_RENAMED);
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: senderChatCommentMessage(701, ALPHA_CHANNEL) },
      { update_id: 103, message: senderChatCommentMessage(702, ALPHA_RENAMED) },
      { update_id: 104, message: senderChatCommentMessage(703, ANON_SUPERGROUP) },
      { update_id: 105, message: senderChatCommentMessage(704, BASIC_GROUP) },
      {
        update_id: 106,
        message: directCommentMessage(705, {
          from: { id: 811, first_name: 'Eve', username: 'eve' },
        }),
      },
      {
        update_id: 107,
        message: replyToCommentMessage(706, discussionMessage(701), {
          sender_chat: NESTED_CHANNEL,
        }),
      },
      { update_id: 108, message: senderChatCommentMessage(707, BLOCKED_CHANNEL) },
      {
        update_id: 109,
        message: {
          ...anonymousAdminFollowUp,
          from: {
            id: 1087968824,
            is_bot: true,
            first_name: 'GroupAnonymousBot',
            username: 'GroupAnonymousBot',
          },
        },
      },
      {
        update_id: 110,
        message: directCommentMessage(709, {
          from: undefined,
          sender_chat: undefined,
          text: 'A malformed comment without an effective sender.',
        }),
      },
    ],
  });
  fake.state.chatPhotos[String(ALPHA_CHANNEL.id)] = {
    big_file_id: 'alpha-big',
    small_file_id: 'alpha-small',
  };
  fake.state.files['alpha-big'] = {
    filePath: 'photos/alpha.png',
    bytes: alphaBytes,
    contentType: 'image/png',
  };
  fake.state.chatPhotos[String(ANON_SUPERGROUP.id)] = {
    big_file_id: 'anon-big',
    small_file_id: 'anon-small',
  };
  fake.state.files['anon-big'] = {
    filePath: 'photos/anon.jpg',
    bytes: anonBytes,
    contentType: 'image/jpeg',
  };
  fake.state.chatPhotos[String(BASIC_GROUP.id)] = {
    big_file_id: 'basic-big',
    small_file_id: 'basic-small',
  };
  fake.state.files['basic-big'] = {
    filePath: 'photos/basic.png',
    bytes: basicBytes,
    contentType: 'image/png',
  };

  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const uploader = new FakeAvatarUploader();
  const { repo, transport, pipeline, account } = await telegramPipelineHarness(fake, clock, {
    avatarStorage: uploader,
  });
  await pipeline.blocklist.add({
    scope: 'telegram:channel:-1001111',
    authorIdentity: 'telegram:channel:-1007777004',
  });

  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.siloPosts, 1);
  assert.equal(poll.created, 7, 'the admitted direct comments from all four sender kinds and the missing-sender item are recorded');
  assert.equal(poll.dropped, 1, 'the nested channel reply is not a recorded direct comment');
  assert.equal(poll.suppressed, 1, 'the refused channel comment is not recorded');
  assert.equal(transport.requests.length, 7);
  const storedAccount = await repo.getSiloAccount(account.id);
  assert.equal(storedAccount?.identity.accountId, 'telegram:private:900', 'the connected silo account keeps its own identity');

  const interaction = async (id: number) => {
    const found = await repo.findInteractionBySiloItem(account.id, `comment:-1002222:${id}`);
    assert.ok(found !== undefined, `comment ${id} is recorded`);
    return found;
  };
  const alphaFirst = await interaction(701);
  const alphaSecond = await interaction(702);
  const superFirst = await interaction(703);
  const superSecond = await interaction(708);
  const basic = await interaction(704);
  const user = await interaction(705);
  const missingSender = await interaction(709);
  assert.equal(alphaFirst.authorIdentity, 'telegram:channel:-1007777001');
  assert.equal(alphaSecond.authorIdentity, 'telegram:channel:-1007777001');
  assert.equal(alphaFirst.authorId, alphaSecond.authorId, 'repeated channel comments share one author');
  assert.equal(alphaFirst.authorDisplayName, 'Alpha Renamed', 'the rename reaches every live snapshot');
  assert.equal(alphaSecond.authorHandle, '@alpha_renamed');
  assert.equal(alphaSecond.authorProfileUrl, 'https://t.me/alpha_renamed');

  assert.equal(superFirst.authorIdentity, 'telegram:supergroup:-1007777002');
  assert.equal(superSecond.authorIdentity, 'telegram:supergroup:-1007777002');
  assert.equal(superFirst.authorId, superSecond.authorId, 'anonymous administrators share the supergroup author');
  assert.equal(superFirst.authorDisplayName, 'Anon Renamed', 'the anonymous supergroup keeps its real title');
  assert.equal(superFirst.authorHandle, '@anon_group');
  assert.equal(superFirst.authorProfileUrl, 'https://t.me/anon_group');

  assert.equal(basic.authorIdentity, 'telegram:group:-2000000003');
  assert.equal(basic.authorDisplayName, 'Basic Group');
  assert.equal(basic.authorHandle, undefined);
  assert.equal(user.authorIdentity, 'telegram:private:811');
  assert.equal(user.authorDisplayName, 'Eve');
  assert.equal(user.authorHandle, '@eve');
  assert.equal(missingSender.authorIdentity, 'telegram:unknown');
  assert.equal(missingSender.authorId, undefined, 'a missing effective sender creates no shared author');
  assert.equal(missingSender.authorDisplayName, undefined);

  const authors = await repo.listAuthors();
  assert.deepEqual(
    authors.map((author) => author.authorNativeId).sort(),
    [
      'channel:-1007777001',
      'group:-2000000003',
      'private:811',
      'supergroup:-1007777002',
    ],
    'only recorded direct comment senders create shared authors',
  );
  const byNativeId = new Map(authors.map((author) => [author.authorNativeId, author] as const));
  assert.equal(byNativeId.get('channel:-1007777001')?.authorIdentity, 'telegram:channel:-1007777001');
  assert.equal(byNativeId.get('supergroup:-1007777002')?.authorIdentity, 'telegram:supergroup:-1007777002');
  assert.equal(byNativeId.get('group:-2000000003')?.authorIdentity, 'telegram:group:-2000000003');
  assert.equal(byNativeId.get('private:811')?.authorIdentity, 'telegram:private:811');
  for (const absent of [
    'channel:-1001111',
    'supergroup:-1002222',
    'channel:-1007777003',
    'channel:-1007777004',
  ]) {
    assert.equal(await repo.findAuthorByNativeId('telegram', absent), undefined, `${absent} creates no author`);
  }

  const alphaAuthor = byNativeId.get('channel:-1007777001')!;
  const superAuthor = byNativeId.get('supergroup:-1007777002')!;
  const basicAuthor = byNativeId.get('group:-2000000003')!;
  const dueJobs = await repo.listDueAvatarJobs(new Date(clock.now().getTime() + 60_000));
  assert.deepEqual(
    dueJobs.map((job) => job.authorId).sort(),
    [alphaAuthor.id, superAuthor.id, basicAuthor.id].sort(),
    'chat sender avatars enter the ordinary author avatar job lifecycle',
  );

  const summary = await pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 3);
  assert.equal(summary.succeeded, 3);
  assert.equal(summary.failed, 0);
  assert.equal(uploader.uploads.length, 3);
  const alphaAfterUpload = await repo.getAuthor(alphaAuthor.id);
  const superAfterUpload = await repo.getAuthor(superAuthor.id);
  const basicAfterUpload = await repo.getAuthor(basicAuthor.id);
  assert.ok(alphaAfterUpload?.avatarUrl !== undefined);
  assert.ok(superAfterUpload?.avatarUrl !== undefined);
  assert.ok(basicAfterUpload?.avatarUrl !== undefined);
  assert.ok(superAfterUpload?.handle !== undefined);
  assert.equal(transport.requests.length, 7, 'avatar uploads never redeliver Webmentions');

  const pageFor = async (id: string) => {
    const stored = await repo.findSourcePageByInteraction(id);
    assert.ok(stored !== undefined);
    const rendered = await pipeline.renderSourcePage(stored.opaqueId);
    assert.ok(rendered !== undefined);
    return rendered.html;
  };
  const alphaPageOne = await pageFor(alphaFirst.id);
  const alphaPageTwo = await pageFor(alphaSecond.id);
  for (const html of [alphaPageOne, alphaPageTwo]) {
    assert.ok(html.includes('Alpha Renamed'));
    assert.ok(html.includes('<span class="p-nickname">@alpha_renamed</span>'));
    assert.ok(html.includes(`<img class="u-photo" src="${alphaAfterUpload.avatarUrl}" alt="">`));
  }
  for (const id of [superFirst.id, superSecond.id]) {
    const html = await pageFor(id);
    assert.ok(html.includes('Anon Renamed'));
    assert.ok(html.includes('<span class="p-nickname">@anon_group</span>'));
    assert.ok(html.includes(`<img class="u-photo" src="${superAfterUpload.avatarUrl}" alt="">`));
  }
  const basicHtml = await pageFor(basic.id);
  assert.ok(basicHtml.includes('Basic Group'));
  assert.ok(basicHtml.includes(`<img class="u-photo" src="${basicAfterUpload.avatarUrl}" alt="">`));
  const userHtml = await pageFor(user.id);
  assert.ok(userHtml.includes('Eve'));
  assert.equal(userHtml.includes('<img'), false, 'a user without a photo keeps a text-only page');
  const unknownHtml = await pageFor(missingSender.id);
  assert.ok(unknownHtml.includes('<span class="p-name">telegram:unknown</span>'));

  const chatLookups = [
    ...new Set(
      fake.calls
        .filter((call) => call.method === 'getChat')
        .map((call) => call.params.get('chat_id')),
    ),
  ];
  for (const id of [ALPHA_CHANNEL.id, ANON_SUPERGROUP.id, BASIC_GROUP.id]) {
    assert.ok(chatLookups.includes(String(id)), `each observed chat sender resolves its photo once through getChat`);
  }
  assert.equal(
    chatLookups.includes(String(NESTED_CHANNEL.id)),
    false,
    'a nested reply that stays unrecorded makes no avatar lookup',
  );
  assert.deepEqual(
    [...new Set(fake.calls.filter((call) => call.method === 'getUserProfilePhotos').map((call) => call.params.get('user_id')))].sort(),
    ['811'],
  );
});

test('Telegram considers photo sizes largest to smallest, skips oversized and invalid candidates, and uses the largest valid one under the ceiling', async (t) => {
  const largeBytes = jpegBytes(81);
  const mediumBytes = pngBytes(82);
  const smallBytes = pngBytes(83);
  const invalid = new TextEncoder().encode('<html>not an image</html>');

  const scenarios: {
    readonly name: string;
    readonly files: readonly PhotoFileFixture[];
    readonly expected: 'large' | 'medium' | 'small' | 'none';
    readonly getFileOrder: readonly string[];
    readonly downloadOrder: readonly string[];
  }[] = [
    {
      name: 'unordered sizes pick the largest valid candidate without asking for smaller ones',
      files: [
        { fileId: 'small-file', filePath: 'photos/small.png', bytes: smallBytes, width: 90, height: 90, fileSize: 100 },
        { fileId: 'large-file', filePath: 'photos/large.jpg', bytes: largeBytes, width: 640, height: 640, fileSize: 4_000 },
        { fileId: 'medium-file', filePath: 'photos/medium.png', bytes: mediumBytes, width: 320, height: 320, fileSize: 1_000 },
      ],
      expected: 'large',
      getFileOrder: ['large-file'],
      downloadOrder: ['photos/large.jpg'],
    },
    {
      name: 'a candidate above the ceiling by declared file_size is skipped before getFile',
      files: [
        { fileId: 'huge-file', filePath: 'photos/huge.jpg', bytes: largeBytes, width: 1280, height: 1280, fileSize: AVATAR_MAX_BYTES + 1 },
        { fileId: 'medium-file', filePath: 'photos/medium.png', bytes: mediumBytes, width: 320, height: 320, fileSize: 2_000 },
        { fileId: 'small-file', filePath: 'photos/small.png', bytes: smallBytes, width: 90, height: 90, fileSize: 500 },
      ],
      expected: 'medium',
      getFileOrder: ['medium-file'],
      downloadOrder: ['photos/medium.png'],
    },
    {
      name: 'an invalid largest download is skipped for the next valid smaller candidate',
      files: [
        { fileId: 'large-file', filePath: 'photos/large.jpg', bytes: invalid, width: 640, height: 640, fileSize: 4_000, contentType: 'text/html' },
        { fileId: 'medium-file', filePath: 'photos/medium.png', bytes: mediumBytes, width: 320, height: 320, fileSize: 2_000 },
      ],
      expected: 'medium',
      getFileOrder: ['large-file', 'medium-file'],
      downloadOrder: ['photos/large.jpg', 'photos/medium.png'],
    },
    {
      name: 'a candidate the server reports above the ceiling is skipped before download',
      files: [
        { fileId: 'large-file', filePath: 'photos/large.jpg', bytes: largeBytes, width: 640, height: 640, serverFileSize: AVATAR_MAX_BYTES + 1 },
        { fileId: 'medium-file', filePath: 'photos/medium.png', bytes: mediumBytes, width: 320, height: 320 },
      ],
      expected: 'medium',
      getFileOrder: ['large-file', 'medium-file'],
      downloadOrder: ['photos/medium.png'],
    },
    {
      name: 'pixel area orders candidates when file_size is absent',
      files: [
        { fileId: 'small-file', filePath: 'photos/small.png', bytes: smallBytes, width: 200, height: 200 },
        { fileId: 'large-file', filePath: 'photos/large.jpg', bytes: largeBytes, width: 400, height: 400 },
      ],
      expected: 'large',
      getFileOrder: ['large-file'],
      downloadOrder: ['photos/large.jpg'],
    },
    {
      name: 'all candidates permanently invalid leaves the avatar absent',
      files: [
        { fileId: 'large-file', filePath: 'photos/large.jpg', bytes: invalid, width: 640, height: 640, fileSize: 4_000, contentType: 'text/html' },
      ],
      expected: 'none',
      getFileOrder: ['large-file'],
      downloadOrder: ['photos/large.jpg'],
    },
  ];

  for (const scenario of scenarios) {
    const fake = await startFakeTelegram(t, {
      updates: singleCommentUpdates({ id: 801, first_name: 'Pete', username: 'pete', is_bot: false }),
    });
    addUserPhoto(fake, 801, scenario.files);
    const extension = localExtension(fake);
    const identity: SiloIdentity = BOT_IDENTITY;
    const { ctx, warns } = recordingContext();
    const fetched = await extension.fetchItems(ctx, identity, TOKEN);
    const entry = fetched.items.find((candidate) => candidate.item.kind === 'comment');
    assert.ok(entry !== undefined, scenario.name);
    const normalized = extension.normalize(entry.item, identity);
    assert.equal(normalized.authorProfile?.displayName, 'Pete', scenario.name);
    assert.equal(normalized.authorProfile?.handle, '@pete', scenario.name);
    assert.equal(normalized.authorProfile?.profileUrl, 'https://t.me/pete', scenario.name);
    assert.deepEqual(
      fake.calls.filter((call) => call.method === 'getFile').map((call) => call.params.get('file_id')),
      scenario.getFileOrder,
      `${scenario.name}: getFile order`,
    );
    assert.deepEqual(
      fake.downloads.map((call) => call.filePath),
      scenario.downloadOrder,
      `${scenario.name}: download order`,
    );
    assert.ok(
      fake.downloads.every((call) => call.token === TOKEN),
      `${scenario.name}: downloads use the configured Bot API base and token`,
    );
    if (scenario.expected === 'none') {
      assert.equal(normalized.authorProfile?.avatar, undefined, scenario.name);
      assert.ok(
        warns.some((entry) => entry.message.includes('no usable avatar')),
        `${scenario.name}: the absent avatar is warned about`,
      );
      assert.equal(JSON.stringify(warns).includes(TOKEN), false, scenario.name);
      continue;
    }
    const expectedBytes =
      scenario.expected === 'large'
        ? largeBytes
        : scenario.expected === 'medium'
          ? mediumBytes
          : smallBytes;
    const avatar = normalized.authorProfile?.avatar;
    assert.equal(avatar?.kind, 'bytes', scenario.name);
    if (avatar?.kind === 'bytes') {
      assert.deepEqual(Buffer.from(avatar.bytes), Buffer.from(expectedBytes), scenario.name);
      assert.equal(
        avatar.mediaType,
        scenario.expected === 'large' ? 'image/jpeg' : 'image/png',
        scenario.name,
      );
    }
  }
});

test('a transient sender_chat photo failure becomes a credential-free file descriptor and deferred fetchAvatar downloads it through the injected client', async (t) => {
  const photoBytes = jpegBytes(71);
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: senderChatCommentMessage(601) },
    ],
  });
  fake.state.files['chat-big'] = {
    filePath: 'photos/chat_big.jpg',
    bytes: photoBytes,
    contentType: 'image/jpeg',
  };
  fake.state.files['chat-small'] = {
    filePath: 'photos/chat_small.jpg',
    bytes: jpegBytes(72),
    contentType: 'image/jpeg',
  };
  fake.state.chatPhotos[String(ANNOUNCEMENT_CHAT.id)] = {
    big_file_id: 'chat-big',
    small_file_id: 'chat-small',
  };
  fake.state.downloadError = { status: 429, remaining: Number.POSITIVE_INFINITY };
  const extension = localExtension(fake);
  const identity = await extension.deriveIdentity(context(), TOKEN);
  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  const comment = fetched.items.find((entry) => entry.item.kind === 'comment');
  assert.ok(comment !== undefined);
  const normalized = extension.normalize(comment.item, identity);
  assert.equal(normalized.authorIdentity, 'telegram:channel:-1003333');
  assert.equal(normalized.authorProfile?.displayName, 'Announcements');
  assert.equal(normalized.authorProfile?.handle, '@announce');
  assert.equal(normalized.authorProfile?.profileUrl, 'https://t.me/announce');
  const avatar = normalized.authorProfile?.avatar;
  assert.equal(avatar?.kind, 'descriptor');
  if (avatar?.kind !== 'descriptor') return;
  assert.deepEqual(JSON.parse(avatar.descriptor), { kind: 'file', fileId: 'chat-big' });
  assert.equal(avatar.descriptor.includes(TOKEN), false);
  assert.equal(avatar.descriptor.includes('/bot'), false);

  // The first deferred attempt still fails transiently and throws (retryable).
  await assert.rejects(
    () =>
      extension.fetchAvatar!(
        context(),
        identity,
        normalized.authorIdentity,
        avatar.descriptor,
        TOKEN,
      ),
    (error: unknown) =>
      error instanceof SiloError &&
      error.status === 429 &&
      error.retryAfterMs === undefined &&
      !String(error).includes(TOKEN),
  );

  fake.state.downloadError.remaining = 0;
  const downloadsBefore = fake.downloads.length;
  const deferred = await extension.fetchAvatar!(
    context(),
    identity,
    normalized.authorIdentity,
    avatar.descriptor,
    TOKEN,
  );
  assert.equal(deferred.kind, 'bytes');
  if (deferred.kind === 'bytes') {
    assert.deepEqual(Buffer.from(deferred.bytes), Buffer.from(photoBytes));
    assert.equal(deferred.mediaType, 'image/jpeg');
  }
  const newDownloads = fake.downloads.slice(downloadsBefore);
  assert.deepEqual(
    newDownloads.map((call) => call.filePath),
    ['photos/chat_big.jpg'],
    'a transient big photo does not fall through to the small photo',
  );
});

test('a transient sender_chat getChat failure records a credential-free chat descriptor and the deferred fetchAvatar re-calls getChat with the rotated token', async (t) => {
  const photoBytes = jpegBytes(73);
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: senderChatCommentMessage(602) },
    ],
  });
  fake.state.chatPhotos[String(ANNOUNCEMENT_CHAT.id)] = {
    big_file_id: 'chat-big',
    small_file_id: 'chat-small',
  };
  fake.state.files['chat-big'] = {
    filePath: 'photos/chat_big.jpg',
    bytes: photoBytes,
    contentType: 'image/jpeg',
  };
  fake.state.files['chat-small'] = {
    filePath: 'photos/chat_small.jpg',
    bytes: jpegBytes(74),
    contentType: 'image/jpeg',
  };
  fake.state.forcedError = {
    method: 'getChat',
    status: 503,
    remaining: Number.POSITIVE_INFINITY,
  };
  const extension = localExtension(fake);
  const identity = await extension.deriveIdentity(context(), TOKEN);
  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  const comment = fetched.items.find((entry) => entry.item.kind === 'comment');
  assert.ok(comment !== undefined);
  const normalized = extension.normalize(comment.item, identity);
  assert.equal(normalized.authorIdentity, 'telegram:channel:-1003333');
  assert.equal(normalized.authorNativeId, 'channel:-1003333');
  assert.equal(normalized.authorProfile?.displayName, 'Announcements');
  assert.equal(normalized.authorProfile?.handle, '@announce');
  assert.equal(normalized.authorProfile?.profileUrl, 'https://t.me/announce');
  const avatar = normalized.authorProfile?.avatar;
  assert.equal(avatar?.kind, 'descriptor');
  if (avatar?.kind !== 'descriptor') return;
  assert.deepEqual(JSON.parse(avatar.descriptor), {
    kind: 'chat',
    chatId: ANNOUNCEMENT_CHAT.id,
  });
  assert.equal(avatar.descriptor.includes(TOKEN), false);
  assert.equal(avatar.descriptor.includes('/bot'), false);
  assert.equal(JSON.stringify(normalized).includes(TOKEN), false);
  assert.ok(
    fake.calls.some(
      (call) =>
        call.method === 'getChat' && call.params.get('chat_id') === String(ANNOUNCEMENT_CHAT.id),
    ),
    'the poll resolved the sender chat photo through getChat',
  );
  assert.equal(
    fake.calls.some((call) => call.method === 'getFile' || call.method === 'getUserProfilePhotos'),
    false,
    'a transient getChat stops before any file lookup',
  );

  await assert.rejects(
    () =>
      extension.fetchAvatar!(
        context(),
        identity,
        normalized.authorIdentity,
        avatar.descriptor,
        TOKEN,
      ),
    (error: unknown) =>
      error instanceof SiloError && error.status === 503 && !String(error).includes(TOKEN),
  );

  fake.state.token = ROTATED_TOKEN;
  fake.state.forcedError.remaining = 0;
  const callsBeforeRetry = fake.calls.length;
  const downloadsBeforeRetry = fake.downloads.length;
  const deferred = await extension.fetchAvatar!(
    context(),
    identity,
    normalized.authorIdentity,
    avatar.descriptor,
    ROTATED_TOKEN,
  );
  assert.equal(deferred.kind, 'bytes');
  if (deferred.kind === 'bytes') {
    assert.deepEqual(Buffer.from(deferred.bytes), Buffer.from(photoBytes));
    assert.equal(deferred.mediaType, 'image/jpeg');
  }
  const retryCalls = fake.calls.slice(callsBeforeRetry);
  assert.ok(
    retryCalls.some(
      (call) =>
        call.method === 'getChat' && call.params.get('chat_id') === String(ANNOUNCEMENT_CHAT.id),
    ),
    'the deferred retry re-called getChat with the current credential',
  );
  assert.ok(
    retryCalls.some((call) => call.method === 'getFile' && call.params.get('file_id') === 'chat-big'),
  );
  const retryDownloads = fake.downloads.slice(downloadsBeforeRetry);
  assert.equal(retryDownloads.length, 1);
  assert.equal(retryDownloads[0]?.token, ROTATED_TOKEN);
  assert.equal(retryDownloads[0]?.filePath, 'photos/chat_big.jpg');
});

test('a chat-sent comment with a placeholder from resolves its profile and avatar through sender_chat', async (t) => {
  const placeholder: TelegramUser = {
    id: 136817688,
    is_bot: true,
    first_name: 'Channel',
    username: 'Channel_Bot',
  };
  const senderChannel: TelegramChat = {
    id: -1002771961083,
    type: 'channel',
    title: 'His 2nd Life',
    username: 'his2ndlife',
  };
  const discussion: TelegramChat = {
    id: -1005935775419,
    type: 'supergroup',
    title: 'h2l_comments',
    username: 'h2l_comments',
  };
  const adminPlaceholder: TelegramUser = {
    id: 613,
    is_bot: true,
    first_name: 'GroupAnonymousBot',
    username: 'GroupAnonymousBot',
  };
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      {
        update_id: 102,
        message: directCommentMessage(52, {
          chat: discussion,
          from: placeholder,
          sender_chat: senderChannel,
          text: 'test2',
        }),
      },
      {
        update_id: 103,
        message: directCommentMessage(53, {
          chat: discussion,
          from: adminPlaceholder,
          sender_chat: {
            id: discussion.id,
            type: 'supergroup',
            title: 'h2l_comments',
          },
        }),
      },
    ],
  });
  fake.state.chatPhotos[String(senderChannel.id)] = {
    big_file_id: 'sender-big',
    small_file_id: 'sender-small',
  };
  fake.state.files['sender-big'] = {
    filePath: 'photos/sender_big.png',
    bytes: pngBytes(52),
    contentType: 'image/png',
  };
  // The placeholder users have photos the resolver must never consult.
  addUserPhoto(fake, placeholder.id, [
    { fileId: 'placeholder-photo', filePath: 'photos/placeholder.png', bytes: pngBytes(99) },
  ]);
  addUserPhoto(fake, adminPlaceholder.id, [
    {
      fileId: 'admin-placeholder-photo',
      filePath: 'photos/admin_placeholder.png',
      bytes: pngBytes(98),
    },
  ]);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(localExtension(fake, () => clock.now()));
  const transport = new ScriptedTransport();
  const uploader = new FakeAvatarUploader();
  const pipeline = pipelineFor({ repo, clock, transport, registry, avatarStorage: uploader });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.created, 2);

  const comment52 = await repo.findInteractionBySiloItem(account.id, 'comment:-1005935775419:52');
  assert.ok(comment52 !== undefined);
  assert.equal(comment52.authorIdentity, 'telegram:channel:-1002771961083');
  assert.ok(comment52.authorId !== undefined, 'the channel sender becomes a shared author');
  assert.equal(comment52.authorDisplayName, 'His 2nd Life');
  assert.equal(comment52.authorHandle, '@his2ndlife');
  assert.equal(comment52.authorProfileUrl, 'https://t.me/his2ndlife');
  assert.equal(comment52.authorAvatarUrl, undefined);

  const admin = await repo.findInteractionBySiloItem(account.id, 'comment:-1005935775419:53');
  assert.ok(admin !== undefined);
  assert.equal(admin.authorIdentity, 'telegram:supergroup:-1005935775419');
  assert.ok(admin.authorId !== undefined, 'the anonymous supergroup becomes a shared author');
  assert.equal(admin.authorDisplayName, 'h2l_comments');
  assert.equal(admin.authorAvatarUrl, undefined);

  const authors = await repo.listAuthors();
  assert.deepEqual(
    authors.map((author) => [author.authorNativeId, author.authorIdentity]),
    [
      ['channel:-1002771961083', 'telegram:channel:-1002771961083'],
      ['supergroup:-1005935775419', 'telegram:supergroup:-1005935775419'],
    ],
    'the real chat senders share their authors while no placeholder user becomes one',
  );
  assert.ok(
    fake.calls.some(
      (call) =>
        call.method === 'getChat' && call.params.get('chat_id') === String(senderChannel.id),
    ),
    'the sender chat supplies the avatar candidate',
  );
  assert.equal(
    fake.calls.some(
      (call) =>
        call.method === 'getUserProfilePhotos' &&
        (call.params.get('user_id') === String(placeholder.id) ||
          call.params.get('user_id') === String(adminPlaceholder.id)),
    ),
    false,
    'the placeholder users never supply an avatar',
  );
  assert.ok(fake.downloads.some((call) => call.filePath === 'photos/sender_big.png'));
  assert.equal(
    fake.downloads.some(
      (call) =>
        call.filePath === 'photos/placeholder.png' ||
        call.filePath === 'photos/admin_placeholder.png',
    ),
    false,
    'no placeholder user photo is downloaded',
  );
  const summary = await pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 1);
  assert.equal(summary.succeeded, 1);
  assert.equal(uploader.uploads.length, 1);
  const uploaded = await repo.getInteraction(comment52.id);
  assert.ok(uploaded?.authorAvatarUrl !== undefined);
  assert.equal((await repo.getInteraction(admin.id))?.authorAvatarUrl, undefined);
});

test('a sender_chat avatar candidate enters the ordinary author avatar job and uploads to the live source page', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: senderChatCommentMessage(605) },
    ],
  });
  const chatBytes = pngBytes(75);
  fake.state.chatPhotos[String(ANNOUNCEMENT_CHAT.id)] = {
    big_file_id: 'chat-big',
    small_file_id: 'chat-small',
  };
  fake.state.files['chat-big'] = {
    filePath: 'photos/chat_big.png',
    bytes: chatBytes,
    contentType: 'image/png',
  };
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(localExtension(fake, () => clock.now()));
  const transport = new ScriptedTransport();
  const uploader = new FakeAvatarUploader();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    sourcePageRenderer: renderSourcePageHtml,
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger: new CollectingLogger(),
    fetch: globalThis.fetch,
    avatarStorage: uploader,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.created, 1);
  assert.equal(transport.requests.length, 1);
  const interaction = await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:605');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.authorIdentity, 'telegram:channel:-1003333');
  assert.ok(interaction.authorId !== undefined);
  assert.equal(interaction.authorAvatarUrl, undefined);
  const authors = await repo.listAuthors();
  assert.deepEqual(
    authors.map((author) => [author.authorNativeId, author.authorIdentity]),
    [['channel:-1003333', 'telegram:channel:-1003333']],
  );
  const job = await repo.getAvatarJob(interaction.authorId);
  assert.ok(job !== undefined, 'the ordinary author-scoped avatar job exists');
  assert.equal(job.mode, 'upload');
  assert.deepEqual(Buffer.from(job.bytes ?? []), Buffer.from(chatBytes));
  const summary = await pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 1);
  assert.equal(summary.succeeded, 1);
  assert.equal(uploader.uploads.length, 1);
  const uploaded = await repo.getInteraction(interaction.id);
  assert.ok(uploaded?.authorAvatarUrl !== undefined);
  const storedPage = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(storedPage !== undefined);
  const rendered = await pipeline.renderSourcePage(storedPage.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(
    rendered.html.includes(`<img class="u-photo" src="${uploaded.authorAvatarUrl}" alt="">`),
  );
  assert.equal(
    fake.downloads.some((call) => call.filePath === 'photos/chat_big.png'),
    true,
    'the extension supplied the candidate bytes during the observation',
  );
});

test('a sender_chat with no chat photo leaves the text profile, no avatar, and no retry job', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: senderChatCommentMessage(603) },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(localExtension(fake, () => clock.now()));
  const transport = new ScriptedTransport();
  const uploader = new FakeAvatarUploader();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    sourcePageRenderer: renderSourcePageHtml,
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger: new CollectingLogger(),
    fetch: globalThis.fetch,
    avatarStorage: uploader,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.created, 1);
  assert.equal(transport.requests.length, 1);
  const interaction = await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:603');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.authorDisplayName, 'Announcements');
  assert.equal(interaction.authorHandle, '@announce');
  assert.equal(interaction.authorProfileUrl, 'https://t.me/announce');
  assert.equal(interaction.authorAvatarUrl, undefined);
  const authors = await repo.listAuthors();
  assert.deepEqual(
    authors.map((author) => [author.authorNativeId, author.authorIdentity]),
    [['channel:-1003333', 'telegram:channel:-1003333']],
    'a chat sender without a photo still creates its shared author',
  );
  assert.deepEqual(
    await repo.listDueAvatarJobs(clock.now()),
    [],
    'a missing chat photo queues no retry job',
  );
  assert.ok(
    fake.calls.some(
      (call) =>
        call.method === 'getChat' && call.params.get('chat_id') === String(ANNOUNCEMENT_CHAT.id),
    ),
  );
  assert.equal(fake.calls.some((call) => call.method === 'getFile'), false);
  const storedPage = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(storedPage !== undefined);
  const rendered = await pipeline.renderSourcePage(storedPage.opaqueId);
  assert.ok(rendered !== undefined);
  assert.equal(rendered.html.includes('<img'), false);
  assert.ok(
    rendered.html.includes('<a class="u-url p-name" href="https://t.me/announce">Announcements</a>'),
  );
  assert.ok(rendered.html.includes('<span class="p-nickname">@announce</span>'));
});

test('Telegram fetchAvatar re-lists or re-downloads safely from a descriptor, returns unavailable for permanent cases, and throws sanitized errors for transient ones', async (t) => {
  const photoBytes = jpegBytes(91);
  const fake = await startFakeTelegram(t);
  fake.state.files['file-1'] = {
    filePath: 'photos/file_1.jpg',
    bytes: photoBytes,
    contentType: 'image/jpeg',
  };
  fake.state.photosByUser['501'] = [
    [{ file_id: 'file-1', width: 640, height: 640 }],
  ];
  const extension = localExtension(fake);
  const identity = await extension.deriveIdentity(context(), TOKEN);
  const userDescriptor = JSON.stringify({ kind: 'user', userId: 501 });
  const fileDescriptor = JSON.stringify({ kind: 'file', fileId: 'file-1' });
  const userResult = await extension.fetchAvatar!(
    context(),
    identity,
    'telegram:private:501',
    userDescriptor,
    TOKEN,
  );
  assert.deepEqual(userResult, { kind: 'bytes', bytes: photoBytes, mediaType: 'image/jpeg' });
  assert.ok(
    fake.calls.some(
      (call) => call.method === 'getUserProfilePhotos' && call.params.get('user_id') === '501',
    ),
  );
  const fileResult = await extension.fetchAvatar!(
    context(),
    identity,
    'telegram:channel:-1003333',
    fileDescriptor,
    TOKEN,
  );
  assert.deepEqual(fileResult, { kind: 'bytes', bytes: photoBytes, mediaType: 'image/jpeg' });

  const callsBeforeInvalid = fake.calls.length;
  const downloadsBeforeInvalid = fake.downloads.length;
  for (const descriptor of [
    '',
    '   ',
    'not json',
    '[]',
    'null',
    '{"kind":"nope"}',
    '{"kind":"user"}',
    '{"kind":"user","userId":"501"}',
    '{"kind":"user","userId":0}',
    '{"kind":"user","userId":1.5}',
    '{"kind":"file"}',
    '{"kind":"file","fileId":""}',
    '{"kind":"chat"}',
    '{"kind":"chat","chatId":"-1003333"}',
    '{"kind":"chat","chatId":0}',
    '{"kind":"chat","chatId":1.5}',
  ]) {
    assert.deepEqual(
      await extension.fetchAvatar!(context(), identity, 'telegram:private:501', descriptor, TOKEN),
      { kind: 'unavailable' },
      descriptor,
    );
  }
  assert.equal(fake.calls.length, callsBeforeInvalid, 'a malformed descriptor never reaches the Bot API');
  assert.equal(fake.downloads.length, downloadsBeforeInvalid);

  // No photo listed for the user is permanently unavailable.
  fake.state.photosByUser['777'] = [];
  assert.deepEqual(
    await extension.fetchAvatar!(
      context(),
      identity,
      'telegram:private:777',
      JSON.stringify({ kind: 'user', userId: 777 }),
      TOKEN,
    ),
    { kind: 'unavailable' },
  );
  // A permanently rejected file id is unavailable.
  fake.state.photosByUser['778'] = [[{ file_id: 'no-such-file', width: 640, height: 640 }]];
  assert.deepEqual(
    await extension.fetchAvatar!(
      context(),
      identity,
      'telegram:private:778',
      JSON.stringify({ kind: 'user', userId: 778 }),
      TOKEN,
    ),
    { kind: 'unavailable' },
  );

  // A transient binary download throws a retryable, token-free error.
  fake.state.downloadError = { status: 503, remaining: 1 };
  await assert.rejects(
    () => extension.fetchAvatar!(context(), identity, 'telegram:private:501', userDescriptor, TOKEN),
    (error: unknown) =>
      error instanceof SiloError &&
      error.status === 503 &&
      extension.classifyError(error) === 'transient' &&
      !String(error).includes(TOKEN) &&
      !String(error).includes('/bot'),
  );

  // A transient listing failure throws a sanitized retryable error.
  fake.state.forcedError = {
    method: 'getUserProfilePhotos',
    status: 503,
    remaining: 1,
  };
  await assert.rejects(
    () => extension.fetchAvatar!(context(), identity, 'telegram:private:501', userDescriptor, TOKEN),
    (error: unknown) =>
      error instanceof SiloError &&
      error.status === 503 &&
      extension.classifyError(error) === 'transient' &&
      !String(error).includes(TOKEN),
  );

  // A rate-limited getFile keeps its status and Retry-After hint.
  fake.state.forcedError = {
    method: 'getFile',
    status: 429,
    remaining: 1,
    body: {
      ok: false,
      error_code: 429,
      description: 'Too Many Requests: retry after 2',
      parameters: { retry_after: 2 },
    },
  };
  await assert.rejects(
    () => extension.fetchAvatar!(context(), identity, 'telegram:private:501', userDescriptor, TOKEN),
    (error: unknown) =>
      error instanceof SiloError &&
      error.status === 429 &&
      error.retryAfterMs === 2_000 &&
      !String(error).includes(TOKEN),
  );

  // A transport error that echoes the token-bearing URL is redacted.
  const failingFetch: typeof globalThis.fetch = async (input) => {
    throw new Error(`request to ${String(input)} failed with ${TOKEN}`);
  };
  await assert.rejects(
    () =>
      extension.fetchAvatar!(
        { ...context(), fetch: failingFetch },
        identity,
        'telegram:private:501',
        fileDescriptor,
        TOKEN,
      ),
    (error: unknown) =>
      error instanceof SiloError &&
      error.status === 503 &&
      !String(error).includes(TOKEN) &&
      !String(error).includes(encodeURIComponent(TOKEN)),
  );
});

test('the shipped registry applies the configured Telegram apiBaseUrl and ignores unknown Telegram settings', async (t) => {
  const fake = await startFakeTelegram(t);
  const configured = createExtensionRegistry({
    telegram: {
      apiBaseUrl: fake.server.origin,
      longPollTimeoutSeconds: 0,
      pageSize: 7,
      commandMessages: REQUIRED_COMMAND_MESSAGES,
    },
  });
  const extension = configured.get('telegram');
  assert.ok(extension !== undefined);
  const identity = await extension.deriveIdentity(context(), TOKEN);
  assert.equal(identity.accountId, 'telegram:private:900');
  assert.equal(identity.displayName, '@luigi_test_bot');
  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  assert.deepEqual(fetched.items, []);
  const getUpdates = fake.calls.find((call) => call.method === 'getUpdates');
  assert.equal(getUpdates?.params.get('timeout'), '10', 'the extension keeps its own long-poll default');
  assert.equal(getUpdates?.params.get('limit'), '100', 'the extension keeps its own page-size default');
  // The default registry keeps the shipped ids and does not contact the fake.
  const shipped = createExtensionRegistry({
    telegram: { commandMessages: REQUIRED_COMMAND_MESSAGES },
  });
  assert.deepEqual(shipped.ids(), ['mastodon', 'telegram']);
  assert.throws(
    () => createExtensionRegistry({ telegram: 'not an object' }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes('extensions.telegram.commandMessages'),
  );
});

interface HeldS3Response {
  readonly request: RecordedRequest;
  respond(status?: number, body?: string, headers?: Record<string, string>): void;
}

async function startHeldS3(t: TestContext): Promise<{
  readonly server: LocalServer;
  readonly held: HeldS3Response[];
}> {
  const held: HeldS3Response[] = [];
  const server = await startServer((request, response) => {
    held.push({
      request,
      respond(status = 200, body = '', headers = {}) {
        response.writeHead(status, headers);
        response.end(body);
      },
    });
  });
  t.after(() => server.close());
  return { server, held };
}

test('Telegram performs no photo, getChat, getFile or download work without the avatar storage signal, while keeping text profiles', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: directCommentMessage() },
      { update_id: 103, message: senderChatCommentMessage(604) },
    ],
  });
  addUserPhoto(fake, 501, [
    { fileId: 'bob-photo', filePath: 'photos/bob.png', bytes: pngBytes(5) },
  ]);
  fake.state.chatPhotos[String(ANNOUNCEMENT_CHAT.id)] = {
    big_file_id: 'chat-big',
    small_file_id: 'chat-small',
  };
  fake.state.files['chat-big'] = {
    filePath: 'photos/chat_big.png',
    bytes: pngBytes(6),
    contentType: 'image/png',
  };
  const extension = localExtension(fake);
  const identity = await extension.deriveIdentity(context(), TOKEN);

  const callsBefore = fake.calls.length;
  const disabled: ExtensionContext = {
    fetch: globalThis.fetch,
    signal: new AbortController().signal,
    logger: LOGGER,
    avatarsEnabled: false,
  };
  const fetched = await extension.fetchItems(disabled, identity, TOKEN);
  const comments = fetched.items.filter((entry) => entry.item.kind === 'comment');
  assert.equal(comments.length, 2);
  const profiles = comments.map((entry) => extension.normalize(entry.item, identity).authorProfile);
  const bobProfile = profiles.find((profile) => profile?.displayName === 'Bob');
  assert.ok(bobProfile !== undefined);
  assert.equal(bobProfile.handle, '@bob');
  assert.equal(bobProfile.profileUrl, 'https://t.me/bob');
  assert.equal(bobProfile.avatar, undefined, 'no user photo is fetched when storage is absent');
  const chatProfile = profiles.find((profile) => profile?.displayName === 'Announcements');
  assert.ok(chatProfile !== undefined);
  assert.equal(chatProfile.handle, '@announce');
  assert.equal(chatProfile.profileUrl, 'https://t.me/announce');
  assert.equal(chatProfile.avatar, undefined, 'no getChat/chat photo work happens when storage is absent');
  assert.deepEqual(
    fake.calls.slice(callsBefore).map((call) => call.method),
    ['getUpdates'],
    'the poll makes no getUserProfilePhotos, getChat or getFile call',
  );
  assert.equal(fake.downloads.length, 0);

  const beforeAbsent = fake.calls.length;
  const absentSignal: ExtensionContext = {
    fetch: globalThis.fetch,
    signal: new AbortController().signal,
    logger: LOGGER,
  };
  const fetchedAbsent = await extension.fetchItems(
    { ...absentSignal, cursor: fetched.nextCursor },
    identity,
    TOKEN,
  );
  assert.equal(fetchedAbsent.items.length, 0);
  assert.deepEqual(
    fake.calls.slice(beforeAbsent).map((call) => call.method),
    ['getUpdates'],
    'an absent flag also disables every avatar call',
  );

  const deferred = await extension.fetchAvatar!(
    disabled,
    identity,
    'telegram:private:501',
    JSON.stringify({ kind: 'user', userId: 501 }),
    TOKEN,
  );
  assert.deepEqual(deferred, { kind: 'unavailable' });
  assert.equal(fake.downloads.length, 0, 'deferred avatar fetch performs no download without storage');
});

test('with avatars enabled, excluded Telegram comments cause no profile or chat photo lookup and no avatar job while a direct comment keeps its profile and avatar', async (t) => {
  const directBytes = pngBytes(121);
  const OTHER_CHAT: TelegramChat = {
    id: -1004444,
    type: 'channel',
    title: 'Other Chat',
    username: 'other_chat',
  };
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      {
        update_id: 102,
        message: directCommentMessage(501, {
          from: { id: 811, is_bot: false, first_name: 'Dana', username: 'dana' },
        }),
      },
      {
        update_id: 103,
        message: replyToCommentMessage(502, discussionMessage(501), {
          from: { id: 812, is_bot: false, first_name: 'Nora', username: 'nora' },
        }),
      },
      {
        update_id: 104,
        message: {
          message_id: 503,
          date: 1_004,
          chat: GROUP,
          from: { id: 813, is_bot: false, username: 'thread_user' },
          text: 'A comment that only carries the thread identifier.',
          message_thread_id: 500,
        },
      },
      {
        update_id: 105,
        message: replyToCommentMessage(
          504,
          {
            message_id: 999,
            date: 1_002,
            chat: GROUP,
            from: BOB,
            text: 'A parent the routing state never saw.',
          },
          { from: { id: 814, is_bot: false, first_name: 'Uma', username: 'uma' } },
        ),
      },
      {
        update_id: 106,
        message: {
          message_id: 505,
          date: 1_005,
          chat: GROUP,
          from: { id: 815, is_bot: false, first_name: 'Victor', username: 'victor' },
          text: 'An external reply to another discussion message.',
          external_reply: {
            origin: { type: 'user', date: 1_002, sender_user: BOB },
            chat: GROUP,
            message_id: 501,
          },
          message_thread_id: 500,
        },
      },
      {
        update_id: 107,
        message: {
          message_id: 506,
          date: 1_006,
          chat: GROUP,
          sender_chat: OTHER_CHAT,
          text: 'A nested comment attributed to another chat.',
          reply_to_message: discussionMessage(501),
          message_thread_id: 500,
        },
      },
    ],
  });
  addUserPhoto(fake, 811, [
    {
      fileId: 'direct-photo',
      filePath: 'photos/direct_avatar.png',
      bytes: directBytes,
      width: 640,
      height: 640,
      fileSize: directBytes.byteLength,
      contentType: 'image/png',
    },
  ]);
  for (const userId of [812, 813, 814, 815]) {
    addUserPhoto(fake, userId, [
      {
        fileId: `excluded-${userId}`,
        filePath: `photos/excluded_${userId}.png`,
        bytes: pngBytes(140 + userId),
        width: 640,
        height: 640,
      },
    ]);
  }
  fake.state.chatPhotos[String(OTHER_CHAT.id)] = {
    big_file_id: 'other-chat-big',
    small_file_id: 'other-chat-small',
  };
  fake.state.files['other-chat-big'] = {
    filePath: 'photos/other_chat_big.png',
    bytes: pngBytes(171),
    contentType: 'image/png',
  };
  fake.state.files['other-chat-small'] = {
    filePath: 'photos/other_chat_small.png',
    bytes: pngBytes(172),
    contentType: 'image/png',
  };

  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const extension = localExtension(fake, () => clock.now());
  const registry = new ExtensionRegistry();
  registry.register(extension);
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const uploader = new FakeAvatarUploader();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    sourcePageRenderer: renderSourcePageHtml,
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger,
    fetch: globalThis.fetch,
    avatarStorage: uploader,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.siloPosts, 1);
  assert.equal(poll.created, 1);
  assert.equal(poll.dropped, 5);
  assert.equal(poll.suppressed, 0);
  assert.equal(transport.requests.length, 1);
  assert.equal(transport.requests[0]?.target, OWN_POST_URL);

  const interactions = await repo.listInteractions(account.id);
  assert.equal(interactions.length, 1);
  const direct = interactions[0]!;
  assert.equal(direct.siloItemId, 'comment:-1002222:501');
  assert.equal(direct.authorIdentity, 'telegram:private:811');
  assert.equal(direct.authorDisplayName, 'Dana');
  assert.equal(direct.authorHandle, '@dana');
  assert.equal(direct.authorProfileUrl, 'https://t.me/dana');
  const job = await repo.getAvatarJob(direct.authorId!);
  assert.ok(job !== undefined);
  assert.equal(job.mode, 'upload');
  assert.equal(job.mediaType, 'image/png');
  assert.deepEqual(Buffer.from(job.bytes ?? []), Buffer.from(directBytes));
  const dueJobs = await repo.listDueAvatarJobs(new Date(clock.now().getTime() + 60_000));
  assert.deepEqual(
    dueJobs.map((entry) => entry.authorId),
    [direct.authorId],
    'the direct commenter is the only author with an avatar job',
  );
  for (const excluded of ['502', '503', '504', '505', '506']) {
    assert.equal(
      await repo.findInteractionBySiloItem(account.id, `comment:-1002222:${excluded}`),
      undefined,
      `excluded comment ${excluded} has no interaction or avatar job`,
    );
  }
  assert.deepEqual(
    [
      ...new Set(
        fake.calls
          .filter((call) => call.method === 'getUserProfilePhotos')
          .map((call) => call.params.get('user_id')),
      ),
    ].sort(),
    ['811'],
    'only the direct commenter is listed for a profile photo',
  );
  assert.deepEqual(
    fake.calls.filter((call) => call.method === 'getChat').map((call) => call.params.get('chat_id')),
    [],
    'an excluded sender_chat comment causes no getChat lookup',
  );
  assert.deepEqual(
    fake.calls.filter((call) => call.method === 'getFile').map((call) => call.params.get('file_id')),
    ['direct-photo'],
    'only the direct commenter photo file is looked up',
  );
  assert.deepEqual(
    fake.downloads.map((call) => call.filePath),
    ['photos/direct_avatar.png'],
    'only the direct commenter photo is downloaded',
  );

  const upload = await pipeline.runAvatarJobs();
  assert.equal(upload.succeeded, 1);
  assert.equal(upload.failed, 0);
  assert.equal(uploader.uploads.length, 1);
  assert.deepEqual(Buffer.from(uploader.uploads[0]!.bytes), Buffer.from(directBytes));
  assert.equal(await repo.getAvatarJob(direct.authorId!), undefined);
  const stored = await repo.getInteraction(direct.id);
  assert.ok(stored?.authorAvatarUrl !== undefined);
  const page = await repo.findSourcePageByInteraction(direct.id);
  assert.ok(page !== undefined);
  const rendered = await pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes('class="u-url p-name" href="https://t.me/dana"'));
  assert.ok(rendered.html.includes('Dana</a>'));
  assert.ok(rendered.html.includes('<span class="p-nickname">@dana</span>'));
  assert.ok(rendered.html.includes(`<img class="u-photo" src="${stored.authorAvatarUrl}" alt="">`));
  assert.equal(transport.requests.length, 1, 'avatar upload never redelivers the Webmention');
  assert.equal(
    logger.entries.filter((entry) => entry.message === 'item classified as nothing').length,
    5,
  );
});

test('repeated observations of one comment in a batch keep a resolved avatar on each stream occurrence with one avatar lookup', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: directCommentMessage(710, { text: 'Original body' }) },
      { update_id: 103, edited_message: directCommentMessage(710, { text: 'Edited body' }) },
    ],
  });
  addUserPhoto(fake, BOB.id, [
    {
      fileId: 'bob-batch-photo',
      filePath: 'photos/bob_batch.png',
      bytes: pngBytes(191),
      contentType: 'image/png',
    },
  ]);
  const extension = localExtension(fake);
  const identity: SiloIdentity = await extension.deriveIdentity(context(), TOKEN);
  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  const streamItems = (fetched.stream ?? []).flatMap((entry) =>
    entry.kind === 'item' ? [entry.item] : [],
  );
  assert.deepEqual(
    streamItems.map((entry) => entry.item.kind),
    ['channel-post', 'comment', 'comment'],
    'each ordinary observation keeps its own ascending update position',
  );
  const commentItems = streamItems.filter((entry) => entry.item.kind === 'comment');
  assert.deepEqual(
    commentItems.map((entry) => extension.normalize(entry.item, identity).body),
    ['Original body', 'Edited body'],
  );
  for (const entry of commentItems) {
    const avatar = extension.normalize(entry.item, identity).authorProfile?.avatar;
    assert.equal(avatar?.kind, 'bytes', 'each occurrence carries the resolved avatar');
  }
  assert.deepEqual(
    fake.calls
      .filter((call) => call.method === 'getUserProfilePhotos')
      .map((call) => call.params.get('user_id')),
    ['501'],
    'the per-user resolver makes one Bot API lookup for repeated occurrences',
  );
  const latest = fetched.items.find(
    (entry) => String(entry.itemId) === 'comment:-1002222:710',
  );
  assert.ok(latest !== undefined, 'the deduped item list keeps the latest observation');
  assert.equal(extension.normalize(latest.item, identity).body, 'Edited body');
});

test('Telegram comments classify as in-reply-to by directness alone and choose the body with the single text-then-caption content rule', async (t) => {
  const linkText = 'https://example.org/only-a-link';
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      {
        update_id: 102,
        channel_post: channelPostMessage(11, { text: undefined, entities: undefined }),
      },
      {
        update_id: 103,
        message: directCommentMessage(601, {
          text: undefined,
          caption: undefined,
          entities: [],
          photo: photoAttachment('comment-photo-601'),
        }),
      },
      {
        update_id: 104,
        message: directCommentMessage(602, { text: ' \n\t ', entities: [] }),
      },
      {
        update_id: 105,
        message: directCommentMessage(603, {
          text: undefined,
          caption: '  \t\n ',
          entities: [],
        }),
      },
      {
        update_id: 106,
        message: directCommentMessage(604, { text: '', caption: '   ', entities: [] }),
      },
      { update_id: 107, message: directCommentMessage(605) },
      {
        update_id: 108,
        message: directCommentMessage(606, {
          text: undefined,
          caption: '  A photo caption with words\n',
          entities: [],
          photo: photoAttachment('comment-photo-606'),
        }),
      },
      {
        update_id: 109,
        message: directCommentMessage(607, {
          text: '  Text wins over caption  ',
          caption: 'Caption loses',
          entities: [],
        }),
      },
      {
        update_id: 110,
        message: directCommentMessage(608, {
          text: ' \n ',
          caption: '  Caption fallback keeps formatting\n  second line ',
          entities: [],
        }),
      },
      {
        update_id: 111,
        message: directCommentMessage(609, {
          text: '',
          caption: 'Empty text falls back to caption',
          entities: [],
        }),
      },
      {
        update_id: 112,
        message: directCommentMessage(610, {
          text: linkText,
          caption: 'ignored caption',
          entities: entityFor(linkText, linkText),
        }),
      },
      {
        update_id: 113,
        message: directCommentMessage(611, {
          text: undefined,
          caption: undefined,
          entities: [],
          sticker: stickerAttachment('comment-sticker-611'),
        }),
      },
      {
        update_id: 114,
        message: directCommentMessage(612, {
          text: undefined,
          caption: undefined,
          entities: [],
          document: documentAttachment('comment-document-612'),
        }),
      },
      {
        update_id: 115,
        message: directCommentMessage(613, {
          text: undefined,
          caption: undefined,
          entities: [],
          video: videoAttachment('comment-video-613'),
        }),
      },
    ],
  });
  const extension = localExtension(fake);
  const identity: SiloIdentity = await extension.deriveIdentity(context(), TOKEN);
  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  const byId = new Map(
    fetched.items.map((entry) => [String(entry.itemId), entry.item] as const),
  );

  const expectedBodies: ReadonlyArray<readonly [string, string]> = [
    ['601', ''],
    ['602', ' \n\t '],
    ['603', '  \t\n '],
    ['604', ''],
    ['605', 'Thanks! My notes are at https://example.org/notes/1'],
    ['606', '  A photo caption with words\n'],
    ['607', '  Text wins over caption  '],
    ['608', ' \n '],
    ['609', ''],
    ['610', linkText],
    ['611', ''],
    ['612', ''],
    ['613', ''],
  ];
  for (const [id, body] of expectedBodies) {
    const item = byId.get(`comment:-1002222:${id}`);
    assert.ok(item !== undefined, `comment ${id} reaches classification`);
    assert.equal(
      extension.classify(item, identity),
      'in-reply-to',
      `comment ${id} is in-reply-to by its direct parent alone`,
    );
    const normalized = extension.normalize(item, identity);
    assert.equal(normalized.body, body, `comment ${id} body follows the text-then-caption rule`);
    assert.ok(
      normalized.links.some(
        (link) => link.url === 'https://t.me/own_channel/10' && link.role === 'reply-to',
      ),
      `comment ${id} keeps the channel post as its reply-to subject`,
    );
  }
  assert.equal(
    extension.normalize(byId.get('comment:-1002222:608')!, identity).body,
    ' \n ',
    'a present text field wins over a caption even when the text is whitespace-only',
  );
  assert.equal(
    extension.normalize(byId.get('comment:-1002222:609')!, identity).body,
    '',
    'an empty text field wins over a caption',
  );
  const linkItem = byId.get('comment:-1002222:610');
  assert.ok(linkItem !== undefined);
  assert.ok(
    extension
      .normalize(linkItem, identity)
      .links.some((link) => link.url === linkText && link.role === 'in-body'),
    'a link-only comment stays an interaction and keeps its in-body link',
  );

  const textPost = byId.get('channel-post:-1001111:10');
  const noTextPost = byId.get('channel-post:-1001111:11');
  assert.ok(textPost !== undefined && noTextPost !== undefined);
  assert.equal(extension.classify(textPost, identity), 'silo-post');
  assert.equal(
    extension.classify(noTextPost, identity),
    'silo-post',
    'a channel post with no text stays a silo post',
  );
  assert.equal(extension.normalize(noTextPost, identity).body, '');
  assert.equal(JSON.parse(fetched.nextCursor ?? '{}').nextOffset, 116);
});

test('a Telegram channel post keeps the text-first body when its text is whitespace-only and a caption is present', async (t) => {
  const post = channelPostMessage(12, {
    text: ' \n\t ',
    caption: 'A channel post caption the silo-post body does not select.',
    entities: [],
    caption_entities: [],
  });
  const fake = await startFakeTelegram(t, {
    updates: [{ update_id: 101, channel_post: post }],
  });
  const extension = localExtension(fake);
  const identity: SiloIdentity = await extension.deriveIdentity(context(), TOKEN);
  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  const item = fetched.items.find(
    (entry) => String(entry.itemId) === 'channel-post:-1001111:12',
  )?.item;
  assert.ok(item !== undefined);
  assert.equal(extension.classify(item, identity), 'silo-post');
  assert.equal(
    extension.normalize(item, identity).body,
    ' \n\t ',
    'the silo-post body uses the same text-first content rule as comments',
  );
});

test('automatic-forward recognition without forward_origin keeps the text-first content matching semantics', async (t) => {
  const captionedPost = channelPostMessage(10, {
    text: undefined,
    caption: 'A captioned channel post',
    entities: undefined,
    caption_entities: [],
  });
  const whitespaceTextPost = channelPostMessage(12, {
    text: '   ',
    caption: 'The caption is not selected while a text field is present.',
    entities: [],
    caption_entities: [],
  });
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: captionedPost },
      { update_id: 102, channel_post: whitespaceTextPost },
      {
        update_id: 103,
        message: {
          message_id: 520,
          date: 1_001,
          chat: GROUP,
          sender_chat: CHANNEL,
          is_automatic_forward: true,
          text: ' \n\t ',
          caption: 'A captioned channel post',
          entities: [],
          caption_entities: [],
        },
      },
      {
        update_id: 104,
        message: {
          message_id: 521,
          date: 1_001,
          chat: GROUP,
          sender_chat: CHANNEL,
          is_automatic_forward: true,
          text: '   ',
          entities: [],
        },
      },
    ],
  });
  const extension = localExtension(fake);
  const identity: SiloIdentity = await extension.deriveIdentity(context(), TOKEN);
  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  const cursor = JSON.parse(fetched.nextCursor ?? '{}') as {
    links: Record<string, string>;
  };
  assert.equal(
    cursor.links['-1002222:520'],
    undefined,
    'whitespace text stays different from a non-blank caption when matching automatic forwards',
  );
  assert.equal(
    cursor.links['-1002222:521'],
    '-1001111:12',
    'identical whitespace text still recognizes an automatic forward without forward_origin',
  );
});

test('a Telegram media comment edited to gain text and a text comment edited to blank both stay in-reply-to under the content-agnostic rule', async (t) => {
  const imageOnly = directCommentMessage(610, {
    text: undefined,
    caption: undefined,
    entities: [],
    photo: photoAttachment('edited-photo-610'),
    date: 1_002,
  });
  const willBeCleared = directCommentMessage(611, {
    text: 'This text will be removed by an edit.',
    entities: [],
    date: 1_003,
  });
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: imageOnly },
      { update_id: 103, message: willBeCleared },
    ],
  });
  const extension = localExtension(fake);
  const identity: SiloIdentity = await extension.deriveIdentity(context(), TOKEN);
  const first = await extension.fetchItems(context(), identity, TOKEN);
  const firstById = new Map(
    first.items.map((entry) => [String(entry.itemId), entry.item] as const),
  );
  const firstImage = firstById.get('comment:-1002222:610');
  const firstText = firstById.get('comment:-1002222:611');
  assert.ok(firstImage !== undefined && firstText !== undefined);
  assert.equal(extension.classify(firstImage, identity), 'in-reply-to');
  assert.equal(extension.normalize(firstImage, identity).body, '');
  assert.equal(extension.classify(firstText, identity), 'in-reply-to');
  assert.equal(
    extension.normalize(firstText, identity).body,
    'This text will be removed by an edit.',
  );
  const firstCursor = first.nextCursor ?? '';
  assert.equal(JSON.parse(firstCursor).nextOffset, 104);

  fake.state.updates.push(
    {
      update_id: 104,
      edited_message: { ...imageOnly, text: 'Added words after editing', date: 1_010 },
    },
    {
      update_id: 105,
      edited_message: { ...willBeCleared, text: '  \n\t ', date: 1_011 },
    },
  );
  const second = await extension.fetchItems(
    { ...context(), cursor: firstCursor },
    identity,
    TOKEN,
  );
  const secondById = new Map(
    second.items.map((entry) => [String(entry.itemId), entry.item] as const),
  );
  const gainedText = secondById.get('comment:-1002222:610');
  const clearedText = secondById.get('comment:-1002222:611');
  assert.ok(gainedText !== undefined, 'the edited media comment reaches classification');
  assert.ok(clearedText !== undefined, 'the edited text comment reaches classification');
  assert.equal(extension.classify(gainedText, identity), 'in-reply-to');
  const gainedNormalized = extension.normalize(gainedText, identity);
  assert.equal(gainedNormalized.body, 'Added words after editing');
  assert.ok(
    gainedNormalized.links.some(
      (link) => link.url === 'https://t.me/own_channel/10' && link.role === 'reply-to',
    ),
    "the edited comment still resolves to the channel's silo post",
  );
  assert.equal(extension.classify(clearedText, identity), 'in-reply-to');
  assert.equal(extension.normalize(clearedText, identity).body, '  \n\t ');
  assert.equal(JSON.parse(second.nextCursor ?? '{}').nextOffset, 106);
});

async function telegramPipelineHarness(
  fake: FakeTelegram,
  clock: FakeClock,
  options: {
    extension?: ReturnType<typeof localExtension>;
    avatarStorage?: AvatarUploader;
  } = {},
) {
  const extension = options.extension ?? localExtension(fake, () => clock.now());
  const registry = new ExtensionRegistry();
  registry.register(extension);
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const pipeline = pipelineFor({
    repo,
    clock,
    transport,
    registry,
    logger,
    ...(options.avatarStorage === undefined ? {} : { avatarStorage: options.avatarStorage }),
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  return { extension, repo, transport, logger, pipeline, account };
}

test('a Telegram image-only comment becomes an in-reply-to interaction with an empty body on the first poll, and an edited_message adding text updates it and redelivers', async (t) => {
  const imageOnly = directCommentMessage(610, {
    text: undefined,
    caption: undefined,
    entities: [],
    photo: photoAttachment('edited-pipeline-photo-610'),
  });
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: imageOnly },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const { repo, transport, pipeline, account } = await telegramPipelineHarness(fake, clock);

  const first = await pipeline.recordPoll(account.id);
  assert.equal(first.siloPosts, 1);
  assert.equal(first.created, 1, 'the image-only comment becomes an interaction on the first poll');
  assert.equal(first.dropped, 0);
  assert.equal(first.suppressed, 0);
  assert.equal(first.sourcePagesMinted.length, 1);
  assert.equal(first.targetsCreated.length, 1);
  assert.equal(first.delivery.attempted, 1);
  assert.equal(transport.requests.length, 1);

  const interaction = await repo.findInteractionBySiloItem(
    account.id,
    'comment:-1002222:610',
  );
  assert.ok(interaction !== undefined);
  assert.equal(interaction.type, 'in-reply-to');
  assert.equal(interaction.body, '');
  assert.deepEqual(interaction.links, [
    { url: 'https://t.me/own_channel/10', role: 'reply-to' },
    { url: OWN_POST_URL, role: 'in-body' },
  ]);
  const page = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  assert.equal(page.state, 'live');
  const [target] = await repo.listTargets(page.id);
  assert.equal(target?.targetUrl, OWN_POST_URL);
  assert.equal(target?.state, 'sent');
  assert.equal(transport.requests[0]?.target, OWN_POST_URL);
  assert.ok(transport.requests[0]?.source.endsWith(`/i/${page.opaqueId}`));
  const firstRendered = await pipeline.renderSourcePage(page.opaqueId);
  assert.equal(firstRendered?.statusCode, 200);
  assert.ok(firstRendered?.html.includes('<div class="e-content"></div>'));
  assert.ok(
    firstRendered?.html.includes(`<a class="u-in-reply-to" href="${OWN_POST_URL}">`),
  );

  const editedText = 'Added words make the image comment propagatable.';
  fake.state.updates.push({
    update_id: 103,
    edited_message: { ...imageOnly, text: editedText, entities: [], date: 1_010 },
  });
  const second = await pipeline.recordPoll(account.id);
  assert.equal(second.siloPosts, 0);
  assert.equal(second.created, 0);
  assert.equal(second.updated, 1);
  assert.equal(second.dropped, 0);
  assert.equal(second.suppressed, 0);
  assert.deepEqual(second.sourcePagesMinted, []);
  assert.equal(second.delivery.attempted, 1);

  const updated = await repo.findInteractionBySiloItem(
    account.id,
    'comment:-1002222:610',
  );
  assert.ok(updated !== undefined);
  assert.equal(updated.id, interaction.id);
  assert.equal(updated.type, 'in-reply-to');
  assert.equal(updated.body, editedText);
  assert.deepEqual(updated.links, [
    { url: 'https://t.me/own_channel/10', role: 'reply-to' },
    { url: OWN_POST_URL, role: 'in-body' },
  ]);
  const updatedPage = await repo.findSourcePageByInteraction(updated.id);
  assert.ok(updatedPage !== undefined);
  assert.equal(updatedPage.opaqueId, page.opaqueId);
  const [updatedTarget] = await repo.listTargets(updatedPage.id);
  assert.equal(updatedTarget?.targetUrl, OWN_POST_URL);
  assert.equal(updatedTarget?.state, 'sent');
  assert.equal(transport.requests.length, 2);
  assert.equal(transport.requests[1]?.target, OWN_POST_URL);
  assert.ok(transport.requests[1]?.source.endsWith(`/i/${updatedPage.opaqueId}`));
  const rendered = await pipeline.renderSourcePage(updatedPage.opaqueId);
  assert.equal(rendered?.statusCode, 200);
  assert.ok(rendered?.html.includes(`<div class="e-content">${editedText}</div>`));
});

test('polling a Telegram photo-only comment records an in-reply-to interaction with an empty body and no target, and fetches no attachment', async (t) => {
  const photoOnly = directCommentMessage(601, {
    text: undefined,
    caption: undefined,
    entities: [],
    photo: photoAttachment('contentless-photo-601'),
    reply_to_message: {
      ...autoForwardCopy(500, 11),
      text: undefined,
      entities: undefined,
    },
  });
  const fake = await startFakeTelegram(t, {
    updates: [
      {
        update_id: 101,
        channel_post: channelPostMessage(11, { text: undefined, entities: undefined }),
      },
      { update_id: 102, message: photoOnly },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const { repo, transport, logger, pipeline, account } = await telegramPipelineHarness(
    fake,
    clock,
  );
  const poll = await pipeline.recordPoll(account.id);

  assert.equal(poll.siloPosts, 1, 'the no-text channel post stays a silo post');
  assert.equal(poll.created, 1, 'the photo-only comment becomes an interaction');
  assert.equal(poll.updated, 0);
  assert.equal(poll.unchanged, 0);
  assert.equal(poll.dropped, 0);
  assert.equal(poll.suppressed, 0);
  assert.equal(poll.sourcePagesMinted.length, 0);
  assert.deepEqual(poll.targetsCreated, []);
  assert.equal(poll.delivery.attempted, 0);
  assert.equal(transport.requests.length, 0);

  const siloPost = await repo.findSiloPostBySiloItem(account.id, 'channel-post:-1001111:11');
  assert.ok(siloPost !== undefined);
  assert.equal(siloPost.siloItemId, 'channel-post:-1001111:11');
  assert.equal(await repo.findSourcePageByInteraction(siloPost.id), undefined);

  const interaction = await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:601');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.type, 'in-reply-to');
  assert.equal(interaction.body, '');
  assert.deepEqual(interaction.links, [
    { url: 'https://t.me/own_channel/11', role: 'reply-to' },
  ]);
  assert.equal(
    await repo.findSourcePageByInteraction(interaction.id),
    undefined,
    'a targetless interaction has no source page to render',
  );
  assert.equal(JSON.stringify(interaction).includes('contentless-photo-601'), false);
  assert.deepEqual(
    pipeline.examinedWithoutWebmention(),
    [],
    'the contentless comment creates no Examined refusal explanation',
  );
  const droppedLogs = logger.entries.filter(
    (entry) => entry.message === 'item classified as nothing',
  );
  assert.deepEqual(droppedLogs, []);
  const createdLogs = logger.entries.filter(
    (entry) => entry.message === 'interaction created',
  );
  assert.deepEqual(
    createdLogs.map((entry) => (entry.data as { siloItemId: string }).siloItemId),
    ['comment:-1002222:601'],
  );
  assert.deepEqual(
    [...new Set(fake.calls.map((call) => call.method))].sort(),
    ['getMe', 'getUpdates', 'setMyCommands'],
    'connect registers the private menu; the photo-only poll makes no attachment or avatar lookup',
  );
  assert.equal(fake.downloads.length, 0, 'the Telegram photo is not downloaded');
});

test('a captioned Telegram photo comment renders its caption as the source page body and keeps its reply-to target and Webmention', async (t) => {
  const caption = 'Look at this photo: the caption is still the comment body.';
  const photo = photoAttachment('captioned-comment-photo-601');
  const photoWithCaption = directCommentMessage(601, {
    text: undefined,
    caption,
    caption_entities: [],
    entities: [],
    photo,
  });
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: photoWithCaption },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const { repo, transport, pipeline, account } = await telegramPipelineHarness(fake, clock);
  const poll = await pipeline.recordPoll(account.id);

  assert.equal(poll.siloPosts, 1);
  assert.equal(poll.created, 1);
  assert.equal(poll.dropped, 0);
  assert.equal(poll.suppressed, 0);
  const interaction = await repo.findInteractionBySiloItem(account.id, 'comment:-1002222:601');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.type, 'in-reply-to');
  assert.equal(interaction.body, caption);
  assert.deepEqual(interaction.links, [
    { url: 'https://t.me/own_channel/10', role: 'reply-to' },
    { url: OWN_POST_URL, role: 'in-body' },
  ]);
  const page = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const [target] = await repo.listTargets(page.id);
  assert.equal(target?.targetUrl, OWN_POST_URL);
  assert.equal(target?.state, 'sent');
  const rendered = await pipeline.renderSourcePage(page.opaqueId);
  assert.equal(rendered?.statusCode, 200);
  const html = rendered?.html ?? '';
  assert.ok(html.includes(`<div class="e-content">${caption}</div>`));
  assert.ok(html.includes(`<a class="u-in-reply-to" href="${OWN_POST_URL}">`));
  assert.equal(hasElementWithClass(html, 'u-mention'), false);
  assert.equal(html.includes('<img'), false, 'the photo is not archived or rendered');
  assert.equal(hasElementWithClass(html, 'u-photo'), false);
  const photoFileId = photo[0]!.file_id;
  assert.equal(interaction.body.includes(photoFileId), false);
  assert.equal(JSON.stringify(interaction).includes(photoFileId), false);
  assert.equal(html.includes(photoFileId), false, 'the attachment stays out of the source page');
  assert.equal(fake.calls.some((call) => call.method === 'getFile'), false);
  assert.equal(
    fake.calls.some(
      (call) => call.method === 'getUserProfilePhotos' || call.method === 'getChat',
    ),
    false,
    'no avatar-like Bot API request runs for the comment or its photo',
  );
  assert.deepEqual(
    [...new Set(fake.calls.map((call) => call.method))].sort(),
    ['getMe', 'getUpdates', 'setMyCommands'],
    'connect registers the private menu; the photo-only poll makes no attachment or avatar lookup',
  );
  assert.equal(fake.downloads.length, 0, 'the Telegram photo is not downloaded');
  assert.equal(transport.requests.length, 1);
  assert.equal(transport.requests[0]?.target, OWN_POST_URL);
  assert.ok(transport.requests[0]?.source.endsWith(`/i/${page.opaqueId}`));
});

test('a Telegram image-only comment becomes an interaction while nested and thread-only replies under it still resolve to the channel post and stay nothing', async (t) => {
  const imageOnly = directCommentMessage(601, {
    text: undefined,
    caption: undefined,
    entities: [],
    photo: photoAttachment('routed-photo-601'),
  });
  const nestedTextReply = replyToCommentMessage(602, imageOnly, {
    text: 'A text reply nested under the image-only comment.',
  });
  const threadOnlyReply = discussionMessage(603, {
    text: 'A thread-only text reply through the image-only comment thread.',
    message_thread_id: 500,
  });
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: imageOnly },
      { update_id: 103, message: nestedTextReply },
      { update_id: 104, message: threadOnlyReply },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const extension = localExtension(fake, () => clock.now());
  const identity: SiloIdentity = await extension.deriveIdentity(context(), TOKEN);
  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  const byId = new Map(
    fetched.items.map((entry) => [String(entry.itemId), entry.item] as const),
  );
  for (const id of ['601', '602', '603']) {
    const item = byId.get(`comment:-1002222:${id}`);
    assert.ok(item !== undefined, `comment ${id} is returned by the poll`);
    if (id === '601') {
      assert.equal(
        extension.classify(item, identity),
        'in-reply-to',
        'the image-only direct comment is in-reply-to by directness alone',
      );
      assert.equal(extension.normalize(item, identity).body, '');
    } else {
      assert.equal(
        extension.classify(item, identity),
        null,
        `comment ${id} stays nothing under the existing direct-comment rule`,
      );
    }
    assert.ok(
      extension
        .normalize(item, identity)
        .links.some(
          (link) => link.url === 'https://t.me/own_channel/10' && link.role === 'reply-to',
        ),
      `comment ${id} still resolves to the channel's silo post`,
    );
  }
  const fetchedCursor = JSON.parse(fetched.nextCursor ?? '{}') as {
    links: Record<string, string>;
    threads: Record<string, string>;
    nextOffset: number;
  };
  assert.equal(fetchedCursor.links['-1002222:601'], '-1001111:10');
  assert.equal(
    fetchedCursor.links['-1002222:602'],
    '-1001111:10',
    'the nested text reply is registered through the image-only parent link',
  );
  assert.equal(
    fetchedCursor.threads['-1002222:500'],
    '-1001111:10',
    'the image-only direct comment still registers its thread',
  );
  assert.equal(fetchedCursor.nextOffset, 105);

  const { repo, transport, logger, pipeline, account } = await telegramPipelineHarness(
    fake,
    clock,
    { extension },
  );
  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.siloPosts, 1);
  assert.equal(poll.created, 1, 'the image-only direct comment becomes the one interaction');
  assert.equal(poll.dropped, 2, 'the nested and thread-only replies are classified as nothing');
  assert.equal(poll.suppressed, 0);
  assert.equal(poll.sourcePagesMinted.length, 1);
  assert.equal(poll.targetsCreated.length, 1);
  assert.equal(transport.requests.length, 1);
  assert.equal(transport.requests[0]?.target, OWN_POST_URL);
  const imageInteraction = await repo.findInteractionBySiloItem(
    account.id,
    'comment:-1002222:601',
  );
  assert.ok(imageInteraction !== undefined);
  assert.equal(imageInteraction.type, 'in-reply-to');
  assert.equal(imageInteraction.body, '');
  const dropLogs = logger.entries.filter(
    (entry) => entry.message === 'item classified as nothing',
  );
  assert.deepEqual(
    dropLogs.map((entry) => (entry.data as { siloItemId: string }).siloItemId).sort(),
    ['comment:-1002222:602', 'comment:-1002222:603'],
  );
  const storedAccount = await repo.getSiloAccount(account.id);
  const storedCursor = JSON.parse(storedAccount?.cursor ?? '{}') as {
    links: Record<string, string>;
    threads: Record<string, string>;
    nextOffset: number;
  };
  assert.equal(storedCursor.links['-1002222:601'], '-1001111:10');
  assert.equal(storedCursor.links['-1002222:602'], '-1001111:10');
  assert.equal(storedCursor.threads['-1002222:500'], '-1001111:10');
  assert.equal(storedCursor.nextOffset, 105);
});

// -- ticket 06: author profile lookup ----------------------------------------

test('Telegram fetchAuthorProfile looks a numeric user id up with getChat, maps its text profile and gates avatar work on avatarsEnabled', async (t) => {
  const fake = await startFakeTelegram(t);
  const chatBytes = pngBytes(131);
  fake.state.userChats['501'] = {
    first_name: ' Bob ',
    last_name: ' Builder ',
    username: 'bobby',
    photo: { big_file_id: 'bob-big', small_file_id: 'bob-small' },
  };
  fake.state.files['bob-big'] = {
    filePath: 'photos/bob_big.png',
    bytes: chatBytes,
    contentType: 'image/png',
  };
  fake.state.files['bob-small'] = {
    filePath: 'photos/bob_small.png',
    bytes: pngBytes(132),
    contentType: 'image/png',
  };
  const listedBytes = jpegBytes(133);
  addUserPhoto(fake, 502, [
    {
      fileId: 'carol-photo',
      filePath: 'photos/carol.jpg',
      bytes: listedBytes,
      contentType: 'image/jpeg',
    },
  ]);
  fake.state.userChats['502'] = { first_name: 'Carol', username: 'carol' };
  const extension = localExtension(fake);
  const identity = await extension.deriveIdentity(context(), TOKEN);
  const requested: string[] = [];
  const recordingFetch: typeof globalThis.fetch = async (input, init) => {
    requested.push(new Request(input, init).url);
    return await globalThis.fetch(input, init);
  };
  const enabled: ExtensionContext = {
    fetch: recordingFetch,
    signal: new AbortController().signal,
    logger: LOGGER,
    avatarsEnabled: true,
  };

  const result = await extension.fetchAuthorProfile!(enabled, identity, 'private:501', TOKEN);
  assert.equal(result.kind, 'ok');
  if (result.kind !== 'ok') return;
  assert.equal(result.profile.displayName, 'Bob Builder');
  assert.equal(result.profile.handle, '@bobby');
  assert.equal(result.profile.profileUrl, 'https://t.me/bobby');
  assert.ok(result.profile.avatar !== undefined);
  assert.equal(result.profile.avatar.kind, 'bytes');
  if (result.profile.avatar.kind === 'bytes') {
    assert.deepEqual(Buffer.from(result.profile.avatar.bytes), Buffer.from(chatBytes));
    assert.equal(result.profile.avatar.mediaType, 'image/png');
  }
  assert.ok(
    fake.calls.some(
      (call) => call.method === 'getChat' && call.params.get('chat_id') === '501',
    ),
    'the lookup asks getChat for the numeric user id',
  );
  assert.equal(
    fake.calls.some((call) => call.method === 'getUserProfilePhotos'),
    false,
    'the getChat private-chat photo is used before listing profile photos',
  );
  assert.deepEqual(
    fake.downloads.map((call) => call.filePath),
    ['photos/bob_big.png'],
    'the largest chat photo is downloaded through the injected client',
  );
  assert.equal(
    requested.some((url) => !url.startsWith(fake.server.origin)),
    false,
    'every request goes through the injected fetch',
  );

  // A private getChat answer without a photo falls back to the user's profile
  // photo listing, the same source comment avatars already use.
  fake.calls.length = 0;
  fake.downloads.length = 0;
  const second = await extension.fetchAuthorProfile!(enabled, identity, 'private:502', TOKEN);
  assert.equal(second.kind, 'ok');
  if (second.kind !== 'ok') return;
  assert.equal(second.profile.displayName, 'Carol');
  assert.equal(second.profile.handle, '@carol');
  assert.equal(second.profile.profileUrl, 'https://t.me/carol');
  assert.ok(second.profile.avatar !== undefined);
  if (second.profile.avatar?.kind === 'bytes') {
    assert.deepEqual(Buffer.from(second.profile.avatar.bytes), Buffer.from(listedBytes));
    assert.equal(second.profile.avatar.mediaType, 'image/jpeg');
  }
  assert.ok(
    fake.calls.some(
      (call) => call.method === 'getUserProfilePhotos' && call.params.get('user_id') === '502',
    ),
  );
  assert.deepEqual(
    fake.downloads.map((call) => call.filePath),
    ['photos/carol.jpg'],
  );

  // With avatar storage disabled only the text lookup is made, and the profile
  // carries no avatar candidate.
  fake.calls.length = 0;
  fake.downloads.length = 0;
  const disabled = await extension.fetchAuthorProfile!(
    { ...enabled, avatarsEnabled: false },
    identity,
    'private:501',
    TOKEN,
  );
  assert.equal(disabled.kind, 'ok');
  if (disabled.kind !== 'ok') return;
  assert.equal(disabled.profile.displayName, 'Bob Builder');
  assert.equal(disabled.profile.handle, '@bobby');
  assert.equal(disabled.profile.profileUrl, 'https://t.me/bobby');
  assert.equal(disabled.profile.avatar, undefined);
  assert.deepEqual(fake.calls.map((call) => call.method), ['getChat']);
  assert.equal(fake.calls[0]?.params.get('chat_id'), '501');
  assert.equal(fake.downloads.length, 0, 'no photo is downloaded while avatars are disabled');

  fake.calls.length = 0;
  const absentFlag = await extension.fetchAuthorProfile!(
    {
      fetch: recordingFetch,
      signal: new AbortController().signal,
      logger: LOGGER,
    },
    identity,
    'private:502',
    TOKEN,
  );
  assert.equal(absentFlag.kind, 'ok');
  if (absentFlag.kind !== 'ok') return;
  assert.equal(absentFlag.profile.displayName, 'Carol');
  assert.equal(absentFlag.profile.avatar, undefined);
  assert.deepEqual(fake.calls.map((call) => call.method), ['getChat']);
  assert.equal(fake.downloads.length, 0, 'an absent avatarsEnabled flag also disables photo work');
});

test('Telegram fetchAuthorProfile refreshes group, supergroup and channel authors with getChat by their negative dialog id, maps title and username and reads only the chat photo', async (t) => {
  const fake = await startFakeTelegram(t);
  fake.state.chatInfos['-2000000003'] = {
    id: -2000000003,
    type: 'group',
    title: ' Basic Group ',
    username: 'basic_group',
  };
  const supergroupBytes = pngBytes(141);
  const channelBytes = jpegBytes(142);
  fake.state.chatInfos['-1008888'] = {
    id: -1008888,
    type: 'supergroup',
    title: ' Discussion Group ',
    username: 'discuss',
    photo: { big_file_id: 'sg-big', small_file_id: 'sg-small' },
  };
  fake.state.files['sg-big'] = {
    filePath: 'photos/sg_big.png',
    bytes: supergroupBytes,
    contentType: 'image/png',
  };
  fake.state.files['sg-small'] = {
    filePath: 'photos/sg_small.png',
    bytes: pngBytes(143),
    contentType: 'image/png',
  };
  fake.state.chatInfos['-1003333'] = {
    id: -1003333,
    type: 'channel',
    title: ' Announcements ',
    username: 'announce',
    photo: { big_file_id: 'ch-big', small_file_id: 'ch-small' },
  };
  fake.state.files['ch-big'] = {
    filePath: 'photos/ch_big.jpg',
    bytes: channelBytes,
    contentType: 'image/jpeg',
  };
  fake.state.files['ch-small'] = {
    filePath: 'photos/ch_small.jpg',
    bytes: jpegBytes(144),
    contentType: 'image/jpeg',
  };
  fake.state.chatInfos['-1003334'] = {
    id: -1003334,
    type: 'channel',
    title: 'No Photo Channel',
  };
  const extension = localExtension(fake);
  const identity = await extension.deriveIdentity(context(), TOKEN);
  fake.calls.length = 0;
  fake.downloads.length = 0;
  const enabled: ExtensionContext = {
    fetch: globalThis.fetch,
    signal: new AbortController().signal,
    logger: LOGGER,
    avatarsEnabled: true,
  };

  const group = await extension.fetchAuthorProfile!(enabled, identity, 'group:-2000000003', TOKEN);
  assert.equal(group.kind, 'ok');
  if (group.kind !== 'ok') return;
  assert.equal(group.profile.displayName, 'Basic Group');
  assert.equal(group.profile.handle, '@basic_group');
  assert.equal(group.profile.profileUrl, 'https://t.me/basic_group');
  assert.equal(group.profile.avatar, undefined, 'a basic group without a photo has no avatar candidate');
  assert.deepEqual(
    fake.calls.map((call) => [call.method, call.params.get('chat_id')]),
    [['getChat', '-2000000003']],
    'the basic group lookup uses its negative dialog id',
  );
  assert.equal(fake.downloads.length, 0);
  assert.equal(
    fake.calls.some((call) => call.method === 'getUserProfilePhotos'),
    false,
    'a chat kind never falls back to user profile photos',
  );

  fake.calls.length = 0;
  fake.downloads.length = 0;
  const supergroup = await extension.fetchAuthorProfile!(
    enabled,
    identity,
    'supergroup:-1008888',
    TOKEN,
  );
  assert.equal(supergroup.kind, 'ok');
  if (supergroup.kind !== 'ok') return;
  assert.equal(supergroup.profile.displayName, 'Discussion Group');
  assert.equal(supergroup.profile.handle, '@discuss');
  assert.equal(supergroup.profile.profileUrl, 'https://t.me/discuss');
  assert.equal(supergroup.profile.avatar?.kind, 'bytes');
  if (supergroup.profile.avatar?.kind === 'bytes') {
    assert.deepEqual(Buffer.from(supergroup.profile.avatar.bytes), Buffer.from(supergroupBytes));
    assert.equal(supergroup.profile.avatar.mediaType, 'image/png');
  }
  assert.deepEqual(
    fake.calls.map((call) => [call.method, call.params.get('chat_id'), call.params.get('file_id')]),
    [
      ['getChat', '-1008888', null],
      ['getFile', null, 'sg-big'],
    ],
    'the supergroup lookup reads the big ChatFullInfo.photo file id',
  );
  assert.deepEqual(
    fake.downloads.map((call) => call.filePath),
    ['photos/sg_big.png'],
  );
  assert.equal(
    fake.calls.some((call) => call.method === 'getUserProfilePhotos'),
    false,
  );

  fake.calls.length = 0;
  fake.downloads.length = 0;
  const channel = await extension.fetchAuthorProfile!(enabled, identity, 'channel:-1003333', TOKEN);
  assert.equal(channel.kind, 'ok');
  if (channel.kind !== 'ok') return;
  assert.equal(channel.profile.displayName, 'Announcements');
  assert.equal(channel.profile.handle, '@announce');
  assert.equal(channel.profile.profileUrl, 'https://t.me/announce');
  assert.equal(channel.profile.avatar?.kind, 'bytes');
  if (channel.profile.avatar?.kind === 'bytes') {
    assert.deepEqual(Buffer.from(channel.profile.avatar.bytes), Buffer.from(channelBytes));
    assert.equal(channel.profile.avatar.mediaType, 'image/jpeg');
  }
  assert.deepEqual(
    fake.calls.map((call) => [call.method, call.params.get('chat_id'), call.params.get('file_id')]),
    [
      ['getChat', '-1003333', null],
      ['getFile', null, 'ch-big'],
    ],
  );
  assert.deepEqual(
    fake.downloads.map((call) => call.filePath),
    ['photos/ch_big.jpg'],
  );
  assert.equal(
    fake.calls.some((call) => call.method === 'getUserProfilePhotos'),
    false,
  );

  fake.calls.length = 0;
  fake.downloads.length = 0;
  const noPhoto = await extension.fetchAuthorProfile!(enabled, identity, 'channel:-1003334', TOKEN);
  assert.equal(noPhoto.kind, 'ok');
  if (noPhoto.kind !== 'ok') return;
  assert.equal(noPhoto.profile.displayName, 'No Photo Channel');
  assert.equal(noPhoto.profile.handle, undefined);
  assert.equal(noPhoto.profile.profileUrl, undefined);
  assert.equal(noPhoto.profile.avatar, undefined);
  assert.deepEqual(fake.calls.map((call) => call.method), ['getChat']);
  assert.equal(fake.downloads.length, 0);

  fake.calls.length = 0;
  fake.downloads.length = 0;
  const disabled = await extension.fetchAuthorProfile!(
    { ...enabled, avatarsEnabled: false },
    identity,
    'channel:-1003333',
    TOKEN,
  );
  assert.equal(disabled.kind, 'ok');
  if (disabled.kind !== 'ok') return;
  assert.equal(disabled.profile.displayName, 'Announcements');
  assert.equal(disabled.profile.handle, '@announce');
  assert.equal(disabled.profile.profileUrl, 'https://t.me/announce');
  assert.equal(disabled.profile.avatar, undefined);
  assert.deepEqual(fake.calls.map((call) => call.method), ['getChat']);
  assert.equal(fake.downloads.length, 0, 'disabled avatar storage prevents every photo request');

  fake.calls.length = 0;
  fake.downloads.length = 0;
  const absentFlag = await extension.fetchAuthorProfile!(
    {
      fetch: globalThis.fetch,
      signal: new AbortController().signal,
      logger: LOGGER,
    },
    identity,
    'supergroup:-1008888',
    TOKEN,
  );
  assert.equal(absentFlag.kind, 'ok');
  if (absentFlag.kind !== 'ok') return;
  assert.equal(absentFlag.profile.displayName, 'Discussion Group');
  assert.equal(absentFlag.profile.avatar, undefined);
  assert.deepEqual(fake.calls.map((call) => call.method), ['getChat']);
  assert.equal(fake.downloads.length, 0, 'an absent avatarsEnabled flag also disables chat photo work');
});

test('Telegram fetchAuthorProfile maps only permanent missing, blocked and deactivated users to unavailable and keeps retryable failures thrown and sanitized', async (t) => {
  const fake = await startFakeTelegram(t);
  const extension = localExtension(fake);
  const identity = await extension.deriveIdentity(context(), TOKEN);
  const ctx: ExtensionContext = {
    fetch: globalThis.fetch,
    signal: new AbortController().signal,
    logger: LOGGER,
    avatarsEnabled: false,
  };
  for (const [status, description] of [
    [400, 'Bad Request: chat not found'],
    [400, 'Bad Request: user not found'],
    [400, 'Bad Request: user is deactivated'],
    [400, 'Bad Request: USER_DEACTIVATED'],
    [403, 'Forbidden: bot was blocked by the user'],
    [403, 'Forbidden: user is deactivated'],
    [403, "Forbidden: bot can't initiate conversation with a user"],
    [404, 'Not Found'],
    [410, 'Gone'],
  ] as const) {
    fake.state.forcedError = {
      method: 'getChat',
      status,
      remaining: 1,
      body: { ok: false, error_code: status, description },
    };
    const callsBefore = fake.calls.length;
    assert.deepEqual(
      await extension.fetchAuthorProfile!(ctx, identity, 'private:501', TOKEN),
      { kind: 'unavailable' },
      `${status} ${description}`,
    );
    assert.equal(fake.calls.length, callsBefore + 1, 'the permanent answer came from a real getChat call');
  }
  fake.state.forcedError = undefined;

  // A 400 or 403 that does not name a missing/blocked/deactivated user stays a
  // thrown classified failure instead of marking the author unavailable.
  for (const [status, description] of [
    [400, 'Bad Request: chat_id is empty'],
    [403, 'Forbidden: not enough rights'],
  ] as const) {
    fake.state.forcedError = {
      method: 'getChat',
      status,
      remaining: 1,
      body: { ok: false, error_code: status, description },
    };
    await assert.rejects(
      () => extension.fetchAuthorProfile!(ctx, identity, 'private:501', TOKEN),
      (error: unknown) => {
        assert.ok(error instanceof SiloError, description);
        assert.equal(error.status, status);
        assert.equal(error.message.includes(TOKEN), false);
        return true;
      },
    );
  }
  fake.state.forcedError = undefined;

  // A server failure is thrown with its status and retry hint, and a token
  // echoed by the description or a transport error is redacted.
  fake.state.forcedError = {
    method: 'getChat',
    status: 503,
    remaining: 1,
    body: {
      ok: false,
      error_code: 503,
      description: `Service Unavailable for ${TOKEN}`,
    },
  };
  await assert.rejects(
    () => extension.fetchAuthorProfile!(ctx, identity, 'private:501', TOKEN),
    (error: unknown) => {
      assert.ok(error instanceof SiloError);
      assert.equal(error.status, 503);
      assert.equal(extension.classifyError(error), 'transient');
      assert.equal(error.message.includes(TOKEN), false);
      assert.equal(error.message.includes(encodeURIComponent(TOKEN)), false);
      return true;
    },
  );
  fake.state.forcedError = undefined;

  fake.state.forcedError = {
    method: 'getChat',
    status: 429,
    remaining: 1,
    body: {
      ok: false,
      error_code: 429,
      description: 'Too Many Requests: retry after 2',
      parameters: { retry_after: 2 },
    },
  };
  await assert.rejects(
    () => extension.fetchAuthorProfile!(ctx, identity, 'private:501', TOKEN),
    (error: unknown) => {
      assert.ok(error instanceof SiloError);
      assert.equal(error.status, 429);
      assert.equal(error.retryAfterMs, 2_000);
      assert.equal(extension.classifyError(error), 'rateLimited');
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    },
  );
  fake.state.forcedError = undefined;

  fake.state.rejectToken = true;
  await assert.rejects(
    () => extension.fetchAuthorProfile!(ctx, identity, 'private:501', TOKEN),
    (error: unknown) => {
      assert.ok(error instanceof SiloError);
      assert.equal(error.status, 401, 'an invalid token is a thrown failure, not unavailable');
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    },
  );
  fake.state.rejectToken = false;

  const failingFetch: typeof globalThis.fetch = async (input) => {
    throw new Error(`request to ${String(input)} failed with ${TOKEN}`);
  };
  await assert.rejects(
    () => extension.fetchAuthorProfile!({ ...ctx, fetch: failingFetch }, identity, 'private:501', TOKEN),
    (error: unknown) => {
      assert.ok(error instanceof SiloError);
      assert.equal(error.status, 503);
      assert.equal(error.message.includes(TOKEN), false);
      assert.equal(error.message.includes(encodeURIComponent(TOKEN)), false);
      assert.equal(error.message.includes(`/bot${TOKEN}`), false);
      return true;
    },
  );

  // A positive id that the Bot API answers with something other than a
  // private chat is a malformed answer, so it stays a retryable thrown error.
  fake.state.userChats['777'] = { type: 'channel', first_name: 'Not a user' };
  await assert.rejects(
    () => extension.fetchAuthorProfile!(ctx, identity, 'private:777', TOKEN),
    (error: unknown) =>
      error instanceof SiloError &&
      error.status === 502 &&
      extension.classifyError(error) === 'transient' &&
      !error.message.includes(TOKEN),
  );

  // Legacy bare numeric ids and malformed ids name no author, so they are
  // unavailable without a Bot API request.
  fake.state.forcedError = undefined;
  const callsBefore = fake.calls.length;
  const downloadsBefore = fake.downloads.length;
  for (const nativeId of [
    '',
    ' ',
    '501',
    '501 ',
    ' 501',
    'private:0501',
    'private:0',
    'private:-1',
    'private:+501',
    'private:501 ',
    '0501',
    '0',
    '-1001111',
    'chat:-1002222',
    'user:501',
    'telegram:private:501',
    'group:1001111',
    'supergroup:1001111',
    'channel:1001111',
    'channel:0',
    'group:-0',
    'channel:-1001111 ',
    'Channel:-1001111',
    'bob',
    '1.5',
    '+501',
    '99999999999999999999',
  ]) {
    assert.deepEqual(
      await extension.fetchAuthorProfile!(ctx, identity, nativeId, TOKEN),
      { kind: 'unavailable' },
      nativeId,
    );
  }
  assert.equal(fake.calls.length, callsBefore, 'invalid or unsupported ids make no request');
  assert.equal(fake.downloads.length, downloadsBefore);
});

test('Telegram fetchAuthorProfile keeps chat-kind mismatches and malformed answers as retryable 502 errors while mapping definitive chat failures to unavailable', async (t) => {
  const fake = await startFakeTelegram(t);
  const extension = localExtension(fake);
  const identity = await extension.deriveIdentity(context(), TOKEN);
  const ctx: ExtensionContext = {
    fetch: globalThis.fetch,
    signal: new AbortController().signal,
    logger: LOGGER,
    avatarsEnabled: false,
  };
  const chatKinds = [
    ['group', '-2000000003', -2000000003, '-1003333'],
    ['supergroup', '-1008888', -1008888, '-1003333'],
    ['channel', '-1003333', -1003333, '-1008888'],
  ] as const;

  for (const [kind, chatIdText, chatId, otherIdText] of chatKinds) {
    const nativeId = `${kind}:${chatIdText}`;
    const assertRetryable502 = async (scenario: string): Promise<void> => {
      await assert.rejects(
        () => extension.fetchAuthorProfile!(ctx, identity, nativeId, TOKEN),
        (error: unknown) => {
          assert.ok(error instanceof SiloError, `${scenario}: SiloError`);
          assert.equal(error.status, 502, `${scenario}: retryable status`);
          assert.equal(extension.classifyError(error), 'transient', `${scenario}: transient class`);
          assert.equal(error.message.includes(TOKEN), false, `${scenario}: no credential`);
          return true;
        },
        scenario,
      );
    };

    fake.state.chatInfos[chatIdText] = {
      id: Number(otherIdText),
      type: kind,
      title: 'Wrong id',
      username: 'wrong',
    };
    await assertRetryable502(`${kind}: returned id disagrees with the key`);

    fake.state.chatInfos[chatIdText] = {
      id: chatId,
      type: kind === 'channel' ? 'supergroup' : 'channel',
      title: 'Wrong type',
      username: 'wrong',
    };
    await assertRetryable502(`${kind}: returned type disagrees with the key`);

    delete fake.state.chatInfos[chatIdText];
    const malformed: readonly unknown[] = [
      null,
      'not a chat',
      42,
      [],
      {},
      { id: chatId, type: kind },
      { id: chatId, type: kind, title: 123 },
      { id: chatId, type: kind, title: 'Bad username', username: 123 },
      { id: chatId, title: 'Missing type' },
      { id: 'not-a-number', type: kind, title: 'Bad id' },
    ];
    for (const [index, result] of malformed.entries()) {
      fake.state.chatResults[chatIdText] = result;
      await assertRetryable502(`${kind}: malformed response ${index}`);
    }
    delete fake.state.chatResults[chatIdText];
  }

  // Telegram's Bot API removal descriptions for groups, supergroups and
  // channels are definitive permanent answers.
  const permanent: readonly (readonly [number, string])[] = [
    [400, 'Bad Request: chat not found'],
    [400, 'Bad Request: CHAT_NOT_FOUND'],
    [403, 'Forbidden: bot was kicked from the group chat'],
    [403, 'Forbidden: bot was kicked from the supergroup chat'],
    [403, 'Forbidden: bot was kicked from the channel chat'],
    [403, 'Forbidden: bot was removed from the group chat'],
    [403, 'Forbidden: bot was removed from the supergroup chat'],
    [403, 'Forbidden: bot was removed from the channel chat'],
    [403, 'Forbidden: bot was removed from the chat'],
    [403, 'Forbidden: bot is not a member of the group chat'],
    [403, 'Forbidden: bot is not a member of the supergroup chat'],
    [403, 'Forbidden: bot is not a member of the channel chat'],
    [403, 'Forbidden: user is deactivated'],
    [403, 'Forbidden: bot was blocked by the user'],
    [404, 'Not Found'],
    [410, 'Gone'],
  ];
  for (const [status, description] of permanent) {
    for (const [kind, chatIdText] of chatKinds) {
      delete fake.state.chatInfos[chatIdText];
      fake.state.forcedError = {
        method: 'getChat',
        status,
        remaining: 1,
        body: { ok: false, error_code: status, description },
      };
      const callsBefore = fake.calls.length;
      assert.deepEqual(
        await extension.fetchAuthorProfile!(ctx, identity, `${kind}:${chatIdText}`, TOKEN),
        { kind: 'unavailable' },
        `${kind}: ${status} ${description}`,
      );
      assert.equal(fake.calls.length, callsBefore + 1);
    }
  }
  fake.state.forcedError = undefined;

  // Unknown 400/403 answers stay thrown retryable failures.
  for (const [status, description] of [
    [400, 'Bad Request: chat_id is empty'],
    [400, 'Bad Request: CHAT_ID_INVALID'],
    [403, 'Forbidden: not enough rights'],
    [403, 'Forbidden: CHAT_ADMIN_REQUIRED'],
  ] as const) {
    fake.state.forcedError = {
      method: 'getChat',
      status,
      remaining: 1,
      body: { ok: false, error_code: status, description },
    };
    await assert.rejects(
      () => extension.fetchAuthorProfile!(ctx, identity, 'channel:-1003333', TOKEN),
      (error: unknown) => {
        assert.ok(error instanceof SiloError);
        assert.equal(error.status, status);
        assert.equal(error.message.includes(TOKEN), false);
        return true;
      },
    );
  }
  fake.state.forcedError = undefined;

  // Server failures, rate limits and invalid tokens keep their thrown
  // classified shape and never turn into an unavailable mark.
  fake.state.forcedError = {
    method: 'getChat',
    status: 503,
    remaining: 1,
    body: {
      ok: false,
      error_code: 503,
      description: `Service Unavailable for ${TOKEN}`,
    },
  };
  await assert.rejects(
    () => extension.fetchAuthorProfile!(ctx, identity, 'supergroup:-1008888', TOKEN),
    (error: unknown) => {
      assert.ok(error instanceof SiloError);
      assert.equal(error.status, 503);
      assert.equal(extension.classifyError(error), 'transient');
      assert.equal(error.message.includes(TOKEN), false);
      assert.equal(error.message.includes(encodeURIComponent(TOKEN)), false);
      return true;
    },
  );
  fake.state.forcedError = undefined;

  fake.state.forcedError = {
    method: 'getChat',
    status: 429,
    remaining: 1,
    body: {
      ok: false,
      error_code: 429,
      description: 'Too Many Requests: retry after 2',
      parameters: { retry_after: 2 },
    },
  };
  await assert.rejects(
    () => extension.fetchAuthorProfile!(ctx, identity, 'group:-2000000003', TOKEN),
    (error: unknown) => {
      assert.ok(error instanceof SiloError);
      assert.equal(error.status, 429);
      assert.equal(error.retryAfterMs, 2_000);
      assert.equal(extension.classifyError(error), 'rateLimited');
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    },
  );
  fake.state.forcedError = undefined;

  fake.state.rejectToken = true;
  await assert.rejects(
    () => extension.fetchAuthorProfile!(ctx, identity, 'channel:-1003333', TOKEN),
    (error: unknown) => {
      assert.ok(error instanceof SiloError);
      assert.equal(error.status, 401);
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    },
  );
  fake.state.rejectToken = false;

  const failingFetch: typeof globalThis.fetch = async (input) => {
    throw new Error(`request to ${String(input)} failed with ${TOKEN}`);
  };
  await assert.rejects(
    () =>
      extension.fetchAuthorProfile!(
        { ...ctx, fetch: failingFetch },
        identity,
        'channel:-1003333',
        TOKEN,
      ),
    (error: unknown) => {
      assert.ok(error instanceof SiloError);
      assert.equal(error.status, 503);
      assert.equal(error.message.includes(TOKEN), false);
      assert.equal(error.message.includes(encodeURIComponent(TOKEN)), false);
      assert.equal(error.message.includes(`/bot${TOKEN}`), false);
      return true;
    },
  );
});

function dormantLoopWait(): WaitUntil {
  return (_at, signal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
}

async function startTelegramAuthorService(
  t: TestContext,
  fake: FakeTelegram,
  s3: { readonly server: LocalServer },
  options: { readonly expectedCreated?: number } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-telegram-author-refresh-'));
  const dataDirectory = join(directory, 'data');
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const logger = new CollectingLogger();
  const transport = new ScriptedTransport();
  const registry = new ExtensionRegistry();
  registry.register(localExtension(fake, () => clock.now()));
  const config = parseConfiguration(
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://luigi.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      extensions: REQUIRED_EXTENSIONS,
      avatarStorage: {
        endpoint: s3.server.origin,
        bucket: 'avatar-bucket',
        publicBaseUrl: 'https://bucket-eo.hollisdevhub.com',
        keyPrefix: 'avatars/',
        forcePathStyle: true,
      },
    }),
    { env: AWS_ENV },
  );
  const service = await startService({
    config,
    credentialCipher: testCredentialCipher(),
    registry,
    transport,
    clock,
    logger,
    isAddressAllowed: isLoopbackAddress,
    lookup: async () => ['127.0.0.1'],
    requestTimeoutMs: 2_000,
    random: () => 0.5,
    waitUntil: dormantLoopWait(),
    deliveryIntervalMs: 60_000,
    discoveryIntervalMs: 60 * 60 * 1_000,
    avatarIdleSleepMs: 15,
  });
  t.after(async () => {
    await service.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  assert.ok(service.avatarWorker !== undefined, 'avatar storage configured a worker');
  const account = await service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const poll = await service.pipeline.recordPoll(account.id);
  assert.equal(
    poll.created,
    options.expectedCreated ?? 2,
    'the Telegram comments became interactions',
  );
  assert.equal(poll.siloPosts, 1);
  const configPath = join(directory, 'client.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://luigi.example',
      dataDir: dataDirectory,
      listen: `127.0.0.1:${service.address.port}`,
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );
  return {
    service,
    clock,
    logger,
    transport,
    account,
    directory,
    configPath,
    base: `http://127.0.0.1:${service.address.port}`,
  };
}

function telegramAuthorRefreshUpdates(): TelegramUpdate[] {
  return [
    { update_id: 101, channel_post: channelPostMessage() },
    { update_id: 102, message: directCommentMessage(501) },
    { update_id: 103, message: directCommentMessage(502) },
  ];
}

const CHAT_REFRESH_SUPERGROUP: TelegramChat = {
  id: -1008888,
  type: 'supergroup',
  title: ' Discussion Group ',
  username: 'discuss',
};
const CHAT_REFRESH_GROUP: TelegramChat = {
  id: -2000000003,
  type: 'group',
  title: ' Basic Group ',
  username: 'basic_group',
};

function telegramChatAuthorRefreshUpdates(): TelegramUpdate[] {
  return [
    { update_id: 101, channel_post: channelPostMessage() },
    { update_id: 102, message: senderChatCommentMessage(601) },
    { update_id: 103, message: senderChatCommentMessage(604) },
    { update_id: 104, message: senderChatCommentMessage(607) },
    { update_id: 105, message: senderChatCommentMessage(602, CHAT_REFRESH_SUPERGROUP) },
    { update_id: 106, message: senderChatCommentMessage(605, CHAT_REFRESH_SUPERGROUP) },
    { update_id: 107, message: senderChatCommentMessage(603, CHAT_REFRESH_GROUP) },
  ];
}

async function postTelegramAuthorRefresh(
  base: string,
  authorId: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(
    `${base}/admin/api/authors/${encodeURIComponent(authorId)}/refreshes`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TELEGRAM_AUTHOR_ADMIN_TOKEN}`,
      },
    },
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

test('admin API refresh of a Telegram user author updates every live page and uploads the new avatar without redelivery', async (t) => {
  const fake = await startFakeTelegram(t, { updates: telegramAuthorRefreshUpdates() });
  const s3 = await startHeldS3(t);
  const started = await startTelegramAuthorService(t, fake, s3);
  const { service, transport, base, logger } = started;
  const author = await service.repository.findAuthorByNativeId('telegram', 'private:501');
  assert.ok(author !== undefined);
  assert.equal(author.authorIdentity, 'telegram:private:501');
  assert.equal(author.displayName, 'Bob');
  assert.equal(author.handle, '@bob');
  assert.equal(author.profileUrl, 'https://t.me/bob');
  assert.equal(author.avatarUrl, undefined);
  assert.equal(author.avatarVersion, 0);

  const interactions = await service.repository.listInteractionsByAuthor(author.id);
  assert.equal(interactions.length, 2, 'both comments of the Telegram user share one author');
  const before = new Map<string, { html: string; etag: string | undefined }>();
  for (const interaction of interactions) {
    const page = await service.repository.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.ok(rendered.html.includes('<a class="u-url p-name" href="https://t.me/bob">Bob</a>'));
    assert.equal(rendered.html.includes('<img'), false, 'the initial poll had no avatar photo');
    before.set(interaction.id, { html: rendered.html, etag: rendered.etag });
  }
  const deliveriesBefore = transport.requests.length;
  assert.ok(deliveriesBefore >= 2, 'the initial poll delivered the comments normally');

  const photoBytes = pngBytes(201);
  const inspection = inspectAvatarImage(photoBytes);
  assert.ok(inspection.ok);
  if (!inspection.ok) return;
  fake.state.userChats['501'] = {
    first_name: 'Bobby',
    last_name: 'Builder',
    username: 'bobby',
    photo: { big_file_id: 'bob-refresh-big', small_file_id: 'bob-refresh-small' },
  };
  fake.state.files['bob-refresh-big'] = {
    filePath: 'photos/bob_refresh_big.png',
    bytes: photoBytes,
    contentType: 'image/png',
  };
  const callsBefore = fake.calls.length;
  const refresh = await postTelegramAuthorRefresh(base, author.id);
  assert.equal(refresh.status, 200);
  assert.equal(refresh.body['ok'], true);
  assert.equal(refresh.body['outcome'], 'updated');
  assert.equal(refresh.body['updatedPages'], 2);
  assert.equal(refresh.body['profileChanged'], true);
  assert.equal(refresh.body['authorNativeId'], 'private:501');
  assert.equal(refresh.body['authorIdentity'], 'telegram:private:501');
  const refreshAvatar = refresh.body['avatar'] as Record<string, unknown>;
  assert.equal(refreshAvatar['outcome'], 'enqueued');
  assert.equal(refreshAvatar['mode'], 'upload');
  assert.equal(refreshAvatar['version'], 1);

  // The synchronous part has written the text to the author and every live
  // snapshot, and left the upload job durable while the fake S3 holds it.
  const stored = await service.repository.findAuthorByNativeId('telegram', 'private:501');
  assert.equal(stored?.displayName, 'Bobby Builder');
  assert.equal(stored?.handle, '@bobby');
  assert.equal(stored?.profileUrl, 'https://t.me/bobby');
  assert.equal(stored?.avatarVersion, 1);
  assert.equal(stored?.avatarUrl, undefined, 'the URL is absent while the upload is unanswered');
  const job = await service.repository.getAvatarJob(author.id);
  assert.ok(job !== undefined);
  assert.equal(job.mode, 'upload');
  assert.equal(job.snapshotVersion, 1);
  assert.equal(job.attempts, 0);
  assert.equal(JSON.stringify(job).includes(TOKEN), false, 'the job carries no bot token');
  for (const interaction of interactions) {
    const current = await service.repository.getInteraction(interaction.id);
    assert.equal(current?.authorDisplayName, 'Bobby Builder');
    assert.equal(current?.authorHandle, '@bobby');
    assert.equal(current?.authorProfileUrl, 'https://t.me/bobby');
    assert.equal(current?.avatarVersion, 1);
    assert.equal(current?.authorAvatarUrl, undefined);
  }
  assert.equal(transport.requests.length, deliveriesBefore, 'the refresh stages no redelivery');
  const refreshCalls = fake.calls.slice(callsBefore);
  assert.ok(
    refreshCalls.some(
      (call) => call.method === 'getChat' && call.params.get('chat_id') === '501',
    ),
    'the refresh looked the user up by numeric id',
  );
  assert.ok(
    refreshCalls.some(
      (call) => call.method === 'getFile' && call.params.get('file_id') === 'bob-refresh-big',
    ),
    'the refresh downloaded the photo candidate through the Bot API',
  );

  await waitUntil(
    () => s3.held.length === 1,
    'the background Telegram author avatar upload to reach the fake S3',
  );
  const put = s3.held[0]!.request;
  assert.equal(put.method, 'PUT');
  assert.equal(
    new URL(put.path, 'http://fake.example').pathname,
    `/avatar-bucket/avatars/${inspection.avatar.key}`,
  );
  assert.equal(put.headers['content-type'], 'image/png');
  assert.deepEqual(put.bodyBytes, Buffer.from(photoBytes));
  s3.held[0]!.respond(200);
  const expectedUrl = `https://bucket-eo.hollisdevhub.com/avatars/${inspection.avatar.key}`;
  await waitUntil(
    async () =>
      (await service.repository.findAuthorByNativeId('telegram', 'private:501'))?.avatarUrl === expectedUrl,
    'the Telegram author avatar completion',
  );
  const completed = await service.repository.findAuthorByNativeId('telegram', 'private:501');
  assert.equal(completed?.avatarVersion, 1);
  assert.equal(completed?.displayName, 'Bobby Builder');
  assert.equal(await service.repository.getAvatarJob(author.id), undefined);
  for (const interaction of interactions) {
    const current = await service.repository.getInteraction(interaction.id);
    assert.equal(current?.authorAvatarUrl, expectedUrl);
    assert.equal(current?.avatarVersion, 1);
    assert.equal(current?.authorDisplayName, 'Bobby Builder');
    const page = await service.repository.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.notEqual(rendered.etag, before.get(interaction.id)?.etag);
    assert.ok(rendered.html.includes('Bobby'));
    assert.ok(rendered.html.includes('@bobby'));
    assert.ok(rendered.html.includes(`<img class="u-photo" src="${expectedUrl}" alt="">`));
    assert.equal(rendered.html.includes(TOKEN), false);
  }
  assert.equal(transport.requests.length, deliveriesBefore, 'the avatar completion never redelivers');

  // A later successful user refresh without a username clears the handle and
  // profile link while keeping the last uploaded avatar.
  fake.state.userChats['501'] = { first_name: 'Bobby' };
  const withoutUsername = await postTelegramAuthorRefresh(base, author.id);
  assert.equal(withoutUsername.status, 200);
  assert.equal(withoutUsername.body['ok'], true);
  assert.equal((withoutUsername.body['avatar'] as Record<string, unknown>)['outcome'], 'none');
  const cleared = await service.repository.findAuthorByNativeId('telegram', 'private:501');
  assert.equal(cleared?.displayName, 'Bobby');
  assert.equal(cleared?.handle, undefined);
  assert.equal(cleared?.profileUrl, undefined);
  assert.equal(cleared?.avatarUrl, expectedUrl);
  for (const interaction of interactions) {
    const current = await service.repository.getInteraction(interaction.id);
    assert.equal(current?.authorDisplayName, 'Bobby');
    assert.equal(current?.authorHandle, undefined);
    assert.equal(current?.authorProfileUrl, undefined);
    assert.equal(current?.authorAvatarUrl, expectedUrl);
  }
  assert.equal(transport.requests.length, deliveriesBefore, 'username removal never redelivers');
  assert.equal(JSON.stringify(logger.entries).includes(TOKEN), false, 'no log names the bot token');
});

test('admin API refresh keeps Telegram snapshots on an unavailable user and reports a temporary Bot API failure as retryable and sanitized', async (t) => {
  const fake = await startFakeTelegram(t, { updates: telegramAuthorRefreshUpdates() });
  const s3 = await startHeldS3(t);
  const started = await startTelegramAuthorService(t, fake, s3);
  const { service, clock, transport, base } = started;
  const author = await service.repository.findAuthorByNativeId('telegram', 'private:501');
  assert.ok(author !== undefined);
  const interactions = await service.repository.listInteractionsByAuthor(author.id);
  assert.equal(interactions.length, 2);
  const before = new Map<string, { html: string; etag: string | undefined }>();
  for (const interaction of interactions) {
    const page = await service.repository.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    before.set(interaction.id, { html: rendered.html, etag: rendered.etag });
  }
  const deliveriesBefore = transport.requests.length;
  assert.ok(deliveriesBefore >= 2);
  const assertSnapshotsKept = async (): Promise<void> => {
    for (const interaction of interactions) {
      const current = await service.repository.getInteraction(interaction.id);
      assert.equal(current?.authorDisplayName, 'Bob');
      assert.equal(current?.authorHandle, '@bob');
      assert.equal(current?.authorProfileUrl, 'https://t.me/bob');
      assert.equal(current?.avatarVersion, 0);
      assert.equal(current?.authorAvatarUrl, undefined);
      const page = await service.repository.findSourcePageByInteraction(interaction.id);
      assert.ok(page !== undefined);
      const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
      assert.ok(rendered !== undefined);
      assert.equal(rendered.etag, before.get(interaction.id)?.etag);
      assert.equal(rendered.html, before.get(interaction.id)?.html);
      assert.equal(rendered.html.includes(TOKEN), false);
    }
  };

  // A permanently missing user marks the author unavailable and keeps every
  // stored snapshot and live page byte-for-byte.
  clock.advance(60_000);
  const unavailableAt = clock.now();
  fake.state.forcedError = {
    method: 'getChat',
    status: 400,
    remaining: 1,
    body: { ok: false, error_code: 400, description: 'Bad Request: chat not found' },
  };
  const unavailable = await postTelegramAuthorRefresh(base, author.id);
  assert.equal(unavailable.status, 200);
  assert.equal(unavailable.body['ok'], false);
  assert.equal(unavailable.body['outcome'], 'unavailable');
  assert.equal(unavailable.body['updatedPages'], 0);
  assert.equal(unavailable.body['profileChanged'], false);
  assert.equal((unavailable.body['avatar'] as Record<string, unknown>)['outcome'], 'skipped');
  assert.match(String(unavailable.body['reason']), /unavailable/);
  const marked = await service.repository.findAuthorByNativeId('telegram', 'private:501');
  assert.equal(marked?.displayName, 'Bob');
  assert.equal(marked?.handle, '@bob');
  assert.equal(marked?.refresh.unavailableAt?.toISOString(), unavailableAt.toISOString());
  assert.equal(marked?.refresh.consecutiveFailures, 0);
  assert.equal(marked?.refresh.nextDueAt, undefined);
  assert.equal(marked?.refresh.lastError, undefined);
  await assertSnapshotsKept();
  assert.equal(transport.requests.length, deliveriesBefore, 'unavailable never redelivers');
  assert.equal(
    s3.held.length,
    0,
    'an unavailable answer runs no avatar download or upload work',
  );

  // A 503 is a thrown temporary failure: the summary reports the attempt as
  // failed and retrying, its reason redacts the token echoed by the Bot API,
  // and the unavailable mark remains until a success clears it.
  clock.advance(60_000);
  const failedAt = clock.now();
  fake.state.forcedError = {
    method: 'getChat',
    status: 503,
    remaining: 1,
    body: {
      ok: false,
      error_code: 503,
      description: `Service Unavailable while handling ${TOKEN}`,
    },
  };
  const failed = await postTelegramAuthorRefresh(base, author.id);
  assert.equal(failed.status, 200);
  assert.equal(failed.body['ok'], false);
  assert.equal(failed.body['outcome'], 'failed');
  assert.equal(failed.body['updatedPages'], 0);
  assert.equal(failed.body['profileChanged'], false);
  assert.equal((failed.body['avatar'] as Record<string, unknown>)['outcome'], 'skipped');
  const reason = String(failed.body['reason']);
  assert.match(reason, /503/);
  assert.match(reason, /Service Unavailable/);
  assert.equal(reason.includes(TOKEN), false, 'the failure reason never carries the bot token');
  assert.equal(reason.includes(encodeURIComponent(TOKEN)), false);
  const retrying = await service.repository.findAuthorByNativeId('telegram', 'private:501');
  assert.equal(retrying?.refresh.consecutiveFailures, 1);
  assert.equal(retrying?.refresh.lastError, reason);
  assert.equal(retrying?.refresh.unavailableAt?.toISOString(), unavailableAt.toISOString());
  assert.equal(
    retrying?.refresh.nextDueAt?.toISOString(),
    new Date(failedAt.getTime() + 60_000).toISOString(),
  );
  assert.equal(JSON.stringify(retrying).includes(TOKEN), false);
  await assertSnapshotsKept();
  assert.equal(transport.requests.length, deliveriesBefore, 'a temporary failure never redelivers');
  assert.equal(s3.held.length, 0);

  // A successful manual refresh of the now-existing user clears the mark,
  // resets the backoff, updates the live pages and resumes the schedule.
  clock.advance(60_000);
  const successAt = clock.now();
  fake.state.forcedError = undefined;
  fake.state.userChats['501'] = { first_name: 'Bobby', username: 'bobby' };
  const recovered = await postTelegramAuthorRefresh(base, author.id);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body['ok'], true);
  assert.equal(recovered.body['outcome'], 'updated');
  assert.equal(recovered.body['updatedPages'], 2);
  assert.equal(recovered.body['profileChanged'], true);
  assert.equal((recovered.body['avatar'] as Record<string, unknown>)['outcome'], 'none');
  const cleared = await service.repository.findAuthorByNativeId('telegram', 'private:501');
  assert.equal(cleared?.displayName, 'Bobby');
  assert.equal(cleared?.handle, '@bobby');
  assert.equal(cleared?.profileUrl, 'https://t.me/bobby');
  assert.equal(cleared?.refresh.unavailableAt, undefined);
  assert.equal(cleared?.refresh.consecutiveFailures, 0);
  assert.equal(cleared?.refresh.lastError, undefined);
  assert.equal(cleared?.refresh.lastSuccessAt?.toISOString(), successAt.toISOString());
  assert.equal(
    cleared?.refresh.nextDueAt?.toISOString(),
    new Date(successAt.getTime() + 24 * 60 * 60 * 1_000).toISOString(),
  );
  for (const interaction of interactions) {
    const current = await service.repository.getInteraction(interaction.id);
    assert.equal(current?.authorDisplayName, 'Bobby');
    assert.equal(current?.authorHandle, '@bobby');
    const page = await service.repository.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.notEqual(rendered.etag, before.get(interaction.id)?.etag);
    assert.ok(rendered.html.includes('Bobby'));
    assert.equal(rendered.html.includes(TOKEN), false);
  }
  assert.equal(transport.requests.length, deliveriesBefore, 'the recovery never redelivers');
  assert.equal(s3.held.length, 0, 'a text-only profile runs no avatar upload');
});

test('the authors refresh resource updates a Telegram user author through the running service and completes its avatar upload after returning', async (t) => {
  const fake = await startFakeTelegram(t, { updates: telegramAuthorRefreshUpdates() });
  const s3 = await startHeldS3(t);
  const started = await startTelegramAuthorService(t, fake, s3);
  const { service, transport, base, logger } = started;
  const author = await service.repository.findAuthorByNativeId('telegram', 'private:501');
  assert.ok(author !== undefined);
  const interactions = await service.repository.listInteractionsByAuthor(author.id);
  assert.equal(interactions.length, 2);
  const before = new Map<string, { html: string; etag: string | undefined }>();
  for (const interaction of interactions) {
    const page = await service.repository.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    before.set(interaction.id, { html: rendered.html, etag: rendered.etag });
  }
  const deliveriesBefore = transport.requests.length;
  assert.ok(deliveriesBefore >= 2);

  const photoBytes = jpegBytes(203);
  const inspection = inspectAvatarImage(photoBytes);
  assert.ok(inspection.ok);
  if (!inspection.ok) return;
  fake.state.userChats['501'] = {
    first_name: 'Bobby',
    last_name: 'Builder',
    username: 'bobby',
    photo: { big_file_id: 'bob-cli-big', small_file_id: 'bob-cli-small' },
  };
  fake.state.files['bob-cli-big'] = {
    filePath: 'photos/bob_cli_big.jpg',
    bytes: photoBytes,
    contentType: 'image/jpeg',
  };

  const refreshed = await postTelegramAuthorRefresh(base, author.id);
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.body['ok'], true);
  assert.equal(refreshed.body['outcome'], 'updated');
  assert.equal(refreshed.body['updatedPages'], 2);
  assert.equal(refreshed.body['profileChanged'], true);
  assert.equal(refreshed.body['authorNativeId'], 'private:501');
  assert.equal(refreshed.body['authorIdentity'], 'telegram:private:501');
  const refreshAvatar = refreshed.body['avatar'] as Record<string, unknown>;
  assert.equal(refreshAvatar['outcome'], 'enqueued');
  assert.equal(refreshAvatar['mode'], 'upload');
  assert.equal(refreshAvatar['version'], 1);

  // The resource returned after the synchronous text write and the durable
  // avatar job; the fake S3 still holds the background upload.
  const stored = await service.repository.findAuthorByNativeId('telegram', 'private:501');
  assert.equal(stored?.displayName, 'Bobby Builder');
  assert.equal(stored?.handle, '@bobby');
  assert.equal(stored?.profileUrl, 'https://t.me/bobby');
  assert.equal(stored?.avatarVersion, 1);
  assert.equal(stored?.avatarUrl, undefined);
  const job = await service.repository.getAvatarJob(author.id);
  assert.ok(job !== undefined);
  assert.equal(job.mode, 'upload');
  assert.equal(job.snapshotVersion, 1);
  assert.equal(job.attempts, 0);
  assert.equal(JSON.stringify(job).includes(TOKEN), false);
  for (const interaction of interactions) {
    const current = await service.repository.getInteraction(interaction.id);
    assert.equal(current?.authorDisplayName, 'Bobby Builder');
    assert.equal(current?.authorHandle, '@bobby');
    assert.equal(current?.avatarVersion, 1);
    assert.equal(current?.authorAvatarUrl, undefined);
  }
  assert.equal(transport.requests.length, deliveriesBefore, 'the CLI refresh never redelivers');
  assert.ok(
    fake.calls.some(
      (call) => call.method === 'getChat' && call.params.get('chat_id') === '501',
    ),
    'the running service looked the Telegram user up by numeric id',
  );
  assert.ok(
    fake.calls.some(
      (call) => call.method === 'getFile' && call.params.get('file_id') === 'bob-cli-big',
    ),
  );

  await waitUntil(
    () => s3.held.length === 1,
    'the background CLI-triggered Telegram avatar upload to reach the fake S3',
  );
  const put = s3.held[0]!.request;
  assert.equal(put.method, 'PUT');
  assert.equal(
    new URL(put.path, 'http://fake.example').pathname,
    `/avatar-bucket/avatars/${inspection.avatar.key}`,
  );
  assert.equal(put.headers['content-type'], 'image/jpeg');
  assert.deepEqual(put.bodyBytes, Buffer.from(photoBytes));
  s3.held[0]!.respond(200);
  const expectedUrl = `https://bucket-eo.hollisdevhub.com/avatars/${inspection.avatar.key}`;
  await waitUntil(
    async () =>
      (await service.repository.findAuthorByNativeId('telegram', 'private:501'))?.avatarUrl === expectedUrl,
    'the CLI-triggered Telegram avatar upload completion',
  );
  const completed = await service.repository.findAuthorByNativeId('telegram', 'private:501');
  assert.equal(completed?.avatarVersion, 1);
  assert.equal(completed?.displayName, 'Bobby Builder');
  assert.equal(await service.repository.getAvatarJob(author.id), undefined);
  for (const interaction of interactions) {
    const current = await service.repository.getInteraction(interaction.id);
    assert.equal(current?.authorAvatarUrl, expectedUrl);
    assert.equal(current?.avatarVersion, 1);
    const page = await service.repository.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.notEqual(rendered.etag, before.get(interaction.id)?.etag);
    assert.ok(rendered.html.includes('Bobby'));
    assert.ok(rendered.html.includes(`<img class="u-photo" src="${expectedUrl}" alt="">`));
    assert.equal(rendered.html.includes(TOKEN), false);
  }
  assert.equal(transport.requests.length, deliveriesBefore, 'the avatar completion never redelivers');
  assert.equal(JSON.stringify(logger.entries).includes(TOKEN), false);
});

test('admin API refresh of Telegram chat authors updates every live page without redelivery, uploads a new chat photo, keeps the last avatar when photo is absent, clears a removed username and leaves tombstoned pages frozen', async (t) => {
  const fake = await startFakeTelegram(t, { updates: telegramChatAuthorRefreshUpdates() });
  const s3 = await startHeldS3(t);
  const started = await startTelegramAuthorService(t, fake, s3, { expectedCreated: 6 });
  const { service, transport, base, logger } = started;
  const channelAuthor = await service.repository.findAuthorByNativeId(
    'telegram',
    'channel:-1003333',
  );
  const supergroupAuthor = await service.repository.findAuthorByNativeId(
    'telegram',
    'supergroup:-1008888',
  );
  const groupAuthor = await service.repository.findAuthorByNativeId(
    'telegram',
    'group:-2000000003',
  );
  assert.ok(channelAuthor !== undefined && supergroupAuthor !== undefined && groupAuthor !== undefined);
  assert.equal(channelAuthor.authorIdentity, 'telegram:channel:-1003333');
  assert.equal(channelAuthor.displayName, 'Announcements');
  assert.equal(channelAuthor.handle, '@announce');
  assert.equal(channelAuthor.profileUrl, 'https://t.me/announce');
  assert.equal(supergroupAuthor.authorIdentity, 'telegram:supergroup:-1008888');
  assert.equal(supergroupAuthor.displayName, 'Discussion Group');
  assert.equal(supergroupAuthor.handle, '@discuss');
  assert.equal(groupAuthor.authorIdentity, 'telegram:group:-2000000003');
  assert.equal(groupAuthor.displayName, 'Basic Group');
  assert.equal(groupAuthor.handle, '@basic_group');
  for (const author of [channelAuthor, supergroupAuthor, groupAuthor]) {
    assert.equal(author.avatarUrl, undefined);
    assert.equal(author.avatarVersion, 0);
  }

  const channelInteractions = await service.repository.listInteractionsByAuthor(channelAuthor.id);
  assert.equal(channelInteractions.length, 3);
  const tombInteraction = channelInteractions.find(
    (interaction) => interaction.siloItemId === 'comment:-1002222:607',
  );
  assert.ok(tombInteraction !== undefined);
  const tombPage = await service.repository.findSourcePageByInteraction(tombInteraction.id);
  assert.ok(tombPage !== undefined);
  const tombstoned = await service.pipeline.tombstoneSourcePageByOperator(tombPage.id);
  assert.equal(tombstoned?.state, 'tombstone');
  const frozen = await service.repository.getInteraction(tombInteraction.id);
  assert.ok(frozen !== undefined);
  const liveChannel = [];
  for (const interaction of channelInteractions) {
    if (interaction.id === tombInteraction.id) continue;
    const page = await service.repository.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    const current = await service.repository.getInteraction(interaction.id);
    assert.ok(current !== undefined);
    liveChannel.push({ interaction: current, page });
  }
  assert.equal(liveChannel.length, 2);
  const before = new Map<string, { html: string; etag: string | undefined }>();
  for (const { interaction, page } of liveChannel) {
    const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.ok(
      rendered.html.includes('<a class="u-url p-name" href="https://t.me/announce">Announcements</a>'),
    );
    assert.ok(rendered.html.includes('<span class="p-nickname">@announce</span>'));
    assert.equal(rendered.html.includes('<img'), false, 'the initial poll had no chat photo');
    before.set(interaction.id, { html: rendered.html, etag: rendered.etag });
  }
  const deliveriesBefore = transport.requests.length;
  const downloadsBefore = fake.downloads.length;

  const photoBytes = pngBytes(221);
  const inspection = inspectAvatarImage(photoBytes);
  assert.ok(inspection.ok);
  if (!inspection.ok) return;
  fake.state.chatInfos['-1003333'] = {
    id: -1003333,
    type: 'channel',
    title: ' Announcements Renamed ',
    username: 'announce_renamed',
    photo: { big_file_id: 'channel-refresh-big', small_file_id: 'channel-refresh-small' },
  };
  fake.state.files['channel-refresh-big'] = {
    filePath: 'photos/channel_refresh_big.png',
    bytes: photoBytes,
    contentType: 'image/png',
  };
  const callsBefore = fake.calls.length;
  const refresh = await postTelegramAuthorRefresh(base, channelAuthor.id);
  assert.equal(refresh.status, 200);
  assert.equal(refresh.body['ok'], true);
  assert.equal(refresh.body['outcome'], 'updated');
  assert.equal(refresh.body['updatedPages'], 2);
  assert.equal(refresh.body['profileChanged'], true);
  assert.equal(refresh.body['authorNativeId'], 'channel:-1003333');
  assert.equal(refresh.body['authorIdentity'], 'telegram:channel:-1003333');
  const refreshAvatar = refresh.body['avatar'] as Record<string, unknown>;
  assert.equal(refreshAvatar['outcome'], 'enqueued');
  assert.equal(refreshAvatar['mode'], 'upload');
  assert.equal(refreshAvatar['version'], 1);

  let stored = await service.repository.findAuthorByNativeId('telegram', 'channel:-1003333');
  assert.equal(stored?.displayName, 'Announcements Renamed');
  assert.equal(stored?.handle, '@announce_renamed');
  assert.equal(stored?.profileUrl, 'https://t.me/announce_renamed');
  assert.equal(stored?.avatarVersion, 1);
  assert.equal(stored?.avatarUrl, undefined, 'the URL is absent while the upload is unanswered');
  const job = await service.repository.getAvatarJob(channelAuthor.id);
  assert.ok(job !== undefined);
  assert.equal(job.mode, 'upload');
  assert.equal(job.snapshotVersion, 1);
  assert.equal(JSON.stringify(job).includes(TOKEN), false);
  for (const { interaction } of liveChannel) {
    const current = await service.repository.getInteraction(interaction.id);
    assert.equal(current?.authorDisplayName, 'Announcements Renamed');
    assert.equal(current?.authorHandle, '@announce_renamed');
    assert.equal(current?.authorProfileUrl, 'https://t.me/announce_renamed');
    assert.equal(current?.avatarVersion, 1);
    assert.equal(current?.authorAvatarUrl, undefined);
  }
  assert.deepEqual(
    await service.repository.getInteraction(frozen.id),
    frozen,
    'the tombstoned page snapshot stays frozen through text and avatar work',
  );
  assert.equal(transport.requests.length, deliveriesBefore, 'the refresh stages no redelivery');
  const refreshCalls = fake.calls.slice(callsBefore);
  assert.ok(
    refreshCalls.some(
      (call) => call.method === 'getChat' && call.params.get('chat_id') === '-1003333',
    ),
    'the channel refresh looks up its negative dialog id',
  );
  assert.ok(
    refreshCalls.some(
      (call) => call.method === 'getFile' && call.params.get('file_id') === 'channel-refresh-big',
    ),
    'the refresh downloads the ChatFullInfo photo through the Bot API',
  );
  assert.equal(
    refreshCalls.some((call) => call.method === 'getUserProfilePhotos'),
    false,
    'a chat refresh never lists user profile photos',
  );

  await waitUntil(
    () => s3.held.length === 1,
    'the background Telegram channel author avatar upload to reach the fake S3',
  );
  const heldCount = s3.held.length;
  const put = s3.held[0]!.request;
  assert.equal(put.method, 'PUT');
  assert.equal(
    new URL(put.path, 'http://fake.example').pathname,
    `/avatar-bucket/avatars/${inspection.avatar.key}`,
  );
  assert.equal(put.headers['content-type'], 'image/png');
  assert.deepEqual(put.bodyBytes, Buffer.from(photoBytes));
  s3.held[0]!.respond(200);
  const expectedUrl = `https://bucket-eo.hollisdevhub.com/avatars/${inspection.avatar.key}`;
  await waitUntil(
    async () =>
      (await service.repository.findAuthorByNativeId('telegram', 'channel:-1003333'))?.avatarUrl ===
      expectedUrl,
    'the Telegram channel author avatar completion',
  );
  const completed = await service.repository.findAuthorByNativeId('telegram', 'channel:-1003333');
  assert.equal(completed?.avatarVersion, 1);
  assert.equal(completed?.displayName, 'Announcements Renamed');
  assert.equal(await service.repository.getAvatarJob(channelAuthor.id), undefined);
  for (const { interaction, page } of liveChannel) {
    const current = await service.repository.getInteraction(interaction.id);
    assert.equal(current?.authorAvatarUrl, expectedUrl);
    assert.equal(current?.avatarVersion, 1);
    assert.equal(current?.authorDisplayName, 'Announcements Renamed');
    const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.notEqual(rendered.etag, before.get(interaction.id)?.etag);
    assert.ok(rendered.html.includes('Announcements Renamed'));
    assert.ok(rendered.html.includes('@announce_renamed'));
    assert.ok(rendered.html.includes(`<img class="u-photo" src="${expectedUrl}" alt="">`));
  }
  assert.deepEqual(await service.repository.getInteraction(frozen.id), frozen);
  assert.equal(transport.requests.length, deliveriesBefore, 'the avatar completion never redelivers');

  // A successful refresh without a photo keeps the uploaded avatar, while a
  // removed username clears the handle and profile link everywhere live.
  fake.state.chatInfos['-1003333'] = {
    id: -1003333,
    type: 'channel',
    title: ' Announcements Final ',
  };
  const callsBeforeSecond = fake.calls.length;
  const second = await postTelegramAuthorRefresh(base, channelAuthor.id);
  assert.equal(second.status, 200);
  assert.equal(second.body['ok'], true);
  assert.equal(second.body['outcome'], 'updated');
  assert.equal(second.body['updatedPages'], 2);
  assert.equal(second.body['profileChanged'], true);
  assert.equal((second.body['avatar'] as Record<string, unknown>)['outcome'], 'none');
  stored = await service.repository.findAuthorByNativeId('telegram', 'channel:-1003333');
  assert.equal(stored?.displayName, 'Announcements Final');
  assert.equal(stored?.handle, undefined);
  assert.equal(stored?.profileUrl, undefined);
  assert.equal(stored?.avatarUrl, expectedUrl);
  assert.equal(stored?.avatarVersion, 1);
  for (const { interaction } of liveChannel) {
    const current = await service.repository.getInteraction(interaction.id);
    assert.equal(current?.authorDisplayName, 'Announcements Final');
    assert.equal(current?.authorHandle, undefined);
    assert.equal(current?.authorProfileUrl, undefined);
    assert.equal(current?.authorAvatarUrl, expectedUrl);
    assert.equal(current?.avatarVersion, 1);
  }
  assert.deepEqual(await service.repository.getInteraction(frozen.id), frozen);
  assert.deepEqual(
    fake.calls.slice(callsBeforeSecond).map((call) => call.method),
    ['getChat'],
    'an absent photo makes no file, download or profile-photo request',
  );
  assert.equal(fake.downloads.length, downloadsBefore + 1);
  assert.equal(s3.held.length, heldCount, 'an absent photo runs no new upload');
  assert.equal(transport.requests.length, deliveriesBefore);
  for (const { page } of liveChannel) {
    const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.ok(rendered.html.includes('Announcements Final'));
    assert.equal(rendered.html.includes('@announce_renamed'), false);
    assert.equal(rendered.html.includes('https://t.me/announce_renamed'), false);
    assert.ok(rendered.html.includes(`<img class="u-photo" src="${expectedUrl}" alt="">`));
  }

  // Supergroup and basic-group authors refresh by their negative dialog id
  // too, mapping title and optional username to every live page.
  fake.state.chatInfos['-1008888'] = {
    id: -1008888,
    type: 'supergroup',
    title: ' Discussion Team ',
    username: 'discuss_team',
  };
  const callsBeforeSupergroup = fake.calls.length;
  const supergroupRefresh = await postTelegramAuthorRefresh(base, supergroupAuthor.id);
  assert.equal(supergroupRefresh.status, 200);
  assert.equal(supergroupRefresh.body['ok'], true);
  assert.equal(supergroupRefresh.body['outcome'], 'updated');
  assert.equal(supergroupRefresh.body['updatedPages'], 2);
  assert.equal(supergroupRefresh.body['profileChanged'], true);
  assert.equal((supergroupRefresh.body['avatar'] as Record<string, unknown>)['outcome'], 'none');
  const storedSupergroup = await service.repository.findAuthorByNativeId(
    'telegram',
    'supergroup:-1008888',
  );
  assert.equal(storedSupergroup?.displayName, 'Discussion Team');
  assert.equal(storedSupergroup?.handle, '@discuss_team');
  assert.equal(storedSupergroup?.profileUrl, 'https://t.me/discuss_team');
  assert.equal(storedSupergroup?.avatarVersion, 0);
  const supergroupInteractions = await service.repository.listInteractionsByAuthor(
    supergroupAuthor.id,
  );
  assert.equal(supergroupInteractions.length, 2);
  for (const interaction of supergroupInteractions) {
    const current = await service.repository.getInteraction(interaction.id);
    assert.equal(current?.authorDisplayName, 'Discussion Team');
    assert.equal(current?.authorHandle, '@discuss_team');
    assert.equal(current?.authorProfileUrl, 'https://t.me/discuss_team');
    const page = await service.repository.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.ok(rendered.html.includes('Discussion Team'));
    assert.ok(rendered.html.includes('@discuss_team'));
  }
  assert.deepEqual(
    fake.calls.slice(callsBeforeSupergroup).map((call) => [call.method, call.params.get('chat_id')]),
    [['getChat', '-1008888']],
  );

  fake.state.chatInfos['-2000000003'] = {
    id: -2000000003,
    type: 'group',
    title: ' Basic Group Renamed ',
    username: 'basic_group_renamed',
  };
  const callsBeforeGroup = fake.calls.length;
  const groupRefresh = await postTelegramAuthorRefresh(base, groupAuthor.id);
  assert.equal(groupRefresh.status, 200);
  assert.equal(groupRefresh.body['ok'], true);
  assert.equal(groupRefresh.body['outcome'], 'updated');
  assert.equal(groupRefresh.body['updatedPages'], 1);
  assert.equal(groupRefresh.body['profileChanged'], true);
  assert.equal((groupRefresh.body['avatar'] as Record<string, unknown>)['outcome'], 'none');
  const storedGroup = await service.repository.findAuthorByNativeId(
    'telegram',
    'group:-2000000003',
  );
  assert.equal(storedGroup?.displayName, 'Basic Group Renamed');
  assert.equal(storedGroup?.handle, '@basic_group_renamed');
  assert.equal(storedGroup?.profileUrl, 'https://t.me/basic_group_renamed');
  assert.deepEqual(
    fake.calls.slice(callsBeforeGroup).map((call) => [call.method, call.params.get('chat_id')]),
    [['getChat', '-2000000003']],
  );
  assert.equal(fake.downloads.length, downloadsBefore + 1, 'only the channel uploaded a new photo');
  assert.equal(transport.requests.length, deliveriesBefore, 'profile and avatar updates never redeliver');
  assert.equal(JSON.stringify(logger.entries).includes(TOKEN), false, 'no log names the bot token');
});

test('scheduled Telegram author refresh runs for group, supergroup and channel authors with their negative dialog ids and fans changed text to every live page', async (t) => {
  const fake = await startFakeTelegram(t, { updates: telegramChatAuthorRefreshUpdates() });
  const s3 = await startHeldS3(t);
  const started = await startTelegramAuthorService(t, fake, s3, { expectedCreated: 6 });
  const { service, clock, transport } = started;
  const authors = await service.repository.listAuthors();
  assert.deepEqual(
    authors.map((author) => author.authorNativeId).sort(),
    ['channel:-1003333', 'group:-2000000003', 'supergroup:-1008888'],
  );
  for (const author of authors) {
    await service.repository.setAuthorRefreshState(author.id, {
      ...author.refresh,
      nextDueAt: clock.now(),
    });
  }
  fake.state.chatInfos['-1003333'] = {
    id: -1003333,
    type: 'channel',
    title: 'Scheduled Channel',
    username: 'scheduled_channel',
  };
  fake.state.chatInfos['-1008888'] = {
    id: -1008888,
    type: 'supergroup',
    title: 'Scheduled Supergroup',
    username: 'scheduled_supergroup',
  };
  fake.state.chatInfos['-2000000003'] = {
    id: -2000000003,
    type: 'group',
    title: 'Scheduled Group',
    username: 'scheduled_group',
  };
  const callsBefore = fake.calls.length;
  const deliveriesBefore = transport.requests.length;
  const now = clock.now();
  const report = await service.authorRefresh.tick(now);
  assert.equal(report.attempted.length, 3);
  const byNative = new Map(report.attempted.map((summary) => [summary.authorNativeId, summary]));
  for (const [nativeId, displayName, handle, profileUrl, updatedPages] of [
    ['channel:-1003333', 'Scheduled Channel', '@scheduled_channel', 'https://t.me/scheduled_channel', 3],
    ['supergroup:-1008888', 'Scheduled Supergroup', '@scheduled_supergroup', 'https://t.me/scheduled_supergroup', 2],
    ['group:-2000000003', 'Scheduled Group', '@scheduled_group', 'https://t.me/scheduled_group', 1],
  ] as const) {
    const summary = byNative.get(nativeId);
    assert.ok(summary !== undefined, nativeId);
    assert.equal(summary.ok, true, nativeId);
    assert.equal(summary.outcome, 'updated', nativeId);
    assert.equal(summary.trigger, 'scheduled', nativeId);
    assert.equal(summary.updatedPages, updatedPages, nativeId);
    assert.equal(summary.profileChanged, true, nativeId);
    const author = await service.repository.findAuthorByNativeId('telegram', nativeId);
    assert.equal(author?.displayName, displayName, nativeId);
    assert.equal(author?.handle, handle, nativeId);
    assert.equal(author?.profileUrl, profileUrl, nativeId);
    assert.equal(author?.refresh.unavailableAt, undefined, nativeId);
    assert.equal(author?.refresh.consecutiveFailures, 0, nativeId);
    assert.equal(author?.refresh.lastSuccessAt?.toISOString(), now.toISOString(), nativeId);
    assert.equal(
      author?.refresh.nextDueAt?.getTime(),
      now.getTime() + 24 * 60 * 60 * 1_000,
      nativeId,
    );
    const interactions = await service.repository.listInteractionsByAuthor(author.id);
    for (const interaction of interactions) {
      const current = await service.repository.getInteraction(interaction.id);
      assert.equal(current?.authorDisplayName, displayName, nativeId);
      assert.equal(current?.authorHandle, handle, nativeId);
      assert.equal(current?.authorProfileUrl, profileUrl, nativeId);
    }
  }
  const calls = fake.calls.slice(callsBefore);
  assert.deepEqual(
    calls
      .filter((call) => call.method === 'getChat')
      .map((call) => call.params.get('chat_id'))
      .sort(),
    ['-1003333', '-1008888', '-2000000003'],
    'every scheduled chat refresh looked up its negative dialog id',
  );
  assert.equal(calls.some((call) => call.method === 'getUserProfilePhotos'), false);
  assert.equal(calls.some((call) => call.method === 'getFile'), false);
  assert.equal(fake.downloads.length, 0);
  assert.equal(transport.requests.length, deliveriesBefore, 'scheduled refreshes stage no redelivery');
  assert.equal(s3.held.length, 0);
  const second = await service.authorRefresh.tick(now);
  assert.equal(second.attempted.length, 0, 'successful scheduled refreshes set the next due time');
});

test('Telegram chat author refresh backoff, mismatch, permanent unavailability, observation recovery and manual recovery share the core failure lifecycle', async (t) => {
  const fake = await startFakeTelegram(t, { updates: telegramChatAuthorRefreshUpdates() });
  const s3 = await startHeldS3(t);
  const started = await startTelegramAuthorService(t, fake, s3, { expectedCreated: 6 });
  const { service, clock, transport, base, account, logger } = started;
  const channel = await service.repository.findAuthorByNativeId('telegram', 'channel:-1003333');
  const supergroup = await service.repository.findAuthorByNativeId(
    'telegram',
    'supergroup:-1008888',
  );
  const group = await service.repository.findAuthorByNativeId('telegram', 'group:-2000000003');
  assert.ok(channel !== undefined && supergroup !== undefined && group !== undefined);
  const snapshotAuthorInteractions = async (
    authorId: string,
  ): Promise<Record<string, unknown>[]> => {
    const interactions = await service.repository.listInteractionsByAuthor(authorId);
    const snapshots: Record<string, unknown>[] = [];
    for (const interaction of interactions) {
      const current = await service.repository.getInteraction(interaction.id);
      assert.ok(current !== undefined);
      snapshots.push({
        id: current.id,
        authorDisplayName: current.authorDisplayName,
        authorHandle: current.authorHandle,
        authorProfileUrl: current.authorProfileUrl,
        avatarVersion: current.avatarVersion,
        authorAvatarUrl: current.authorAvatarUrl,
      });
    }
    return snapshots.sort((left, right) => String(left['id']).localeCompare(String(right['id'])));
  };
  const deliveriesBefore = transport.requests.length;

  // A transient failure on the basic group records ordinary backoff and keeps
  // every snapshot; the scheduled retry at the backoff time succeeds.
  const groupBefore = await snapshotAuthorInteractions(group.id);
  const channelRefreshBefore = (await service.repository.findAuthorByNativeId(
    'telegram',
    'channel:-1003333',
  ))?.refresh;
  const supergroupRefreshBefore = (await service.repository.findAuthorByNativeId(
    'telegram',
    'supergroup:-1008888',
  ))?.refresh;
  clock.advance(60_000);
  const failedAt = clock.now();
  fake.state.forcedError = {
    method: 'getChat',
    status: 503,
    remaining: 1,
    body: {
      ok: false,
      error_code: 503,
      description: `Service Unavailable while handling ${TOKEN}`,
    },
  };
  const transient = await postTelegramAuthorRefresh(base, group.id);
  assert.equal(transient.status, 200);
  assert.equal(transient.body['ok'], false);
  assert.equal(transient.body['outcome'], 'failed');
  assert.equal(transient.body['updatedPages'], 0);
  assert.equal(transient.body['profileChanged'], false);
  assert.equal((transient.body['avatar'] as Record<string, unknown>)['outcome'], 'skipped');
  const transientReason = String(transient.body['reason']);
  assert.match(transientReason, /503/);
  assert.match(transientReason, /Service Unavailable/);
  assert.equal(transientReason.includes(TOKEN), false);
  const failedGroup = await service.repository.findAuthorByNativeId(
    'telegram',
    'group:-2000000003',
  );
  assert.equal(failedGroup?.displayName, 'Basic Group');
  assert.equal(failedGroup?.refresh.consecutiveFailures, 1);
  assert.equal(failedGroup?.refresh.unavailableAt, undefined);
  assert.equal(failedGroup?.refresh.lastError, transientReason);
  assert.equal(
    failedGroup?.refresh.nextDueAt?.getTime(),
    failedAt.getTime() + 60_000,
    'the ordinary one-minute backoff applies',
  );
  assert.deepEqual(await snapshotAuthorInteractions(group.id), groupBefore);
  assert.deepEqual(
    (await service.repository.findAuthorByNativeId('telegram', 'channel:-1003333'))?.refresh,
    channelRefreshBefore,
    'another chat author is untouched by the failure',
  );
  assert.deepEqual(
    (await service.repository.findAuthorByNativeId('telegram', 'supergroup:-1008888'))?.refresh,
    supergroupRefreshBefore,
  );
  assert.equal(transport.requests.length, deliveriesBefore);
  assert.equal(s3.held.length, 0);

  clock.advance(60_000);
  const retryNow = clock.now();
  fake.state.forcedError = undefined;
  fake.state.chatInfos['-2000000003'] = {
    id: -2000000003,
    type: 'group',
    title: ' Basic Group Recovered ',
    username: 'basic_group_recovered',
  };
  const callsBeforeRetry = fake.calls.length;
  const retryReport = await service.authorRefresh.tick(retryNow);
  assert.equal(retryReport.attempted.length, 1);
  const retried = retryReport.attempted[0];
  assert.equal(retried?.authorNativeId, 'group:-2000000003');
  assert.equal(retried?.ok, true);
  assert.equal(retried?.outcome, 'updated');
  assert.equal(retried?.trigger, 'scheduled');
  assert.equal(retried?.updatedPages, 1);
  assert.equal(retried?.profileChanged, true);
  const recoveredGroup = await service.repository.findAuthorByNativeId(
    'telegram',
    'group:-2000000003',
  );
  assert.equal(recoveredGroup?.displayName, 'Basic Group Recovered');
  assert.equal(recoveredGroup?.handle, '@basic_group_recovered');
  assert.equal(recoveredGroup?.profileUrl, 'https://t.me/basic_group_recovered');
  assert.equal(recoveredGroup?.refresh.consecutiveFailures, 0);
  assert.equal(recoveredGroup?.refresh.unavailableAt, undefined);
  assert.equal(recoveredGroup?.refresh.lastError, undefined);
  assert.equal(recoveredGroup?.refresh.lastSuccessAt?.toISOString(), retryNow.toISOString());
  assert.equal(
    recoveredGroup?.refresh.nextDueAt?.getTime(),
    retryNow.getTime() + 24 * 60 * 60 * 1_000,
  );
  const retryCalls = fake.calls.slice(callsBeforeRetry);
  assert.ok(
    retryCalls.some(
      (call) => call.method === 'getChat' && call.params.get('chat_id') === '-2000000003',
    ),
  );
  for (const interaction of await service.repository.listInteractionsByAuthor(group.id)) {
    const current = await service.repository.getInteraction(interaction.id);
    assert.equal(current?.authorDisplayName, 'Basic Group Recovered');
    assert.equal(current?.authorHandle, '@basic_group_recovered');
  }
  assert.equal(transport.requests.length, deliveriesBefore);

  // A returned chat id or type that disagrees with the supergroup key is a
  // retryable 502-style failure: no profile write, no unavailable mark, and
  // ordinary backoff bookkeeping.
  const supergroupBefore = await snapshotAuthorInteractions(supergroup.id);
  clock.advance(60_000);
  fake.state.chatInfos['-1008888'] = {
    id: -1003333,
    type: 'supergroup',
    title: 'Imposter Id',
    username: 'imposter_id',
  };
  const mismatchAt = clock.now();
  const idMismatch = await postTelegramAuthorRefresh(base, supergroup.id);
  assert.equal(idMismatch.status, 200);
  assert.equal(idMismatch.body['ok'], false);
  assert.equal(idMismatch.body['outcome'], 'failed');
  assert.equal(idMismatch.body['updatedPages'], 0);
  assert.equal(idMismatch.body['profileChanged'], false);
  assert.equal((idMismatch.body['avatar'] as Record<string, unknown>)['outcome'], 'skipped');
  const idMismatchReason = String(idMismatch.body['reason']);
  assert.match(idMismatchReason, /502/);
  assert.match(idMismatchReason, /does not match/);
  const afterIdMismatch = await service.repository.findAuthorByNativeId(
    'telegram',
    'supergroup:-1008888',
  );
  assert.equal(afterIdMismatch?.displayName, 'Discussion Group');
  assert.equal(afterIdMismatch?.handle, '@discuss');
  assert.equal(afterIdMismatch?.refresh.consecutiveFailures, 1);
  assert.equal(afterIdMismatch?.refresh.unavailableAt, undefined);
  assert.equal(afterIdMismatch?.refresh.lastError, idMismatchReason);
  assert.equal(afterIdMismatch?.refresh.nextDueAt?.getTime(), mismatchAt.getTime() + 60_000);
  assert.deepEqual(await snapshotAuthorInteractions(supergroup.id), supergroupBefore);
  assert.equal(transport.requests.length, deliveriesBefore);
  assert.equal(s3.held.length, 0);

  clock.advance(60_000);
  fake.state.chatInfos['-1008888'] = {
    id: -1008888,
    type: 'channel',
    title: 'Imposter Type',
    username: 'imposter_type',
  };
  const typeMismatchAt = clock.now();
  const typeMismatch = await postTelegramAuthorRefresh(base, supergroup.id);
  assert.equal(typeMismatch.status, 200);
  assert.equal(typeMismatch.body['ok'], false);
  assert.equal(typeMismatch.body['outcome'], 'failed');
  assert.equal(typeMismatch.body['updatedPages'], 0);
  assert.match(String(typeMismatch.body['reason']), /502/);
  const afterTypeMismatch = await service.repository.findAuthorByNativeId(
    'telegram',
    'supergroup:-1008888',
  );
  assert.equal(afterTypeMismatch?.displayName, 'Discussion Group');
  assert.equal(afterTypeMismatch?.handle, '@discuss');
  assert.equal(afterTypeMismatch?.refresh.consecutiveFailures, 2);
  assert.equal(afterTypeMismatch?.refresh.unavailableAt, undefined);
  assert.equal(
    afterTypeMismatch?.refresh.nextDueAt?.getTime(),
    typeMismatchAt.getTime() + 120_000,
    'the second consecutive failure doubles the backoff',
  );
  assert.deepEqual(await snapshotAuthorInteractions(supergroup.id), supergroupBefore);

  // A definitive missing chat marks only that author unavailable, preserves
  // its snapshots and stops automatic refresh.
  clock.advance(60_000);
  delete fake.state.chatInfos['-1008888'];
  fake.state.forcedError = {
    method: 'getChat',
    status: 400,
    remaining: 1,
    body: { ok: false, error_code: 400, description: 'Bad Request: chat not found' },
  };
  const unavailableAt = clock.now();
  const unavailable = await postTelegramAuthorRefresh(base, supergroup.id);
  assert.equal(unavailable.status, 200);
  assert.equal(unavailable.body['ok'], false);
  assert.equal(unavailable.body['outcome'], 'unavailable');
  assert.equal(unavailable.body['updatedPages'], 0);
  assert.equal(unavailable.body['profileChanged'], false);
  assert.equal((unavailable.body['avatar'] as Record<string, unknown>)['outcome'], 'skipped');
  assert.match(String(unavailable.body['reason']), /unavailable/);
  const marked = await service.repository.findAuthorByNativeId('telegram', 'supergroup:-1008888');
  assert.equal(marked?.displayName, 'Discussion Group');
  assert.equal(marked?.handle, '@discuss');
  assert.equal(marked?.refresh.unavailableAt?.toISOString(), unavailableAt.toISOString());
  assert.equal(marked?.refresh.consecutiveFailures, 0);
  assert.equal(marked?.refresh.nextDueAt, undefined);
  assert.equal(marked?.refresh.lastError, undefined);
  assert.deepEqual(await snapshotAuthorInteractions(supergroup.id), supergroupBefore);
  assert.equal(transport.requests.length, deliveriesBefore);
  assert.equal(s3.held.length, 0);

  const callsBeforeSkip = fake.calls.length;
  const skipReport = await service.authorRefresh.tick(clock.now());
  assert.equal(skipReport.attempted.length, 0, 'automatic refresh skips the unavailable author');
  assert.equal(fake.calls.length, callsBeforeSkip);

  // A later successful ordinary observation of the same supergroup clears the
  // mark, resumes the schedule and updates every live page; only the new
  // comment is delivered.
  fake.state.forcedError = undefined;
  const observedSender: TelegramChat = {
    id: -1008888,
    type: 'supergroup',
    title: ' Discussion Team Observed ',
    username: 'discuss_observed',
  };
  fake.state.chatInfos['-1008888'] = {
    id: -1008888,
    type: 'supergroup',
    title: ' Discussion Team Observed ',
    username: 'discuss_observed',
  };
  fake.state.updates.push({
    update_id: 108,
    message: senderChatCommentMessage(606, observedSender),
  });
  clock.advance(60_000);
  const observedAt = clock.now();
  const deliveriesBeforeObservation = transport.requests.length;
  const poll = await service.pipeline.recordPoll(account.id);
  assert.equal(poll.created, 1);
  const observed = await service.repository.findAuthorByNativeId(
    'telegram',
    'supergroup:-1008888',
  );
  assert.equal(observed?.displayName, 'Discussion Team Observed');
  assert.equal(observed?.handle, '@discuss_observed');
  assert.equal(observed?.profileUrl, 'https://t.me/discuss_observed');
  assert.equal(observed?.refresh.unavailableAt, undefined);
  assert.equal(observed?.refresh.consecutiveFailures, 0);
  assert.equal(observed?.refresh.lastSuccessAt, undefined);
  assert.equal(
    observed?.refresh.nextDueAt?.getTime(),
    observedAt.getTime() + 24 * 60 * 60 * 1_000,
  );
  const supergroupInteractions = await service.repository.listInteractionsByAuthor(supergroup.id);
  assert.equal(supergroupInteractions.length, 3);
  for (const interaction of supergroupInteractions) {
    const current = await service.repository.getInteraction(interaction.id);
    assert.equal(current?.authorDisplayName, 'Discussion Team Observed');
    assert.equal(current?.authorHandle, '@discuss_observed');
    assert.equal(current?.authorProfileUrl, 'https://t.me/discuss_observed');
  }
  assert.equal(
    transport.requests.length,
    deliveriesBeforeObservation + 1,
    'the observation of a new comment never redelivers older comments',
  );

  // A bot removed from the channel marks its author unavailable; a manual
  // refresh that later succeeds clears the mark and resumes the ordinary
  // schedule, so the next due tick refreshes it automatically.
  clock.advance(60_000);
  const channelBeforeUnavailable = await snapshotAuthorInteractions(channel.id);
  fake.state.forcedError = {
    method: 'getChat',
    status: 403,
    remaining: 1,
    body: {
      ok: false,
      error_code: 403,
      description: 'Forbidden: bot was kicked from the channel chat',
    },
  };
  const channelUnavailableAt = clock.now();
  const channelUnavailable = await postTelegramAuthorRefresh(base, channel.id);
  assert.equal(channelUnavailable.status, 200);
  assert.equal(channelUnavailable.body['ok'], false);
  assert.equal(channelUnavailable.body['outcome'], 'unavailable');
  assert.equal(channelUnavailable.body['updatedPages'], 0);
  assert.equal((channelUnavailable.body['avatar'] as Record<string, unknown>)['outcome'], 'skipped');
  const channelMarked = await service.repository.findAuthorByNativeId(
    'telegram',
    'channel:-1003333',
  );
  assert.equal(channelMarked?.displayName, 'Announcements');
  assert.equal(channelMarked?.handle, '@announce');
  assert.equal(channelMarked?.refresh.unavailableAt?.toISOString(), channelUnavailableAt.toISOString());
  assert.equal(channelMarked?.refresh.consecutiveFailures, 0);
  assert.equal(channelMarked?.refresh.nextDueAt, undefined);
  assert.equal(channelMarked?.refresh.lastError, undefined);
  assert.deepEqual(await snapshotAuthorInteractions(channel.id), channelBeforeUnavailable);
  const callsBeforeChannelSkip = fake.calls.length;
  const channelSkip = await service.authorRefresh.tick(clock.now());
  assert.equal(channelSkip.attempted.length, 0);
  assert.equal(fake.calls.length, callsBeforeChannelSkip);
  assert.equal(transport.requests.length, deliveriesBeforeObservation + 1);
  assert.equal(s3.held.length, 0);

  clock.advance(60_000);
  fake.state.forcedError = undefined;
  fake.state.chatInfos['-1003333'] = {
    id: -1003333,
    type: 'channel',
    title: ' Announcements Recovered ',
    username: 'announce_recovered',
  };
  const recoveredAt = clock.now();
  const callsBeforeChannelRecovery = fake.calls.length;
  const channelRecovered = await postTelegramAuthorRefresh(base, channel.id);
  assert.equal(channelRecovered.status, 200);
  assert.equal(channelRecovered.body['ok'], true);
  assert.equal(channelRecovered.body['outcome'], 'updated');
  assert.equal(channelRecovered.body['updatedPages'], 3);
  assert.equal(channelRecovered.body['profileChanged'], true);
  assert.equal((channelRecovered.body['avatar'] as Record<string, unknown>)['outcome'], 'none');
  const channelAfter = await service.repository.findAuthorByNativeId(
    'telegram',
    'channel:-1003333',
  );
  assert.equal(channelAfter?.displayName, 'Announcements Recovered');
  assert.equal(channelAfter?.handle, '@announce_recovered');
  assert.equal(channelAfter?.profileUrl, 'https://t.me/announce_recovered');
  assert.equal(channelAfter?.refresh.unavailableAt, undefined);
  assert.equal(channelAfter?.refresh.consecutiveFailures, 0);
  assert.equal(channelAfter?.refresh.lastError, undefined);
  assert.equal(channelAfter?.refresh.lastSuccessAt?.toISOString(), recoveredAt.toISOString());
  assert.equal(
    channelAfter?.refresh.nextDueAt?.getTime(),
    recoveredAt.getTime() + 24 * 60 * 60 * 1_000,
    'manual success resumes the normal schedule',
  );
  assert.deepEqual(
    fake.calls.slice(callsBeforeChannelRecovery).map((call) => [call.method, call.params.get('chat_id')]),
    [['getChat', '-1003333']],
  );
  for (const interaction of await service.repository.listInteractionsByAuthor(channel.id)) {
    const current = await service.repository.getInteraction(interaction.id);
    assert.equal(current?.authorDisplayName, 'Announcements Recovered');
    assert.equal(current?.authorHandle, '@announce_recovered');
    assert.equal(current?.authorProfileUrl, 'https://t.me/announce_recovered');
  }
  assert.equal(transport.requests.length, deliveriesBeforeObservation + 1);

  clock.advance(24 * 60 * 60 * 1_000);
  fake.state.chatInfos['-1003333'] = {
    id: -1003333,
    type: 'channel',
    title: 'Announcements Scheduled',
    username: 'announce_scheduled',
  };
  const resumedReport = await service.authorRefresh.tick(clock.now());
  const resumed = resumedReport.attempted.find(
    (summary) => summary.authorNativeId === 'channel:-1003333',
  );
  assert.equal(resumed?.ok, true);
  assert.equal(resumed?.outcome, 'updated');
  assert.equal(resumed?.trigger, 'scheduled');
  const scheduledChannel = await service.repository.findAuthorByNativeId(
    'telegram',
    'channel:-1003333',
  );
  assert.equal(scheduledChannel?.displayName, 'Announcements Scheduled');
  assert.equal(scheduledChannel?.refresh.unavailableAt, undefined);
  assert.equal(JSON.stringify(logger.entries).includes(TOKEN), false, 'no log names the bot token');
});
