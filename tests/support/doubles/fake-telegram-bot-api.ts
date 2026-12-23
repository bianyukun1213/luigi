import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { TestContext } from 'node:test';

import type {
  TelegramChatPhoto,
  TelegramPhotoSize,
  TelegramUpdate,
  TelegramUser,
} from '../../../src/extensions/telegram.ts';
import { listenOnFetchableEphemeralPort } from '../../../src/http/fetch-port.ts';

/**
 * The single local fake Telegram Bot API used by Telegram acceptance tests.
 *
 * It speaks real HTTP, records every Bot API call and file download, serves
 * scripted updates in ascending `update_id` order, exposes command-menu state,
 * and can answer the profile, chat and file lookups needed by avatar tests. A
 * test can force an HTTP rejection, dropped connection, malformed response or
 * download failure at the real transport boundary.
 */

export interface FakeTelegramBotApiCall {
  readonly token: string;
  readonly method: string;
  readonly params: URLSearchParams;
}

export interface FakeTelegramBotApiFailure {
  readonly method: string;
  /**
   * `network` destroys the connection before a response is written;
   * `malformed` writes a non-JSON body.
   */
  readonly kind: 'http' | 'network' | 'malformed';
  readonly status?: number;
  readonly body?: unknown;
  /** When present, fail only calls made with this bot token. */
  readonly token?: string;
  /** When present, fail only calls with this language_code (`null` means absent). */
  readonly languageCode?: string | null;
  remaining: number;
}

export interface TelegramMenuCommand {
  readonly command: string;
  readonly description: string;
}

export interface TelegramMenuSnapshot {
  readonly token: string;
  /** The parsed scope; `{ type: 'default' }` when the call omitted scope. */
  readonly scope: unknown;
  /** Absent for the default language list. */
  readonly languageCode?: string;
  readonly commands: readonly TelegramMenuCommand[];
}

/**
 * Retained Bot API command menus. The default scope is `{ type: 'default' }`
 * and the default language is the empty language code.
 */
export interface TelegramMenuState {
  get(
    token: string,
    scope?: unknown,
    languageCode?: string | null,
  ): readonly TelegramMenuCommand[] | undefined;
  /** Pre-populate or replace one menu as an operator would have configured it. */
  set(
    token: string,
    scope: unknown,
    languageCode: string | undefined | null,
    commands: readonly TelegramMenuCommand[],
  ): void;
  remove(token: string, scope?: unknown, languageCode?: string | null): void;
  all(): readonly TelegramMenuSnapshot[];
}

export interface TelegramMenuCall {
  readonly token: string;
  readonly method: 'setMyCommands' | 'deleteMyCommands';
  readonly scope?: unknown;
  readonly languageCode?: string;
  readonly commands?: unknown;
}

export interface FakeTelegramFile {
  readonly filePath: string;
  readonly bytes: Uint8Array;
  readonly contentType?: string;
  /** When set, `getFile` reports this size instead of the byte length. */
  readonly fileSize?: number;
}

export interface FakeTelegramForcedError {
  readonly method: string;
  readonly status: number;
  readonly body?: unknown;
  remaining: number;
}

export interface FakeTelegramDownloadError {
  readonly status: number;
  remaining: number;
  readonly filePath?: string;
}

/**
 * Mutable Bot API state. Tests can edit maps, credentials and update arrays
 * between polls to reproduce rotation, failures and new upstream activity.
 */
export interface FakeTelegramState {
  /** When set, Bot API calls with another token are rejected. */
  token?: string;
  me: TelegramUser;
  updates: TelegramUpdate[];
  rejectToken: boolean;
  forcedError?: FakeTelegramForcedError;
  /** `getUserProfilePhotos` result per user id. Missing users have no photo. */
  photosByUser: Record<string, TelegramPhotoSize[][]>;
  /** `getChat` result photo per chat id; a missing entry answers without a photo. */
  chatPhotos: Record<string, TelegramChatPhoto>;
  /** User fields returned by `getChat` for numeric private-chat ids. */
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
  /** `getChat` results for negative dialog ids, keyed by requested chat id. */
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
  /** Complete `getChat` results, including malformed non-record answers. */
  chatResults: Record<string, unknown>;
  /** `getFile` results and downloadable bytes per file id. */
  files: Record<string, FakeTelegramFile>;
  downloadError?: FakeTelegramDownloadError;
}

export interface FakeTelegramDownloadCall {
  readonly token: string;
  readonly filePath: string;
}

export interface FakeTelegramRequestRecord {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

export interface FakeTelegramServer {
  origin: string;
  readonly requests: FakeTelegramRequestRecord[];
}

export interface StartFakeTelegramBotApiOptions {
  /** The bot returned by `getMe` when the call's token has no specific bot. */
  readonly bot?: TelegramUser;
  /** Distinct bot identities served for distinct credentials, for multi-bot tests. */
  readonly botsByToken?: Readonly<Record<string, TelegramUser>>;
  /** Mutable state overrides for scenarios that drive upstream fixtures directly. */
  readonly state?: Partial<FakeTelegramState>;
}

export interface FakeTelegramBotApi {
  origin: string;
  readonly server: FakeTelegramServer;
  readonly state: FakeTelegramState;
  readonly calls: FakeTelegramBotApiCall[];
  readonly downloads: FakeTelegramDownloadCall[];
  readonly menuCalls: TelegramMenuCall[];
  readonly menuState: TelegramMenuState;
  updates: TelegramUpdate[];
  bot: TelegramUser;
  /**
   * Enqueue one update and return its assigned `update_id`. Supplying `token`
   * delivers it only to that bot token's `getUpdates`; omitting it delivers it
   * to every token (the ordinary single-bot case).
   */
  push(update: Omit<TelegramUpdate, 'update_id'>, token?: string): number;
  /** Make the next matching method calls fail without touching the queue for other methods. */
  failNext(
    method: string,
    failure: {
      readonly kind?: 'http' | 'network' | 'malformed';
      readonly status?: number;
      readonly body?: unknown;
      readonly times?: number;
      readonly token?: string;
      readonly languageCode?: string | null;
    },
  ): void;
}

const DEFAULT_BOT: TelegramUser = {
  id: 900,
  is_bot: true,
  first_name: 'Luigi',
  username: 'luigi_test_bot',
};

export async function startFakeTelegramBotApi(
  t: TestContext,
  options: StartFakeTelegramBotApiOptions = {},
): Promise<FakeTelegramBotApi> {
  const state: FakeTelegramState = {
    token: undefined,
    me: options.bot ?? DEFAULT_BOT,
    updates: [],
    rejectToken: false,
    photosByUser: {},
    chatPhotos: {},
    userChats: {},
    chatInfos: {},
    chatResults: {},
    files: {},
    ...(options.state ?? {}),
  };
  const calls: FakeTelegramBotApiCall[] = [];
  const downloads: FakeTelegramDownloadCall[] = [];
  const menuCalls: TelegramMenuCall[] = [];
  const failures: FakeTelegramBotApiFailure[] = [];
  const updateTokens = new Map<number, string>();
  const requests: FakeTelegramRequestRecord[] = [];
  const tokenRejected = (token: string): boolean =>
    state.rejectToken || (state.token !== undefined && token !== state.token);
  const menus = new Map<string, TelegramMenuSnapshot>();
  const menuKey = (token: string, scope: unknown, languageCode: string | null | undefined): string =>
    `${token}\u0000${JSON.stringify(scope ?? { type: 'default' })}\u0000${languageCode ?? ''}`;
  const menuState: TelegramMenuState = {
    get(token, scope, languageCode) {
      const snapshot = menus.get(menuKey(token, scope, languageCode));
      return snapshot?.commands;
    },
    set(token, scope, languageCode, commands) {
      const normalized = scope ?? { type: 'default' };
      menus.set(menuKey(token, normalized, languageCode), {
        token,
        scope: normalized,
        ...(languageCode === undefined || languageCode === null || languageCode === ''
          ? {}
          : { languageCode }),
        commands: commands.map((entry) => ({ ...entry })),
      });
    },
    remove(token, scope, languageCode) {
      menus.delete(menuKey(token, scope, languageCode));
    },
    all() {
      return [...menus.values()].map((snapshot) => ({
        ...snapshot,
        commands: snapshot.commands.map((entry) => ({ ...entry })),
      }));
    },
  };
  let nextUpdateId = 1;
  let origin = '';
  const api: FakeTelegramBotApi = {
    origin: '',
    server: { get origin() { return origin; }, requests },
    state,
    calls,
    downloads,
    menuCalls,
    menuState,
    get updates() {
      return state.updates;
    },
    set updates(value) {
      state.updates = value;
    },
    get bot() {
      return state.me;
    },
    set bot(value) {
      state.me = value;
    },
    push(update, token) {
      const id = nextUpdateId;
      nextUpdateId += 1;
      state.updates.push({ ...update, update_id: id });
      if (token !== undefined) updateTokens.set(id, token);
      return id;
    },
    failNext(method, failure) {
      failures.push({
        method,
        kind: failure.kind ?? 'http',
        ...(failure.status === undefined ? {} : { status: failure.status }),
        ...(failure.body === undefined ? {} : { body: failure.body }),
        ...(failure.token === undefined ? {} : { token: failure.token }),
        ...(failure.languageCode === undefined ? {} : { languageCode: failure.languageCode }),
        remaining: failure.times ?? 1,
      });
    },
  };

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const requestBody = Buffer.concat(chunks).toString('utf8');
      const requestPath = request.url ?? '/';
      requests.push({
        method: request.method ?? '',
        path: requestPath,
        headers: request.headers,
        body: requestBody,
      });
      const respond = (status: number, payload: unknown, headers: Record<string, string> = {}): void => {
        response.writeHead(status, { 'content-type': 'application/json', ...headers });
        response.end(JSON.stringify(payload));
      };
      const pathname = new URL(requestPath, origin || 'http://localhost').pathname;

      const downloadMatch = /^\/file\/bot([^/]+)\/(.+)$/.exec(pathname);
      if (request.method === 'GET' && downloadMatch !== null) {
        let fileToken: string;
        let filePath: string;
        try {
          fileToken = decodeURIComponent(downloadMatch[1] ?? '');
          filePath = downloadMatch[2] ?? '';
        } catch {
          respond(400, { ok: false, error_code: 400, description: 'Bad Request' });
          return;
        }
        downloads.push({ token: fileToken, filePath });
        if (tokenRejected(fileToken)) {
          respond(401, { ok: false, error_code: 401, description: 'Unauthorized' });
          return;
        }
        const downloadFailure = state.downloadError;
        if (
          downloadFailure !== undefined &&
          downloadFailure.remaining > 0 &&
          (downloadFailure.filePath === undefined || downloadFailure.filePath === filePath)
        ) {
          downloadFailure.remaining -= 1;
          respond(downloadFailure.status, {
            ok: false,
            error_code: downloadFailure.status,
            description: 'forced download failure',
          });
          return;
        }
        const file = Object.values(state.files).find((entry) => entry.filePath === filePath);
        if (file === undefined) {
          respond(404, { ok: false, error_code: 404, description: 'Not Found' });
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
        respond(404, { ok: false, error_code: 404, description: 'Not Found' });
        return;
      }
      const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(pathname);
      if (match === null) {
        respond(404, { ok: false, error_code: 404, description: 'Not Found' });
        return;
      }
      let token = match[1] ?? '';
      try {
        token = decodeURIComponent(token);
      } catch {
        token = '';
      }
      const method = match[2] ?? '';
      const params = new URLSearchParams(requestBody);
      calls.push({ token, method, params });

      if (tokenRejected(token)) {
        respond(401, { ok: false, error_code: 401, description: 'Unauthorized' });
        return;
      }
      const forced = state.forcedError;
      if (forced !== undefined && forced.remaining > 0 && forced.method === method) {
        forced.remaining -= 1;
        respond(
          forced.status,
          forced.body ?? {
            ok: false,
            error_code: forced.status,
            description: 'forced failure',
          },
        );
        return;
      }
      const failure = failures.find((entry) => {
        if (entry.method !== method || entry.remaining <= 0) return false;
        if (entry.token !== undefined && entry.token !== token) return false;
        if (entry.languageCode !== undefined) {
          const actual = params.get('language_code');
          const absent = actual === null || actual === '';
          if (entry.languageCode === null ? !absent : actual !== entry.languageCode) return false;
        }
        return true;
      });
      if (failure !== undefined) {
        failure.remaining -= 1;
        if (failure.kind === 'network') {
          response.destroy();
          return;
        }
        if (failure.kind === 'malformed') {
          const status = failure.status ?? 200;
          response.writeHead(status, { 'content-type': 'text/html' });
          response.end(
            typeof failure.body === 'string' ? failure.body : '<html>not a Bot API response</html>',
          );
          return;
        }
        const status = failure.status ?? 400;
        respond(
          status,
          failure.body ?? {
            ok: false,
            error_code: status,
            description: `forced ${method} failure`,
          },
        );
        return;
      }

      if (method === 'getMe') {
        respond(200, { ok: true, result: options.botsByToken?.[token] ?? state.me });
        return;
      }
      if (method === 'getUpdates') {
        const offsetText = params.get('offset');
        const offset = offsetText === null ? undefined : Number(offsetText);
        const limitText = params.get('limit');
        const limit = limitText === null ? 100 : Number(limitText);
        const result = state.updates
          .filter((update) => {
            const target = updateTokens.get(update.update_id);
            if (target !== undefined && target !== token) return false;
            return offset === undefined || !Number.isFinite(offset) || update.update_id >= offset;
          })
          .sort((left, right) => left.update_id - right.update_id)
          .slice(0, Number.isFinite(limit) ? limit : 100);
        respond(200, { ok: true, result });
        return;
      }
      if (method === 'getUserProfilePhotos') {
        const userId = params.get('user_id') ?? '';
        const photos = state.photosByUser[userId] ?? [];
        respond(200, {
          ok: true,
          result: { total_count: photos.length, photos },
        });
        return;
      }
      if (method === 'getChat') {
        const chatIdText = params.get('chat_id') ?? '';
        const chatId = Number(chatIdText);
        if (chatIdText === '' || !Number.isSafeInteger(chatId) || chatId === 0) {
          respond(400, {
            ok: false,
            error_code: 400,
            description: 'Bad Request: chat_id is empty',
          });
          return;
        }
        const userChat = state.userChats[chatIdText];
        if (userChat !== undefined) {
          const photo = userChat.photo ?? state.chatPhotos[chatIdText];
          respond(200, {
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
          respond(200, { ok: true, result: state.chatResults[chatIdText] });
          return;
        }
        const chatInfo = state.chatInfos[chatIdText];
        if (chatInfo !== undefined) {
          const photo = chatInfo.photo ?? state.chatPhotos[chatIdText];
          respond(200, {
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
        respond(200, {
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
          respond(400, {
            ok: false,
            error_code: 400,
            description: 'Bad Request: invalid file_id',
          });
          return;
        }
        respond(200, {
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
          respond(400, {
            ok: false,
            error_code: 400,
            description: 'Bad Request: chat_id and text are required',
          });
          return;
        }
        respond(200, {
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
        const rawScope = params.get('scope');
        let scope: unknown;
        if (rawScope !== null) {
          try {
            scope = JSON.parse(rawScope);
          } catch {
            respond(400, { ok: false, error_code: 400, description: 'Bad Request: invalid scope' });
            return;
          }
          if (!isValidScope(scope)) {
            respond(400, { ok: false, error_code: 400, description: 'Bad Request: invalid scope' });
            return;
          }
        }
        const rawLanguage = params.get('language_code');
        if (rawLanguage !== null && rawLanguage !== '' && !/^[a-z]{2}$/.test(rawLanguage)) {
          respond(400, {
            ok: false,
            error_code: 400,
            description: 'Bad Request: invalid language_code',
          });
          return;
        }
        const languageCode = rawLanguage === null || rawLanguage === '' ? undefined : rawLanguage;
        let commands: TelegramMenuCommand[] | undefined;
        const rawCommands = params.get('commands');
        if (method === 'setMyCommands') {
          if (rawCommands === null) {
            respond(400, {
              ok: false,
              error_code: 400,
              description: 'Bad Request: commands are required',
            });
            return;
          }
          try {
            const parsed: unknown = JSON.parse(rawCommands);
            if (!isValidCommands(parsed)) {
              respond(400, {
                ok: false,
                error_code: 400,
                description: 'Bad Request: invalid commands',
              });
              return;
            }
            commands = parsed.map((entry) => ({
              command: entry.command,
              description: entry.description,
            }));
          } catch {
            respond(400, {
              ok: false,
              error_code: 400,
              description: 'Bad Request: invalid commands',
            });
            return;
          }
        }
        menuCalls.push({
          token,
          method,
          ...(scope === undefined ? {} : { scope }),
          ...(languageCode === undefined ? {} : { languageCode }),
          ...(commands === undefined ? {} : { commands }),
        });
        if (method === 'setMyCommands') {
          menuState.set(token, scope, languageCode, commands ?? []);
        } else {
          menuState.remove(token, scope, languageCode);
        }
        respond(200, { ok: true, result: true });
        return;
      }
      respond(400, {
        ok: false,
        error_code: 400,
        description: `unexpected Bot API method ${method}`,
      });
    });
  });
  server.on('clientError', () => {});
  const bound = await listenOnFetchableEphemeralPort(server);
  origin = `http://127.0.0.1:${bound.port}`;
  api.origin = origin;
  t.after(() => bound.close());
  return api;
}

function isValidScope(value: unknown): boolean {
  if (!isRecord(value) || typeof value['type'] !== 'string') return false;
  switch (value['type']) {
    case 'default':
    case 'all_private_chats':
    case 'all_group_chats':
    case 'all_chat_administrators':
      return true;
    case 'chat':
    case 'chat_administrators':
      return isInteger(value['chat_id']);
    case 'chat_member':
      return isInteger(value['chat_id']) && isInteger(value['user_id']);
    default:
      return false;
  }
}

function isValidCommands(value: unknown): value is TelegramMenuCommand[] {
  if (!Array.isArray(value) || value.length > 100) return false;
  return value.every(
    (entry) =>
      isRecord(entry) &&
      typeof entry['command'] === 'string' &&
      /^[a-z0-9_]{1,32}$/.test(entry['command']) &&
      typeof entry['description'] === 'string' &&
      entry['description'].trim() !== '' &&
      entry['description'].length <= 256,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}
