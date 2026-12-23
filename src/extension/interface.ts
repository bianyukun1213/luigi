/**
 * The extension contract.
 *
 * An extension is one silo's support: its authentication, its fetching, and its
 * pure normalization. The core owns the interaction-type table, visibility
 * policy, edit detection, target computation, the source page, and delivery.
 *
 * An extension never constructs a URL that `luigi` serves. It sees silo URLs,
 * silo identifiers, an opaque cursor, and the injected services below — nothing
 * from `luigi`'s own URL space.
 *
 * See docs/adr/0002-extension-interface.md and docs/adr/0008-extension-contract.md.
 */

import type { Classification } from '../core/interaction-types.ts';
import type { ExtensionAdmin } from './admin.ts';
import type { ExtensionCli } from './cli.ts';

/**
 * The library-neutral CLI contribution contract (ADR-0043). Re-exported here
 * so an extension needs only this file for the seam and its contract types.
 */
export type {
  ExtensionCli,
  ExtensionCliArgument,
  ExtensionCliCommand,
  ExtensionCliHandler,
  ExtensionCliHost,
  ExtensionCliInvocation,
  ExtensionCliOption,
  ExtensionCliRequest,
} from './cli.ts';

/**
 * Pure avatar helpers an extension may use to choose a candidate. The core
 * re-validates every candidate at its own boundary, so an extension declaring
 * or sniffing a media type never decides what is stored.
 */
export {
  AVATAR_MAX_BYTES,
  RESPONSE_TRUNCATED_HEADER,
  avatarExtensionFor,
  inspectAvatarImage,
} from './avatar.ts';
export type {
  AvatarExtension,
  AvatarInspection,
  AvatarMediaType,
  InspectedAvatar,
} from './avatar.ts';

/**
 * A pure HTML element walker for reading a silo response. Re-exported here so
 * an extension needs only this file for the seam and its pure helpers.
 */
export { walkHtmlElements } from '../core/html-walk.ts';

/**
 * The shared admission cascade for one normalized item, reused by the core
 * pipeline and bundle-import previews.
 */
export { decideObservationAdmission } from './observation-decision.ts';
export type {
  ObservationAdmission,
  ObservationAdmissionInput,
} from './observation-decision.ts';

/**
 * The optional admin page contribution contract (ADR-0042). Re-exported here so
 * an extension reaches every part of the seam through this file.
 */
export { AdminHttpError } from './admin.ts';
export type {
  ExtensionAdmin,
  ExtensionAdminCoreTab,
  ExtensionAdminDeclaration,
  ExtensionAdminPage,
  ExtensionAdminPageDocument,
  ExtensionAdminRawBody,
  ExtensionAdminReply,
  ExtensionAdminRequest,
  ExtensionAdminRouteBehavior,
  ExtensionAdminRouteDeclaration,
  ExtensionAdminRouteMethod,
  ExtensionAdminRouteSchema,
  ExtensionAdminRuntimeHost,
  ExtensionAdminSwaggerTransform,
} from './admin.ts';

/**
 * Pure core rules an extension's admin route reuses so its data matches what
 * the core pipeline will decide, such as bundle preview target counts and
 * blocklist scope resolution.
 */
export { resolveChannelScope } from '../core/blocklist.ts';
export { ownSiteDomainsFrom } from '../core/own-sites.ts';
export { computeTargets } from '../core/targets.ts';

/**
 * Shared Admin JSON API schema building blocks an extension route uses to keep
 * its request and response contracts under the same closed shapes and error
 * envelope as core routes (ADR-0041).
 */
export {
  EmptyBodySchema,
  EmptyQuerySchema,
  ErrorEnvelopeRef,
  LocationHeaderSchema,
  NonBlankStringSchema,
} from '../http/admin/schemas/common.ts';

/**
 * Whether one saved silo account is connected. This is an account fact,
 * independent of whether an extension is enabled or a capability is present.
 */
export {
  isAccountConnected,
  siloAccountConnection,
} from '../core/silo-account-state.ts';

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

/**
 * A silo-native item id, branded so it can never be confused with a target URL
 * or an internal id.
 *
 * Its only requirement is stability: the same silo item must yield the same
 * value across polls, restarts, and edits. It may contain any character,
 * including slashes — the core never derives a URL from it.
 */
export type SiloItemId = string & { readonly __brand: 'SiloItemId' };

/**
 * The sanctioned way for an extension to brand its own stable native id.
 *
 * Nothing in the core calls this: a `SiloItemId` originates on the silo's side of
 * the seam, and the core only ever hands one back to the extension that made it.
 */
export function siloItemId(value: string): SiloItemId {
  return value as SiloItemId;
}

/**
 * The six recognized microformats2 properties, plus the two non-interactions.
 *
 * The vocabulary is the core's, and lives in `src/core/interaction-types.ts`;
 * this is a re-export so an extension has one file to import the seam from. An
 * extension maps its silo's vocabulary into it; a value outside it is a bug in
 * the extension and is rejected rather than rendered.
 */
export type { Classification };

// ---------------------------------------------------------------------------
// Identity and credentials
// ---------------------------------------------------------------------------

/**
 * What the extension knows about one authenticated silo account, derived once.
 *
 * When the connected account can appear as an author on its silo, `accountId`
 * equals that account's canonical author identity. An extension whose
 * connected accounts never author items keeps a stable account identity of its
 * own choosing. Equality concerns the string value only; an author record
 * still arises only when an interaction is recorded.
 */
export interface SiloIdentity {
  /**
   * The stable silo account identity. When the account can appear as an
   * author, this equals its canonical author identity.
   */
  readonly accountId: string;
  readonly displayName: string;
  readonly avatarUrl?: string;
  readonly profileUrl?: string;
}

/**
 * The shape of this silo's credential flow. The core supplies a template per
 * kind and renders it; it never learns the silo's name to decide what to do.
 */
export type CredentialFlow =
  | { readonly kind: 'redirect'; readonly startUrl: string; readonly scopes: readonly string[] }
  | { readonly kind: 'pasteToken'; readonly label: string; readonly hint?: string }
  | {
      readonly kind: 'pasteBotToken';
      readonly label: string;
      readonly hint?: string;
      readonly registrationUrl: string;
    };

/** What this silo can and cannot do. Declared, not probed. */
export interface Capabilities {
  /** False where the silo exposes only aggregate counts, e.g. channel posts. */
  readonly canEnumerateReactions: boolean;
  /** False where no history method exists, e.g. a bot API without message history. */
  readonly canBackfillHistory: boolean;
  /**
   * True where the core can refetch one item cheaply for a source-page render
   * and to check a dormant targetless interaction before promotion.
   */
  readonly supportsSingleItemFetch: boolean;
  /**
   * True where operator blocklist management accepts an extension-wide entry
   * for this extension, stored under the reserved native channel key `*`.
   * Absent or false rejects wildcard management input for the extension;
   * exact per-channel and account-scoped entries keep working unchanged.
   * Admission consults any stored extension-wide entry for the extension the
   * interaction belongs to, regardless of this declaration.
   */
  readonly supportsExtensionWideBlocklist?: boolean;
}

// ---------------------------------------------------------------------------
// Injected services
// ---------------------------------------------------------------------------

/** The injected logger. The core supplies it; an extension never writes to stdout. */
export interface ExtensionLogger {
  debug(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
}

/**
 * Per-call services. The extension never constructs these.
 *
 * `fetch` is instrumented by the core, which is where rate limiting, timeouts,
 * and the safe-transport rules land — notably the Webmention specification's
 * requirement that a sender not be usable to reach internal addresses.
 */
export interface ExtensionContext {
  readonly fetch: typeof globalThis.fetch;
  readonly signal: AbortSignal;
  readonly logger: ExtensionLogger;
  /**
   * True only when the core has avatar storage configured. Extensions must
   * perform no avatar network work — no candidate download, photo or chat
   * lookup, file-path lookup or deferred avatar fetch — while this is absent or
   * false, and still return their text author profile. The flag carries no
   * storage settings and the core never exposes those to an extension.
   */
  readonly avatarsEnabled?: boolean;
}

export interface PollContext extends ExtensionContext {
  /**
   * Opaque to the core, interpreted by the extension. Carries this silo's native
   * cursor — e.g. a minimum id or an update id. Persisted verbatim.
   */
  readonly cursor?: string;
}

/** Thrown by any extension method to classify a silo HTTP status. */
export class SiloError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | undefined;

  constructor(message: string, status: number, retryAfterMs?: number) {
    super(message);
    this.name = 'SiloError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export type ErrorDisposition = 'disable' | 'rateLimited' | 'transient' | 'permanent';

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

export interface Fetched<Item> {
  /** Stable across polls. The dedup key together with the silo account. */
  readonly itemId: SiloItemId;
  readonly item: Item;
}

/** The account-wide state change an extension can report for the polled account's own author. */
export type AccountControlIntent = 'disable' | 'enable';

/** The four stable outcomes of an account-control transition the core applied. */
export type AccountControlOutcome =
  | 'newlyDisabled'
  | 'alreadyDisabled'
  | 'newlyEnabled'
  | 'alreadyEnabled';

/**
 * An extension-reported request to change the blocklist state of the author
 * who sent it. The extension never reads or writes blocklist state itself: the
 * core applies the transition and supplies the outcome back when it asks the
 * extension to write the confirmation.
 */
export interface AccountControlRequest {
  /** Canonical author identity of the authenticated sender. */
  readonly authorIdentity: string;
  readonly intent: AccountControlIntent;
  /**
   * Extension-owned opaque reference the core hands back unchanged when it asks
   * for the confirmation, e.g. the reply chat and language. The core never
   * interprets it.
   */
  readonly replyRef?: string;
}

/** The read-only, extension-wide blocklist state of one author. */
export type AccountStatus = 'enabled' | 'disabled';

/**
 * An extension-reported read-only request to report the extension-wide
 * blocklist state of the author who sent it. The extension never reads
 * blocklist state itself: the core computes the status and supplies it back
 * when it asks the extension to write the reply.
 */
export interface AccountStatusRequest {
  /** Canonical author identity of the authenticated sender. */
  readonly authorIdentity: string;
  /**
   * Extension-owned opaque reference the core hands back unchanged when it asks
   * for the reply, e.g. the reply chat and language. The core never
   * interprets it.
   */
  readonly replyRef?: string;
}

/**
 * An extension-reported request for one extension-owned configured reply that
 * is independent of blocklist state. The core never learns the wording, the
 * silo's command syntax or its message shape; it only asks the extension to
 * write the reply at the request's stream position.
 */
export interface ConfiguredReplyRequest {
  /** Canonical author identity of the authenticated sender. */
  readonly authorIdentity: string;
  /**
   * Extension-owned opaque token naming the kind of reply, such as a help
   * reply. The core may log it as metadata and never interprets it.
   */
  readonly replyKind: string;
  /**
   * Extension-owned opaque reference the core hands back unchanged when it asks
   * for the reply, e.g. the reply chat and language. The core never
   * interprets it.
   */
  readonly replyRef?: string;
}

/**
 * One element of the ordered fetch stream: an ordinary fetched item, a generic
 * account-control request, a read-only account-status request, or a generic
 * extension-owned configured reply. Extensions that emit only items keep using
 * `FetchResult.items` and may leave the stream absent.
 */
export type FetchStreamEntry<Item> =
  | { readonly kind: 'item'; readonly item: Fetched<Item> }
  | { readonly kind: 'account-control'; readonly request: AccountControlRequest }
  | { readonly kind: 'account-status'; readonly request: AccountStatusRequest }
  | { readonly kind: 'configured-reply'; readonly request: ConfiguredReplyRequest };

export interface FetchResult<Item> {
  readonly items: readonly Fetched<Item>[];
  /**
   * Optional ordered stream of ordinary items, account-control requests and
   * other events such as account-status requests and configured replies. When
   * present, the core consumes this stream in order instead of `items`; an
   * earlier element is never affected by a later control request, status
   * request or reply. `items` still lists the ordinary fetched items in the
   * same order. An extension that emits only items leaves this absent and
   * remains valid.
   */
  readonly stream?: readonly FetchStreamEntry<Item>[];
  /**
   * The cursor to hand back verbatim on the next poll. Absent leaves the stored
   * cursor alone: the core does not interpret the cursor, so it cannot decide
   * that absence means "forget my mark". Return `''` to clear it.
   */
  readonly nextCursor?: string;
  /**
   * Periods in which the silo is known to have discarded interactions before
   * this extension could read them. The core persists these on the silo account
   * and shows them in the admin account view; it only merges and displays them.
   */
  readonly lossWindows?: readonly LossWindow[];
}

/**
 * One recorded unobserved period whose interactions may have been lost.
 *
 * Both bounds are instants: `from` is the previous successful poll before the
 * loss began, `to` is when the extension observed the gap. The reason is the
 * extension's explanation in its own vocabulary and is shown verbatim.
 */
export interface LossWindow {
  readonly from: Date;
  readonly to: Date;
  readonly reason: string;
}

/**
 * The result of fetching one item for a live source-page render or to check a
 * dormant targetless interaction before its first page is promoted.
 *
 * On a live source-page render, `deleted` triggers a 410 and a re-send to every
 * previously sent target; `unavailable` keeps the stored snapshot in place and
 * a later eligible refresh retries it. On a dormant promotion before any page
 * exists, `deleted` records a gone interaction with no page, target, tombstone
 * or notification; it never tombstones a page or notifies a target there.
 * `unavailable` defers promotion to a later recalculation. Conflating the two
 * would send a spurious re-send during a silo outage, omit a required one after
 * a real deletion, or publish a deleted subject from stale stored data.
 */
export type ItemAvailability<Item> =
  | { readonly kind: 'ok'; readonly item: Item }
  | { readonly kind: 'deleted' }
  | { readonly kind: 'unavailable' };

// ---------------------------------------------------------------------------
// Normalization — pure, synchronous, network-free
// ---------------------------------------------------------------------------

/** How a silo attributes a link, which decides what part it can play. */
export type LinkRole = 'reply-to' | 'quoted-post' | 'mentioned' | 'in-body' | 'card';

/** One link out of an interaction. The only input to target computation. */
export interface LinkRef {
  readonly url: string;
  /**
   * How the silo attributes this link, which determines whether it can be an
   * original (a link to the user's own site) or only a mention.
   */
  readonly role: LinkRole;
  /** Present when the silo attributes the linked object to someone. */
  readonly authorIdentity?: string;
}

/**
 * A silo-supplied avatar candidate: downloaded bytes (validated by the core
 * before anything is stored or uploaded) or a small extension-owned retry
 * descriptor that must never carry a credential.
 */
export type AuthorAvatar =
  | {
      readonly kind: 'bytes';
      readonly bytes: Uint8Array;
      readonly mediaType?: string;
    }
  | { readonly kind: 'descriptor'; readonly descriptor: string };

/**
 * What an extension's deferred-avatar operation returns for one stored
 * descriptor: validated-candidate bytes to hand to the core, or a permanent
 * "this avatar is gone" answer. A thrown error is a retryable failure.
 */
export type DeferredAvatarResult =
  | {
      readonly kind: 'bytes';
      readonly bytes: Uint8Array;
      readonly mediaType?: string;
    }
  | { readonly kind: 'unavailable' };

/**
 * What an extension's optional author-profile lookup returns for one author:
 * the author's current profile, or a permanent "this author is unavailable"
 * answer. A thrown error is deliberately absent here: throwing means a
 * retryable failure (network, rate limit, server error), while `unavailable`
 * means the silo says the author is gone or disabled.
 */
export type AuthorProfileResult =
  | { readonly kind: 'ok'; readonly profile: AuthorProfile }
  | { readonly kind: 'unavailable' };

/**
 * Presentation data a silo supplies for the author of one interaction.
 *
 * It is a snapshot, independent of the internal `authorIdentity` used for
 * matching. Every value is untrusted silo text: the web layer's Eta templates
 * escape it when rendering, and an omitted or empty value means the next
 * fallback applies.
 */
export interface AuthorProfile {
  /** Trimmed; empty is absent. */
  readonly displayName?: string;
  /** e.g. "@user@instance" or "@username"; empty is absent. */
  readonly handle?: string;
  /** Absolute http(s) URL from the silo. */
  readonly profileUrl?: string;
  /** Optional avatar candidate. The core owns validation, storage, and retry. */
  readonly avatar?: AuthorAvatar;
}

/**
 * The normalized item, returned for both interactions and silo posts.
 *
 * Everything here must already be present on the item: `normalize` may not
 * fetch. Expanding a reply chain, resolving a quoted post, and reading a
 * thread are `fetchItems`' job.
 */
export interface NormalizedItem {
  /**
   * Stable comparable author identity: the core's key for author records,
   * blocklist matching, deduplication and other identity comparisons. Supply
   * it for every author, including the connected account's own public
   * interactions, and leave author admission to the core's blocklist.
   */
  readonly authorIdentity: string;
  /**
   * Optional stable native identifier of the author, unique within this
   * extension and opaque to the core. It survives changes to the author's
   * handle, display name and avatar; an extension whose silo supplies none
   * omits it and keeps per-interaction profiles.
   */
  readonly authorNativeId?: string;
  /** Optional presentation data; an extension that omits it stays valid. */
  readonly authorProfile?: AuthorProfile;
  /** Rendered into the source page. */
  readonly body: string;
  /**
   * The silo permalink: where this interaction happened on the silo, linked
   * from the source page. For a like or a boost it is the interacted post's
   * address; for a silo post it is the post's own address.
   */
  readonly siloPermalink?: string;
  readonly publishedAt: Date;
  readonly links: readonly LinkRef[];
  /**
   * This silo's reading of whether the interaction is public. The extension
   * answers "does this silo consider it public"; the core decides that
   * non-public interactions produce no Webmention.
   */
  readonly isPublic: boolean;
  /**
   * Optional stable native key of the channel this interaction belongs to.
   *
   * It is extension-owned and opaque to the core: non-empty when present, the
   * same for every observation of the same channel across polls and restarts.
   * Absence is valid and means the interaction is account-scoped; the core then
   * uses the authenticated silo account's stable `identity.accountId` as the
   * native key. Only absence triggers that fallback; a supplied blank key is
   * rejected. Extensions never inspect blocklists or filter their own items;
   * the core owns the policy decision.
   */
  readonly channelKey?: string;
}

/**
 * Pure and synchronous. Each silo declares its own item union; the two
 * functions are the only place a silo's vocabulary is interpreted.
 */
export type Classify<Item> = (item: Item, identity: SiloIdentity) => Classification;

export type Normalize<Item> = (item: Item, identity: SiloIdentity) => NormalizedItem;

// ---------------------------------------------------------------------------
// The extension
// ---------------------------------------------------------------------------

export interface PollBounds {
  /** Recomputed per poll from the silo's own error signals. */
  readonly minMs: number;
  readonly maxMs: number;
}

/**
 * How the core schedules an account after a successful poll.
 *
 * `interval` is the default adaptive cadence: a quiet poll lengthens the wait
 * toward `maxMs`. `long-poll` keeps the next poll at the floor after every
 * successful poll, so an API that holds the request open for new work stays
 * continuously armed. Failures and rate limits still back off for both modes.
 */
export type PollingMode = 'interval' | 'long-poll';

/** The code-bearing callback of a `redirect` credential flow. */
export interface RedirectAuthorization {
  readonly code: string;
  readonly state: string;
  readonly redirectUri: string;
}

export interface SiloExtension<Item> {
  /** The registry key: this silo's own short name. */
  readonly id: string;
  readonly displayName: string;

  readonly credentialFlow: CredentialFlow;
  readonly capabilities: Capabilities;

  /** Poll cadence bounds. The core owns the policy between them. */
  readonly pollBounds: PollBounds;

  /**
   * How successful polls are scheduled. Defaults to `interval`. A `long-poll`
   * extension is re-armed at `pollBounds.minMs` after every successful poll,
   * even when it found nothing, so new work arrives on its next open request.
   */
  readonly pollingMode?: PollingMode;

  /**
   * Optional admin pages contributed while this extension is registered
   * (ADR-0042). Core invokes the contribution once while building the admin
   * surface; an absent contribution means the extension adds no admin pages.
   */
  readonly admin?: ExtensionAdmin;

  /**
   * Optional CLI contribution (ADR-0043). The extension id is the top-level
   * command name and the extension owns the subcommands, arguments, options,
   * help lines and handlers beneath it. Core adapts the neutral descriptors
   * and injects a narrow admin API client host; extensions never import the
   * CLI framework.
   */
  readonly cli?: ExtensionCli;

  /** Read the authenticated account's identity. Called once per credential. */
  deriveIdentity(ctx: ExtensionContext, credential: string): Promise<SiloIdentity>;

  /**
   * Optional completion of a `redirect` credential flow: exchange the
   * authorization code for the credential worth storing. An extension whose
   * silo accepts the code itself may leave this absent; the core then
   * stores the callback's `code` as the credential.
   */
  exchangeAuthorizationCode?(
    ctx: ExtensionContext,
    authorization: RedirectAuthorization,
  ): Promise<string>;

  /**
   * Fetch the user's silo posts and the interactions on them.
   *
   * This is where a silo's thread expansion happens: comments nested under a
   * comment, quoted posts, and reaction lists must all be resolved here, since
   * `classify` and `normalize` cannot fetch.
   *
   * `credential` is the decrypted silo credential for this account. The
   * extension authenticates with it and holds no state between calls.
   */
  fetchItems(
    ctx: PollContext,
    identity: SiloIdentity,
    credential: string,
  ): Promise<FetchResult<Item>>;

  /**
   * Refetch one item for a live source-page verification render or to check a
   * dormant targetless interaction before a recalculation promotes it to its
   * first page. On a live page `deleted` tombstones the page; before the first
   * page `deleted` only records the interaction as gone, with no tombstone or
   * notification. `credential` is the decrypted credential for the account,
   * exactly as for `fetchItems`. `supportsSingleItemFetch` must be true for
   * the core to call this method.
   */
  fetchItem(
    ctx: ExtensionContext,
    identity: SiloIdentity,
    id: SiloItemId,
    credential: string,
  ): Promise<ItemAvailability<Item>>;

  /**
   * Optional deferred avatar retrieval. Given a credential-free descriptor an
   * earlier observation stored, fetch the image through the injected client
   * using the account's current credential. Throw for transient failures so
   * the core retries with backoff; return `unavailable` for a permanently
   * missing or invalid image. Extensions without this method remain valid; a
   * pending download for one is permanently discarded.
   */
  fetchAvatar?(
    ctx: ExtensionContext,
    identity: SiloIdentity,
    authorIdentity: string,
    descriptor: string,
    credential: string,
  ): Promise<DeferredAvatarResult>;

  /**
   * Optional author-profile lookup by the stable author native id an earlier
   * observation supplied. Return `{ kind: 'ok', profile }` with the author's
   * current profile, or `{ kind: 'unavailable' }` when the silo permanently
   * reports the author missing or disabled. Throw for any retryable failure
   * (transport, rate limit, server error); the core backs off and retries.
   * `ctx.avatarsEnabled` gates every avatar network request exactly as for the
   * fetch methods: with it absent or false return the text profile only.
   * Extensions without this method remain valid and their authors simply are
   * not refreshable.
   */
  fetchAuthorProfile?(
    ctx: ExtensionContext,
    identity: SiloIdentity,
    authorNativeId: string,
    credential: string,
  ): Promise<AuthorProfileResult>;

  /**
   * Optional write-back of the confirmation for an account-control request the
   * core applied. The core calls this after the blocklist transition has
   * committed, once for the computed outcome, with the original request
   * (including its opaque `replyRef`) and the outcome. The extension selects
   * any configured text and performs its own silo/API call; the core supplies
   * no wording and never learns the silo's command syntax or message shape.
   * A confirmation failure must not undo or fail the already-committed
   * transition, and the extension owns redacting its diagnostics. Extensions
   * that never emit account-control requests may omit this method.
   */
  writeAccountControlConfirmation?(
    ctx: ExtensionContext,
    identity: SiloIdentity,
    request: AccountControlRequest,
    outcome: AccountControlOutcome,
    credential: string,
  ): Promise<void>;

  /**
   * Optional write-back of the reply for an account-status request the core
   * read. The core calls this after reading the author's extension-wide
   * blocklist state, with the original request (including its opaque
   * `replyRef`) and the computed status, and never writes blocklist state for
   * such a request. The extension selects any configured text and performs its
   * own silo/API call; the core supplies no wording and never learns the
   * silo's command syntax or message shape. A thrown failure is caught by the
   * core, logged with metadata only, and must not fail the poll or block later
   * stream elements. Extensions that never emit account-status requests may
   * omit this method.
   */
  writeAccountStatusReply?(
    ctx: ExtensionContext,
    identity: SiloIdentity,
    request: AccountStatusRequest,
    status: AccountStatus,
    credential: string,
  ): Promise<void>;

  /**
   * Optional write-back of an extension-owned configured reply the core
   * consumed from the ordered stream. The core supplies the original request
   * (including its opaque `replyRef` and `replyKind`) and never learns the
   * wording, command syntax or message shape. The extension selects any
   * configured text and performs its own silo/API call; it owns redacting its
   * diagnostics. A thrown failure is caught by the core, logged with metadata
   * only, and must not fail the poll or block later stream elements. Extensions
   * that never emit configured-reply events may omit this method; the core
   * warns and consumes such an event.
   */
  writeConfiguredReply?(
    ctx: ExtensionContext,
    identity: SiloIdentity,
    request: ConfiguredReplyRequest,
    credential: string,
  ): Promise<void>;

  /**
   * Optional lifecycle capability: the opaque external registration keys this
   * extension wants kept applied for a connected account under its current
   * configuration (for example, one key per configured language). The core
   * treats the keys as opaque and owns when to apply and retry them. The
   * fallback key `'default'` is always reasserted and is never recorded for
   * later removal. Successfully applied non-default keys are recorded in a
   * durable per-identity repository ledger; when a recorded key is no longer
   * returned here the core calls `applyRegistration` with `desired` false
   * until it succeeds, then prunes the record. Extensions with no external
   * registrations omit this.
   */
  desiredRegistrations?(identity: SiloIdentity): readonly string[];

  /**
   * Optional lifecycle capability paired with `desiredRegistrations`: apply
   * one opaque key for a connected account. `desired` true registers or
   * overwrites the key's external state; false removes it. The extension
   * performs its own silo/API call and throws on failure; the core classifies
   * the error with `classifyError` and owns retry state without disabling the
   * account. The extension owns redaction of any diagnostics it throws or logs.
   * Removing `'default'` is a no-op because the fallback is never removed.
   * Repeating a successful set or delete must be safe: a failed ledger write
   * after the external call succeeded leaves the work pending, so a later poll
   * replays the idempotent call and converges the durable record.
   */
  applyRegistration?(
    ctx: ExtensionContext,
    identity: SiloIdentity,
    key: string,
    desired: boolean,
    credential: string,
  ): Promise<void>;

  readonly classify: Classify<Item>;
  readonly normalize: Normalize<Item>;

  /** URL to the silo's own stable id. Returns null when the URL is not this silo's. */
  canonicalizeSiloUrl(url: string, identity: SiloIdentity): SiloItemId | null;

  /**
   * Optional link wrapper expansion (ADR-0033). Pure, synchronous and
   * network-free: return the link destination for a silo-published URL this
   * silo recognizes as a link wrapper, or `null` for every other URL. The core
   * binds the connected account's identity and calls this for every `LinkRef`
   * before own-site matching. An absent method and a `null` return both use the
   * published URL unchanged. Stored links and mapping trigger comparison keep
   * the published URL; only the direct own-site candidate uses the destination.
   */
  expandLinkUrl?(url: string, identity: SiloIdentity): string | null;

  /** Map a silo HTTP status onto a lifecycle verb. */
  classifyError(error: unknown): ErrorDisposition;
}
