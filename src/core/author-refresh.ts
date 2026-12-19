import { SiloError } from '../extension/interface.ts';
import type {
  AuthorAvatar,
  AuthorProfile,
  AuthorProfileResult,
  ExtensionContext,
} from '../extension/interface.ts';
import type { ExtensionRegistry } from '../extension/registry.ts';
import type { AuthorRecord, Repository, SiloAccountRecord } from '../repository/interface.ts';
import type { AvatarJobMode } from '../repository/interface.ts';
import { compareAuthors } from '../repository/interface.ts';
import { scrubCredentialText } from './avatar-redaction.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import type { CredentialCipher } from './credential-cipher.ts';
import { CredentialDecryptionError } from './credential-cipher.ts';
import { errorMessage } from './errors.ts';
import type { Logger } from './logger.ts';
import { silentLogger } from './logger.ts';
import { authorProfileFromSnapshot, normalizedAuthorProfile } from './author-profile.ts';

/**
 * Author refresh: ask an extension for an author's current profile by stable
 * native id, write the text through the repository's serialized fan-out, hand
 * the avatar candidate to the author-level avatar lifecycle, and keep the
 * persisted refresh bookkeeping that automatic refresh reads.
 *
 * One refresh per author is in flight at a time. Concurrent callers — manual
 * or scheduled — share that one promise and its summary; a call made after it
 * settles starts a new refresh. A manual refresh bypasses the due time and the
 * unavailable mark; it still requires a live source page and a usable silo
 * account of the author's extension.
 *
 * Automatic refresh reads each author's persisted `refresh` state (`nextDueAt`,
 * `unavailableAt`, `consecutiveFailures`) from the repository for due and
 * eligibility filtering, then calls `refreshAuthor(authorId, 'scheduled')`;
 * both manual and scheduled callers go through the same per-author
 * single-flight map. `AuthorRefreshScheduler` supplies only the ScheduledLoop wake
 * timing; due state, eligibility, account choice, per-account concurrency,
 * retry-after hints, backoff and writes stay in this service.
 */

export const AUTHOR_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1_000;
export const AUTHOR_REFRESH_JITTER_FRACTION = 0.1;
export const AUTHOR_REFRESH_RETRY_BASE_MS = 60_000;
export const AUTHOR_REFRESH_RETRY_MAX_MS = 24 * 60 * 60 * 1_000;
/** The most due authors one automatic pass starts. */
export const DEFAULT_AUTHOR_REFRESH_BATCH_SIZE = 10;
/** The most automatic refresh requests one pass keeps in flight together. */
export const DEFAULT_AUTHOR_REFRESH_CONCURRENCY = 4;

/**
 * The refresh bookkeeping one author record persists. The scheduler of ticket
 * 07 reads `nextDueAt`, `unavailableAt` and `consecutiveFailures`; `lastError`
 * is the scrubbed explanation of the last temporary failure. Optional fields
 * are absent (never null) when cleared.
 */
export interface AuthorRefreshState {
  readonly lastAttemptAt?: Date;
  readonly lastSuccessAt?: Date;
  readonly nextDueAt?: Date;
  /** Consecutive temporary failures since the last success or unavailable answer. */
  readonly consecutiveFailures: number;
  readonly lastError?: string;
  readonly unavailableAt?: Date;
}

/**
 * Delay before the next attempt after `failures` consecutive temporary
 * failures: one minute, doubling, capped at 24 hours. There is no attempt cap.
 */
export function authorRefreshRetryDelayMs(failures: number): number {
  const exponent = Math.max(0, failures - 1);
  return Math.min(
    AUTHOR_REFRESH_RETRY_MAX_MS,
    AUTHOR_REFRESH_RETRY_BASE_MS * 2 ** Math.min(exponent, 30),
  );
}

/**
 * The next automatic refresh after a success: now plus 24 hours with ±10%
 * jitter. `random` returns a sample in [0, 1]; zero gives the lower bound
 * (21.6 hours), one the upper bound (26.4 hours).
 */
export function nextAuthorRefreshAt(
  now: Date,
  random: () => number = Math.random,
): Date {
  const sample = random();
  const bounded = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
  const factor = 1 + (bounded * 2 - 1) * AUTHOR_REFRESH_JITTER_FRACTION;
  return new Date(now.getTime() + Math.round(AUTHOR_REFRESH_INTERVAL_MS * factor));
}

/** Fill in the closed shape every repository reads back for refresh bookkeeping. */
export function normalizedAuthorRefreshState(
  state: Partial<AuthorRefreshState> | undefined,
): AuthorRefreshState {
  return {
    ...(state?.lastAttemptAt === undefined ? {} : { lastAttemptAt: state.lastAttemptAt }),
    ...(state?.lastSuccessAt === undefined ? {} : { lastSuccessAt: state.lastSuccessAt }),
    ...(state?.nextDueAt === undefined ? {} : { nextDueAt: state.nextDueAt }),
    consecutiveFailures: state?.consecutiveFailures ?? 0,
    ...(state?.lastError === undefined ? {} : { lastError: state.lastError }),
    ...(state?.unavailableAt === undefined ? {} : { unavailableAt: state.unavailableAt }),
  };
}

/** The operator-facing refresh state derived from one author's bookkeeping. */
export type AuthorRefreshStatus = 'never' | 'scheduled' | 'retrying' | 'unavailable';

export function authorRefreshStatus(author: AuthorRecord): AuthorRefreshStatus {
  if (author.refresh.unavailableAt !== undefined) return 'unavailable';
  if (author.refresh.consecutiveFailures > 0) return 'retrying';
  if (author.refresh.nextDueAt === undefined && author.refresh.lastSuccessAt === undefined) {
    return 'never';
  }
  return 'scheduled';
}

export interface AuthorRefreshServiceOptions {
  readonly repo: Repository;
  readonly registry: ExtensionRegistry;
  /** Decrypts the chosen account's current credential for the lookup call. */
  readonly credentialCipher: CredentialCipher;
  /** The instrumented client handed to the extension. */
  readonly fetch: typeof globalThis.fetch;
  /** Applies the profile's avatar candidate through the author avatar lifecycle. */
  readonly avatarObserver: AuthorAvatarObserver;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly signal?: AbortSignal;
  /** Jitter source for the next due time. Defaults to Math.random. */
  readonly random?: () => number;
  /** The most due authors one automatic pass starts. Defaults to 10. */
  readonly batchSize?: number;
  /** The most automatic refreshes one pass keeps in flight together. Defaults to 4. */
  readonly concurrency?: number;
}

/** What one automatic pass over the due authors did. */
export interface AuthorRefreshTickReport {
  /** Summaries of the refreshes started or joined by this pass. */
  readonly attempted: readonly AuthorRefreshSummary[];
  /** Eligible due authors left for a later pass by the batch, busy accounts or a cooldown. */
  readonly deferred: number;
}

/** Options for one automatic refresh tick. A bare tick is ordinary. */
export interface AuthorRefreshTickOptions {
  /**
   * Choose every eligible author regardless of due time, the unavailable mark,
   * failure backoff and the per-pass batch cap. Concurrency, single-flight and
   * the account cooldown/retry-after rule still apply.
   */
  readonly force?: boolean;
}

interface UsableAuthorRefreshAccount {
  readonly account: SiloAccountRecord;
  readonly credential: string;
}

interface AutomaticAuthorRefreshCandidate {
  readonly author: AuthorRecord;
  /**
   * The instant the author may next be requested: its persisted due time,
   * delayed by the earliest account-wide cooldown end when needed. Undefined
   * means it is ready immediately (a forced pass with no cooling account).
   */
  readonly readyAt: Date | undefined;
}

interface AccountReservation {
  readonly promise: Promise<void>;
  readonly release: () => void;
}

type AccountAcquisition =
  | {
      readonly kind: 'ok';
      readonly account: SiloAccountRecord;
      readonly credential: string;
      readonly release: () => void;
    }
  | { readonly kind: 'none' }
  | { readonly kind: 'cooling' };

/** The outcome of handing one observation's avatar candidate to the avatar lifecycle. */
export interface AuthorAvatarObservation {
  readonly outcome:
    | 'enqueued'
    | 'kept'
    | 'cancelled'
    | 'discarded'
    | 'none'
    | 'skipped';
  readonly mode?: AvatarJobMode;
  readonly jobId?: string;
  readonly version?: number;
  readonly reason?: string;
}

/**
 * The avatar lifecycle an author refresh feeds. `Pipeline` implements it with
 * the same per-author lock and job/version rules every other observation uses.
 */
export interface AuthorAvatarObserver {
  readonly avatarsEnabled: boolean;
  observeAuthorAvatar(
    authorId: string,
    avatar: AuthorAvatar | undefined,
    siloAccountId?: string,
  ): Promise<AuthorAvatarObservation>;
}

export type AuthorRefreshOutcome =
  | 'updated'
  | 'unchanged'
  | 'unavailable'
  | 'failed'
  | 'rejected';

export type AuthorRefreshTrigger = 'manual' | 'scheduled';

/**
 * What one author refresh did. `ok` is true only when the silo answered with a
 * profile and it was applied; `reason` explains every other outcome.
 * `updatedPages` counts the live interaction snapshots rewritten by the text
 * fan-out; `avatar` reports what happened to the author avatar job.
 */
export interface AuthorRefreshSummary {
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
  readonly reason?: string;
  /** The author record after the refresh, including its refresh bookkeeping. */
  readonly author: AuthorRecord;
}

export type AuthorRefreshResolution =
  | { readonly kind: 'found'; readonly author: AuthorRecord }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly AuthorRecord[] };

/** Describe one candidate so an ambiguous-handle error can name its choices. */
export function describeAuthorCandidate(author: AuthorRecord): string {
  const parts = [`nativeId=${JSON.stringify(author.authorNativeId)}`, `identity=${JSON.stringify(author.authorIdentity)}`];
  if (author.handle !== undefined) parts.push(`handle=${JSON.stringify(author.handle)}`);
  if (author.displayName !== undefined) parts.push(`displayName=${JSON.stringify(author.displayName)}`);
  return parts.join(' ');
}

/**
 * A reference matches a current author by its native id, its canonical author
 * identity, or its stored current handle, in that order. A handle shared by
 * several authors is ambiguous and reports every candidate.
 */
export function resolveAuthorReference(
  authors: readonly AuthorRecord[],
  reference: string,
): AuthorRefreshResolution {
  const wanted = reference.trim();
  if (wanted === '') return { kind: 'unknown' };
  const byNativeId = authors.find((author) => author.authorNativeId === wanted);
  if (byNativeId !== undefined) return { kind: 'found', author: byNativeId };
  const byIdentity = authors.find((author) => author.authorIdentity === wanted);
  if (byIdentity !== undefined) return { kind: 'found', author: byIdentity };
  const byHandle = authors.filter(
    (author) => author.handle !== undefined && author.handle === wanted,
  );
  if (byHandle.length === 1) return { kind: 'found', author: byHandle[0] as AuthorRecord };
  if (byHandle.length > 1) return { kind: 'ambiguous', candidates: byHandle };
  return { kind: 'unknown' };
}

/**
 * Raised when an operator's author reference cannot be resolved to exactly one
 * current author record. `candidates` is empty for unknown references and
 * holds every matching author for an ambiguous handle.
 */
export class AuthorReferenceError extends Error {
  readonly extensionId: string;
  readonly reference: string;
  readonly candidates: readonly AuthorRecord[];

  constructor(extensionId: string, reference: string, candidates: readonly AuthorRecord[]) {
    super(
      candidates.length === 0
        ? `no author matches ${JSON.stringify(reference)} in extension ${JSON.stringify(extensionId)} ` +
            '(looked up by author native id, author identity and current stored handle)'
        : `author reference ${JSON.stringify(reference)} in extension ${JSON.stringify(extensionId)} ` +
            `is ambiguous: ${candidates.length} authors match; choose one by native id or identity: ` +
            candidates.map(describeAuthorCandidate).join('; '),
    );
    this.name = 'AuthorReferenceError';
    this.extensionId = extensionId;
    this.reference = reference;
    this.candidates = candidates;
  }
}

export class AuthorRefreshService {
  readonly #repo: Repository;
  readonly #registry: ExtensionRegistry;
  readonly #cipher: CredentialCipher;
  readonly #fetch: typeof globalThis.fetch;
  readonly #avatarObserver: AuthorAvatarObserver;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #signal: AbortSignal;
  readonly #random: () => number;
  readonly #batchSize: number;
  readonly #concurrency: number;
  readonly #inFlight = new Map<string, Promise<AuthorRefreshSummary>>();
  /** Extension accounts with a refresh lookup (or its bookkeeping) in flight. */
  readonly #accountInFlight = new Map<string, AccountReservation>();

  constructor(options: AuthorRefreshServiceOptions) {
    this.#repo = options.repo;
    this.#registry = options.registry;
    this.#cipher = options.credentialCipher;
    this.#fetch = options.fetch;
    this.#avatarObserver = options.avatarObserver;
    this.#clock = options.clock ?? systemClock;
    this.#logger = options.logger ?? silentLogger;
    this.#signal = options.signal ?? new AbortController().signal;
    this.#random = options.random ?? Math.random;
    this.#batchSize = positiveLimit(
      options.batchSize,
      DEFAULT_AUTHOR_REFRESH_BATCH_SIZE,
    );
    this.#concurrency = positiveLimit(
      options.concurrency,
      DEFAULT_AUTHOR_REFRESH_CONCURRENCY,
    );
  }

  /**
   * One automatic pass. An ordinary pass refreshes the earliest due, eligible
   * authors in bounded work: unavailable authors and authors before their
   * persisted due time are skipped, and the per-pass batch cap applies. A
   * forced pass considers every author with a live source page, a usable
   * account of their extension and a lookup-capable extension, ignoring the
   * due time, failure backoff, the unavailable mark and the batch cap. Both
   * passes keep the concurrency bound, account choice, per-account and
   * per-author single-flight and the account cooldown/retry-after rule manual
   * refresh uses.
   */
  async tick(
    now: Date = this.#clock.now(),
    options: AuthorRefreshTickOptions = {},
  ): Promise<AuthorRefreshTickReport> {
    const force = options.force === true;
    const eligible = await this.#automaticRefreshCandidates({ now, force });
    if (eligible.length === 0) return { attempted: [], deferred: 0 };

    // A cooling account for every usable account delays the author until the
    // earliest cooldown ends. Busy accounts are handled by the refresh call
    // itself, which waits for one of its extension's accounts to become free.
    const available = eligible
      .filter(
        (candidate) =>
          candidate.readyAt === undefined || candidate.readyAt.getTime() <= now.getTime(),
      )
      .map((candidate) => candidate.author);
    const ready = force ? available : available.slice(0, this.#batchSize);
    const attempted: AuthorRefreshSummary[] = [];
    let next = 0;
    const workers = Array.from(
      { length: Math.min(this.#concurrency, ready.length) },
      async () => {
        for (;;) {
          const index = next;
          next += 1;
          const author = ready[index];
          if (author === undefined) return;
          try {
            attempted.push(await this.refreshAuthor(author.id, 'scheduled'));
          } catch (error) {
            // One author's unexpected failure never prevents the rest of the
            // batch from being processed.
            this.#logger.error('scheduled author refresh threw', {
              authorId: author.id,
              error: String(error),
            });
          }
        }
      },
    );
    await Promise.all(workers);
    return { attempted, deferred: eligible.length - ready.length };
  }

  /**
   * The earliest persisted due time among eligible authors, for the due-driven
   * wake timing. Ineligible authors (no live page, no usable account, no
   * lookup capability, or unavailable) never wake the loop.
   */
  async nextDueAt(): Promise<Date | undefined> {
    const candidates = await this.#automaticRefreshCandidates({ stopAtEarliestReady: true });
    let earliest: Date | undefined;
    for (const candidate of candidates) {
      const readyAt = candidate.readyAt;
      if (readyAt === undefined) continue;
      if (earliest === undefined || readyAt.getTime() < earliest.getTime()) {
        earliest = readyAt;
      }
    }
    return earliest;
  }

  /**
   * The shared automatic-refresh eligibility scan. Both the pass and the wake
   * target use this one ordering, capability check, usable-account cache,
   * live-page check and retry-after calculation. `readyAt` is the due time, or
   * the earliest usable-account cooldown end when every account is cooling.
   */
  async #automaticRefreshCandidates(options: {
    readonly now?: Date;
    readonly stopAtEarliestReady?: boolean;
    readonly force?: boolean;
  }): Promise<AutomaticAuthorRefreshCandidate[]> {
    const force = options.force === true;
    const authors = (await this.#repo.listAuthors())
      .filter(
        (author) =>
          force ||
          (author.refresh.unavailableAt === undefined &&
            author.refresh.nextDueAt !== undefined &&
            (options.now === undefined ||
              author.refresh.nextDueAt.getTime() <= options.now.getTime())),
      )
      .sort(force ? compareAuthors : compareDueAuthors);
    if (authors.length === 0) return [];

    const accounts = await this.#repo.listSiloAccounts();
    const usableByExtension = new Map<string, UsableAuthorRefreshAccount[]>();
    const candidates: AutomaticAuthorRefreshCandidate[] = [];
    let earliestReady: number | undefined;
    for (const author of authors) {
      const dueAt = author.refresh.nextDueAt;
      if (!force && dueAt === undefined) continue;
      // Beyond this due time no later candidate can produce an earlier wake.
      if (
        !force &&
        options.stopAtEarliestReady === true &&
        earliestReady !== undefined &&
        dueAt !== undefined &&
        dueAt.getTime() >= earliestReady
      ) {
        break;
      }
      const extension = this.#registry.get(author.extensionId);
      if (extension?.fetchAuthorProfile === undefined) continue;
      let usable = usableByExtension.get(author.extensionId);
      if (usable === undefined) {
        usable = await this.#usableAccounts(author.extensionId, accounts);
        usableByExtension.set(author.extensionId, usable);
      }
      // No enabled, decryptable account of the extension pauses the author
      // without writing its schedule or making a request.
      if (usable.length === 0) continue;
      if (!(await this.#repo.authorHasLiveSourcePage(author.id))) continue;
      // A retry-after hint delays every author on the account: the effective
      // time is the due time or, while every usable account is cooling, the
      // earliest cooldown end.
      // A forced pass ignores the persisted due time (and a missing one): only
      // the account cooldown/retry-after rule can delay it.
      const readyAt = authorReadyAt(force ? undefined : dueAt, earliestCooldownEnd(usable));
      candidates.push({ author, readyAt });
      const readyMs = readyAt?.getTime();
      if (readyMs !== undefined) {
        earliestReady = earliestReady === undefined ? readyMs : Math.min(earliestReady, readyMs);
      }
    }
    return candidates;
  }

  /** Resolve one operator reference against the extension's current authors. */
  async resolveAuthor(extensionId: string, reference: string): Promise<AuthorRecord> {
    const authors = await this.#repo.listAuthors({ extensionId });
    const resolution = resolveAuthorReference(authors, reference);
    if (resolution.kind === 'found') return resolution.author;
    throw new AuthorReferenceError(
      extensionId,
      reference,
      resolution.kind === 'ambiguous' ? resolution.candidates : [],
    );
  }

  /** Resolve an operator reference and refresh that author immediately. */
  async refreshAuthorByReference(
    extensionId: string,
    reference: string,
  ): Promise<AuthorRefreshSummary> {
    const author = await this.resolveAuthor(extensionId, reference);
    return this.refreshAuthor(author.id, 'manual');
  }

  /**
   * Refresh one author by id. Concurrent calls for the same author — manual
   * and scheduled alike — share one in-flight promise and its summary; once it
   * settles, the next call starts a new refresh. The trigger only labels the
   * summary; the caller decides eligibility and the due-time / unavailable
   * bypasses are the refresh's own invariants.
   */
  refreshAuthor(
    authorId: string,
    trigger: AuthorRefreshTrigger = 'manual',
  ): Promise<AuthorRefreshSummary> {
    const pending = this.#inFlight.get(authorId);
    if (pending !== undefined) return pending;
    const run = this.#runRefresh(authorId, trigger).finally(() => {
      if (this.#inFlight.get(authorId) === run) this.#inFlight.delete(authorId);
    });
    this.#inFlight.set(authorId, run);
    return run;
  }

  async #runRefresh(
    authorId: string,
    trigger: AuthorRefreshTrigger,
  ): Promise<AuthorRefreshSummary> {
    const author = await this.#repo.getAuthor(authorId);
    if (author === undefined) {
      throw new Error(`no such author: ${authorId}`);
    }
    const rejected = (reason: string): AuthorRefreshSummary =>
      this.#summary({
        ok: false,
        outcome: 'rejected',
        trigger,
        author,
        updatedPages: 0,
        profileChanged: false,
        avatar: { outcome: 'skipped' },
        reason,
      });

    if (!(await this.#repo.authorHasLiveSourcePage(authorId))) {
      return rejected(`author ${author.authorNativeId} has no live source page to refresh`);
    }
    const extension = this.#registry.get(author.extensionId);
    if (extension === undefined) {
      return rejected(`no extension registered: ${author.extensionId}`);
    }
    if (extension.fetchAuthorProfile === undefined) {
      return rejected(
        `extension ${author.extensionId} does not implement author profile lookup (fetchAuthorProfile)`,
      );
    }
    const acquired = await this.#acquireAccount(author.extensionId);
    if (acquired.kind !== 'ok') {
      const reason =
        acquired.kind === 'none'
          ? `no usable silo account for extension ${author.extensionId}: every account is disabled or its credential cannot be decrypted`
          : `every usable silo account for extension ${author.extensionId} is waiting for the silo's retry-after hint`;
      return rejected(reason);
    }
    const { account, credential } = acquired;
    try {
      const attemptedAt = this.#clock.now();
      const extensionContext: ExtensionContext = {
        fetch: this.#fetch,
        signal: this.#signal,
        logger: this.#logger,
        avatarsEnabled: this.#avatarObserver.avatarsEnabled,
      };

      let result: AuthorProfileResult;
      try {
        result = await extension.fetchAuthorProfile(
          extensionContext,
          account.identity,
          author.authorNativeId,
          credential,
        );
      } catch (error) {
        return await this.#recordFailure(
          author,
          attemptedAt,
          trigger,
          error,
          credential,
          account,
        );
      }

      if (isUnavailable(result)) {
        return await this.#recordUnavailable(author, attemptedAt, trigger);
      }
      if (!isOkProfileResult(result)) {
        return await this.#recordFailure(
          author,
          attemptedAt,
          trigger,
          new Error('the extension returned an unexpected author profile result'),
          credential,
          account,
        );
      }

      const profile: AuthorProfile = result.profile;
      const values = authorProfileFromSnapshot(normalizedAuthorProfile(profile));
      // The one repository write path for profile text: latest values on the
      // author and changed fields copied into every live snapshot of that author,
      // with absent text clearing the field. A no-op for an unchanged profile.
      const applied = await this.#repo.applyAuthorProfile(authorId, values);
      // Avatar work is enqueued or replaced (or stale pending work cancelled)
      // before this call returns; downloading and uploading stay background work.
      const avatar = await this.#avatarObserver.observeAuthorAvatar(
        authorId,
        profile.avatar,
        account.id,
      );
      const now = this.#clock.now();
      const latest = (await this.#repo.getAuthor(authorId)) ?? applied.author;
      const updated = await this.#repo.setAuthorRefreshState(authorId, {
        ...latest.refresh,
        lastAttemptAt: attemptedAt,
        lastSuccessAt: now,
        nextDueAt: nextAuthorRefreshAt(now, this.#random),
        consecutiveFailures: 0,
        lastError: undefined,
        unavailableAt: undefined,
      });
      const avatarChanged = avatar.outcome === 'enqueued' || avatar.outcome === 'cancelled';
      const changed = applied.changed || avatarChanged;
      this.#logger.info('author refresh succeeded', {
        authorId: updated.id,
        extensionId: updated.extensionId,
        authorNativeId: updated.authorNativeId,
        authorIdentity: updated.authorIdentity,
        trigger,
        outcome: changed ? 'updated' : 'unchanged',
        updatedPages: applied.interactionsUpdated,
        avatarOutcome: avatar.outcome,
        nextDueAt: updated.refresh.nextDueAt?.toISOString() ?? null,
      });
      return this.#summary({
        ok: true,
        outcome: changed ? 'updated' : 'unchanged',
        trigger,
        author: updated,
        updatedPages: applied.interactionsUpdated,
        profileChanged: applied.changed,
        avatar,
      });
    } finally {
      acquired.release();
    }
  }

  async #recordUnavailable(
    author: AuthorRecord,
    attemptedAt: Date,
    trigger: AuthorRefreshTrigger,
  ): Promise<AuthorRefreshSummary> {
    const now = this.#clock.now();
    const latest = (await this.#repo.getAuthor(author.id)) ?? author;
    // Permanent absence keeps every stored snapshot: only the unavailable mark
    // and the stopped schedule are written. The backoff/failure state clears
    // because the silo gave a definitive answer.
    const updated = await this.#repo.setAuthorRefreshState(author.id, {
      lastAttemptAt: attemptedAt,
      ...(latest.refresh.lastSuccessAt === undefined
        ? {}
        : { lastSuccessAt: latest.refresh.lastSuccessAt }),
      consecutiveFailures: 0,
      unavailableAt: now,
    });
    const reason = 'the silo reports this author as unavailable';
    this.#logger.warn('author refresh marked the author unavailable', {
      authorId: updated.id,
      extensionId: updated.extensionId,
      authorNativeId: updated.authorNativeId,
      authorIdentity: updated.authorIdentity,
      trigger,
      unavailableAt: now.toISOString(),
    });
    return this.#summary({
      ok: false,
      outcome: 'unavailable',
      trigger,
      author: updated,
      updatedPages: 0,
      profileChanged: false,
      avatar: { outcome: 'skipped' },
      reason,
    });
  }

  async #recordFailure(
    author: AuthorRecord,
    attemptedAt: Date,
    trigger: AuthorRefreshTrigger,
    error: unknown,
    credential: string,
    account: SiloAccountRecord,
  ): Promise<AuthorRefreshSummary> {
    const now = this.#clock.now();
    const retryHint = retryAfterHintMs(error);
    if (retryHint !== undefined) {
      // A silo's retry-after hint is account-wide: every author refreshed
      // through this account waits, and the cooldown is persisted so a restart
      // keeps honouring the provider's limit.
      const current = (await this.#repo.getSiloAccount(account.id)) ?? account;
      const until = new Date(now.getTime() + retryHint);
      if (
        current.refreshRetryAfterAt === undefined ||
        current.refreshRetryAfterAt.getTime() < until.getTime()
      ) {
        await this.#repo.updateSiloAccount({ ...current, refreshRetryAfterAt: until });
        this.#logger.warn('silo account author refresh retry-after honoured', {
          siloAccountId: current.id,
          extensionId: current.extensionId,
          retryAfterMs: retryHint,
          refreshRetryAfterAt: until.toISOString(),
        });
      }
    }
    const latest = (await this.#repo.getAuthor(author.id)) ?? author;
    const failures = latest.refresh.consecutiveFailures + 1;
    const reason = scrubCredentialText(errorMessage(error), [credential]);
    const delay = Math.max(authorRefreshRetryDelayMs(failures), retryHint ?? 0);
    const nextDueAt = new Date(now.getTime() + delay);
    // A thrown error is a temporary failure: one minute, doubling, capped at
    // 24 hours, no attempt cap. An unavailable mark, once set, stays until a
    // success clears it; a transient failure does not revoke it.
    const updated = await this.#repo.setAuthorRefreshState(author.id, {
      ...latest.refresh,
      lastAttemptAt: attemptedAt,
      nextDueAt,
      consecutiveFailures: failures,
      lastError: reason,
    });
    this.#logger.warn('author refresh failed', {
      authorId: updated.id,
      extensionId: updated.extensionId,
      authorNativeId: updated.authorNativeId,
      authorIdentity: updated.authorIdentity,
      trigger,
      failures,
      nextDueAt: nextDueAt.toISOString(),
      reason,
    });
    return this.#summary({
      ok: false,
      outcome: 'failed',
      trigger,
      author: updated,
      updatedPages: 0,
      profileChanged: false,
      avatar: { outcome: 'skipped' },
      reason,
    });
  }

  /**
   * Every enabled account of the extension whose stored credential decrypts, in
   * connection order. Skipped accounts stay skipped: an undecryptable credential
   * is an account fault recorded on that account for the admin view.
   */
  async #usableAccounts(
    extensionId: string,
    accounts: readonly SiloAccountRecord[],
  ): Promise<UsableAuthorRefreshAccount[]> {
    const usable: UsableAuthorRefreshAccount[] = [];
    for (const account of accounts) {
      if (account.extensionId !== extensionId) continue;
      if (account.disabledAt !== undefined) continue;
      if (account.credentialError !== undefined) continue;
      if (account.credential === '') continue;
      try {
        usable.push({ account, credential: this.#cipher.decrypt(account.credential) });
      } catch (error) {
        if (!(error instanceof CredentialDecryptionError)) throw error;
        const latest = (await this.#repo.getSiloAccount(account.id)) ?? account;
        if (latest.credential === account.credential) {
          await this.#repo.updateSiloAccount({
            ...latest,
            credentialError: error.message,
          });
          this.#logger.warn('stored credential cannot be decrypted', {
            siloAccountId: account.id,
            extensionId: account.extensionId,
            reason: error.message,
          });
        }
      }
    }
    return usable;
  }

  /**
   * Reserve the earliest usable account that is neither cooling after a
   * retry-after hint nor already refreshing. All usable accounts of the
   * extension are candidates; a caller meeting every usable account busy waits
   * for one to finish before its own request is sent.
   */
  async #acquireAccount(
    extensionId: string,
  ): Promise<AccountAcquisition> {
    for (;;) {
      const usable = await this.#usableAccounts(
        extensionId,
        await this.#repo.listSiloAccounts(),
      );
      if (usable.length === 0) return { kind: 'none' };
      const now = this.#clock.now();
      const notCooling = usable.filter(({ account }) => !accountCooling(account, now));
      if (notCooling.length === 0) return { kind: 'cooling' };
      const free = notCooling.find(({ account }) => !this.#accountInFlight.has(account.id));
      if (free !== undefined) {
        let release!: () => void;
        const promise = new Promise<void>((resolve) => {
          release = resolve;
        });
        const reservation: AccountReservation = { promise, release };
        this.#accountInFlight.set(free.account.id, reservation);
        let released = false;
        return {
          kind: 'ok',
          account: free.account,
          credential: free.credential,
          release: () => {
            if (released) return;
            released = true;
            if (this.#accountInFlight.get(free.account.id) === reservation) {
              this.#accountInFlight.delete(free.account.id);
              reservation.release();
            }
          },
        };
      }
      const waits = notCooling
        .map(({ account }) => this.#accountInFlight.get(account.id)?.promise)
        .filter((wait): wait is Promise<void> => wait !== undefined);
      await Promise.race(waits);
    }
  }

  #summary(input: {
    readonly ok: boolean;
    readonly outcome: AuthorRefreshOutcome;
    readonly trigger: AuthorRefreshTrigger;
    readonly author: AuthorRecord;
    readonly updatedPages: number;
    readonly profileChanged: boolean;
    readonly avatar: AuthorAvatarObservation;
    readonly reason?: string;
  }): AuthorRefreshSummary {
    return {
      ok: input.ok,
      outcome: input.outcome,
      trigger: input.trigger,
      extensionId: input.author.extensionId,
      authorId: input.author.id,
      authorNativeId: input.author.authorNativeId,
      authorIdentity: input.author.authorIdentity,
      updatedPages: input.updatedPages,
      profileChanged: input.profileChanged,
      avatar: input.avatar,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      author: input.author,
    };
  }
}

/** The positive, finite retry-after hint of a silo error, when it carries one. */
function retryAfterHintMs(error: unknown): number | undefined {
  if (!(error instanceof SiloError)) return undefined;
  const hint = error.retryAfterMs;
  if (typeof hint !== 'number' || !Number.isFinite(hint) || hint <= 0) return undefined;
  return hint;
}

/** Due-time order for automatic refresh, with the stable author order as tie-break. */
function compareDueAuthors(left: AuthorRecord, right: AuthorRecord): number {
  const byDue =
    (left.refresh.nextDueAt?.getTime() ?? 0) - (right.refresh.nextDueAt?.getTime() ?? 0);
  return byDue !== 0 ? byDue : compareAuthors(left, right);
}

/** Whether an account is still inside a provider-requested refresh cooldown. */
function accountCooling(account: SiloAccountRecord, now: Date): boolean {
  return (
    account.refreshRetryAfterAt !== undefined &&
    account.refreshRetryAfterAt.getTime() > now.getTime()
  );
}

/**
 * The earliest instant an eligible author may be requested: the later of its
 * persisted due time (undefined on a forced pass) and the earliest cooldown
 * end among its usable accounts (undefined when no account is cooling).
 * Undefined means the author is ready now.
 */
function authorReadyAt(
  dueAt: Date | undefined,
  coolingUntil: Date | undefined,
): Date | undefined {
  if (dueAt === undefined) return coolingUntil;
  if (coolingUntil === undefined) return dueAt;
  return coolingUntil.getTime() > dueAt.getTime() ? coolingUntil : dueAt;
}

/**
 * The earliest retry-after end that delays the author. Any usable account
 * without a cooldown can serve the request now, so the delay is absent then;
 * with every account cooling, the earliest cooldown end wins.
 */
function earliestCooldownEnd(usable: readonly UsableAuthorRefreshAccount[]): Date | undefined {
  let earliest: Date | undefined;
  for (const { account } of usable) {
    const until = account.refreshRetryAfterAt;
    if (until === undefined) return undefined;
    if (earliest === undefined || until.getTime() < earliest.getTime()) earliest = until;
  }
  return earliest;
}

function positiveLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

function isUnavailable(result: unknown): boolean {
  return (
    typeof result === 'object' &&
    result !== null &&
    (result as { readonly kind?: unknown }).kind === 'unavailable'
  );
}

function isOkProfileResult(result: unknown): result is Extract<AuthorProfileResult, { kind: 'ok' }> {
  if (typeof result !== 'object' || result === null) return false;
  const candidate = result as { readonly kind?: unknown; readonly profile?: unknown };
  if (candidate.kind !== 'ok') return false;
  return typeof candidate.profile === 'object' && candidate.profile !== null;
}
