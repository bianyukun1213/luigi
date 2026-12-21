import type { BlocklistEntryInput } from '../../core/blocklist.ts';
import type { CredentialFlow } from '../../extension/interface.ts';
import type {
  AccountBlocklistEntryRecord,
  AddBlocklistEntryResult,
  DiscoveryStateRecord,
  SourcePageRecord,
  SyndicationMappingRecord,
  TargetRecord,
} from '../../repository/interface.ts';
import type { ScheduledLoopWakeOptions } from '../../scheduling/scheduled-loop.ts';
import type { TaskDescriptor, TaskView } from '../../scheduling/task-registry.ts';
import type { AdminAuthorRefreshResponse, AdminAuthorView } from './authors.ts';
import type { AdminAuthenticator } from './auth.ts';
import type { AdminAccountView } from './accounts.ts';
import type {
  AdminHistoryImportCommittedResource,
  AdminHistoryImportCreateInput,
  AdminHistoryImportPreviewResource,
  AdminHistoryImportResource,
} from './history-imports.ts';
import type {
  AdminExaminedView,
  AdminInteractionView,
  InteractionScope,
} from './views/interactions.ts';

/**
 * The administration surface the protected Fastify plugin depends on. The
 * concrete `AdminSurface` implements it; each route family reads the
 * operations it needs from this contract.
 */

export interface AdminExtensionView {
  readonly id: string;
  readonly displayName: string;
  readonly credentialFlow: CredentialFlow;
}

/** One OAuth authorization flow resource as the JSON API exposes it. */
export interface AdminAuthorizationFlow {
  readonly id: string;
  readonly extensionId: string;
  readonly status: 'pending' | 'completed' | 'failed';
  readonly state: string;
  readonly redirectUri: string;
  readonly authorizationUrl: string;
  readonly account?: AdminAccountView;
  readonly error?: string;
}

/** The outcome of starting one OAuth redirect flow. */
export type AdminRedirectStart = AdminAuthorizationFlow;

/** One OAuth redirect flow's current status as the API exposes it. */
export type AdminRedirectStatus = AdminAuthorizationFlow;

/** The query values the public OAuth callback reads. */
export interface AdminOAuthCallbackQuery {
  readonly state: string | null;
  readonly code: string | null;
  readonly error: string | null;
}

/** The public OAuth callback's outcome: a result page or the bare 401. */
export type AdminOAuthCallbackOutcome =
  | { readonly kind: 'unauthorized' }
  | {
      readonly kind: 'result';
      readonly statusCode: 200 | 400;
      readonly title: string;
      readonly detail: string;
    };

/** What a resend response should carry: the attempted target, a missing target or a refusal. */
export type AdminResendOutcome =
  | { readonly kind: 'resent'; readonly target: TargetRecord }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'not-resendable'; readonly message: string };

/** The outcome of an operator tombstone request for one source page resource. */
export type AdminSourcePageTombstoneOutcome =
  | { readonly kind: 'not-found' }
  | {
      readonly kind: 'tombstoned';
      readonly page: SourcePageRecord;
      readonly publicUrl: string;
    };

export interface AdminRouteSurface {
  readonly adminRoot: string;
  /** The canonical own-site domains from configuration, shown read-only. */
  readonly ownSites: readonly string[];
  /** Luigi's administration credential policy and cookie settings. */
  readonly auth: AdminAuthenticator;
  /** The account list as the JSON API exposes it. */
  listAccountViews(): Promise<AdminAccountView[]>;
  /** One silo account by resource id, or undefined when it does not exist. */
  getAccountView(id: string): Promise<AdminAccountView | undefined>;
  /** The account list with extension display names, as the page shows it. */
  listAccountPageViews(): Promise<AdminAccountView[]>;
  /** The registered extensions as the JSON API exposes them. */
  listExtensionViews(): AdminExtensionView[];
  /**
   * The recorded authors as the JSON API exposes them. `rawFilter` is the
   * first submitted `extensionId` value, untrimmed; the application trims it
   * and rejects a blank filter with a public 400.
   */
  listAuthorViews(rawFilter?: string): Promise<AdminAuthorView[]>;
  /** One recorded author by its server-issued resource id, or undefined. */
  getAuthorView(authorId: string): Promise<AdminAuthorView | undefined>;
  /**
   * Refresh one recorded author by its server-issued resource id. An unknown
   * id is a public 404; every recorded author — including unavailable and
   * source-page-less authors — answers 200 with the refresh result.
   */
  refreshAuthor(authorId: string): Promise<AdminAuthorRefreshResponse>;
  /** Connect one account and wake the account work. */
  connectAccount(input: {
    readonly extensionId: string;
    readonly credential: string;
  }): Promise<{ readonly account: AdminAccountView; readonly created: boolean }>;
  /** Disconnect one account, keeping its record and history, and wake work. */
  disconnectAccount(id: string): Promise<{ readonly account: AdminAccountView }>;
  /** Start one OAuth redirect flow for a redirect-credential extension. */
  startRedirectFlow(extensionId: string): AdminRedirectStart;
  /** Read one OAuth redirect flow's pending, completed or failed status. */
  getRedirectFlow(flowId: string): AdminRedirectStatus;
  /** Complete the public OAuth callback from its state, code and error query. */
  completeOAuthCallback(query: AdminOAuthCallbackQuery): Promise<AdminOAuthCallbackOutcome>;
  /** The stored blocklist entries in repository order, optionally for one scope. */
  listBlocklistEntries(scope?: string): Promise<AccountBlocklistEntryRecord[]>;
  /** Add one blocklist entry through the shared service and extension policy. */
  addBlocklistEntry(input: BlocklistEntryInput): Promise<AddBlocklistEntryResult>;
  /** Remove one blocklist entry; whether a stored row was removed. */
  removeBlocklistEntry(input: BlocklistEntryInput): Promise<boolean>;
  /** The recorded interactions for the chosen scope, as the Interactions list shows them. */
  listInteractionViews(scope: InteractionScope): Promise<AdminInteractionView[]>;
  /** One recorded interaction with its account, source page and targets, or undefined. */
  getInteractionView(interactionId: string): Promise<AdminInteractionView | undefined>;
  /** The process-local examined-without-a-Webmention window, with account labels. */
  listExaminedViews(): Promise<AdminExaminedView[]>;
  /** Stage one target through the delivery pipeline and return the attempted target. */
  resendTarget(targetId: string): Promise<AdminResendOutcome>;
  /**
   * Operator-tombstone one source page by resource id. An unknown id (or a
   * targetless/gone interaction, which has no page) is not-found.
   */
  tombstoneSourcePage(pageId: string): Promise<AdminSourcePageTombstoneOutcome>;
  /** Every stored syndication mapping, as the mappings page and list API expose it. */
  listSyndicationMappings(): Promise<SyndicationMappingRecord[]>;
  /** The discovery state, including the time of the last completed run. */
  getDiscoveryState(): Promise<DiscoveryStateRecord>;
  /**
   * Parse one mapping import document with the existing domain parser and
   * persist its entries through the pipeline. A malformed document throws the
   * domain `MappingImportError` for the route to map to Luigi's public 400.
   */
  importSyndicationMappings(document: unknown): Promise<SyndicationMappingRecord[]>;
  /** Every registered task's current state, as the Tasks page and JSON API show it. */
  listTaskViews(): Promise<TaskView[]>;
  /** Wake one scheduled task's loop; rejections carry a public HTTP status. */
  triggerTask(id: string, options?: ScheduledLoopWakeOptions): TaskDescriptor;
  /**
   * Validate one history bundle and hold its parsed snapshot as an in-memory
   * preview for ten minutes. Account selection and bundle failures throw
   * `AdminHttpError` with the public status.
   */
  createHistoryImport(
    input: AdminHistoryImportCreateInput,
  ): Promise<AdminHistoryImportPreviewResource>;
  /** Read one still-live preview or committed history import resource. */
  getHistoryImport(importId: string): AdminHistoryImportResource;
  /**
   * Commit one preview once against the current state, revalidating its bound
   * account and reporting the actual created/skipped/blocked/ignored/queued
   * counts. A repeated commit is a 409; unknown or expired ids are 404.
   */
  commitHistoryImport(importId: string): Promise<AdminHistoryImportCommittedResource>;
}
