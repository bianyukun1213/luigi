import type { Logger } from './logger.ts';
import { silentLogger } from './logger.ts';
import type {
  AccountBlocklistEntryRecord,
  AddBlocklistEntryResult,
  BlocklistEntryKey,
  ChannelScope,
  ListAccountBlocklistOptions,
  Repository,
} from '../repository/interface.ts';

export type { ChannelScope } from '../repository/interface.ts';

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
 * stable identity only when the extension omitted the key. A supplied key is
 * an opaque non-empty string; a blank supplied key is rejected.
 */
export function resolveChannelScope(
  extensionId: string,
  accountId: string,
  channelKey?: string,
): ChannelScope {
  if (channelKey === undefined) {
    return { extensionId, channelKey: accountId };
  }
  if (channelKey.trim() === '') {
    throw new BlocklistValidationError(
      'channel key must be a non-empty string when supplied; omit it to use the account identity',
    );
  }
  return { extensionId, channelKey };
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

/**
 * One stored entry as the core exposes it. The canonical `<extensionId>:<channelKey>`
 * spelling is derived from `scope` only at the JSON/CLI management edges.
 */
export type BlocklistEntry = AccountBlocklistEntryRecord;

/** The management input of one add or remove: a canonical scope spelling and author identity. */
export interface BlocklistEntryInput {
  readonly scope: string;
  readonly authorIdentity: string;
}

export interface BlocklistServiceOptions {
  readonly repo: Repository;
  readonly logger?: Logger;
  /**
   * Whether management accepts the reserved native channel key `*` — an
   * extension-wide blocklist entry — for this extension id. Absent means no
   * extension accepts wildcard input. Admission always consults a stored
   * extension-wide entry regardless of this management policy.
   */
  readonly supportsExtensionWideScope?: (extensionId: string) => boolean;
}

export interface DisableAccountResult {
  readonly outcome: 'newlyDisabled' | 'alreadyDisabled';
  /** The extension-wide entry this author now has, created or already present. */
  readonly entry: AccountBlocklistEntryRecord;
}

export interface EnableAccountResult {
  readonly outcome: 'newlyEnabled' | 'alreadyEnabled';
  /** Every entry this call removed, in repository listing order. */
  readonly removed: readonly AccountBlocklistEntryRecord[];
}

export interface AddBlocklistEntryOptions {
  /**
   * Runs after input validation and before any write. Management policy (for
   * example, requiring the extension id to be registered) rejects a scope by
   * throwing {@link BlocklistValidationError}.
   */
  readonly validateScope?: (scope: ChannelScope) => void;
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
  readonly #supportsExtensionWideScope: (extensionId: string) => boolean;

  constructor(options: BlocklistServiceOptions) {
    this.#repo = options.repo;
    this.#logger = options.logger ?? silentLogger;
    this.#supportsExtensionWideScope = options.supportsExtensionWideScope ?? (() => false);
  }

  /** Stored entries in repository order, optionally filtered to one channel scope. */
  async list(scope?: string): Promise<BlocklistEntry[]> {
    let filter: ListAccountBlocklistOptions = {};
    if (scope !== undefined) {
      const parsed = parseChannelScope(scope);
      await this.#validateManageableScopeSupport(parsed);
      filter = scopeFilter(parsed);
    }
    return this.#repo.listBlocklistEntries(filter);
  }

  /**
   * Store one canonical author identity in one channel scope. The author
   * identity is trimmed; adding an existing tuple returns the existing row and
   * leaves its creation time untouched.
   */
  async add(
    input: BlocklistEntryInput,
    options: AddBlocklistEntryOptions = {},
  ): Promise<BlocklistEntry> {
    return (await this.addWithResult(input, options)).entry;
  }

  /**
   * The same add as {@link add}, also reporting whether this call created the
   * row. Management edges use the flag to tell a new entry from an existing
   * one; a duplicate keeps the original row and its creation time.
   */
  async addWithResult(
    input: BlocklistEntryInput,
    options: AddBlocklistEntryOptions = {},
  ): Promise<AddBlocklistEntryResult> {
    const key = validateEntryInput(input);
    options.validateScope?.(key.scope);
    this.#validateScopeSupport(key.scope);
    const { entry, created } = await this.#repo.addBlocklistEntry(key);
    if (created) {
      this.#logger.info('account blocklist entry added', {
        channelScope: formatChannelScope(key.scope),
        extensionId: key.scope.extensionId,
        channelKey: key.scope.channelKey,
        authorIdentity: key.authorIdentity,
      });
    }
    return { entry, created };
  }

  /** Remove one entry; the result is whether a row was actually removed. */
  async remove(input: BlocklistEntryInput): Promise<boolean> {
    const key = validateEntryInput(input);
    await this.#validateManageableScopeSupport(key.scope);
    const removed = await this.#repo.removeBlocklistEntry(key);
    if (removed) {
      this.#logger.info('account blocklist entry removed', {
        channelScope: formatChannelScope(key.scope),
        extensionId: key.scope.extensionId,
        channelKey: key.scope.channelKey,
        authorIdentity: key.authorIdentity,
        removed: true,
      });
    }
    return removed;
  }

  /**
   * Admission membership of one canonical author identity for one channel
   * scope: an exact entry in that scope or an extension-wide entry for the
   * same extension. The policy gate asks this for every newly observed,
   * otherwise propagatable interaction. Matching stays exact and
   * case-sensitive on the author identity.
   */
  async isBlocked(key: BlocklistEntryKey): Promise<boolean> {
    return this.#repo.isBlocklistedIncludingExtensionWide(key);
  }

  /**
   * Whether one author is disabled extension-wide for one extension: true only
   * when the reserved `*` entry exists for that exact extension and author.
   * Per-channel rows never count as extension-wide disabled, matching the
   * state `/webmention_off` and `/webmention_on` report.
   */
  async isAccountDisabled(extensionId: string, authorIdentity: string): Promise<boolean> {
    const key = controlEntryInput(extensionId, authorIdentity);
    return this.#repo.isBlocklisted(key);
  }

  /**
   * Apply the extension-wide disable transition for one author of one
   * extension: atomically check for the reserved `*` entry and insert it when
   * absent. A newly inserted row reports `newlyDisabled`; an existing row is
   * left untouched (same creation time) and reports `alreadyDisabled`.
   * Per-channel rows do not count as globally disabled. Other authors, other
   * extensions and the author's other silo identities are never selected.
   */
  async disableAccount(extensionId: string, authorIdentity: string): Promise<DisableAccountResult> {
    const key = controlEntryInput(extensionId, authorIdentity);
    const { entry, created } = await this.#repo.addBlocklistEntry(key);
    const outcome = created ? 'newlyDisabled' : 'alreadyDisabled';
    this.#logger.info('account blocklist control applied', {
      extensionId,
      channelScope: formatChannelScope(key.scope),
      authorIdentity: key.authorIdentity,
      intent: 'disable',
      outcome,
      created,
      entry: blocklistEntryLogFields(entry),
    });
    return { outcome, entry };
  }

  /**
   * Apply the enable transition for one author of one extension: atomically
   * delete the reserved `*` entry together with every per-channel entry for
   * that exact extension and author identity. Removing at least one row
   * reports `newlyEnabled`; having no row reports `alreadyEnabled` with no
   * write. Operator-added rows are ordinary rows and are removed the same way.
   * Other authors, other identities and other extensions are never selected.
   */
  async enableAccount(extensionId: string, authorIdentity: string): Promise<EnableAccountResult> {
    const key = controlEntryInput(extensionId, authorIdentity);
    const removed = await this.#repo.removeAllBlocklistEntriesForExtensionAuthor(
      extensionId,
      key.authorIdentity,
    );
    const outcome = removed.length > 0 ? 'newlyEnabled' : 'alreadyEnabled';
    this.#logger.info('account blocklist control applied', {
      extensionId,
      channelScope: formatChannelScope(key.scope),
      authorIdentity: key.authorIdentity,
      intent: 'enable',
      outcome,
      removed: removed.map(blocklistEntryLogFields),
    });
    return { outcome, removed };
  }

  /**
   * Only an extension that declares extension-wide blocklist support accepts
   * the reserved channel key `*` as operator management input (add, remove,
   * list). Account-control transitions do not consult this management opt-in;
   * their callers validated the extension and author above. Other wildcard
   * input is rejected through the ordinary validation error, before any read
   * or write.
   */
  #validateScopeSupport(scope: ChannelScope): void {
    if (scope.channelKey !== '*') return;
    if (this.#supportsExtensionWideScope(scope.extensionId)) return;
    this.#rejectUnsupportedScope(scope);
  }

  /**
   * Listing and removing existing entries stays possible when the extension
   * that once supported the extension-wide scope is absent from this start's
   * registry (ADR-0042). A wildcard scope with no stored entries keeps the
   * ordinary unsupported-scope rejection, and adding a new entry always goes
   * through {@link #validateScopeSupport} unchanged.
   */
  async #validateManageableScopeSupport(scope: ChannelScope): Promise<void> {
    if (scope.channelKey !== '*') return;
    if (this.#supportsExtensionWideScope(scope.extensionId)) return;
    if ((await this.#repo.listBlocklistEntries(scopeFilter(scope))).length > 0) return;
    this.#rejectUnsupportedScope(scope);
  }

  #rejectUnsupportedScope(scope: ChannelScope): never {
    throw new BlocklistValidationError(
      `scope "${formatChannelScope(scope)}" is not accepted: extension "${scope.extensionId}" ` +
        'does not support extension-wide blocklist entries',
    );
  }
}

function scopeFilter(scope: ChannelScope): ListAccountBlocklistOptions {
  return { extensionId: scope.extensionId, channelKey: scope.channelKey };
}

function validateControlExtensionId(extensionId: string): void {
  if (
    typeof extensionId !== 'string' ||
    extensionId.trim() === '' ||
    /\s/.test(extensionId) ||
    extensionId.includes(':')
  ) {
    throw new BlocklistValidationError(
      'extensionId must be a non-empty extension id without whitespace or a colon',
    );
  }
}

/** Validate one account-control request and build its extension-wide key. */
function controlEntryInput(extensionId: string, authorIdentity: string): BlocklistEntryKey {
  validateControlExtensionId(extensionId);
  return validateEntryInput({ scope: `${extensionId}:*`, authorIdentity });
}

/** The one entry projection used in account-control lifecycle logs. */
function blocklistEntryLogFields(entry: AccountBlocklistEntryRecord) {
  return {
    scope: formatChannelScope(entry.scope),
    extensionId: entry.scope.extensionId,
    channelKey: entry.scope.channelKey,
    authorIdentity: entry.authorIdentity,
    createdAt: entry.createdAt.toISOString(),
  };
}

function validateEntryInput(input: BlocklistEntryInput): BlocklistEntryKey {
  const scope = parseChannelScope(input?.scope);
  const authorIdentity = input?.authorIdentity;
  if (typeof authorIdentity !== 'string' || authorIdentity.trim() === '') {
    throw new BlocklistValidationError(
      'authorIdentity is required and must be a non-empty string',
    );
  }
  return { scope, authorIdentity: authorIdentity.trim() };
}
