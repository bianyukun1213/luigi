import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';

import type { TelegramUpdate, TelegramUser } from './telegram.ts';

/**
 * A local fake Telegram Bot API for the running-service acceptance tests.
 *
 * It records every real HTTP call with its decoded form parameters, serves
 * queued updates in ascending `update_id` order, retains the command menu state
 * per bot token, scope and language, validates menu payloads, and lets a test
 * inject a concrete failure for one method: a real HTTP error response (rate
 * limit or Bot API rejection), a dropped connection (network failure) or a
 * malformed non-JSON response.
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

export interface FakeTelegramBotApi {
  origin: string;
  readonly calls: FakeTelegramBotApiCall[];
  readonly menuCalls: TelegramMenuCall[];
  readonly menuState: TelegramMenuState;
  readonly updates: TelegramUpdate[];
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

export async function startFakeTelegramBotApi(
  t: TestContext,
  options: {
    readonly bot?: TelegramUser;
    /** Distinct bot identities served for distinct credentials, for multi-bot tests. */
    readonly botsByToken?: Readonly<Record<string, TelegramUser>>;
  } = {},
): Promise<FakeTelegramBotApi> {
  const calls: FakeTelegramBotApiCall[] = [];
  const menuCalls: TelegramMenuCall[] = [];
  const failures: FakeTelegramBotApiFailure[] = [];
  const updateTokens: (string | undefined)[] = [];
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
  const api: FakeTelegramBotApi = {
    origin: '',
    calls,
    menuCalls,
    menuState,
    updates: [],
    bot: options.bot ?? {
      id: 900,
      is_bot: true,
      first_name: 'Luigi',
      username: 'luigi_test_bot',
    },
    push(update, token) {
      const id = nextUpdateId;
      nextUpdateId += 1;
      api.updates.push({ ...update, update_id: id });
      updateTokens.push(token);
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

  let origin = '';
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
    const requestBody = Buffer.concat(chunks).toString('utf8');
    const respond = (status: number, payload: unknown, headers: Record<string, string> = {}): void => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(JSON.stringify(payload));
    };
    const pathname = new URL(request.url ?? '/', origin || 'http://localhost').pathname;
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(pathname);
    if (request.method !== 'POST' || match === null) {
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
        // A real transport failure: no response is written and the socket is destroyed.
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
      respond(200, { ok: true, result: options.botsByToken?.[token] ?? api.bot });
      return;
    }
    if (method === 'getUpdates') {
      const offsetText = params.get('offset');
      const offset = offsetText === null ? undefined : Number(offsetText);
      const limitText = params.get('limit');
      const limit = limitText === null ? 100 : Number(limitText);
      const result = api.updates
        .filter((update, index) => {
          const target = updateTokens[index];
          if (target !== undefined && target !== token) return false;
          return offset === undefined || !Number.isFinite(offset) || update.update_id >= offset;
        })
        .sort((left, right) => left.update_id - right.update_id)
        .slice(0, Number.isFinite(limit) ? limit : 100);
      respond(200, { ok: true, result });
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
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  origin = `http://localhost:${address.port}`;
  api.origin = origin;
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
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
