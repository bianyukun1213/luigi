import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { errorMessage } from '../core/errors.ts';
import type { Logger } from '../core/logger.ts';
import { silentLogger } from '../core/logger.ts';
import type { Pipeline } from '../core/pipeline.ts';
import type { CredentialFlow } from '../extension/interface.ts';
import type { ExtensionRegistry } from '../extension/registry.ts';
import type { Repository, SiloAccountRecord } from '../repository/interface.ts';

/**
 * The loopback admin surface (ADR-0012).
 *
 * Everything under `/admin` is closed unless the request carries the
 * management token in the `Authorization` header or the browser cookie the
 * management link sets. The CLI authenticates with the header alone; the
 * browser enters once through `/admin?token=...`. The one exception is the
 * OAuth callback, which the authorization server's redirects reach without the
 * management token; it is guarded by the unguessable flow state instead.
 */

export const ADMIN_CALLBACK_PATH = '/admin/oauth/callback';
export const ADMIN_COOKIE_NAME = 'luigi_admin';

export interface AdminAccountView {
  readonly id: string;
  readonly extensionId: string;
  readonly identity: SiloAccountRecord['identity'];
  readonly lastPolledAt?: Date;
  readonly nextPollAt?: Date;
  readonly pollIntervalMs?: number;
  readonly disabledAt?: Date;
  readonly credentialError?: string;
  readonly createdAt: Date;
  readonly connected: boolean;
}

export interface AdminExtensionView {
  readonly id: string;
  readonly displayName: string;
  readonly credentialFlow: CredentialFlow;
}

export interface AdminSurfaceOptions {
  readonly pipeline: Pipeline;
  readonly repository: Repository;
  readonly registry: ExtensionRegistry;
  readonly token: string;
  /** The loopback origin the listener is actually reachable at. */
  readonly localBaseUrl: () => string;
  readonly logger?: Logger;
  /** Called after an account is connected or disconnected, to wake polling. */
  readonly onAccountsChanged?: () => void;
}

type RedirectFlowStatus = 'pending' | 'completed' | 'failed';

interface RedirectFlow {
  readonly flowId: string;
  readonly state: string;
  readonly extensionId: string;
  readonly redirectUri: string;
  status: RedirectFlowStatus;
  account?: AdminAccountView;
  error?: string;
}

interface RedirectStartResponse {
  readonly flowId: string;
  readonly state: string;
  readonly redirectUri: string;
  readonly authorizationUrl: string;
}

interface RedirectStatusResponse {
  readonly flowId: string;
  readonly status: RedirectFlowStatus;
  readonly account?: AdminAccountView;
  readonly error?: string;
}

class HttpRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpRequestError';
    this.status = status;
  }
}

export class AdminSurface {
  readonly #pipeline: Pipeline;
  readonly #repository: Repository;
  readonly #registry: ExtensionRegistry;
  readonly #token: string;
  readonly #localBaseUrl: () => string;
  readonly #logger: Logger;
  readonly #onAccountsChanged: (() => void) | undefined;
  readonly #flowsById = new Map<string, RedirectFlow>();
  readonly #flowsByState = new Map<string, RedirectFlow>();

  constructor(options: AdminSurfaceOptions) {
    this.#pipeline = options.pipeline;
    this.#repository = options.repository;
    this.#registry = options.registry;
    this.#token = options.token;
    this.#localBaseUrl = options.localBaseUrl;
    this.#logger = options.logger ?? silentLogger;
    this.#onAccountsChanged = options.onAccountsChanged;
  }

  /** Handle an admin request. Returns true when the request was consumed. */
  async handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const method = request.method ?? 'GET';
    const url = requestUrl(request.url);
    const pathname = url.pathname;

    if (pathname === ADMIN_CALLBACK_PATH) {
      await this.#handleCallback(response, url);
      return true;
    }

    // The management link is the browser's one entry point: a valid token in
    // the query sets the cookie and redirects to the same address without it.
    if (
      pathname === '/admin' &&
      (method === 'GET' || method === 'HEAD') &&
      url.searchParams.has('token')
    ) {
      const candidate = url.searchParams.get('token') ?? '';
      if (!this.#matchesToken(candidate)) {
        sendText(response, method, 401, 'unauthorized');
        return true;
      }
      const redirect = url.searchParams;
      redirect.delete('token');
      const remaining = redirect.toString();
      const location = remaining === '' ? '/admin' : `/admin?${remaining}`;
      response.writeHead(302, {
        location,
        'set-cookie': this.#cookieHeader(),
        'content-length': '0',
      });
      response.end();
      return true;
    }

    if (!this.#isAuthorized(request)) {
      if (pathname === '/admin/api' || pathname.startsWith('/admin/api/')) {
        sendJson(response, method, 401, { error: 'unauthorized' });
      } else {
        sendText(response, method, 401, 'unauthorized');
      }
      return true;
    }

    try {
      await this.#route(method, pathname, request, response);
    } catch (error) {
      if (error instanceof HttpRequestError) {
        sendJson(response, method, error.status, { error: error.message });
        return true;
      }
      this.#logger.error('admin request failed', { error: String(error) });
      if (!response.headersSent) {
        sendJson(response, method, 500, { error: 'internal server error' });
      } else {
        response.end();
      }
    }
    return true;
  }

  // -- routing -----------------------------------------------------------------

  async #route(
    method: string,
    pathname: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (pathname === '/admin') {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(response, method, 'GET, HEAD');
        return;
      }
      sendHtml(
        response,
        method,
        200,
        '<!doctype html><html><head><meta charset="utf-8"><title>luigi admin</title></head>' +
          '<body><h1>luigi</h1><p>luigi is running.</p></body></html>',
      );
      return;
    }

    if (pathname === '/admin/api/health') {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(response, method, 'GET, HEAD');
        return;
      }
      sendJson(response, method, 200, { ok: true });
      return;
    }

    if (pathname === '/admin/api/extensions') {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(response, method, 'GET, HEAD');
        return;
      }
      const extensions: AdminExtensionView[] = this.#registry.ids().map((id) => {
        const extension = this.#registry.get(id);
        if (extension === undefined) {
          throw new Error(`extension ${id} disappeared from the registry`);
        }
        return {
          id: extension.id,
          displayName: extension.displayName,
          credentialFlow: extension.credentialFlow,
        };
      });
      sendJson(response, method, 200, { extensions });
      return;
    }

    if (pathname === '/admin/api/accounts') {
      if (method === 'GET' || method === 'HEAD') {
        const accounts = (await this.#repository.listSiloAccounts()).map(toAccountView);
        sendJson(response, method, 200, { accounts });
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(request);
        const extensionId = requireString(body, 'extensionId');
        const credential = requireString(body, 'credential');
        const extension = this.#registry.get(extensionId);
        if (extension === undefined) {
          throw new HttpRequestError(404, `no extension registered: ${extensionId}`);
        }
        try {
          const account = await this.#pipeline.connectAccount({ extensionId, credential });
          this.#onAccountsChanged?.();
          sendJson(response, method, 200, { account: toAccountView(account) });
        } catch (error) {
          throw new HttpRequestError(502, errorMessage(error));
        }
        return;
      }
      methodNotAllowed(response, method, 'GET, HEAD, POST');
      return;
    }

    if (pathname === '/admin/api/connect/redirect') {
      if (method !== 'POST') {
        methodNotAllowed(response, method, 'POST');
        return;
      }
      const body = await readJsonBody(request);
      const extensionId = requireString(body, 'extensionId');
      const started = this.#startRedirect(extensionId);
      sendJson(response, method, 200, started);
      return;
    }

    const redirectStatus = /^\/admin\/api\/connect\/redirect\/([^/]+)$/.exec(pathname);
    if (redirectStatus !== null) {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(response, method, 'GET, HEAD');
        return;
      }
      const flowId = decodePathPart(redirectStatus[1]);
      const flow = this.#flowsById.get(flowId);
      if (flow === undefined) {
        throw new HttpRequestError(404, 'no such authorization flow');
      }
      const status: RedirectStatusResponse = {
        flowId: flow.flowId,
        status: flow.status,
        account: flow.account,
        error: flow.error,
      };
      sendJson(response, method, 200, status);
      return;
    }

    const disconnect = /^\/admin\/api\/accounts\/([^/]+)(\/disconnect)?$/.exec(pathname);
    if (disconnect !== null) {
      const isDisconnectAlias = disconnect[2] !== undefined;
      if (isDisconnectAlias ? method !== 'POST' : method !== 'DELETE') {
        methodNotAllowed(response, method, isDisconnectAlias ? 'POST' : 'DELETE');
        return;
      }
      const id = decodePathPart(disconnect[1]);
      const account = await this.#pipeline.disconnectAccount(id);
      if (account === undefined) {
        throw new HttpRequestError(404, `no such silo account: ${id}`);
      }
      this.#onAccountsChanged?.();
      sendJson(response, method, 200, { account: toAccountView(account) });
      return;
    }

    if (pathname === '/admin/api' || pathname.startsWith('/admin/api/')) {
      sendJson(response, method, 404, { error: 'not found' });
      return;
    }
    sendText(response, method, 404, 'not found');
  }

  // -- credential flows ---------------------------------------------------------

  #startRedirect(extensionId: string): RedirectStartResponse {
    const extension = this.#registry.get(extensionId);
    if (extension === undefined) {
      throw new HttpRequestError(404, `no extension registered: ${extensionId}`);
    }
    const flow = extension.credentialFlow;
    if (flow.kind !== 'redirect') {
      throw new HttpRequestError(
        400,
        `extension ${extensionId} does not use a redirect credential flow`,
      );
    }

    let authorizationUrl: URL;
    try {
      authorizationUrl = new URL(flow.startUrl);
    } catch {
      throw new HttpRequestError(500, `extension ${extensionId} declares an invalid startUrl`);
    }
    const flowId = randomUUID();
    const state = randomBytes(24).toString('base64url');
    const redirectUri = `${this.#localBaseUrl()}${ADMIN_CALLBACK_PATH}`;
    authorizationUrl.searchParams.set('response_type', 'code');
    authorizationUrl.searchParams.set('redirect_uri', redirectUri);
    if (flow.scopes.length > 0) {
      authorizationUrl.searchParams.set('scope', flow.scopes.join(' '));
    }
    authorizationUrl.searchParams.set('state', state);

    const pending: RedirectFlow = {
      flowId,
      state,
      extensionId,
      redirectUri,
      status: 'pending',
    };
    this.#flowsById.set(flowId, pending);
    this.#flowsByState.set(state, pending);
    return {
      flowId,
      state,
      redirectUri,
      authorizationUrl: authorizationUrl.toString(),
    };
  }

  async #handleCallback(response: ServerResponse, url: URL): Promise<void> {
    const state = url.searchParams.get('state');
    let flow: RedirectFlow | undefined;
    if (state !== null) {
      flow = this.#flowsByState.get(state);
      if (flow === undefined) {
        sendHtml(response, 'GET', 400, callbackPage('Authorization failed', 'unknown authorization state'));
        return;
      }
    } else {
      // A minimal redirect server may echo only the code. With exactly one
      // flow waiting, bind the callback to it; an ambiguous callback is refused.
      const pending = [...this.#flowsById.values()].filter((entry) => entry.status === 'pending');
      if (pending.length === 1) {
        flow = pending[0];
      } else if (pending.length === 0) {
        sendText(response, 'GET', 401, 'unauthorized');
        return;
      } else {
        sendHtml(
          response,
          'GET',
          400,
          callbackPage('Authorization failed', 'the callback did not carry a state'),
        );
        return;
      }
    }
    if (flow === undefined) {
      sendText(response, 'GET', 401, 'unauthorized');
      return;
    }

    this.#flowsByState.delete(flow.state);
    const oauthError = url.searchParams.get('error');
    if (oauthError !== null && oauthError !== '') {
      flow.status = 'failed';
      flow.error = `authorization failed: ${oauthError}`;
      sendHtml(response, 'GET', 400, callbackPage('Authorization failed', flow.error));
      return;
    }
    const code = url.searchParams.get('code');
    if (code === null || code === '') {
      flow.status = 'failed';
      flow.error = 'the authorization callback carried no code';
      sendHtml(response, 'GET', 400, callbackPage('Authorization failed', flow.error));
      return;
    }

    try {
      const credential = await this.#pipeline.credentialFromRedirect(flow.extensionId, {
        code,
        state: state ?? flow.state,
        redirectUri: flow.redirectUri,
      });
      const account = await this.#pipeline.connectAccount({
        extensionId: flow.extensionId,
        credential,
      });
      flow.status = 'completed';
      flow.account = toAccountView(account);
      this.#onAccountsChanged?.();
      sendHtml(
        response,
        'GET',
        200,
        callbackPage(
          'Account connected',
          `Connected ${account.extensionId} ${account.identity.accountId}. You can return to the terminal.`,
        ),
      );
    } catch (error) {
      flow.status = 'failed';
      flow.error = errorMessage(error);
      this.#logger.warn('completing a redirect credential flow failed', {
        extensionId: flow.extensionId,
        error: flow.error,
      });
      sendHtml(response, 'GET', 400, callbackPage('Authorization failed', flow.error));
    }
  }

  // -- authentication -----------------------------------------------------------

  #isAuthorized(request: IncomingMessage): boolean {
    const header = request.headers.authorization;
    if (typeof header === 'string' && header.length > 0) {
      if (!this.#matchesAuthorization(header)) {
        return false;
      }
      return true;
    }
    const cookie = cookieValue(request.headers.cookie, ADMIN_COOKIE_NAME);
    return cookie !== undefined && this.#matchesToken(cookie);
  }

  #matchesAuthorization(header: string): boolean {
    const trimmed = header.trim();
    const bearer = /^Bearer\s+(.+)$/i.exec(trimmed);
    const candidate = bearer?.[1] ?? trimmed;
    return this.#matchesToken(candidate);
  }

  #matchesToken(candidate: string): boolean {
    const provided = Buffer.from(candidate, 'utf8');
    const expected = Buffer.from(this.#token, 'utf8');
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  #cookieHeader(): string {
    return (
      `${ADMIN_COOKIE_NAME}=${encodeURIComponent(this.#token)}; HttpOnly; SameSite=Strict; ` +
      'Path=/admin'
    );
  }
}

function toAccountView(account: SiloAccountRecord): AdminAccountView {
  return {
    id: account.id,
    extensionId: account.extensionId,
    identity: account.identity,
    lastPolledAt: account.lastPolledAt,
    nextPollAt: account.nextPollAt,
    pollIntervalMs: account.pollIntervalMs,
    disabledAt: account.disabledAt,
    credentialError: account.credentialError,
    createdAt: account.createdAt,
    connected:
      account.credential !== '' &&
      account.disabledAt === undefined &&
      account.credentialError === undefined,
  };
}

function requestUrl(raw: string | undefined): URL {
  try {
    return new URL(raw ?? '/', 'http://localhost');
  } catch {
    return new URL('http://localhost/');
  }
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > 1_000_000) {
      throw new HttpRequestError(413, 'request body is too large');
    }
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpRequestError(400, 'request body must be JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpRequestError(400, 'request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function requireString(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HttpRequestError(400, `${name} is required and must be a non-empty string`);
  }
  return value;
}

function decodePathPart(part: string | undefined): string {
  try {
    return decodeURIComponent(part ?? '');
  } catch {
    throw new HttpRequestError(400, 'malformed path segment');
  }
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  for (const piece of header.split(';')) {
    const trimmed = piece.trim();
    const equals = trimmed.indexOf('=');
    if (equals === -1) continue;
    if (trimmed.slice(0, equals) !== name) continue;
    try {
      return decodeURIComponent(trimmed.slice(equals + 1));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function methodNotAllowed(
  response: ServerResponse,
  method: string,
  allow: string,
): void {
  response.setHeader('allow', allow);
  sendJson(response, method, 405, { error: 'method not allowed' });
}

function callbackPage(title: string, detail: string): string {
  const escape = (text: string): string =>
    text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  return (
    '<!doctype html><html><head><meta charset="utf-8"><title>' +
    escape(title) +
    '</title></head><body><h1>' +
    escape(title) +
    '</h1><p>' +
    escape(detail) +
    '</p></body></html>'
  );
}

function sendText(
  response: ServerResponse,
  method: string,
  status: number,
  text: string,
): void {
  sendBody(response, method, status, 'text/plain; charset=utf-8', text);
}

function sendHtml(
  response: ServerResponse,
  method: string,
  status: number,
  text: string,
): void {
  sendBody(response, method, status, 'text/html; charset=utf-8', text);
}

function sendJson(
  response: ServerResponse,
  method: string,
  status: number,
  payload: unknown,
): void {
  sendBody(response, method, status, 'application/json; charset=utf-8', JSON.stringify(payload));
}

function sendBody(
  response: ServerResponse,
  method: string,
  status: number,
  contentType: string,
  text: string,
): void {
  const body = Buffer.from(text, 'utf8');
  response.writeHead(status, {
    'content-type': contentType,
    'content-length': String(body.length),
  });
  response.end(method === 'HEAD' ? undefined : body);
}
