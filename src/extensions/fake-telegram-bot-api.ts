import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';

import type { TelegramUpdate, TelegramUser } from './telegram.ts';

/**
 * A local fake Telegram Bot API for the running-service acceptance tests.
 *
 * It records every real HTTP call with its decoded form parameters, serves
 * queued updates in ascending `update_id` order, and lets a test inject a
 * concrete failure for one method: a real HTTP error response (rate limit or
 * Bot API rejection) or a dropped connection (network failure). Menu methods
 * are recorded now so later tickets can inspect their exact payloads.
 */

export interface FakeTelegramBotApiCall {
  readonly token: string;
  readonly method: string;
  readonly params: URLSearchParams;
}

export interface FakeTelegramBotApiFailure {
  readonly method: string;
  /** `network` destroys the connection before a response is written. */
  readonly kind: 'http' | 'network';
  readonly status?: number;
  readonly body?: unknown;
  remaining: number;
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
    failure: { readonly kind?: 'http' | 'network'; readonly status?: number; readonly body?: unknown; readonly times?: number },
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
  let nextUpdateId = 1;
  const api: FakeTelegramBotApi = {
    origin: '',
    calls,
    menuCalls,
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

    const failure = failures.find((entry) => entry.method === method && entry.remaining > 0);
    if (failure !== undefined) {
      failure.remaining -= 1;
      if (failure.kind === 'network') {
        // A real transport failure: no response is written and the socket is destroyed.
        response.destroy();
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
      try {
        scope = rawScope === null ? undefined : JSON.parse(rawScope);
      } catch {
        scope = rawScope ?? undefined;
      }
      let commands: unknown;
      const rawCommands = params.get('commands');
      try {
        commands = rawCommands === null ? undefined : JSON.parse(rawCommands);
      } catch {
        commands = rawCommands ?? undefined;
      }
      menuCalls.push({
        token,
        method,
        ...(scope === undefined ? {} : { scope }),
        ...(params.get('language_code') === null
          ? {}
          : { languageCode: params.get('language_code') ?? undefined }),
        ...(commands === undefined ? {} : { commands }),
      });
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
