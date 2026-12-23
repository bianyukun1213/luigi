import { SiloError, siloItemId } from '../../../src/extension/interface.ts';
import type {
  Capabilities,
  Classification,
  CredentialFlow,
  ErrorDisposition,
  Fetched,
  FetchResult,
  ItemAvailability,
  NormalizedItem,
  PollBounds,
  SiloExtension,
  SiloIdentity,
  SiloItemId,
} from '../../../src/extension/interface.ts';

/**
 * The `reference` fixture: a clean application written against the extension
 * interface alone.
 *
 * It is also the worked example for `docs/extension-author-guide.md`: a
 * redirect credential flow, read-only scopes, an injected HTTP client, pure
 * classify/normalize over recorded API items, single-item lookup, and an error
 * mapping of its own. Its capability profile and poll bounds deliberately sit
 * outside the shipped applications' declarations, so a core that special-cases
 * those applications and ignores the declaration fails the fixture tests.
 */

export const REFERENCE_EXTENSION_ID = 'reference';
export const REFERENCE_DISPLAY_NAME = 'Reference Application';
export const REFERENCE_SCOPES = ['read:profile', 'read:items'] as const;

/**
 * Far below any shipped application's floor and far above its ceiling: 1 second
 * to 30 days. The cadence policy owns everything between the declared bounds.
 */
export const REFERENCE_POLL_BOUNDS: PollBounds = {
  minMs: 1_000,
  maxMs: 30 * 24 * 60 * 60 * 1_000,
};

/**
 * Reaction enumeration and single-item fetch, without history backfill: a
 * profile that matches neither shipped application.
 */
export const REFERENCE_CAPABILITIES: Capabilities = {
  canEnumerateReactions: true,
  canBackfillHistory: false,
  supportsSingleItemFetch: true,
};

/** One item as the recorded reference API returns it. */
export interface ReferenceItem {
  readonly id: string;
  /** The application's own relation word; classify maps it into the core table. */
  readonly kind: string;
  /** The application's comparable author identity. */
  readonly actor: string;
  readonly body: string;
  readonly permalink: string;
  readonly publishedAt: string;
  readonly audience: 'public' | 'followers';
  /** The URL this item is about, when it has one. */
  readonly subject?: string;
}

interface ReferenceItemsResponse {
  readonly items: readonly ReferenceItem[];
  readonly nextCursor?: string;
}

/**
 * Pure, synchronous, and network-free: the same recorded item always maps to
 * the same closed-vocabulary classification.
 */
export function referenceClassify(item: ReferenceItem, identity: SiloIdentity): Classification {
  switch (item.kind) {
    case 'post':
      return item.actor === identity.accountId ? 'silo-post' : null;
    case 'reply':
      return 'in-reply-to';
    case 'like':
      return 'like-of';
    case 'reshare':
      return 'repost-of';
    case 'bookmark':
      return 'bookmark-of';
    case 'mention':
      return 'mention-of';
    case 'rsvp':
      return 'rsvp';
    default:
      return null;
  }
}

/**
 * Pure, synchronous, and network-free: no fetch happens here. Everything the
 * transformation needs is already on the recorded API item.
 */
export function referenceNormalize(
  item: ReferenceItem,
  _identity: SiloIdentity,
): NormalizedItem {
  return {
    authorIdentity: item.actor,
    body: item.body,
    siloPermalink: item.permalink,
    publishedAt: new Date(item.publishedAt),
    links:
      item.subject === undefined
        ? []
        : [{ url: item.subject, role: 'reply-to' as const }],
    isPublic: item.audience === 'public',
  };
}

export interface ReferenceExtensionOptions {
  /** The application's API origin, including any path prefix. */
  readonly apiBaseUrl?: string;
  readonly id?: string;
  readonly displayName?: string;
}

function authorizationHeaders(credential: string): Record<string, string> {
  return {
    authorization: `Bearer ${credential}`,
    accept: 'application/json',
  };
}

function retryAfterMs(header: string | null): number | undefined {
  if (header === null) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(header);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - Date.now());
}

function apiError(response: Response, operation: string): SiloError {
  return new SiloError(
    `the reference API ${operation} answered ${response.status}`,
    response.status,
    retryAfterMs(response.headers.get('retry-after')),
  );
}

/**
 * Build the worked-example extension. Every method uses only the values the
 * interface hands it — the injected client, the decrypted credential, the
 * derived identity, and the opaque cursor — and holds no state between calls.
 */
export function referenceExtension(
  options: ReferenceExtensionOptions = {},
): SiloExtension<ReferenceItem> {
  const apiBaseUrl = options.apiBaseUrl ?? 'https://reference.example/api';
  const base = apiBaseUrl.replace(/\/+$/, '');
  const id = options.id ?? REFERENCE_EXTENSION_ID;
  const displayName = options.displayName ?? REFERENCE_DISPLAY_NAME;
  const credentialFlow: CredentialFlow = {
    kind: 'redirect',
    startUrl: `${base}/authorize`,
    scopes: [...REFERENCE_SCOPES],
  };

  return {
    id,
    displayName,
    credentialFlow,
    capabilities: REFERENCE_CAPABILITIES,
    pollBounds: REFERENCE_POLL_BOUNDS,

    async deriveIdentity(ctx, credential): Promise<SiloIdentity> {
      const response = await ctx.fetch(`${base}/me`, {
        headers: authorizationHeaders(credential),
        signal: ctx.signal,
      });
      if (!response.ok) throw apiError(response, 'identity lookup');
      const payload = (await response.json()) as SiloIdentity;
      return {
        accountId: payload.accountId,
        displayName: payload.displayName,
        ...(payload.avatarUrl === undefined ? {} : { avatarUrl: payload.avatarUrl }),
        ...(payload.profileUrl === undefined ? {} : { profileUrl: payload.profileUrl }),
      };
    },

    async fetchItems(ctx, _identity, credential): Promise<FetchResult<ReferenceItem>> {
      const url = new URL(`${base}/items`);
      if (ctx.cursor !== undefined) url.searchParams.set('cursor', ctx.cursor);
      const response = await ctx.fetch(url.href, {
        headers: authorizationHeaders(credential),
        signal: ctx.signal,
      });
      if (!response.ok) throw apiError(response, 'item listing');
      const payload = (await response.json()) as ReferenceItemsResponse;
      const items: Fetched<ReferenceItem>[] = payload.items.map((item) => ({
        itemId: siloItemId(item.id),
        item,
      }));
      return payload.nextCursor === undefined
        ? { items }
        : { items, nextCursor: payload.nextCursor };
    },

    async fetchItem(ctx, _identity, itemId, credential): Promise<ItemAvailability<ReferenceItem>> {
      let response: Response;
      try {
        response = await ctx.fetch(`${base}/items/${encodeURIComponent(itemId)}`, {
          headers: authorizationHeaders(credential),
          signal: ctx.signal,
        });
      } catch {
        return { kind: 'unavailable' };
      }
      if (response.status === 404 || response.status === 410) return { kind: 'deleted' };
      if (!response.ok) return { kind: 'unavailable' };
      return { kind: 'ok', item: (await response.json()) as ReferenceItem };
    },

    classify: referenceClassify,
    normalize: referenceNormalize,

    canonicalizeSiloUrl(url: string, _identity: SiloIdentity): SiloItemId | null {
      let parsed: URL;
      let api: URL;
      try {
        parsed = new URL(url);
        api = new URL(base);
      } catch {
        return null;
      }
      if (parsed.origin !== api.origin) return null;
      const prefix = `${api.pathname.replace(/\/$/, '')}/items/`;
      if (!parsed.pathname.startsWith(prefix)) return null;
      const encoded = parsed.pathname.slice(prefix.length);
      if (encoded === '') return null;
      try {
        return siloItemId(decodeURIComponent(encoded));
      } catch {
        return null;
      }
    },

    classifyError(error: unknown): ErrorDisposition {
      if (!(error instanceof SiloError)) return 'transient';
      switch (error.status) {
        case 401:
        case 403:
          return 'disable';
        // This application asks for a retry when it reports a conflict, and
        // uses 425 for its own "come back later" answer.
        case 409:
        case 408:
          return 'transient';
        case 425:
        case 429:
          return 'rateLimited';
        default:
          return error.status >= 500 ? 'transient' : 'permanent';
      }
    },
  };
}
