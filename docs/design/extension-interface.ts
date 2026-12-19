/**
 * The extension contract.
 *
 * An extension is one silo's support: its authentication, its fetching, and its
 * pure normalization. The core owns the interaction-type table, visibility
 * policy, edit detection, target computation, the source page, and delivery.
 *
 * The extension never constructs a URL.
 *
 * See docs/adr/0002-extension-interface.md and docs/adr/0008-extension-contract.md.
 *
 * ---------------------------------------------------------------------------
 * This file is the design input the spec was derived from. The live contract is
 * src/extension/interface.ts, which has since:
 *   - added `NormalizedInteraction.siloUrl`, the visible link back to the silo
 *   - added the `siloItemId()` helper, so an extension brands its own id without
 *     a cast at every call site
 *   - moved `Classification` into the core's interaction-type table, and
 *     re-exported it here, so the closed vocabulary has one spelling
 *   - named the injected logger shape `ExtensionLogger`, and `LinkRef.role` as
 *     `LinkRole`
 *   - defined `FetchResult.nextCursor`'s absence as "leave the stored cursor
 *     alone" rather than "no cursor", since the core hands the cursor back
 *     unread; an extension that means "forget my mark" returns ''
 *   - dropped constructor parameter properties, so the file runs under Node's
 *     type stripping with no build step
 *   - added the optional `fetchAuthorProfile` operation and its
 *     `AuthorProfileResult` shape (ADR-0021); the live contract is
 *     src/extension/interface.ts
 * ---------------------------------------------------------------------------
 */

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

/**
 * A silo-native item id, branded so it can never be confused with a target URL
 * or an internal id. Produced only by the extension, via `canonicalizeSiloUrl`
 * or `fetchItems`.
 *
 * Its only requirement is stability: the same silo item must yield the same
 * value across polls, restarts, and edits.
 */
export type SiloItemId = string & { readonly __brand: 'SiloItemId' };

/** The six recognized microformats2 properties, plus the two non-interactions. */
export type Classification =
  | 'in-reply-to'
  | 'like-of'
  | 'repost-of'
  | 'bookmark-of'
  | 'mention-of'
  | 'rsvp'
  | 'own-post' // one of the user's own posts; fetched so interactions on it can be found
  | null; // fetched but not propagatable — dropped, per ADR-0008

// ---------------------------------------------------------------------------
// Identity and credentials
// ---------------------------------------------------------------------------

/** What the extension knows about the authenticated account, derived once. */
export interface SiloIdentity {
  /** e.g. "@user@instance". A component of the interaction dedup key. */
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
  | { readonly kind: 'redirect'; readonly startUrl: string; readonly scopes: string[] }
  | { readonly kind: 'pasteToken'; readonly label: string; readonly hint?: string }
  | {
      readonly kind: 'pasteBotToken';
      readonly label: string;
      readonly hint?: string;
      readonly registrationUrl: string;
    };

/** What this silo can and cannot do. Declared, not probed. */
export interface Capabilities {
  /** False where the silo exposes only aggregate counts. Telegram channel posts. */
  readonly canEnumerateReactions: boolean;
  /** False where no history method exists. The Telegram Bot API. */
  readonly canBackfillHistory: boolean;
  /** True where the core can refetch one item cheaply for a source-page render. */
  readonly supportsSingleItemFetch: boolean;
}

// ---------------------------------------------------------------------------
// Injected services
// ---------------------------------------------------------------------------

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
  readonly logger: {
    debug(message: string, data?: unknown): void;
    warn(message: string, data?: unknown): void;
  };
}

export interface PollContext extends ExtensionContext {
  /**
   * Opaque to the core, interpreted by the extension. Carries this silo's native
   * cursor — a Mastodon `min_id`, a Telegram `update_id`. Persisted verbatim.
   */
  readonly cursor?: string;
}

/** Thrown by any extension method to classify a silo HTTP status. */
export class SiloError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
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

export interface FetchResult<Item> {
  readonly items: readonly Fetched<Item>[];
  /** Absent means "no cursor"; the core persists whatever is present. */
  readonly nextCursor?: string;
}

/**
 * The result of fetching one item for a source-page render.
 *
 * `deleted` and `unavailable` are deliberately distinct: the first triggers a
 * 410 and a re-send to every previously sent target; the second renders an
 * error page and retries later. Conflating them either sends a spurious re-send
 * during a silo outage, or omits a required one after a real deletion.
 */
export type ItemAvailability<Item> =
  | { readonly kind: 'ok'; readonly item: Item }
  | { readonly kind: 'deleted' }
  | { readonly kind: 'unavailable' };

// ---------------------------------------------------------------------------
// Normalization — pure, synchronous, network-free
// ---------------------------------------------------------------------------

/** One link out of an interaction. The only input to target computation. */
export interface LinkRef {
  readonly url: string;
  /**
   * How the silo attributes this link, which determines whether it can be an
   * original (a link to the user's own site) or only a mention.
   */
  readonly role: 'reply-to' | 'quoted-post' | 'mentioned' | 'in-body' | 'card';
  /** Present when the silo attributes the linked object to someone. */
  readonly authorIdentity?: string;
}

/**
 * The normalized interaction.
 *
 * Everything here must already be present on the item: `normalize` may not
 * fetch. Expanding a reply chain, resolving a quoted post, and reading a
 * thread are `fetchItems`' job.
 */
export interface NormalizedInteraction {
  /**
   * Stable comparable author identity: the core's key for author records,
   * blocklist matching, deduplication and other identity comparisons. Supply
   * it for every author, including the connected account's own public
   * interactions.
   */
  readonly authorIdentity: string;
  /** Rendered into the source page. */
  readonly body: string;
  readonly publishedAt: Date;
  readonly links: readonly LinkRef[];
  /**
   * This silo's reading of whether the interaction is public. The extension
   * answers "does this silo consider it public"; the core decides that
   * non-public interactions produce no Webmention.
   */
  readonly isPublic: boolean;
}

/**
 * Pure and synchronous. Each silo declares its own item union; the two
 * functions are the only place a silo's vocabulary is interpreted.
 */
export type Classify<Item> = (item: Item, identity: SiloIdentity) => Classification;

export type Normalize<Item> = (
  item: Item,
  identity: SiloIdentity,
) => NormalizedInteraction;

// ---------------------------------------------------------------------------
// The extension
// ---------------------------------------------------------------------------

export type PollBounds = {
  /** Recomputed per poll from the silo's own error signals. */
  readonly minMs: number;
  readonly maxMs: number;
};

export interface SiloExtension<Item> {
  /** The registry key, e.g. 'mastodon'. */
  readonly id: string;
  readonly displayName: string;

  readonly credentialFlow: CredentialFlow;
  readonly capabilities: Capabilities;

  /** Poll cadence bounds. The core owns the policy between them. */
  readonly pollBounds: PollBounds;

  /** Read the authenticated account's identity. Called once per credential. */
  deriveIdentity(ctx: ExtensionContext, credential: string): Promise<SiloIdentity>;

  /**
   * Fetch the user's own posts and the interactions on them.
   *
   * This is where a silo's thread expansion happens: comments nested under a
   * comment, quoted posts, and reaction lists must all be resolved here, since
   * `classify` and `normalize` cannot fetch.
   */
  fetchItems(ctx: PollContext, identity: SiloIdentity): Promise<FetchResult<Item>>;

  /** Refetch one item. On the source-page verification path. */
  fetchItem(
    ctx: ExtensionContext,
    identity: SiloIdentity,
    id: SiloItemId,
  ): Promise<ItemAvailability<Item>>;

  readonly classify: Classify<Item>;
  readonly normalize: Normalize<Item>;

  /** URL to the silo's own stable id. Returns null when the URL is not this silo's. */
  canonicalizeSiloUrl(url: string, identity: SiloIdentity): SiloItemId | null;

  /** Map a silo HTTP status onto a lifecycle verb. */
  classifyError(error: unknown): ErrorDisposition;
}

/** The registry. Extensions are registered here; third parties fork. */
export class ExtensionRegistry {
  private readonly byId = new Map<string, SiloExtension<never>>();

  register<Item>(extension: SiloExtension<Item>): void {
    if (this.byId.has(extension.id)) {
      throw new Error(`duplicate extension id: ${extension.id}`);
    }
    this.byId.set(extension.id, extension as SiloExtension<never>);
  }

  get(id: string): SiloExtension<never> | undefined {
    return this.byId.get(id);
  }

  ids(): string[] {
    return [...this.byId.keys()];
  }
}
