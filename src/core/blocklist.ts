import type { Logger } from './logger.ts';
import { silentLogger } from './logger.ts';
import type {
  AccountBlocklistEntryRecord,
  ListAccountBlocklistOptions,
  Repository,
} from '../repository/interface.ts';

/**
 * The per-channel account blocklist: channel scope identity and the core
 * service shared by the pipeline gate, the admin API, and future extension
 * capabilities.
 *
 * A **channel scope** is the pair of the extension id and the extension's
 * stable native channel key. Its canonical spelling is `<extensionId>:<channelKey>`,
 * split at the first colon; the native key may contain further colons. An
 * extension that has no channels omits the native key, and the core falls back
 * to the authenticated silo account's stable `identity.accountId`.
 */

/** The identity under which one channel's blocklist entries are stored. */
export interface ChannelScope {
  readonly extensionId: string;
  readonly channelKey: string;
}

/**
 * A rejected management input: a malformed scope, a blank author identity, or
 * the like. The admin API maps it to a 400 whose body names the problem.
 */
export class BlocklistValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlocklistValidationError';
  }
}

/**
 * Resolve the channel scope of one interaction: the extension id plus the
 * normalized interaction's native channel key, falling back to the account's
 * stable identity when the extension supplied no (or a blank) key.
 */
export function resolveChannelScope(
  extensionId: string,
  accountId: string,
  channelKey?: string,
): ChannelScope {
  const nativeKey = channelKey !== undefined && channelKey.trim() !== '' ? channelKey : accountId;
  return { extensionId, channelKey: nativeKey };
}

/** The canonical management spelling `<extensionId>:<channelKey>`. */
export function formatChannelScope(scope: ChannelScope): string {
  return `${scope.extensionId}:${scope.channelKey}`;
}

/**
 * Split a canonical scope spelling at the first colon. Both halves must be
 * non-empty; the channel key is opaque and stays verbatim, colons included.
 */
export function parseChannelScope(value: string): ChannelScope {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BlocklistValidationError('scope is required and must be a non-empty string');
  }
  const colon = value.indexOf(':');
  if (colon === -1) {
    throw new BlocklistValidationError(
      'scope must be "<extensionId>:<channelKey>", for example "chat:channel:-1001111"',
    );
  }
  const extensionId = value.slice(0, colon);
  const channelKey = value.slice(colon + 1);
  if (extensionId.trim() === '' || /\s/.test(extensionId)) {
    throw new BlocklistValidationError(
      'scope is malformed: the extension id is empty or contains whitespace',
    );
  }
  if (channelKey.trim() === '') {
    throw new BlocklistValidationError('scope is malformed: the channel key is missing');
  }
  return { extensionId, channelKey };
}

/** The refusal reason recorded in the examined window and the operator log. */
export const BLOCKLIST_REFUSAL_REASON = 'author is blocklisted for this channel';

/** One stored entry as the management interfaces expose it. */
export interface BlocklistEntry {
  /** The canonical `<extensionId>:<channelKey>` spelling. */
  readonly scope: string;
  readonly extensionId: string;
  readonly channelKey: string;
  readonly authorIdentity: string;
  readonly createdAt: Date;
}

/** The canonical inputs of one add, remove, or membership check. */
export interface BlocklistEntryInput {
  readonly scope: string;
  readonly authorIdentity: string;
}

export interface BlocklistServiceOptions {
  readonly repo: Repository;
  readonly logger?: Logger;
}

/**
 * The one core implementation of the account blocklist.
 *
 * The pipeline policy gate, the admin API, and future extension capabilities
 * share this service, so a successful write is visible to every policy
 * evaluation that begins afterwards with no cache and no restart.
 */
export class BlocklistService {
  readonly #repo: Repository;
  readonly #logger: Logger;

  constructor(options: BlocklistServiceOptions) {
    this.#repo = options.repo;
    this.#logger = options.logger ?? silentLogger;
  }

  /** Stored entries in repository order, optionally filtered to one channel scope. */
  async list(scope?: string): Promise<BlocklistEntry[]> {
    const filter: ListAccountBlocklistOptions =
      scope === undefined ? {} : scopeFilter(parseChannelScope(scope));
    const entries = await this.#repo.listBlocklistEntries(filter);
    return entries.map(toBlocklistEntry);
  }

  /**
   * Store one canonical author identity in one channel scope. The author
   * identity is trimmed; adding an existing tuple returns the existing row and
   * leaves its creation time untouched.
   */
  async add(input: BlocklistEntryInput): Promise<BlocklistEntry> {
    const validated = validateEntryInput(input);
    const record = await this.#repo.addBlocklistEntry({
      extensionId: validated.scope.extensionId,
      channelKey: validated.scope.channelKey,
      authorIdentity: validated.authorIdentity,
    });
    this.#logger.info('account blocklist entry added', {
      channelScope: formatChannelScope(validated.scope),
      extensionId: validated.scope.extensionId,
      channelKey: validated.scope.channelKey,
      authorIdentity: validated.authorIdentity,
    });
    return toBlocklistEntry(record);
  }

  /** Remove one entry; the result is whether it existed. */
  async remove(input: BlocklistEntryInput): Promise<boolean> {
    const validated = validateEntryInput(input);
    const removed = await this.#repo.removeBlocklistEntry(
      validated.scope.extensionId,
      validated.scope.channelKey,
      validated.authorIdentity,
    );
    this.#logger.info('account blocklist entry removed', {
      channelScope: formatChannelScope(validated.scope),
      extensionId: validated.scope.extensionId,
      channelKey: validated.scope.channelKey,
      authorIdentity: validated.authorIdentity,
      removed,
    });
    return removed;
  }

  /**
   * Exact, case-sensitive membership of one canonical author identity in one
   * channel scope. The policy gate asks this for every newly observed,
   * otherwise propagatable interaction.
   */
  async isBlocked(
    extensionId: string,
    channelKey: string,
    authorIdentity: string,
  ): Promise<boolean> {
    return this.#repo.isBlocklisted(extensionId, channelKey, authorIdentity);
  }
}

function scopeFilter(scope: ChannelScope): ListAccountBlocklistOptions {
  return { extensionId: scope.extensionId, channelKey: scope.channelKey };
}

function validateEntryInput(input: BlocklistEntryInput): {
  readonly scope: ChannelScope;
  readonly authorIdentity: string;
} {
  const scope = parseChannelScope(input?.scope);
  const authorIdentity = input?.authorIdentity;
  if (typeof authorIdentity !== 'string' || authorIdentity.trim() === '') {
    throw new BlocklistValidationError(
      'authorIdentity is required and must be a non-empty string',
    );
  }
  return { scope, authorIdentity: authorIdentity.trim() };
}

function toBlocklistEntry(record: AccountBlocklistEntryRecord): BlocklistEntry {
  return {
    scope: formatChannelScope(record),
    extensionId: record.extensionId,
    channelKey: record.channelKey,
    authorIdentity: record.authorIdentity,
    createdAt: record.createdAt,
  };
}
