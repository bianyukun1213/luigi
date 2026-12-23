import type {
  AccountStatus,
  AccountStatusRequest,
  AuthorProfileResult,
  Capabilities,
  Classification,
  ConfiguredReplyRequest,
  CredentialFlow,
  DeferredAvatarResult,
  ErrorDisposition,
  ExtensionContext,
  Fetched,
  FetchResult,
  FetchStreamEntry,
  ExtensionAdmin,
  ItemAvailability,
  PollBounds,
  SiloExtension,
  SiloIdentity,
  SiloItemId,
} from '../../../src/extension/interface.ts';
import { siloItemId } from '../../../src/extension/interface.ts';
import type { NormalizedItem } from '../../../src/extension/interface.ts';
import { collectStrings, RecordingLog } from './recording-log.ts';

/**
 * The fixture extension: a silo that exists only to be driven.
 *
 * It does no network I/O of its own; it answers from the items it was
 * constructed with. Everything it is handed is written to a `RecordingLog`, so a
 * test can assert what crossed the seam.
 */

export interface FakeItem {
  /** The silo-native id. May contain slashes, like an AT-URI or a repo path. */
  readonly id: string;
  /**
   * Wider than the core's vocabulary on purpose: a fixture can declare a type
   * the core does not know, and the core is expected to refuse it (ticket 09).
   */
  readonly classification: Classification | string;
  readonly normalized: NormalizedItem;
}

export interface FakeExtensionOptions {
  readonly id?: string;
  readonly displayName?: string;
  /** What `deriveIdentity` answers, regardless of the credential. */
  readonly identity?: SiloIdentity;
  readonly items?: readonly FakeItem[];
  readonly nextCursor?: string;
  readonly log?: RecordingLog;
  readonly credentialFlow?: CredentialFlow;
  readonly capabilities?: Capabilities;
  /** Whether this fixture accepts extension-wide blocklist management input. */
  readonly supportsExtensionWideBlocklist?: boolean;
  /** Optional admin page contribution exercised by the extension-admin-page tests. */
  readonly admin?: ExtensionAdmin;
  readonly pollBounds?: PollBounds;
  /** URLs `fetchItems` asks the injected client for. Requires an injected `fetch`. */
  readonly fetchedUrls?: readonly string[];
  /**
   * What `fetchItem` answers for an id. Defaults to ok for a known item, deleted
   * otherwise. A test may return a pending promise to hold a background source
   * page refresh in flight while it observes the HTTP response, and inspect the
   * extension context, including the signal a cancelled refresh aborts.
   */
  readonly availability?: (
    id: SiloItemId,
    ctx: ExtensionContext,
  ) => ItemAvailability<FakeItem> | Promise<ItemAvailability<FakeItem>>;
  readonly disposition?: (error: unknown) => ErrorDisposition;
  readonly canonicalize?: (url: string, identity: SiloIdentity) => SiloItemId | null;
  /** Link wrapper expansion. Absent leaves the extension without the optional method. */
  readonly expandLinkUrl?: (url: string, identity: SiloIdentity) => string | null;
  /** Deferred avatar retrieval. Absent leaves the extension without the optional method. */
  readonly fetchAvatar?: (
    ctx: ExtensionContext,
    identity: SiloIdentity,
    authorIdentity: string,
    descriptor: string,
    credential: string,
  ) => Promise<DeferredAvatarResult>;
  /** Author profile lookup. Absent leaves the extension without the optional method. */
  readonly fetchAuthorProfile?: (
    ctx: ExtensionContext,
    identity: SiloIdentity,
    authorNativeId: string,
    credential: string,
  ) => Promise<AuthorProfileResult>;
  /**
   * Ordered stream returned by `fetchItems` alongside `items`. Absent keeps the
   * original item-only result shape.
   */
  readonly stream?: readonly FetchStreamEntry<FakeItem>[];
  /** Configured-reply write-back. Absent leaves the optional method unimplemented. */
  readonly writeConfiguredReply?: (
    ctx: ExtensionContext,
    identity: SiloIdentity,
    request: ConfiguredReplyRequest,
    credential: string,
  ) => Promise<void>;
  /** Account-status reply write-back. Absent leaves the optional method unimplemented. */
  readonly writeAccountStatusReply?: (
    ctx: ExtensionContext,
    identity: SiloIdentity,
    request: AccountStatusRequest,
    status: AccountStatus,
    credential: string,
  ) => Promise<void>;
}

export interface FakeExtension extends SiloExtension<FakeItem> {
  readonly log: RecordingLog;
  readonly items: readonly FakeItem[];
  /**
   * Change what the silo reports, as a real silo does between polls.
   *
   * State here belongs to the fixture's silo, not to the extension: the contract
   * still says an extension holds nothing between calls.
   */
  setItems(items: readonly FakeItem[]): void;
}

export function fakeExtension(options: FakeExtensionOptions = {}): FakeExtension {
  const log = options.log ?? new RecordingLog();
  let items = options.items ?? [];
  const identity: SiloIdentity = options.identity ?? {
    accountId: '@alice@fake.example',
    displayName: 'Alice',
    profileUrl: 'https://fake.example/@alice',
  };
  const find = (id: string): FakeItem | undefined => items.find((entry) => entry.id === id);
  const fetchAvatar = options.fetchAvatar;
  const fetchAuthorProfile = options.fetchAuthorProfile;
  const writeConfiguredReply = options.writeConfiguredReply;
  const writeAccountStatusReply = options.writeAccountStatusReply;
  const expandLinkUrl = options.expandLinkUrl;

  return {
    id: options.id ?? 'fake',
    displayName: options.displayName ?? 'Fake Application',
    credentialFlow: options.credentialFlow ?? { kind: 'pasteToken', label: 'Access token' },
    capabilities: options.capabilities ?? {
      canEnumerateReactions: true,
      canBackfillHistory: true,
      supportsSingleItemFetch: true,
      ...(options.supportsExtensionWideBlocklist === true
        ? { supportsExtensionWideBlocklist: true }
        : {}),
    },
    pollBounds: options.pollBounds ?? { minMs: 60_000, maxMs: 3_600_000 },
    ...(options.admin === undefined ? {} : { admin: options.admin }),
    log,
    get items(): readonly FakeItem[] {
      return items;
    },
    setItems(next: readonly FakeItem[]): void {
      items = next;
    },

    async deriveIdentity(ctx, credential): Promise<SiloIdentity> {
      log.record('deriveIdentity', [credential, ...collectStrings(ctx)]);
      return identity;
    },

    async fetchItems(ctx, who, credential): Promise<FetchResult<FakeItem>> {
      log.record('fetchItems', [ctx.cursor, who.accountId, credential, ...collectStrings(ctx)]);
      for (const url of options.fetchedUrls ?? []) {
        log.record('fetch', [url]);
        await ctx.fetch(url);
      }
      const fetched: Fetched<FakeItem>[] = items.map((item) => ({
        itemId: siloItemId(item.id),
        item,
      }));
      return {
        items: fetched,
        ...(options.nextCursor === undefined ? {} : { nextCursor: options.nextCursor }),
        ...(options.stream === undefined ? {} : { stream: options.stream }),
      };
    },

    async fetchItem(ctx, who, id, credential): Promise<ItemAvailability<FakeItem>> {
      log.record('fetchItem', [id, who.accountId, credential, ...collectStrings(ctx)]);
      if (options.availability !== undefined) {
        return await options.availability(id, ctx);
      }
      const found = find(id);
      return found === undefined ? { kind: 'deleted' } : { kind: 'ok', item: found };
    },

    ...(fetchAvatar === undefined
      ? {}
      : {
          async fetchAvatar(
            ctx: ExtensionContext,
            who: SiloIdentity,
            authorIdentity: string,
            descriptor: string,
            credential: string,
          ): Promise<DeferredAvatarResult> {
            log.record('fetchAvatar', [
              who.accountId,
              authorIdentity,
              descriptor,
              credential,
              ...collectStrings(ctx),
            ]);
            return fetchAvatar(ctx, who, authorIdentity, descriptor, credential);
          },
        }),

    ...(fetchAuthorProfile === undefined
      ? {}
      : {
          async fetchAuthorProfile(
            ctx: ExtensionContext,
            who: SiloIdentity,
            authorNativeId: string,
            credential: string,
          ): Promise<AuthorProfileResult> {
            log.record('fetchAuthorProfile', [
              authorNativeId,
              who.accountId,
              credential,
              ...collectStrings(ctx),
            ]);
            return fetchAuthorProfile(ctx, who, authorNativeId, credential);
          },
        }),

    ...(writeConfiguredReply === undefined
      ? {}
      : {
          async writeConfiguredReply(
            ctx: ExtensionContext,
            who: SiloIdentity,
            request: ConfiguredReplyRequest,
            credential: string,
          ): Promise<void> {
            log.record('writeConfiguredReply', [
              request.authorIdentity,
              request.replyKind,
              request.replyRef,
              who.accountId,
              credential,
              ...collectStrings(ctx),
            ]);
            return writeConfiguredReply(ctx, who, request, credential);
          },
        }),

    ...(writeAccountStatusReply === undefined
      ? {}
      : {
          async writeAccountStatusReply(
            ctx: ExtensionContext,
            who: SiloIdentity,
            request: AccountStatusRequest,
            status: AccountStatus,
            credential: string,
          ): Promise<void> {
            log.record('writeAccountStatusReply', [
              request.authorIdentity,
              request.replyRef,
              status,
              who.accountId,
              credential,
              ...collectStrings(ctx),
            ]);
            return writeAccountStatusReply(ctx, who, request, status, credential);
          },
        }),

    classify(item, who): Classification {
      log.record('classify', [item.id, who.accountId]);
      return item.classification as Classification;
    },

    normalize(item, who): NormalizedItem {
      log.record('normalize', [item.id, who.accountId]);
      return item.normalized;
    },

    canonicalizeSiloUrl(url, who): SiloItemId | null {
      log.record('canonicalizeSiloUrl', [url, who.accountId]);
      return options.canonicalize === undefined ? null : options.canonicalize(url, who);
    },

    ...(expandLinkUrl === undefined
      ? {}
      : {
          expandLinkUrl(url: string, who: SiloIdentity): string | null {
            log.record('expandLinkUrl', [url, who.accountId]);
            return expandLinkUrl(url, who);
          },
        }),

    classifyError(error): ErrorDisposition {
      log.record('classifyError', [String(error)]);
      return options.disposition === undefined ? 'permanent' : options.disposition(error);
    },
  };
}
