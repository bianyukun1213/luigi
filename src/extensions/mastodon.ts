import { convert } from 'html-to-text';
import type { HtmlToTextOptions } from 'html-to-text';
import { parseFragment } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';

import { SiloError, siloItemId, walkHtmlElements } from '../extension/interface.ts';
import { errorText, fetchAvatarBytes, retryAfterMs, trimmedText } from './avatar-download.ts';
import { extensionClientSecretEnvName } from './environment.ts';
import type {
  AuthorAvatar,
  AuthorProfile,
  AuthorProfileResult,
  Capabilities,
  Classification,
  CredentialFlow,
  DeferredAvatarResult,
  ErrorDisposition,
  ExtensionContext,
  FetchResult,
  ItemAvailability,
  LinkRef,
  NormalizedInteraction,
  PollBounds,
  RedirectAuthorization,
  SiloExtension,
  SiloIdentity,
  SiloItemId,
} from '../extension/interface.ts';

/**
 * The built-in Mastodon extension.
 *
 * Mastodon's API uses local status ids, so the extension's cursor is a local
 * high-water mark together with the reaction counts it last read for each silo
 * post. The API has no server-side cursor for the account's statuses endpoint.
 * `classify` and `normalize` are pure: thread expansion, quote expansion, and
 * reaction enumeration all happen in `fetchItems`, which attaches the silo post
 * each interaction belongs to.
 */

export const MASTODON_EXTENSION_ID = 'mastodon';
export const MASTODON_DISPLAY_NAME = 'Mastodon';
export const MASTODON_SCOPES = ['read:accounts', 'read:statuses'] as const;

/** Whether a registry id names the default Mastodon extension or one of its aliases. */
export function isMastodonExtensionId(extensionId: string): boolean {
  return (
    extensionId === MASTODON_EXTENSION_ID || extensionId.startsWith(`${MASTODON_EXTENSION_ID}-`)
  );
}

export const MASTODON_POLL_BOUNDS: PollBounds = {
  minMs: 60_000,
  maxMs: 60 * 60 * 1_000,
};
export const MASTODON_CAPABILITIES: Capabilities = {
  canEnumerateReactions: true,
  canBackfillHistory: true,
  supportsSingleItemFetch: true,
  // Mastodon entries stay bound to the account-scoped channel scope.
  supportsExtensionWideBlocklist: false,
};

export interface MastodonAccount {
  readonly id: string;
  readonly username: string;
  /** The local username, or `username@remote-domain` for a remote account. */
  readonly acct: string;
  readonly display_name?: string;
  readonly url?: string;
  readonly avatar?: string;
  readonly avatar_static?: string;
}

export interface MastodonCard {
  readonly url?: string;
  readonly title?: string;
  readonly description?: string;
}

export interface MastodonStatus {
  readonly id: string;
  readonly account: MastodonAccount;
  readonly content?: string;
  /** Plain-text fallback the API uses for some deleted or remote statuses. */
  readonly text?: string;
  readonly created_at: string;
  readonly visibility?: string;
  readonly in_reply_to_id?: string | null;
  readonly in_reply_to_account_id?: string | null;
  readonly url?: string | null;
  readonly uri?: string | null;
  readonly reblog?: MastodonStatus | null;
  readonly quote?: MastodonStatus | null;
  readonly quote_id?: string | null;
  readonly card?: MastodonCard | null;
  readonly favourites_count?: number;
  readonly reblogs_count?: number;
  readonly replies_count?: number;
}

/**
 * One fetched item. A status is either one of the account's silo posts or a
 * status found in the discussion below one of them; only a reply whose
 * immediate parent is that silo post propagates. A favourite or boost records
 * the actor separately because Mastodon returns accounts, not status-shaped
 * actions.
 */
export type MastodonItem =
  | {
      readonly kind: 'status';
      readonly status: MastodonStatus;
      /** The discussion's tracked silo post. Present on replies, including nested ones. */
      readonly subject?: MastodonStatus;
      /** Avatar candidate fetched during the fetch phase for this author. */
      readonly avatar?: AuthorAvatar;
    }
  | {
      readonly kind: 'favourite';
      readonly status: MastodonStatus;
      readonly actor: MastodonAccount;
      readonly avatar?: AuthorAvatar;
    }
  | {
      readonly kind: 'reblog';
      readonly status: MastodonStatus;
      readonly actor: MastodonAccount;
      readonly avatar?: AuthorAvatar;
    };

export interface MastodonExtensionOptions {
  /** The instance the account lives on, e.g. https://mastodon.social. */
  readonly instanceUrl?: string;
  /** The OAuth application registered on that instance by hand. */
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly id?: string;
  readonly displayName?: string;
  /** Own statuses requested per page. Defaults to Mastodon's maximum of 40. */
  readonly pageSize?: number;
  /** Maximum pages of own statuses read in one poll. Defaults to 10. */
  readonly maxStatusPages?: number;
}

export interface MastodonExtension extends SiloExtension<MastodonItem> {
  exchangeAuthorizationCode(
    ctx: ExtensionContext,
    authorization: RedirectAuthorization,
  ): Promise<string>;
}

interface FetchedMastodonItem {
  readonly itemId: SiloItemId;
  readonly item: MastodonItem;
}

interface MastodonCursorState {
  readonly version: 1;
  /** Highest status id observed before this poll; absent on the first poll. */
  readonly highWaterMark?: string;
  /** Last-read reaction counts per own status. */
  readonly posts: Readonly<Record<string, PostCounts>>;
}

interface PostCounts {
  readonly favourites: number;
  readonly reblogs: number;
  readonly replies: number;
}

const DEFAULT_INSTANCE_URL = 'https://mastodon.social';
const DEFAULT_PAGE_SIZE = 40;
const DEFAULT_MAX_STATUS_PAGES = 10;
const MAX_REPLY_DEPTH = 40;
const REACTION_PAGE_SIZE = 80;
const MAX_REACTION_PAGES = 100;

export function mastodonExtension(
  options: MastodonExtensionOptions = {},
): MastodonExtension {
  const instance = normalizedInstance(options.instanceUrl ?? DEFAULT_INSTANCE_URL);
  const base = instance.origin;
  const clientId = options.clientId ?? '';
  const clientSecret = options.clientSecret ?? '';
  const pageSize = clampInteger(options.pageSize, DEFAULT_PAGE_SIZE, 1, 40);
  const maxStatusPages = clampInteger(
    options.maxStatusPages,
    DEFAULT_MAX_STATUS_PAGES,
    1,
    100,
  );
  const id = options.id ?? MASTODON_EXTENSION_ID;
  const displayName = options.displayName ?? MASTODON_DISPLAY_NAME;

  const authorizationUrl = new URL(`${base}/oauth/authorize`);
  if (clientId !== '') {
    authorizationUrl.searchParams.set('client_id', clientId);
  }
  const credentialFlow: CredentialFlow = {
    kind: 'redirect',
    startUrl: authorizationUrl.toString(),
    scopes: [...MASTODON_SCOPES],
  };

  const instanceHost = instance.host.toLowerCase();
  return {
    id,
    displayName,
    credentialFlow,
    capabilities: MASTODON_CAPABILITIES,
    pollBounds: MASTODON_POLL_BOUNDS,

    async deriveIdentity(ctx: ExtensionContext, credential: string): Promise<SiloIdentity> {
      const account = await mastodonJson<MastodonAccount>(
        ctx,
        credential,
        `${base}/api/v1/accounts/verify_credentials`,
        'identity lookup',
      );
      if (
        typeof account.id !== 'string' ||
        account.id.trim() === '' ||
        typeof account.username !== 'string'
      ) {
        throw new Error('Mastodon verify_credentials returned no account');
      }
      return {
        accountId: mastodonAuthorIdentity(account, instanceHost),
        displayName: account.display_name || account.username,
        ...(account.avatar || account.avatar_static
          ? { avatarUrl: account.avatar ?? account.avatar_static }
          : {}),
        ...(account.url === undefined ? {} : { profileUrl: account.url }),
      };
    },

    async exchangeAuthorizationCode(
      ctx: ExtensionContext,
      authorization: RedirectAuthorization,
    ): Promise<string> {
      if (clientId === '' || clientSecret === '') {
        throw new Error(
          'Mastodon OAuth client is not configured; set clientId for this extension ' +
            `and ${extensionClientSecretEnvName(id)} in the environment`,
        );
      }
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code: authorization.code,
        redirect_uri: authorization.redirectUri,
        client_id: clientId,
        client_secret: clientSecret,
      });
      const response = await ctx.fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { accept: 'application/json' },
        body: form,
        signal: ctx.signal,
      });
      if (!response.ok) throw mastodonError(response, 'token exchange');
      const payload = (await response.json()) as {
        access_token?: unknown;
        scope?: unknown;
      };
      if (typeof payload.access_token !== 'string' || payload.access_token === '') {
        throw new Error('Mastodon token exchange returned no access token');
      }
      if (typeof payload.scope === 'string') {
        const granted = payload.scope.split(/\s+/).filter((scope) => scope !== '');
        if (granted.some((scope) => !/^read(?::|$)/.test(scope))) {
          throw new Error(
            `Mastodon granted a scope outside the read-only grant: ${payload.scope}`,
          );
        }
      }
      return payload.access_token;
    },

    async fetchItems(
      ctx: Parameters<SiloExtension<MastodonItem>['fetchItems']>[0],
      identity: SiloIdentity,
      credential: string,
    ): Promise<FetchResult<MastodonItem>> {
      const cursor = parseCursor(ctx.cursor);
      const owner = await mastodonJson<MastodonAccount>(
        ctx,
        credential,
        `${base}/api/v1/accounts/verify_credentials`,
        'identity lookup',
      );
      const accountHost = hostFromIdentity(identity, instanceHost);
      const ownStatuses = await allOwnStatuses(
        ctx,
        credential,
        base,
        owner.id,
        pageSize,
        maxStatusPages,
      );
      const items = new Map<string, FetchedMastodonItem>();
      const avatars = ctx.avatarsEnabled === true ? createAvatarResolver(ctx) : undefined;
      const posts: Record<string, PostCounts> = {};
      let highest = cursor.highWaterMark;

      for (const ownStatus of ownStatuses) {
        const counts = countsFor(ownStatus);
        posts[ownStatus.id] = counts;
        highest = higherStatusId(highest, ownStatus.id);
        items.set(ownStatus.id, {
          itemId: siloItemId(ownStatus.id),
          item: { kind: 'status', status: ownStatus, subject: ownStatus },
        });

        const previous = cursor.posts[ownStatus.id];
        const repliesChanged = previous === undefined || previous.replies !== counts.replies;
        const favouritesChanged =
          previous === undefined || previous.favourites !== counts.favourites;
        const reblogsChanged = previous === undefined || previous.reblogs !== counts.reblogs;

        if (repliesChanged && counts.replies > 0) {
          const thread = await mastodonJson<{
            descendants?: readonly MastodonStatus[];
          }>(
            ctx,
            credential,
            `${base}/api/v1/statuses/${encodeURIComponent(ownStatus.id)}/context`,
            'reply expansion',
          );
          for (const descendant of Array.isArray(thread.descendants) ? thread.descendants : []) {
            if (typeof descendant.id !== 'string' || descendant.id === '') continue;
            highest = higherStatusId(highest, descendant.id);
            if (!items.has(descendant.id)) {
              items.set(descendant.id, {
                itemId: siloItemId(descendant.id),
                item: { kind: 'status', status: descendant, subject: ownStatus },
              });
            }
          }
        }

        if (favouritesChanged && counts.favourites > 0) {
          const actors = await reactionAccounts(
            ctx,
            credential,
            base,
            ownStatus.id,
            'favourited_by',
          );
          appendReactionItems(items, 'favourite', ownStatus, actors, accountHost);
        }

        if (reblogsChanged && counts.reblogs > 0) {
          const actors = await reactionAccounts(
            ctx,
            credential,
            base,
            ownStatus.id,
            'reblogged_by',
          );
          appendReactionItems(items, 'reblog', ownStatus, actors, accountHost);
        }
      }

      // Avatars are fetched here, during the fetch phase, through the injected
      // client, and only when the core says avatar storage is configured. A
      // download failure leaves the item without an avatar (or with a
      // descriptor) and never fails the poll. Text profiles are independent.
      if (avatars !== undefined) {
        for (const [itemId, entry] of [...items.entries()]) {
          const item = entry.item;
          // Only items classified as interactions receive optional avatar
          // work. A nested reply classifies as nothing and must cost no lookup
          // or download. Non-public items are still candidates here; the core
          // refuses them later.
          if (!isAvatarCandidate(item, identity)) continue;
          const account = item.kind === 'status' ? item.status.account : item.actor;
          const avatar = await avatars.resolve(account);
          if (avatar !== undefined) {
            items.set(itemId, { itemId: entry.itemId, item: { ...item, avatar } });
          }
        }
      }

      const next: MastodonCursorState = {
        version: 1,
        ...(highest === undefined ? {} : { highWaterMark: highest }),
        posts,
      };
      return { items: [...items.values()], nextCursor: JSON.stringify(next) };
    },

    async fetchItem(
      ctx: ExtensionContext,
      identity: SiloIdentity,
      itemId: SiloItemId,
      credential: string,
    ): Promise<ItemAvailability<MastodonItem>> {
      const raw = String(itemId);
      const parsedReaction = parseReactionItemId(raw);
      if (parsedReaction !== undefined) {
        const avatars = ctx.avatarsEnabled === true ? createAvatarResolver(ctx) : undefined;
        const status = await fetchOneStatus(ctx, credential, base, parsedReaction.statusId);
        if (status.kind === 'deleted') return { kind: 'deleted' };
        if (status.kind === 'unavailable') return { kind: 'unavailable' };
        let actors: readonly MastodonAccount[];
        try {
          actors = await reactionAccounts(
            ctx,
            credential,
            base,
            parsedReaction.statusId,
            parsedReaction.kind === 'favourite' ? 'favourited_by' : 'reblogged_by',
          );
        } catch {
          return { kind: 'unavailable' };
        }
        const actor = actors.find((entry) => {
          const host = hostFromIdentity(identity, instanceHost);
          return mastodonAuthorIdentity(entry, host) === parsedReaction.actorIdentity;
        });
        if (actor === undefined) return { kind: 'deleted' };
        const avatar = avatars === undefined ? undefined : await avatars.resolve(actor);
        return {
          kind: 'ok',
          item: {
            kind: parsedReaction.kind,
            status: status.status,
            actor,
            ...(avatar === undefined ? {} : { avatar }),
          },
        };
      }

      const avatars = ctx.avatarsEnabled === true ? createAvatarResolver(ctx) : undefined;
      const fetched = await fetchOneStatus(ctx, credential, base, raw);
      if (fetched.kind === 'deleted') return { kind: 'deleted' };
      if (fetched.kind === 'unavailable') return { kind: 'unavailable' };
      const status = fetched.status;
      const accountHost = hostFromIdentity(identity, instanceHost);
      let subjectStatus: MastodonStatus;
      if (status.in_reply_to_id === undefined || status.in_reply_to_id === null) {
        subjectStatus = status;
      } else {
        const ownId = identity.accountId.toLowerCase();
        const subject = await resolveOwnSubject(
          ctx,
          credential,
          base,
          status,
          accountHost,
          ownId,
        );
        if (subject.kind === 'deleted') return { kind: 'deleted' };
        if (subject.kind === 'unavailable') return { kind: 'unavailable' };
        subjectStatus = subject.status;
      }
      const item: MastodonItem = { kind: 'status', status, subject: subjectStatus };
      // Optional avatar resolution follows the same candidate rule as the
      // poll: classified interactions other than silo posts, including
      // non-public items that the core refuses later.
      const avatar =
        avatars === undefined || !isAvatarCandidate(item, identity)
          ? undefined
          : await avatars.resolve(status.account);
      return {
        kind: 'ok',
        item: avatar === undefined ? item : { ...item, avatar },
      };
    },

    async fetchAvatar(
      ctx: ExtensionContext,
      _identity: SiloIdentity,
      _authorIdentity: string,
      descriptor: string,
      _credential: string,
    ): Promise<DeferredAvatarResult> {
      if (ctx.avatarsEnabled !== true) return { kind: 'unavailable' };
      const url = absolutePublicHttpUrl(descriptor);
      if (url === undefined) return { kind: 'unavailable' };
      // A public avatar URL: no authorization header and no credential in the
      // URL. Only the injected client is used.
      const outcome = await fetchAvatarBytes(ctx, url, {
        operation: 'Mastodon avatar download',
      });
      if (outcome.kind === 'transient') {
        // Thrown so the core retries with its durable backoff.
        throw outcome.error;
      }
      if (outcome.kind === 'permanent') return { kind: 'unavailable' };
      return { kind: 'bytes', bytes: outcome.bytes, mediaType: outcome.mediaType };
    },

    async fetchAuthorProfile(
      ctx: ExtensionContext,
      identity: SiloIdentity,
      authorNativeId: string,
      credential: string,
    ): Promise<AuthorProfileResult> {
      const accountHost = hostFromIdentity(identity, instanceHost);
      const parsed = parseMastodonAuthorNativeId(authorNativeId);
      // A native id names the instance host together with the account id. An
      // id that is malformed or belongs to another instance can never be
      // answered by this extension's instance, so it is permanently unknown.
      if (parsed === undefined || parsed.host !== accountHost) return { kind: 'unavailable' };
      const url = `${base}/api/v1/accounts/${encodeURIComponent(parsed.accountId)}`;
      // The credential travels only in the Authorization header through the
      // injected client; it never appears in the URL or in an error message.
      const response = await mastodonCall(ctx, credential, url);
      if (!response.ok) {
        // A permanently missing or suspended account is the silo's opaque
        // `unavailable`. Every other failure stays a thrown SiloError so the
        // core classifies and retries it; this includes an invalid token.
        if (response.status === 404 || response.status === 410) {
          return { kind: 'unavailable' };
        }
        throw mastodonError(response, 'author lookup');
      }
      const account = (await response.json()) as MastodonAccount;
      if (
        typeof account.id !== 'string' ||
        account.id.trim() === '' ||
        typeof account.username !== 'string'
      ) {
        throw new Error('Mastodon author lookup returned no account');
      }
      let profile = mastodonAuthorProfile(account, accountHost);
      if (ctx.avatarsEnabled === true) {
        // The same candidate resolver the poll paths use: one download per
        // account and URL, with a credential-free retry descriptor when a
        // candidate is transiently unavailable. With avatar storage
        // unconfigured no avatar request is made.
        const avatar = await createAvatarResolver(ctx).resolve(account);
        profile = withAvatar(profile, avatar);
      }
      return { kind: 'ok', profile };
    },

    classify: mastodonClassify,
    normalize: mastodonNormalize,

    canonicalizeSiloUrl(url: string, identity: SiloIdentity): SiloItemId | null {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return null;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      if (parsed.host.toLowerCase() !== hostFromIdentity(identity, instanceHost)) return null;
      const path = parsed.pathname.replace(/\/+$/, '');
      const patterns = [
        /^\/@[^/]+\/([^/]+)$/,
        /^\/users\/[^/]+\/statuses\/([^/]+)$/,
        /^\/web\/statuses\/([^/]+)$/,
      ];
      for (const pattern of patterns) {
        const match = pattern.exec(path);
        if (match?.[1] === undefined || match[1] === '') continue;
        try {
          const decoded = decodeURIComponent(match[1]);
          if (decoded !== '' && !decoded.includes('/')) return siloItemId(decoded);
        } catch {
          return null;
        }
      }
      return null;
    },

    classifyError(error: unknown): ErrorDisposition {
      if (!(error instanceof SiloError)) return 'transient';
      switch (error.status) {
        case 401:
        case 403:
          return 'disable';
        case 429:
          return 'rateLimited';
        case 408:
        case 425:
          return 'transient';
        default:
          return error.status >= 500 ? 'transient' : 'permanent';
      }
    },
  };
}

/**
 * Pure classification over one fetched Mastodon item. The account host comes
 * from the identity, so the same item and identity always give the same answer.
 */
export function mastodonClassify(
  item: MastodonItem,
  identity: SiloIdentity,
): Classification {
  if (item.kind === 'favourite') return 'like-of';
  if (item.kind === 'reblog') return 'repost-of';
  if (item.status.in_reply_to_id !== undefined && item.status.in_reply_to_id !== null) {
    // A subject identifies the discussion root. Only a reply whose immediate
    // native parent is that root is a direct comment; every other reply is
    // nested and produces nothing.
    return item.subject !== undefined && item.status.in_reply_to_id === item.subject.id
      ? 'in-reply-to'
      : null;
  }
  const host = hostFromIdentity(identity, 'localhost');
  if (mastodonAuthorIdentity(item.status.account, host) === identity.accountId.toLowerCase()) {
    return 'silo-post';
  }
  return null;
}

/**
 * Whether an item is classified as an interaction that may carry an optional
 * avatar. This gates avatar work only: it ignores visibility, which the core
 * refuses separately and later.
 */
function isAvatarCandidate(item: MastodonItem, identity: SiloIdentity): boolean {
  const classification = mastodonClassify(item, identity);
  return classification !== null && classification !== 'silo-post';
}

/**
 * Pure normalization over one fetched Mastodon item. Everything a reply or
 * quote needs (its subject silo post and quoted status) was attached by
 * `fetchItems` or `fetchItem` before this runs.
 */
export function mastodonNormalize(
  item: MastodonItem,
  identity: SiloIdentity,
): NormalizedInteraction {
  const accountHost = hostFromIdentity(identity, 'localhost');
  const instanceBase = baseFromIdentity(identity, accountHost);
  if (item.kind === 'favourite' || item.kind === 'reblog') {
    return {
      authorIdentity: mastodonAuthorIdentity(item.actor, accountHost),
      authorNativeId: mastodonAuthorNativeId(item.actor, accountHost),
      authorProfile: withAvatar(mastodonAuthorProfile(item.actor, accountHost), item.avatar),
      body: '',
      siloUrl: statusUrl(item.status, instanceBase),
      publishedAt: new Date(item.status.created_at),
      links: statusLinks(item.status, 'in-body'),
      isPublic: isPublicStatus(item.status),
    };
  }

  const links: LinkRef[] = [];
  const seen = new Set<string>();
  const append = (next: readonly LinkRef[]): void => {
    for (const link of next) {
      if (seen.has(link.url)) continue;
      seen.add(link.url);
      links.push(link);
    }
  };
  if (item.subject !== undefined) {
    append(statusLinks(item.subject, 'in-body'));
  }
  append(statusLinks(item.status, 'in-body'));
  if (item.status.quote !== undefined && item.status.quote !== null) {
    append(statusLinks(item.status.quote, 'quoted-post'));
  }
  return {
    authorIdentity: mastodonAuthorIdentity(item.status.account, accountHost),
    authorNativeId: mastodonAuthorNativeId(item.status.account, accountHost),
    authorProfile: withAvatar(
      mastodonAuthorProfile(item.status.account, accountHost),
      item.avatar,
    ),
    body: statusText(item.status),
    siloUrl: statusUrl(item.status, instanceBase),
    publishedAt: new Date(item.status.created_at),
    links,
    isPublic: isPublicStatus(item.status),
  };
}

/**
 * The account's presentation snapshot. Every value is plain silo text: an
 * empty display name is left absent so the renderer can fall through to the
 * handle and then the author identity. `acct` carries a remote domain already;
 * a local account gets the authenticated instance's host appended.
 */
export function mastodonAuthorProfile(
  account: MastodonAccount,
  instanceHost: string,
): AuthorProfile {
  const displayName = trimmedText(account.display_name);
  const acct = trimmedText(account.acct)?.replace(/^@+/, '');
  const handle =
    acct === undefined || acct === ''
      ? undefined
      : `@${acct.includes('@') ? acct : `${acct}@${instanceHost}`}`;
  const profileUrl = absoluteSiloHttpUrl(account.url);
  return {
    ...(displayName === undefined ? {} : { displayName }),
    ...(handle === undefined ? {} : { handle }),
    ...(profileUrl === undefined ? {} : { profileUrl }),
  };
}

function withAvatar(profile: AuthorProfile, avatar: AuthorAvatar | undefined): AuthorProfile {
  return avatar === undefined ? profile : { ...profile, avatar };
}

/** Absolute http(s) URLs with no embedded user information. */
function absolutePublicHttpUrl(value: unknown): string | undefined {
  const trimmed = trimmedText(value);
  if (trimmed === undefined) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username !== '' || parsed.password !== '') return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

/** The account's avatar candidates in preference order, deduplicated. */
export function mastodonAvatarCandidates(account: MastodonAccount): string[] {
  const candidates: string[] = [];
  for (const raw of [account.avatar, account.avatar_static]) {
    const url = absolutePublicHttpUrl(raw);
    if (url !== undefined && !candidates.includes(url)) candidates.push(url);
  }
  return candidates;
}

type AvatarDownloadOutcome =
  | { readonly kind: 'bytes'; readonly avatar: AuthorAvatar }
  | { readonly kind: 'transient' }
  | { readonly kind: 'permanent' };

interface AvatarResolver {
  resolve(account: MastodonAccount): Promise<AuthorAvatar | undefined>;
}

/**
 * Downloads each account's avatar candidates once per fetch call through the
 * injected client. A transient failure is remembered so the snapshot can carry
 * the public URL as a retry descriptor; invalid, missing and oversized
 * candidates fall through to the next one.
 */
function createAvatarResolver(ctx: ExtensionContext): AvatarResolver {
  const byAccount = new Map<string, Promise<AuthorAvatar | undefined>>();
  const byUrl = new Map<string, Promise<AvatarDownloadOutcome>>();

  const outcomeFor = (url: string): Promise<AvatarDownloadOutcome> => {
    let pending = byUrl.get(url);
    if (pending === undefined) {
      pending = downloadAvatarCandidate(ctx, url);
      byUrl.set(url, pending);
    }
    return pending;
  };

  return {
    resolve(account: MastodonAccount): Promise<AuthorAvatar | undefined> {
      const candidates = mastodonAvatarCandidates(account);
      const key = JSON.stringify([account.acct, candidates]);
      let pending = byAccount.get(key);
      if (pending === undefined) {
        pending = (async () => {
          let firstTransient: string | undefined;
          for (const candidate of candidates) {
            const outcome = await outcomeFor(candidate);
            if (outcome.kind === 'bytes') return outcome.avatar;
            if (outcome.kind === 'transient' && firstTransient === undefined) {
              firstTransient = candidate;
            }
          }
          if (firstTransient !== undefined) {
            return { kind: 'descriptor', descriptor: firstTransient } satisfies AuthorAvatar;
          }
          ctx.logger.warn('Mastodon account has no usable avatar', {
            account: account.acct,
            candidateCount: candidates.length,
          });
          return undefined;
        })().catch((error: unknown) => {
          ctx.logger.warn('Mastodon avatar lookup failed', {
            account: account.acct,
            error: errorText(error),
          });
          return undefined;
        });
        byAccount.set(key, pending);
      }
      return pending;
    },
  };
}

async function downloadAvatarCandidate(
  ctx: ExtensionContext,
  url: string,
): Promise<AvatarDownloadOutcome> {
  const outcome = await fetchAvatarBytes(ctx, url, {
    operation: 'Mastodon avatar download',
  });
  if (outcome.kind === 'bytes') {
    return {
      kind: 'bytes',
      avatar: { kind: 'bytes', bytes: outcome.bytes, mediaType: outcome.mediaType },
    };
  }
  return outcome.kind === 'transient' ? { kind: 'transient' } : { kind: 'permanent' };
}

function absoluteSiloHttpUrl(value: unknown): string | undefined {
  const trimmed = trimmedText(value);
  if (trimmed === undefined) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/** The stable native author id: `<instance host>:<account.id>`. */
export function mastodonAuthorNativeId(account: MastodonAccount, instanceHost: string): string {
  return `${instanceHost.trim().toLowerCase()}:${account.id.trim()}`;
}

/** Split `<instance host>:<account.id>` at its last colon; undefined when malformed. */
function parseMastodonAuthorNativeId(
  nativeId: string,
): { readonly host: string; readonly accountId: string } | undefined {
  if (typeof nativeId !== 'string') return undefined;
  const trimmed = nativeId.trim();
  const colon = trimmed.lastIndexOf(':');
  if (colon <= 0 || colon === trimmed.length - 1) return undefined;
  const host = trimmed.slice(0, colon).trim().toLowerCase();
  const accountId = trimmed.slice(colon + 1).trim();
  if (host === '' || accountId === '') return undefined;
  return { host, accountId };
}

/**
 * The comparable author identity: `mastodon:<instance host>:<account.id>`.
 * Both the authenticated instance host and the numeric account id survive a
 * username or handle change.
 */
export function mastodonAuthorIdentity(account: MastodonAccount, instanceHost: string): string {
  return `${MASTODON_EXTENSION_ID}:${mastodonAuthorNativeId(account, instanceHost)}`;
}

export function isPublicStatus(status: MastodonStatus): boolean {
  return status.visibility === 'public';
}

export function statusUrl(status: MastodonStatus, instanceBase: string): string {
  if (typeof status.url === 'string' && status.url !== '') return status.url;
  if (typeof status.uri === 'string' && status.uri !== '') return status.uri;
  return `${instanceBase}/web/statuses/${encodeURIComponent(status.id)}`;
}

export function statusText(status: MastodonStatus): string {
  if (typeof status.content !== 'string') {
    return trimDecodedText((status.text ?? '').replace(/\u00a0/g, ' '));
  }
  let text: string;
  try {
    text = convert(status.content, STATUS_HTML_TO_TEXT_OPTIONS);
  } catch {
    text = '';
  }
  return trimDecodedText(text.replace(/\u00a0/g, ' '));
}

export function statusLinks(
  status: MastodonStatus,
  contentRole: LinkRef['role'],
): LinkRef[] {
  const links: LinkRef[] = [];
  const seen = new Set<string>();
  const add = (url: string | undefined, role: LinkRef['role']): void => {
    if (typeof url !== 'string') return;
    const trimmed = url.trim();
    if (trimmed === '' || seen.has(trimmed)) return;
    seen.add(trimmed);
    links.push({ url: trimmed, role });
  };

  for (const url of anchorHrefs(status.content ?? '')) {
    add(url, contentRole);
  }
  if (status.card !== null && status.card !== undefined) {
    add(status.card.url, 'card');
  }
  if (status.quote !== null && status.quote !== undefined) {
    for (const url of anchorHrefs(status.quote.content ?? '')) {
      add(url, 'quoted-post');
    }
  }
  return links;
}

function normalizedInstance(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Mastodon instanceUrl must be an absolute http(s) URL: ${value}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Mastodon instanceUrl must be an absolute http(s) URL: ${value}`);
  }
  return new URL(parsed.origin);
}

function clampInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)));
}

function hostFromIdentity(identity: SiloIdentity, fallback: string): string {
  const nativeId = nativeIdFromAccountId(identity.accountId);
  if (nativeId !== undefined) {
    const colon = nativeId.lastIndexOf(':');
    const host = nativeId.slice(0, colon).toLowerCase();
    if (host !== '') return host;
  }
  if (identity.profileUrl !== undefined) {
    try {
      return new URL(identity.profileUrl).host.toLowerCase();
    } catch {
      // Fall back to the configured instance below.
    }
  }
  return fallback;
}

/** The `<instance host>:<account.id>` part of a connected account's stable identity. */
function nativeIdFromAccountId(accountId: string): string | undefined {
  const prefix = `${MASTODON_EXTENSION_ID}:`;
  if (!accountId.startsWith(prefix)) return undefined;
  const nativeId = accountId.slice(prefix.length);
  const colon = nativeId.lastIndexOf(':');
  if (colon <= 0 || colon === nativeId.length - 1) return undefined;
  return nativeId;
}

function baseFromIdentity(identity: SiloIdentity, host: string): string {
  if (identity.profileUrl !== undefined) {
    try {
      return new URL(identity.profileUrl).origin;
    } catch {
      // Fall back to the identity's host below.
    }
  }
  return `https://${host}`;
}

const NON_VISIBLE_CONTAINERS = new Set(['script', 'style', 'noscript', 'template']);

function anchorHrefs(html: string): string[] {
  let fragment: DefaultTreeAdapterTypes.DocumentFragment;
  try {
    fragment = parseFragment(html);
  } catch {
    return [];
  }
  const hrefs: string[] = [];
  const seen = new Set<string>();
  walkHtmlElements(fragment, (node) => {
    if (NON_VISIBLE_CONTAINERS.has(node.tagName)) return false;
    if (node.tagName === 'a') {
      const href = node.attrs.find((attribute) => attribute.name === 'href')?.value.trim();
      if (href !== undefined && href !== '' && !seen.has(href)) {
        seen.add(href);
        hrefs.push(href);
      }
    }
  });
  return hrefs;
}

const ONE_LINE_BLOCK = { leadingLineBreaks: 1, trailingLineBreaks: 1 };
const HEADING_SELECTORS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map((selector) => ({
  selector,
  format: 'heading',
  options: { uppercase: false, ...ONE_LINE_BLOCK },
}));

/** Plain visible status text: no markdown, no appended URLs, and no line wrapping. */
const STATUS_HTML_TO_TEXT_OPTIONS: HtmlToTextOptions = {
  wordwrap: false,
  decodeEntities: true,
  preserveNewlines: true,
  baseElements: {
    selectors: ['body'],
    orderBy: 'occurrence',
    returnDomByDefault: true,
  },
  selectors: [
    {
      selector: 'a',
      format: 'anchor',
      options: { ignoreHref: true, linkBrackets: false },
    },
    { selector: 'p', format: 'paragraph', options: ONE_LINE_BLOCK },
    { selector: 'div', format: 'block', options: ONE_LINE_BLOCK },
    { selector: 'br', format: 'lineBreak' },
    { selector: 'ul', format: 'block', options: ONE_LINE_BLOCK },
    { selector: 'ol', format: 'block', options: ONE_LINE_BLOCK },
    { selector: 'li', format: 'block', options: ONE_LINE_BLOCK },
    { selector: 'blockquote', format: 'block', options: ONE_LINE_BLOCK },
    ...HEADING_SELECTORS,
    { selector: 'head', format: 'skip' },
    { selector: 'title', format: 'skip' },
    { selector: 'script', format: 'skip' },
    { selector: 'style', format: 'skip' },
    { selector: 'noscript', format: 'skip' },
    { selector: 'template', format: 'skip' },
    { selector: 'img', format: 'skip' },
    { selector: 'svg', format: 'skip' },
    { selector: 'hr', format: 'skip' },
  ],
};

function trimDecodedText(text: string): string {
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function mastodonJson<T>(
  ctx: ExtensionContext,
  credential: string,
  url: string,
  operation: string,
): Promise<T> {
  const response = await mastodonCall(ctx, credential, url);
  if (!response.ok) throw mastodonError(response, operation);
  return (await response.json()) as T;
}

async function mastodonCall(
  ctx: ExtensionContext,
  credential: string,
  url: string,
): Promise<Response> {
  const headers = new Headers();
  headers.set('authorization', `Bearer ${credential}`);
  headers.set('accept', 'application/json');
  return ctx.fetch(url, { headers, signal: ctx.signal });
}

function mastodonError(response: Response, operation: string): SiloError {
  return new SiloError(
    `Mastodon ${operation} answered ${response.status}`,
    response.status,
    retryAfterMs(response.headers.get('retry-after')),
  );
}

async function allOwnStatuses(
  ctx: ExtensionContext,
  credential: string,
  base: string,
  ownerId: string,
  pageSize: number,
  maxPages: number,
): Promise<MastodonStatus[]> {
  const statuses: MastodonStatus[] = [];
  const seenStatuses = new Set<string>();
  let maxId: string | undefined;
  let previousLastId: string | undefined;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const url = new URL(`${base}/api/v1/accounts/${encodeURIComponent(ownerId)}/statuses`);
    url.searchParams.set('limit', String(pageSize));
    url.searchParams.set('exclude_replies', 'true');
    url.searchParams.set('exclude_reblogs', 'true');
    if (maxId !== undefined) url.searchParams.set('max_id', maxId);
    const page = await mastodonJson<MastodonStatus[]>(
      ctx,
      credential,
      url.toString(),
      'status listing',
    );
    if (!Array.isArray(page)) {
      throw new Error('Mastodon status listing returned something other than an array');
    }
    for (const status of page) {
      if (typeof status.id !== 'string' || status.id === '') continue;
      if (status.account?.id !== ownerId) continue;
      if (status.reblog !== undefined && status.reblog !== null) continue;
      if (status.in_reply_to_id !== undefined && status.in_reply_to_id !== null) continue;
      if (seenStatuses.has(status.id)) continue;
      seenStatuses.add(status.id);
      statuses.push(status);
    }
    const last = page.at(-1);
    if (page.length < pageSize || last === undefined || typeof last.id !== 'string') break;
    if (last.id === previousLastId) break;
    previousLastId = last.id;
    maxId = last.id;
  }
  return statuses;
}

function countsFor(status: MastodonStatus): PostCounts {
  return {
    favourites: countOf(status.favourites_count),
    reblogs: countOf(status.reblogs_count),
    replies: countOf(status.replies_count),
  };
}

function countOf(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return 0;
  return Math.trunc(value);
}

function higherStatusId(current: string | undefined, candidate: string): string {
  if (current === undefined) return candidate;
  if (/^\d+$/.test(current) && /^\d+$/.test(candidate)) {
    return BigInt(candidate) > BigInt(current) ? candidate : current;
  }
  return candidate > current ? candidate : current;
}

function parseCursor(cursor: string | undefined): MastodonCursorState {
  if (cursor === undefined || cursor === '') return { version: 1, posts: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(cursor);
  } catch {
    return { version: 1, posts: {} };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { version: 1, posts: {} };
  }
  const record = parsed as Record<string, unknown>;
  if (record['version'] !== 1) return { version: 1, posts: {} };
  const posts: Record<string, PostCounts> = {};
  const rawPosts = record['posts'];
  if (typeof rawPosts === 'object' && rawPosts !== null && !Array.isArray(rawPosts)) {
    for (const [id, rawCounts] of Object.entries(rawPosts as Record<string, unknown>)) {
      if (typeof rawCounts !== 'object' || rawCounts === null || Array.isArray(rawCounts)) continue;
      const counts = rawCounts as Record<string, unknown>;
      posts[id] = {
        favourites: countOf(counts['favourites'] as number | undefined),
        reblogs: countOf(counts['reblogs'] as number | undefined),
        replies: countOf(counts['replies'] as number | undefined),
      };
    }
  }
  const highWaterMark =
    typeof record['highWaterMark'] === 'string' && record['highWaterMark'] !== ''
      ? record['highWaterMark']
      : undefined;
  return { version: 1, posts, ...(highWaterMark === undefined ? {} : { highWaterMark }) };
}

function appendReactionItems(
  items: Map<string, FetchedMastodonItem>,
  kind: 'favourite' | 'reblog',
  ownStatus: MastodonStatus,
  actors: readonly MastodonAccount[],
  accountHost: string,
): void {
  for (const actor of actors) {
    const actorIdentity = mastodonAuthorIdentity(actor, accountHost);
    const itemId = siloItemId(`${kind}:${ownStatus.id}:${actorIdentity}`);
    if (items.has(itemId)) continue;
    items.set(itemId, {
      itemId,
      item: { kind, status: ownStatus, actor },
    });
  }
}

async function reactionAccounts(
  ctx: ExtensionContext,
  credential: string,
  base: string,
  statusId: string,
  which: 'favourited_by' | 'reblogged_by',
): Promise<MastodonAccount[]> {
  const accounts: MastodonAccount[] = [];
  const seen = new Set<string>();
  let maxId: string | undefined;
  let previousLastId: string | undefined;
  for (let pageIndex = 0; pageIndex < MAX_REACTION_PAGES; pageIndex += 1) {
    const url = new URL(
      `${base}/api/v1/statuses/${encodeURIComponent(statusId)}/${which}`,
    );
    url.searchParams.set('limit', String(REACTION_PAGE_SIZE));
    if (maxId !== undefined) url.searchParams.set('max_id', maxId);
    const page = await mastodonJson<MastodonAccount[]>(
      ctx,
      credential,
      url.toString(),
      which === 'favourited_by' ? 'favourite listing' : 'boost listing',
    );
    if (!Array.isArray(page)) break;
    for (const account of page) {
      if (typeof account.id !== 'string' || account.id === '') continue;
      if (seen.has(account.id)) continue;
      seen.add(account.id);
      accounts.push(account);
    }
    const last = page.at(-1);
    if (page.length < REACTION_PAGE_SIZE || last === undefined || typeof last.id !== 'string') {
      break;
    }
    if (last.id === previousLastId) break;
    previousLastId = last.id;
    maxId = last.id;
  }
  return accounts;
}

function parseReactionItemId(
  raw: string,
):
  | {
      readonly kind: 'favourite' | 'reblog';
      readonly statusId: string;
      readonly actorIdentity: string;
    }
  | undefined {
  const match = /^(favourite|reblog):([^:]+):(.+)$/.exec(raw);
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) {
    return undefined;
  }
  return {
    kind: match[1] === 'favourite' ? 'favourite' : 'reblog',
    statusId: match[2],
    actorIdentity: match[3],
  };
}

type SingleStatus =
  | { readonly kind: 'ok'; readonly status: MastodonStatus }
  | { readonly kind: 'deleted' }
  | { readonly kind: 'unavailable' };

async function fetchOneStatus(
  ctx: ExtensionContext,
  credential: string,
  base: string,
  statusId: string,
): Promise<SingleStatus> {
  let response: Response;
  try {
    response = await mastodonCall(
      ctx,
      credential,
      `${base}/api/v1/statuses/${encodeURIComponent(statusId)}`,
    );
  } catch {
    return { kind: 'unavailable' };
  }
  if (response.status === 404 || response.status === 410) return { kind: 'deleted' };
  if (!response.ok) return { kind: 'unavailable' };
  try {
    const payload = (await response.json()) as unknown;
    if (
      typeof payload !== 'object' ||
      payload === null ||
      Array.isArray(payload) ||
      typeof (payload as { id?: unknown }).id !== 'string'
    ) {
      return { kind: 'unavailable' };
    }
    return { kind: 'ok', status: payload as MastodonStatus };
  } catch {
    return { kind: 'unavailable' };
  }
}

async function resolveOwnSubject(
  ctx: ExtensionContext,
  credential: string,
  base: string,
  status: MastodonStatus,
  accountHost: string,
  ownIdentity: string,
): Promise<SingleStatus> {
  let current = status;
  const seen = new Set<string>([status.id]);
  for (let depth = 0; depth < MAX_REPLY_DEPTH; depth += 1) {
    const parentId = current.in_reply_to_id;
    if (parentId === undefined || parentId === null || parentId === '') {
      return { kind: 'unavailable' };
    }
    if (seen.has(parentId)) return { kind: 'unavailable' };
    seen.add(parentId);
    const parent = await fetchOneStatus(ctx, credential, base, parentId);
    if (parent.kind !== 'ok') return parent;
    if (
      mastodonAuthorIdentity(parent.status.account, accountHost) === ownIdentity &&
      (parent.status.in_reply_to_id === undefined || parent.status.in_reply_to_id === null)
    ) {
      return parent;
    }
    current = parent.status;
  }
  return { kind: 'unavailable' };
}
