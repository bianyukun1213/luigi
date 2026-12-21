import { randomBytes, randomUUID } from 'node:crypto';

import { errorMessage } from '../core/errors.ts';
import { AuthorReferenceError } from '../core/author-refresh.ts';
import type { AuthorRefreshSummary } from '../core/author-refresh.ts';
import type {
  AddBlocklistEntryOptions,
  BlocklistEntry,
  BlocklistEntryInput,
} from '../core/blocklist.ts';
import { BlocklistValidationError, formatChannelScope } from '../core/blocklist.ts';
import type { Logger } from '../core/logger.ts';
import { silentLogger } from '../core/logger.ts';
import { adminRootPath } from '../core/opaque-id.ts';
import type { Pipeline } from '../core/pipeline.ts';
import { TargetNotResendableError } from '../core/pipeline.ts';
import { parseMappingImportDocument } from '../core/syndication-mappings.ts';
import type { ExtensionRegistry } from '../extension/registry.ts';
import type {
  AddBlocklistEntryResult,
  DeliveryState,
  DiscoveryStateRecord,
  InteractionRecord,
  Repository,
  SiloAccountRecord,
  SyndicationMappingRecord,
  TargetRecord,
} from '../repository/interface.ts';
import type { ScheduledLoopWakeOptions } from '../scheduling/scheduled-loop.ts';
import type { TaskDescriptor, TaskView } from '../scheduling/task-registry.ts';
import { TaskRegistry, taskViews } from '../scheduling/task-registry.ts';
import type { AdminAccountView } from './admin/accounts.ts';
import type { BlocklistViewState } from './admin/views/blocklist.ts';
import { adminAuthorRefreshResponse, adminAuthorView } from './admin/authors.ts';
import type {
  AdminAuthorRefreshResponse,
  AdminAuthorView,
} from './admin/authors.ts';
import { AdminAuthenticator } from './admin/auth.ts';
import { AdminHttpError, AmbiguousAuthorReferenceError } from './admin/errors.ts';
import type {
  AdminBlocklistPageView,
  AdminAuthorizationFlow,
  AdminExtensionView,
  AdminOAuthCallbackOutcome,
  AdminOAuthCallbackQuery,
  AdminResendOutcome,
} from './admin/surface.ts';
import { interactionPath } from './admin/views/interactions.ts';
import type {
  AdminExaminedView,
  AdminInteractionView,
  InteractionScope,
} from './admin/views/interactions.ts';

export type { AdminAccountView } from './admin/accounts.ts';
export type {
  AdminAuthorRefreshResponse,
  AdminAuthorRefreshView,
  AdminAuthorView,
} from './admin/authors.ts';
export { ADMIN_COOKIE_NAME } from './admin/auth.ts';
export type { AdminExtensionView } from './admin/surface.ts';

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

const ADMIN_CALLBACK_SUFFIX = '/oauth/callback';
export const ADMIN_CALLBACK_PATH = `/admin${ADMIN_CALLBACK_SUFFIX}`;
const OAUTH_COMPLETION_FAILED_MESSAGE = 'the authorization flow could not be completed';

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
  readonly authorizationUrl: string;
  status: RedirectFlowStatus;
  account?: AdminAccountView;
  error?: string;
}

export class AdminSurface {
  readonly #pipeline: Pipeline;
  readonly #repository: Repository;
  readonly #registry: ExtensionRegistry;
  readonly #ownSites: readonly string[];
  readonly #localBaseUrl: () => string;
  readonly #adminRoot: string;
  readonly #logger: Logger;
  readonly #onAccountsChanged: (() => void) | undefined;
  readonly #tasks: TaskRegistry;
  readonly #flowsById = new Map<string, RedirectFlow>();
  readonly #flowsByState = new Map<string, RedirectFlow>();
  /** Luigi's administration credential policy shared by every protected route. */
  readonly auth: AdminAuthenticator;

  constructor(options: AdminSurfaceOptions) {
    this.#pipeline = options.pipeline;
    this.#repository = options.repository;
    this.#registry = options.registry;
    this.#ownSites = options.ownSites;
    this.#localBaseUrl = options.localBaseUrl;
    this.#adminRoot = adminRootPath(options.basePath);
    this.auth = new AdminAuthenticator(options.token, this.#adminRoot);
    this.#logger = options.logger ?? silentLogger;
    this.#onAccountsChanged = options.onAccountsChanged;
    this.#tasks = options.tasks ?? new TaskRegistry();
  }

  /** The shared registered-extension rule for every blocklist add edge. */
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

  /** Connect one account from a pasted credential and wake account work. */
  async connectAccount(input: {
    readonly extensionId: string;
    readonly credential: string;
  }): Promise<{ readonly account: AdminAccountView; readonly created: boolean }> {
    const extension = this.#registry.get(input.extensionId);
    if (extension === undefined) {
      throw new AdminHttpError(404, `no extension registered: ${input.extensionId}`);
    }
    const knownIds = new Set(
      (await this.#repository.listSiloAccounts()).map((account) => account.id),
    );
    try {
      const account = await this.#pipeline.connectAccount(input);
      this.#onAccountsChanged?.();
      return {
        account: await this.#accountView(account),
        created: !knownIds.has(account.id),
      };
    } catch (error) {
      throw new AdminHttpError(502, errorMessage(error));
    }
  }

  /** Disconnect one account, keeping its record for the history and the page. */
  async disconnectAccount(id: string): Promise<{ readonly account: AdminAccountView }> {
    const account = await this.#pipeline.disconnectAccount(id);
    if (account === undefined) {
      throw new AdminHttpError(404, `no such silo account: ${id}`);
    }
    this.#onAccountsChanged?.();
    return { account: await this.#accountView(account) };
  }

  startRedirectFlow(extensionId: string): AdminAuthorizationFlow {
    const extension = this.#registry.get(extensionId);
    if (extension === undefined) {
      throw new AdminHttpError(404, `no extension registered: ${extensionId}`);
    }
    const flow = extension.credentialFlow;
    if (flow.kind !== 'redirect') {
      throw new AdminHttpError(
        400,
        `extension ${extensionId} does not use a redirect credential flow`,
      );
    }

    let authorizationUrl: URL;
    try {
      authorizationUrl = new URL(flow.startUrl);
    } catch {
      throw new AdminHttpError(500, `extension ${extensionId} declares an invalid startUrl`);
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
      authorizationUrl: authorizationUrl.toString(),
      status: 'pending',
    };
    this.#flowsById.set(flowId, pending);
    this.#flowsByState.set(state, pending);
    return flowResource(pending);
  }

  getRedirectFlow(flowId: string): AdminAuthorizationFlow {
    const flow = this.#flowsById.get(flowId);
    if (flow === undefined) {
      throw new AdminHttpError(404, 'no such authorization flow');
    }
    return flowResource(flow);
  }

  async completeOAuthCallback(
    query: AdminOAuthCallbackQuery,
  ): Promise<AdminOAuthCallbackOutcome> {
    const state = query.state;
    let flow: RedirectFlow | undefined;
    if (state !== null) {
      flow = this.#flowsByState.get(state);
      if (flow === undefined) {
        return {
          kind: 'result',
          statusCode: 400,
          title: 'Authorization failed',
          detail: 'unknown authorization state',
        };
      }
    } else {
      // A minimal redirect server may echo only the code. With exactly one
      // flow waiting, bind the callback to it; an ambiguous callback is refused.
      const pending = [...this.#flowsById.values()].filter((entry) => entry.status === 'pending');
      if (pending.length === 1) {
        flow = pending[0];
      } else if (pending.length === 0) {
        return { kind: 'unauthorized' };
      } else {
        return {
          kind: 'result',
          statusCode: 400,
          title: 'Authorization failed',
          detail: 'the callback did not carry a state',
        };
      }
    }
    if (flow === undefined) {
      return { kind: 'unauthorized' };
    }

    this.#flowsByState.delete(flow.state);
    const oauthError = query.error;
    if (oauthError !== null && oauthError !== '') {
      flow.status = 'failed';
      flow.error = `authorization failed: ${oauthError}`;
      return {
        kind: 'result',
        statusCode: 400,
        title: 'Authorization failed',
        detail: flow.error,
      };
    }
    const code = query.code;
    if (code === null || code === '') {
      flow.status = 'failed';
      flow.error = 'the authorization callback carried no code';
      return {
        kind: 'result',
        statusCode: 400,
        title: 'Authorization failed',
        detail: flow.error,
      };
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
      return {
        kind: 'result',
        statusCode: 200,
        title: 'Account connected',
        detail: `Connected ${account.extensionId} ${account.identity.accountId}. You can return to the terminal.`,
      };
    } catch (error) {
      flow.status = 'failed';
      flow.error = OAUTH_COMPLETION_FAILED_MESSAGE;
      // OAuth completion failures are unexpected server failures. Keep only
      // the generic public message on the flow, then let the central HTTP
      // handler log the full original error once and send its generic 500.
      // Force that 500 even if a thrown error carries a 4xx statusCode field.
      throw asUnexpectedServerFailure(error);
    }
  }

  // -- authentication -----------------------------------------------------------

  /** The configured administration root, including any public prefix. */
  get adminRoot(): string {
    return this.#adminRoot;
  }

  /** The canonical own-site domains from configuration, shown read-only. */
  get ownSites(): readonly string[] {
    return this.#ownSites;
  }

  /** The account list as the JSON API exposes it. */
  async listAccountViews(): Promise<AdminAccountView[]> {
    return this.#accountViews();
  }

  /** One silo account by resource id, or undefined when it does not exist. */
  async getAccountView(id: string): Promise<AdminAccountView | undefined> {
    const account = await this.#repository.getSiloAccount(id);
    if (account === undefined) return undefined;
    return this.#accountView(account);
  }

  /** The account list with extension display names, as the page shows it. */
  async listAccountPageViews(): Promise<AdminAccountView[]> {
    const accounts = await this.#accountViews();
    return accounts.map((account) => ({
      ...account,
      extensionName: this.#registry.get(account.extensionId)?.displayName,
    }));
  }

  /** The registered extensions as the JSON API exposes them. */
  listExtensionViews(): AdminExtensionView[] {
    return this.#registry.ids().map((id) => {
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
  }

  /** The recorded authors as the JSON API exposes them, optionally for one extension. */
  async listAuthorViews(rawFilter?: string): Promise<AdminAuthorView[]> {
    let extensionId: string | undefined;
    if (rawFilter !== undefined) {
      extensionId = rawFilter.trim();
      if (extensionId === '') {
        throw new AdminHttpError(400, 'extension must be a non-empty string');
      }
    }
    const authors = await this.#repository.listAuthors(
      extensionId === undefined ? {} : { extensionId },
    );
    return authors.map(adminAuthorView);
  }

  /**
   * Refresh one author through the existing refresh service. Both fields are
   * trimmed here; a blank field is a public 400, an unregistered extension or
   * unmatched reference a public 404, and an ambiguous reference the approved
   * 409 with its candidate listing entries.
   */
  async refreshAuthorByReference(
    extensionId: string,
    reference: string,
  ): Promise<AdminAuthorRefreshResponse> {
    const trimmedExtensionId = extensionId.trim();
    const trimmedReference = reference.trim();
    if (trimmedExtensionId === '') {
      throw new AdminHttpError(400, 'extensionId is required and must be a non-empty string');
    }
    if (trimmedReference === '') {
      throw new AdminHttpError(400, 'author is required and must be a non-empty string');
    }
    if (this.#registry.get(trimmedExtensionId) === undefined) {
      throw new AdminHttpError(404, `no extension registered: ${trimmedExtensionId}`);
    }
    let summary: AuthorRefreshSummary;
    try {
      summary = await this.#pipeline.authorRefresh.refreshAuthorByReference(
        trimmedExtensionId,
        trimmedReference,
      );
    } catch (error) {
      if (error instanceof AuthorReferenceError) {
        if (error.candidates.length === 0) {
          throw new AdminHttpError(404, error.message);
        }
        throw new AmbiguousAuthorReferenceError(
          error.message,
          error.candidates.map(adminAuthorView),
        );
      }
      throw error;
    }
    const latest = (await this.#repository.getAuthor(summary.authorId)) ?? summary.author;
    return adminAuthorRefreshResponse(summary, latest);
  }

  /** The stored blocklist entries in repository order, optionally for one channel scope. */
  async listBlocklistEntries(scope?: string): Promise<BlocklistEntry[]> {
    return await this.#pipeline.blocklist.list(scope);
  }

  /** Add one entry through the shared blocklist service and registered-extension rule. */
  async addBlocklistEntry(input: BlocklistEntryInput): Promise<AddBlocklistEntryResult> {
    return await this.#pipeline.blocklist.addWithResult(input, this.#blocklistAddOptions());
  }

  /** Remove one entry through the shared blocklist service; whether a row was removed. */
  async removeBlocklistEntry(input: BlocklistEntryInput): Promise<boolean> {
    return await this.#pipeline.blocklist.remove(input);
  }

  /**
   * Resolve one Blocklist page render. The page lists every stored entry and
   * distinct stored scope as filter choices; a valid scope filter narrows the
   * rows, while an invalid filter is a page error with status 400 and the full
   * unfiltered list. An add that failed validation keeps its submitted values
   * and the active filter it was posted from.
   */
  async blocklistPage(
    state: BlocklistViewState,
    status = 200,
  ): Promise<AdminBlocklistPageView> {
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
    return { status: finalStatus, entries, scopes, state: viewState };
  }

  /** Every stored syndication mapping, as the mappings page and list API expose it. */
  async listSyndicationMappings(): Promise<SyndicationMappingRecord[]> {
    return this.#repository.listSyndicationMappings();
  }

  /** The discovery state, including the time of the last completed run. */
  async getDiscoveryState(): Promise<DiscoveryStateRecord> {
    return this.#repository.getDiscoveryState();
  }

  /**
   * Validate one mapping import document with the existing domain parser and
   * persist its entries through the pipeline. A malformed document throws
   * `MappingImportError` for the route to map to Luigi's public 400.
   */
  async importSyndicationMappings(document: unknown): Promise<SyndicationMappingRecord[]> {
    const mappings = parseMappingImportDocument(document);
    return this.#pipeline.importSyndicationMappings(mappings);
  }

  /** Every registered task's current state, as the Tasks page and JSON API show it. */
  async listTaskViews(): Promise<TaskView[]> {
    return taskViews(this.#tasks);
  }

  /**
   * Wake one scheduled task's loop for an immediate pass and return its
   * descriptor without waiting for the pass. An unknown id is a 404 and a
   * disabled task (no loop) is a 409. Every accepted trigger is logged with
   * the task id and whether the pass was forced; no request data is carried.
   */
  triggerTask(
    id: string,
    options: ScheduledLoopWakeOptions = {},
  ): TaskDescriptor {
    const descriptor = this.#tasks.get(id);
    if (descriptor === undefined) {
      throw new AdminHttpError(404, `no such scheduled task: ${id}`);
    }
    if (!descriptor.enabled || descriptor.loop === undefined) {
      throw new AdminHttpError(409, `scheduled task is disabled: ${id}`);
    }
    if (options.force === true && !descriptor.forceSupported) {
      throw new AdminHttpError(400, `scheduled task does not support force: ${id}`);
    }
    this.#logger.info('task run requested', {
      taskId: descriptor.id,
      force: options.force === true,
    });
    descriptor.loop.wake(options);
    return descriptor;
  }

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

  /** The recorded interactions for the chosen scope, as the Interactions list shows them. */
  async listInteractionViews(
    scope: InteractionScope = 'default',
  ): Promise<AdminInteractionView[]> {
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

  /** One recorded interaction with its account, source page and targets. */
  async getInteractionView(interactionId: string): Promise<AdminInteractionView | undefined> {
    const interaction = await this.#repository.getInteraction(interactionId);
    if (interaction === undefined) return undefined;
    return this.#interactionView(interaction);
  }

  /**
   * Stage one target through the delivery pipeline and resolve where the
   * browser returns. Domain refusals stay explicit so the route maps them to
   * the standard HTTP envelope.
   */
  async resendTarget(targetId: string): Promise<AdminResendOutcome> {
    let target: TargetRecord | undefined;
    try {
      target = await this.#pipeline.resendTarget(targetId);
    } catch (error) {
      if (error instanceof TargetNotResendableError) {
        return { kind: 'not-resendable', message: error.message };
      }
      throw error;
    }
    if (target === undefined) return { kind: 'not-found' };
    const page = await this.#repository.getSourcePage(target.sourcePageId);
    const interaction =
      page === undefined ? undefined : await this.#repository.getInteraction(page.interactionId);
    const location =
      interaction === undefined
        ? `${this.#adminRoot}/interactions`
        : interactionPath(interaction.id, this.#adminRoot);
    return { kind: 'resent', location };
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

  /** The process-local examined-without-a-Webmention window, with account labels. */
  async listExaminedViews(): Promise<AdminExaminedView[]> {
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

}

function flowResource(flow: RedirectFlow): AdminAuthorizationFlow {
  return {
    id: flow.flowId,
    extensionId: flow.extensionId,
    status: flow.status,
    state: flow.state,
    redirectUri: flow.redirectUri,
    authorizationUrl: flow.authorizationUrl,
    ...(flow.account === undefined ? {} : { account: flow.account }),
    ...(flow.error === undefined ? {} : { error: flow.error }),
  };
}

function asUnexpectedServerFailure(error: unknown): Error & { readonly statusCode: 500 } {
  const failure = new Error(errorMessage(error), { cause: error }) as Error & {
    statusCode: 500;
  };
  failure.statusCode = 500;
  if (error instanceof Error && error.stack !== undefined) {
    failure.stack = error.stack;
  }
  return failure;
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
