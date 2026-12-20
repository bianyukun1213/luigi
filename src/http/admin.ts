import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { errorMessage } from '../core/errors.ts';
import { AuthorReferenceError, authorRefreshStatus } from '../core/author-refresh.ts';
import type {
  AuthorAvatarObservation,
  AuthorRefreshOutcome,
  AuthorRefreshSummary,
  AuthorRefreshTrigger,
} from '../core/author-refresh.ts';
import type { AddBlocklistEntryOptions, BlocklistEntry } from '../core/blocklist.ts';
import { BlocklistValidationError, formatChannelScope } from '../core/blocklist.ts';
import type { Logger } from '../core/logger.ts';
import { silentLogger } from '../core/logger.ts';
import { adminRootPath } from '../core/opaque-id.ts';
import type { Pipeline } from '../core/pipeline.ts';
import { TargetNotResendableError } from '../core/pipeline.ts';
import {
  MappingImportError,
  parseMappingImportDocument,
} from '../core/syndication-mappings.ts';
import type { CredentialFlow } from '../extension/interface.ts';
import type { ExtensionRegistry } from '../extension/registry.ts';
import type {
  AuthorRecord,
  DeliveryState,
  InteractionRecord,
  Repository,
  SiloAccountRecord,
} from '../repository/interface.ts';
import { isActiveSyndicationMapping } from '../repository/interface.ts';
import type { ScheduledLoopWakeOptions } from '../scheduling/scheduled-loop.ts';
import type { TaskDescriptor } from '../scheduling/task-registry.ts';
import { TaskRegistry, taskJson, taskView, taskViews } from '../scheduling/task-registry.ts';
import {
  interactionPath,
  renderAccountsPage,
  renderBlocklistPage,
  renderInteractionPage,
  renderInteractionsPage,
  renderMappingsPage,
  renderOwnSitesPage,
  renderTasksPage,
} from './admin-views.ts';
import type {
  AdminAccountView,
  AdminExaminedView,
  AdminInteractionView,
  BlocklistNotice,
  BlocklistViewState,
  InteractionScope,
} from './admin-views.ts';

export type { AdminAccountView } from './admin-views.ts';

/**
 * The token-guarded admin surface (ADR-0012).
 *
 * Everything under the configured admin root (`/admin`, or
 * `<basePath>/admin` for a subdirectory deployment) is closed unless the
 * request carries the management token in the `Authorization` header or the
 * browser cookie the management link sets. The CLI authenticates with the
 * header alone; the browser enters once through `<admin root>?token=...`. The
 * one exception is the OAuth callback at `<admin root>/oauth/callback`, which
 * the authorization server's redirects reach without the management token; it
 * is guarded by the unguessable flow state instead.
 */

export const ADMIN_COOKIE_NAME = 'luigi_admin';
const ADMIN_CALLBACK_SUFFIX = '/oauth/callback';
export const ADMIN_CALLBACK_PATH = `/admin${ADMIN_CALLBACK_SUFFIX}`;

export interface AdminExtensionView {
  readonly id: string;
  readonly displayName: string;
  readonly credentialFlow: CredentialFlow;
}

/** The refresh state one author entry exposes alongside its current profile. */
export interface AdminAuthorRefreshView {
  readonly state: 'never' | 'scheduled' | 'retrying' | 'unavailable';
  readonly lastAttemptAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly nextDueAt: string | null;
  readonly consecutiveFailures: number;
  readonly lastError: string | null;
  readonly unavailableAt: string | null;
}

/**
 * One author in the admin JSON listing: only the current stored profile
 * values (including the uploaded avatar URL and version), the stable ids, the
 * record timestamps and the refresh state. No alias history exists.
 */
export interface AdminAuthorView {
  readonly id: string;
  readonly extensionId: string;
  readonly authorNativeId: string;
  readonly authorIdentity: string;
  readonly displayName: string | null;
  readonly handle: string | null;
  readonly profileUrl: string | null;
  readonly avatarUrl: string | null;
  readonly avatarVersion: number;
  readonly refresh: AdminAuthorRefreshView;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** The response body of `POST /api/authors/refresh`, one refresh's summary. */
export interface AdminAuthorRefreshResponse {
  readonly ok: boolean;
  readonly outcome: AuthorRefreshOutcome;
  readonly trigger: AuthorRefreshTrigger;
  readonly extensionId: string;
  readonly authorId: string;
  readonly authorNativeId: string;
  readonly authorIdentity: string;
  readonly updatedPages: number;
  readonly profileChanged: boolean;
  readonly avatar: AuthorAvatarObservation;
  readonly reason: string | null;
  readonly author: AdminAuthorView;
}

export interface AdminSurfaceOptions {
  readonly pipeline: Pipeline;
  readonly repository: Repository;
  readonly registry: ExtensionRegistry;
  readonly token: string;
  /** The canonical own-site domains from configuration, shown read-only. */
  readonly ownSites: readonly string[];
  /** The origin the listener is actually reachable at. */
  readonly localBaseUrl: () => string;
  /** The public subdirectory shared with source pages; empty for root hosting. */
  readonly basePath?: string;
  readonly logger?: Logger;
  /** Called after an account is connected or disconnected, to wake polling. */
  readonly onAccountsChanged?: () => void;
  /** The scheduled task registry the service filled before constructing this surface. */
  readonly tasks?: TaskRegistry;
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
  readonly #ownSites: readonly string[];
  readonly #localBaseUrl: () => string;
  readonly #adminRoot: string;
  readonly #logger: Logger;
  readonly #onAccountsChanged: (() => void) | undefined;
  readonly #tasks: TaskRegistry;
  readonly #flowsById = new Map<string, RedirectFlow>();
  readonly #flowsByState = new Map<string, RedirectFlow>();

  constructor(options: AdminSurfaceOptions) {
    this.#pipeline = options.pipeline;
    this.#repository = options.repository;
    this.#registry = options.registry;
    this.#token = options.token;
    this.#ownSites = options.ownSites;
    this.#localBaseUrl = options.localBaseUrl;
    this.#adminRoot = adminRootPath(options.basePath);
    this.#logger = options.logger ?? silentLogger;
    this.#onAccountsChanged = options.onAccountsChanged;
    this.#tasks = options.tasks ?? new TaskRegistry();
  }

  /** Handle an admin request. Returns true when the request was consumed. */
  async handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const method = request.method ?? 'GET';
    const url = requestUrl(request.url);
    const pathname = this.#adminPathname(url.pathname);
    if (pathname === null) return false;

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
      if (this.#matchesToken(candidate)) {
        const redirect = url.searchParams;
        redirect.delete('token');
        const remaining = redirect.toString();
        const location =
          remaining === '' ? this.#adminRoot : `${this.#adminRoot}?${remaining}`;
        response.writeHead(302, {
          location,
          'set-cookie': this.#cookieHeader(),
          'content-length': '0',
        });
        response.end();
        return true;
      }
      // A bad query token does not defeat a valid cookie or header; with
      // neither present the authorization check below answers 401.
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
    const url = requestUrl(request.url);
    if (pathname === '/admin') {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(response, method, 'GET, HEAD');
        return;
      }
      const accounts = await this.#accountViews();
      const rows = accounts.map((account) => ({
        ...account,
        extensionName: this.#registry.get(account.extensionId)?.displayName,
      }));
      sendHtml(response, method, 200, renderAccountsPage(rows, this.#adminRoot));
      return;
    }

    if (pathname === '/admin/own-sites') {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(response, method, 'GET, HEAD');
        return;
      }
      sendHtml(response, method, 200, renderOwnSitesPage(this.#ownSites, this.#adminRoot));
      return;
    }

    if (pathname === '/admin/interactions') {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(response, method, 'GET, HEAD');
        return;
      }
      const scopeValues = url.searchParams.getAll('scope');
      const scope: InteractionScope =
        scopeValues.length === 1 && scopeValues[0] === 'all' ? 'all' : 'default';
      sendHtml(
        response,
        method,
        200,
        renderInteractionsPage(
          await this.#interactionViews(scope),
          await this.#examinedViews(),
          this.#adminRoot,
          scope,
        ),
      );
      return;
    }

    if (pathname === '/admin/mappings') {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(response, method, 'GET, HEAD');
        return;
      }
      const mappings = await this.#repository.listSyndicationMappings();
      const discovery = await this.#repository.getDiscoveryState();
      sendHtml(
        response,
        method,
        200,
        renderMappingsPage(mappings, discovery.lastRunAt, this.#adminRoot),
      );
      return;
    }

    if (pathname === '/admin/tasks') {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(response, method, 'GET, HEAD');
        return;
      }
      sendHtml(response, method, 200, renderTasksPage(await taskViews(this.#tasks), this.#adminRoot));
      return;
    }

    const taskRunFormRoute = /^\/admin\/tasks\/([^/]+)\/run$/.exec(pathname);
    if (taskRunFormRoute !== null) {
      if (method !== 'POST') {
        methodNotAllowed(response, method, 'POST');
        return;
      }
      // The `Run now` form may carry a checked `force` checkbox; the rest of
      // its URL-encoded body is not used.
      const form = await readFormBody(request);
      const force = formForce(form.get('force'));
      const id = decodePathPart(taskRunFormRoute[1]);
      this.#triggerTask(id, { force });
      sendRedirect303(response, `${this.#adminRoot}/tasks`);
      return;
    }

    if (pathname === '/admin/blocklist') {
      if (method === 'GET' || method === 'HEAD') {
        const rawScope = url.searchParams.has('scope')
          ? (url.searchParams.get('scope') ?? '')
          : undefined;
        const notice = blocklistNotice(url.searchParams.get('notice'));
        await this.#sendBlocklistPage(response, method, 200, {
          ...(rawScope === undefined ? {} : { filter: rawScope }),
          ...(notice === undefined ? {} : { notice }),
        });
        return;
      }
      if (method === 'POST') {
        const form = await readFormBody(request);
        const scope = form.get('scope') ?? '';
        const authorIdentity = form.get('authorIdentity') ?? '';
        const filter = form.get('filter');
        try {
          const result = await this.#pipeline.blocklist.addWithResult(
            { scope, authorIdentity },
            this.#blocklistAddOptions(),
          );
          sendRedirect303(
            response,
            `${this.#adminRoot}/blocklist?notice=${result.created ? 'added' : 'exists'}`,
          );
        } catch (error) {
          if (!(error instanceof BlocklistValidationError)) throw error;
          await this.#sendBlocklistPage(response, method, 400, {
            error: error.message,
            submittedScope: scope,
            submittedAuthorIdentity: authorIdentity,
            ...(filter === null ? {} : { filter }),
          });
        }
        return;
      }
      methodNotAllowed(response, method, 'GET, HEAD, POST');
      return;
    }

    if (pathname === '/admin/blocklist/remove') {
      if (method !== 'POST') {
        methodNotAllowed(response, method, 'POST');
        return;
      }
      const form = await readFormBody(request);
      const scope = form.get('scope') ?? '';
      const authorIdentity = form.get('authorIdentity') ?? '';
      try {
        const removed = await this.#pipeline.blocklist.remove({ scope, authorIdentity });
        sendRedirect303(
          response,
          `${this.#adminRoot}/blocklist?notice=${removed ? 'removed' : 'absent'}`,
        );
      } catch (error) {
        if (!(error instanceof BlocklistValidationError)) throw error;
        await this.#sendBlocklistPage(response, method, 400, { error: error.message });
      }
      return;
    }

    const interactionRoute = /^\/admin\/interactions\/([^/]+)$/.exec(pathname);
    if (interactionRoute !== null) {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(response, method, 'GET, HEAD');
        return;
      }
      const id = decodePathPart(interactionRoute[1]);
      const interaction = await this.#repository.getInteraction(id);
      if (interaction === undefined) {
        throw new HttpRequestError(404, `no such interaction: ${id}`);
      }
      sendHtml(
        response,
        method,
        200,
        renderInteractionPage(await this.#interactionView(interaction), this.#adminRoot),
      );
      return;
    }

    const resendRoute = /^\/admin\/targets\/([^/]+)\/resend$/.exec(pathname);
    if (resendRoute !== null) {
      if (method !== 'POST') {
        methodNotAllowed(response, method, 'POST');
        return;
      }
      const id = decodePathPart(resendRoute[1]);
      let target;
      try {
        target = await this.#pipeline.resendTarget(id);
      } catch (error) {
        if (error instanceof TargetNotResendableError) {
          throw new HttpRequestError(409, error.message);
        }
        throw error;
      }
      if (target === undefined) {
        throw new HttpRequestError(404, `no such target: ${id}`);
      }
      const page = await this.#repository.getSourcePage(target.sourcePageId);
      const interaction =
        page === undefined ? undefined : await this.#repository.getInteraction(page.interactionId);
      const location =
        interaction === undefined
          ? `${this.#adminRoot}/interactions`
          : interactionPath(interaction.id, this.#adminRoot);
      response.writeHead(303, { location, 'content-length': '0' });
      response.end();
      return;
    }

    if (pathname === '/admin/api/mappings/import') {
      if (method !== 'POST') {
        methodNotAllowed(response, method, 'POST');
        return;
      }
      const body = await readJsonValue(request);
      let mappings;
      try {
        mappings = parseMappingImportDocument(body);
      } catch (error) {
        if (error instanceof MappingImportError) {
          throw new HttpRequestError(400, error.message);
        }
        throw error;
      }
      const imported = await this.#pipeline.importSyndicationMappings(mappings);
      sendJson(response, method, 200, { imported: imported.length, mappings: imported });
      return;
    }

    if (pathname === '/admin/api/blocklist') {
      if (method === 'GET' || method === 'HEAD') {
        const scope = url.searchParams.has('scope')
          ? (url.searchParams.get('scope') ?? '')
          : undefined;
        const entries = await mapBlocklistValidation(() => this.#pipeline.blocklist.list(scope));
        sendJson(response, method, 200, {
          count: entries.length,
          entries: entries.map(blocklistEntryJson),
        });
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(request);
        const scope = requireString(body, 'scope');
        const authorIdentity = requireString(body, 'authorIdentity');
        const entry = await mapBlocklistValidation(() =>
          this.#pipeline.blocklist.add({ scope, authorIdentity }, this.#blocklistAddOptions()),
        );
        sendJson(response, method, 200, { entry: blocklistEntryJson(entry) });
        return;
      }
      if (method === 'DELETE') {
        const scope = requireQueryString(url, 'scope');
        const authorIdentity = requireQueryString(url, 'authorIdentity');
        const removed = await mapBlocklistValidation(() =>
          this.#pipeline.blocklist.remove({ scope, authorIdentity }),
        );
        sendJson(response, method, 200, { removed });
        return;
      }
      methodNotAllowed(response, method, 'GET, HEAD, POST, DELETE');
      return;
    }

    if (pathname === '/admin/api/mappings') {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(response, method, 'GET, HEAD');
        return;
      }
      const mappings = await this.#repository.listSyndicationMappings();
      const discovery = await this.#repository.getDiscoveryState();
      sendJson(response, method, 200, {
        count: mappings.length,
        activeCount: mappings.filter(isActiveSyndicationMapping).length,
        lastDiscoveryAt: discovery.lastRunAt?.toISOString() ?? null,
        mappings,
      });
      return;
    }

    if (pathname === '/admin/api/tasks') {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(response, method, 'GET, HEAD');
        return;
      }
      const views = await taskViews(this.#tasks);
      sendJson(response, method, 200, { tasks: views.map(taskJson) });
      return;
    }

    const taskRunApiRoute = /^\/admin\/api\/tasks\/([^/]+)\/run$/.exec(pathname);
    if (taskRunApiRoute !== null) {
      if (method !== 'POST') {
        methodNotAllowed(response, method, 'POST');
        return;
      }
      const body = await readJsonBody(request);
      const force = readForce(body);
      const id = decodePathPart(taskRunApiRoute[1]);
      const descriptor = this.#triggerTask(id, { force });
      sendJson(response, method, 202, { task: taskJson(await taskView(descriptor)) });
      return;
    }

    if (pathname === '/admin/api/authors') {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(response, method, 'GET, HEAD');
        return;
      }
      const rawFilter = url.searchParams.has('extension')
        ? url.searchParams.get('extension')
        : url.searchParams.has('extensionId')
          ? url.searchParams.get('extensionId')
          : undefined;
      let extensionId: string | undefined;
      if (rawFilter !== undefined && rawFilter !== null) {
        extensionId = rawFilter.trim();
        if (extensionId === '') {
          throw new HttpRequestError(400, 'extension must be a non-empty string');
        }
      }
      const authors = await this.#repository.listAuthors(
        extensionId === undefined ? {} : { extensionId },
      );
      sendJson(response, method, 200, {
        count: authors.length,
        authors: authors.map(authorJson),
      });
      return;
    }

    if (pathname === '/admin/api/authors/refresh') {
      if (method !== 'POST') {
        methodNotAllowed(response, method, 'POST');
        return;
      }
      const body = await readJsonBody(request);
      const extensionId = requireString(body, 'extensionId').trim();
      const reference = requireString(body, 'author').trim();
      if (this.#registry.get(extensionId) === undefined) {
        throw new HttpRequestError(404, `no extension registered: ${extensionId}`);
      }
      let summary: AuthorRefreshSummary;
      try {
        summary = await this.#pipeline.authorRefresh.refreshAuthorByReference(
          extensionId,
          reference,
        );
      } catch (error) {
        if (error instanceof AuthorReferenceError) {
          if (error.candidates.length === 0) {
            throw new HttpRequestError(404, error.message);
          }
          sendJson(response, method, 409, {
            error: error.message,
            candidates: error.candidates.map(authorJson),
          });
          return;
        }
        throw error;
      }
      const latest = (await this.#repository.getAuthor(summary.authorId)) ?? summary.author;
      sendJson(response, method, 200, refreshSummaryJson(summary, latest));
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
        const accounts = await this.#accountViews();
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
          sendJson(response, method, 200, { account: await this.#accountView(account) });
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

    const redirectRoute = /^\/admin\/api\/connect\/redirect\/([^/]+)$/.exec(pathname);
    if (redirectRoute !== null) {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(response, method, 'GET, HEAD');
        return;
      }
      const flowId = decodePathPart(redirectRoute[1]);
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
      sendJson(response, method, 200, { account: await this.#accountView(account) });
      return;
    }

    if (pathname === '/admin/api' || pathname.startsWith('/admin/api/')) {
      sendJson(response, method, 404, { error: 'not found' });
      return;
    }
    sendText(response, method, 404, 'not found');
  }

  // -- scheduled task triggers -------------------------------------------------

  /**
   * Wake one scheduled task's loop for an immediate pass and return its
   * descriptor without waiting for the pass. An unknown id is a 404 and a
   * disabled task (no loop) is a 409. Every accepted trigger is logged with
   * the task id and whether the pass was forced; no request data is carried.
   */
  #triggerTask(
    id: string,
    options: ScheduledLoopWakeOptions = {},
  ): TaskDescriptor {
    const descriptor = this.#tasks.get(id);
    if (descriptor === undefined) {
      throw new HttpRequestError(404, `no such scheduled task: ${id}`);
    }
    if (!descriptor.enabled || descriptor.loop === undefined) {
      throw new HttpRequestError(409, `scheduled task is disabled: ${id}`);
    }
    if (options.force === true && !descriptor.forceSupported) {
      throw new HttpRequestError(400, `scheduled task does not support force: ${id}`);
    }
    this.#logger.info('task run requested', {
      taskId: descriptor.id,
      force: options.force === true,
    });
    descriptor.loop.wake(options);
    return descriptor;
  }

  // -- blocklist tab -------------------------------------------------------------

  /**
   * Render the Blocklist tab, optionally filtered. A malformed filter is a
   * page error: the GET path answers 400 with the core validation message and
   * the full unfiltered list. An add that failed validation keeps its
   * submitted values and the active filter it was posted from.
   */
  async #sendBlocklistPage(
    response: ServerResponse,
    method: string,
    status: number,
    state: BlocklistViewState,
  ): Promise<void> {
    const allEntries = await this.#pipeline.blocklist.list();
    const scopes = [...new Set(allEntries.map((entry) => formatChannelScope(entry.scope)))];
    let entries = allEntries;
    let filter = state.filter;
    let error = state.error;
    let finalStatus = status;
    if (state.filter !== undefined) {
      try {
        entries = await this.#pipeline.blocklist.list(state.filter);
      } catch (failure) {
        if (!(failure instanceof BlocklistValidationError)) throw failure;
        entries = allEntries;
        filter = undefined;
        if (error === undefined) {
          finalStatus = 400;
          error = failure.message;
        }
      }
    }
    const viewState: BlocklistViewState = {
      ...(filter === undefined ? {} : { filter }),
      ...(state.notice === undefined ? {} : { notice: state.notice }),
      ...(error === undefined ? {} : { error }),
      ...(state.submittedScope === undefined ? {} : { submittedScope: state.submittedScope }),
      ...(state.submittedAuthorIdentity === undefined
        ? {}
        : { submittedAuthorIdentity: state.submittedAuthorIdentity }),
    };
    sendHtml(
      response,
      method,
      finalStatus,
      renderBlocklistPage(entries, scopes, viewState, this.#adminRoot),
    );
  }

  /** The shared registered-extension rule for both the JSON API and the form. */
  #blocklistAddOptions(): AddBlocklistEntryOptions {
    return {
      validateScope: (parsed) => {
        if (this.#registry.get(parsed.extensionId) === undefined) {
          throw new BlocklistValidationError(`no extension registered: ${parsed.extensionId}`);
        }
      },
    };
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
    const redirectUri = `${this.#localBaseUrl()}${this.#adminRoot}${ADMIN_CALLBACK_SUFFIX}`;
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
      flow.account = await this.#accountView(account);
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

  async #accountViews(): Promise<AdminAccountView[]> {
    const accounts = await this.#repository.listSiloAccounts();
    const views: AdminAccountView[] = [];
    for (const account of accounts) {
      views.push(await this.#accountView(account));
    }
    return views;
  }

  async #accountView(account: SiloAccountRecord): Promise<AdminAccountView> {
    return toAccountView(account, await findLastDelivery(this.#repository, account.id));
  }

  async #interactionViews(scope: InteractionScope = 'default'): Promise<AdminInteractionView[]> {
    const views: AdminInteractionView[] = [];
    for (const account of await this.#repository.listSiloAccounts()) {
      for (const interaction of await this.#repository.listInteractions(account.id)) {
        const view = await this.#interactionView(interaction, account);
        if (scope === 'default' && view.targets.length === 0) continue;
        views.push(view);
      }
    }
    return views;
  }

  async #interactionView(
    interaction: InteractionRecord,
    knownAccount?: SiloAccountRecord,
  ): Promise<AdminInteractionView> {
    const account =
      knownAccount ?? (await this.#repository.getSiloAccount(interaction.siloAccountId));
    const sourcePage = await this.#repository.findSourcePageByInteraction(interaction.id);
    const targets =
      sourcePage === undefined ? [] : await this.#repository.listTargets(sourcePage.id);
    return {
      interaction,
      extensionId: account?.extensionId,
      extensionName:
        account === undefined ? undefined : this.#registry.get(account.extensionId)?.displayName,
      accountIdentity: account?.identity,
      sourcePage,
      sourceUrl:
        sourcePage === undefined ? undefined : this.#pipeline.sourceUrl(sourcePage.opaqueId),
      targets,
    };
  }

  async #examinedViews(): Promise<AdminExaminedView[]> {
    const accounts = new Map(
      (await this.#repository.listSiloAccounts()).map((account) => [account.id, account]),
    );
    return this.#pipeline.examinedWithoutWebmention().map((item) => {
      const account = accounts.get(item.siloAccountId);
      return {
        item,
        extensionName:
          account === undefined ? undefined : this.#registry.get(account.extensionId)?.displayName,
        accountIdentity: account?.identity,
      };
    });
  }

  #isAuthorized(request: IncomingMessage): boolean {
    const header = request.headers.authorization;
    if (
      typeof header === 'string' &&
      header.length > 0 &&
      this.#matchesAuthorization(header)
    ) {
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
      `Path=${this.#adminRoot}`
    );
  }

  /** Map the request path to the canonical `/admin...` route, or null outside it. */
  #adminPathname(pathname: string): string | null {
    if (pathname === this.#adminRoot) return '/admin';
    const prefix = `${this.#adminRoot}/`;
    if (!pathname.startsWith(prefix)) return null;
    return `/admin${pathname.slice(this.#adminRoot.length)}`;
  }
}

interface LastDelivery {
  readonly at: Date;
  readonly state: DeliveryState;
}

/**
 * The latest delivery attempt for one account: the newest `lastAttemptAt`
 * among the targets of the interactions that account produced.
 */
async function findLastDelivery(
  repository: Repository,
  siloAccountId: string,
): Promise<LastDelivery | undefined> {
  let latest: LastDelivery | undefined;
  for (const interaction of await repository.listInteractions(siloAccountId)) {
    const page = await repository.findSourcePageByInteraction(interaction.id);
    if (page === undefined) continue;
    for (const target of await repository.listTargets(page.id)) {
      const at = target.lastAttemptAt;
      if (at === undefined) continue;
      if (latest === undefined || at.getTime() > latest.at.getTime()) {
        latest = { at, state: target.state };
      }
    }
  }
  return latest;
}

function toAccountView(
  account: SiloAccountRecord,
  lastDelivery?: LastDelivery,
): AdminAccountView {
  return {
    id: account.id,
    extensionId: account.extensionId,
    identity: account.identity,
    lastPolledAt: account.lastPolledAt,
    lastDeliveryAt: lastDelivery?.at,
    lastDeliveryState: lastDelivery?.state,
    nextPollAt: account.nextPollAt,
    pollIntervalMs: account.pollIntervalMs,
    disabledAt: account.disabledAt,
    disabledReason: account.disabledReason,
    credentialError: account.credentialError,
    ...(account.lossWindows === undefined ? {} : { lossWindows: account.lossWindows }),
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

/** Read one admin request body as UTF-8 text, refusing anything over the shared limit. */
async function readBodyText(request: IncomingMessage): Promise<string> {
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
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonValue(request: IncomingMessage): Promise<unknown> {
  const text = await readBodyText(request);
  if (text.trim() === '') {
    return {};
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpRequestError(400, 'request body must be JSON');
  }
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const parsed = await readJsonValue(request);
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

/** Read the optional `force` field of a task run body: only a boolean is accepted. */
function readForce(body: Record<string, unknown>): boolean {
  const value = body['force'];
  if (value === undefined) return false;
  if (typeof value !== 'boolean') {
    throw new HttpRequestError(400, 'force must be a boolean');
  }
  return value;
}

/**
 * Read a submitted checkbox: absence is ordinary, and the usual "not checked"
 * spellings stay ordinary too. Any checked value (`on`, `true`, `1`, …) forces.
 */
function formForce(value: string | null): boolean {
  if (value === null) return false;
  const normalized = value.trim().toLowerCase();
  return !['', 'false', '0', 'off', 'no'].includes(normalized);
}

/** Read a URL-encoded HTML form body; an absent or empty body yields no fields. */
async function readFormBody(request: IncomingMessage): Promise<URLSearchParams> {
  return new URLSearchParams(await readBodyText(request));
}

/** Map a redirect's notice query value to one of the fixed confirmation codes. */
function blocklistNotice(value: string | null): BlocklistNotice | undefined {
  switch (value) {
    case 'added':
    case 'exists':
    case 'removed':
    case 'absent':
      return value;
    default:
      return undefined;
  }
}

function requireQueryString(url: URL, name: string): string {
  const value = url.searchParams.get(name);
  if (value === null || value.trim() === '') {
    throw new HttpRequestError(400, `${name} is required and must be a non-empty string`);
  }
  return value;
}

/** Map the core blocklist's invalid-input error to the admin API's 400 response. */
async function mapBlocklistValidation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof BlocklistValidationError) {
      throw new HttpRequestError(400, error.message);
    }
    throw error;
  }
}

function blocklistEntryJson(entry: BlocklistEntry): {
  scope: string;
  extensionId: string;
  channelKey: string;
  authorIdentity: string;
  createdAt: string;
} {
  return {
    scope: formatChannelScope(entry.scope),
    extensionId: entry.scope.extensionId,
    channelKey: entry.scope.channelKey,
    authorIdentity: entry.authorIdentity,
    createdAt: entry.createdAt.toISOString(),
  };
}

function authorJson(author: AuthorRecord): AdminAuthorView {
  return {
    id: author.id,
    extensionId: author.extensionId,
    authorNativeId: author.authorNativeId,
    authorIdentity: author.authorIdentity,
    displayName: author.displayName ?? null,
    handle: author.handle ?? null,
    profileUrl: author.profileUrl ?? null,
    avatarUrl: author.avatarUrl ?? null,
    avatarVersion: author.avatarVersion,
    refresh: {
      state: authorRefreshStatus(author),
      lastAttemptAt: author.refresh.lastAttemptAt?.toISOString() ?? null,
      lastSuccessAt: author.refresh.lastSuccessAt?.toISOString() ?? null,
      nextDueAt: author.refresh.nextDueAt?.toISOString() ?? null,
      consecutiveFailures: author.refresh.consecutiveFailures,
      lastError: author.refresh.lastError ?? null,
      unavailableAt: author.refresh.unavailableAt?.toISOString() ?? null,
    },
    createdAt: author.createdAt.toISOString(),
    updatedAt: author.updatedAt.toISOString(),
  };
}

function refreshSummaryJson(
  summary: AuthorRefreshSummary,
  author: AuthorRecord,
): AdminAuthorRefreshResponse {
  return {
    ok: summary.ok,
    outcome: summary.outcome,
    trigger: summary.trigger,
    extensionId: summary.extensionId,
    authorId: summary.authorId,
    authorNativeId: summary.authorNativeId,
    authorIdentity: summary.authorIdentity,
    updatedPages: summary.updatedPages,
    profileChanged: summary.profileChanged,
    avatar: summary.avatar,
    reason: summary.reason ?? null,
    author: authorJson(author),
  };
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

function sendRedirect303(response: ServerResponse, location: string): void {
  response.writeHead(303, { location, 'content-length': '0' });
  response.end();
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
