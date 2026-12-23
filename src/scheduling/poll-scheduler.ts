import type { Clock } from '../core/clock.ts';
import { systemClock } from '../core/clock.ts';
import { CredentialDecryptionError } from '../core/credential-cipher.ts';
import { errorMessage } from '../core/errors.ts';
import type { Logger } from '../core/logger.ts';
import { silentLogger } from '../core/logger.ts';
import type { CoreServices } from '../core/services.ts';
import { SiloError } from '../extension/interface.ts';
import type { AnyExtension, ExtensionRegistry } from '../extension/registry.ts';
import type { Repository, SiloAccountRecord } from '../repository/interface.ts';
import type { CadencePolicy, PollSignal } from './cadence.ts';
import {
  defaultCadencePolicy,
  intervalAfter,
  jitteredInterval,
  nextRunAt,
  usableBounds,
} from './cadence.ts';
import type {
  ScheduledLoopStatus,
  ScheduledLoopWakeOptions,
  WaitUntil,
} from './scheduled-loop.ts';
import { ScheduledLoop } from './scheduled-loop.ts';

/**
 * When each silo account is polled next.
 *
 * The extension declares the bounds; the policy between them is the core's
 * (ADR-0008). This is the core half: it decides the interval from what the last
 * poll turned out to be, writes the account's next run, and skips an account
 * that is already being polled. The poll itself is handed in, so the cadence is
 * testable without a silo and the pipeline stays unaware that anything schedules
 * it.
 *
 * What survives a restart is the account's `nextPollAt`, not this object: a
 * newly started process polls when the store says to, not when it happens to
 * boot.
 */

/**
 * What one poll of one account answered. `Pipeline.recordPoll` returns this and
 * more; the scheduler asks only for the two counts the cadence turns on, so it
 * has no dependency on the pipeline that drives it.
 */
export interface PollOutcome {
  readonly created: number;
  readonly updated: number;
}

/** One poll of one account. The pipeline's `recordPoll` is the shipped one. */
export type PollAccount = (siloAccountId: string) => Promise<PollOutcome>;

/**
 * What one attempt turned out to be: the signal it acted on, in the same words,
 * `disabled` when the silo refused the credential, or `credential-error` when
 * the stored credential could not be decrypted and must be entered again.
 */
export type PollRunOutcome = PollSignal['kind'] | 'disabled' | 'credential-error';

/** One attempted account, as the caller sees it. */
export interface PollRun {
  readonly siloAccountId: string;
  readonly outcome: PollRunOutcome;
}

/** One pass over the store: what was attempted, what was left to another pass, what is next. */
export interface TickReport {
  readonly runs: readonly PollRun[];
  /** Accounts selected by this pass that another pass was already polling. */
  readonly skippedInFlight: readonly string[];
  /**
   * The earliest run the store now holds for a registered extension's pollable
   * account, or absent when nothing is scheduled.
   */
  readonly nextDueAt?: Date;
}

/** Options for one poll tick. A bare tick is ordinary and respects `nextPollAt`. */
export interface PollTickOptions {
  /** Poll every enabled, credential-valid account regardless of its next poll time. */
  readonly force?: boolean;
}

export interface PollSchedulerOptions extends CoreServices {
  readonly registry: ExtensionRegistry;
  readonly poll: PollAccount;
  readonly policy?: CadencePolicy;
  /** The source of jitter. Defaults to `Math.random`. */
  readonly random?: () => number;
  /** The longest the loop waits, including when nothing is scheduled. */
  readonly idleSleepMs?: number;
  /** How the loop waits. Defaults to the Croner one-shot timer. */
  readonly waitUntil?: WaitUntil;
}

/** The longest the poll loop waits between checks when nothing else is configured. */
export const DEFAULT_POLL_IDLE_SLEEP_MS = 30_000;

export class PollScheduler {
  readonly #repo: Repository;
  readonly #registry: ExtensionRegistry;
  readonly #poll: PollAccount;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #policy: CadencePolicy;
  readonly #random: () => number;
  readonly #idleSleepMs: number;
  readonly #loop: ScheduledLoop;

  /** Accounts being polled right now, so one account never has two polls in flight. */
  readonly #inFlight = new Set<string>();

  constructor(options: PollSchedulerOptions) {
    this.#repo = options.repo;
    this.#registry = options.registry;
    this.#poll = options.poll;
    this.#clock = options.clock ?? systemClock;
    this.#logger = options.logger ?? silentLogger;
    this.#policy = options.policy ?? defaultCadencePolicy;
    this.#random = options.random ?? Math.random;
    this.#idleSleepMs = options.idleSleepMs ?? DEFAULT_POLL_IDLE_SLEEP_MS;
    this.#loop = new ScheduledLoop({
      run: (context) => this.tick(this.#clock.now(), { force: context.force }),
      nextDueAt: () => this.nextDueAt(),
      intervalMs: this.#idleSleepMs,
      failureMessage: 'the poll loop could not complete a pass',
      clock: this.#clock,
      logger: this.#logger,
      signal: options.signal,
      waitUntil: options.waitUntil,
    });
  }

  /**
   * Poll every account selected by this pass, once. An ordinary pass selects
   * only due accounts; a forced pass selects every enabled account without a
   * credential error, ignoring `nextPollAt`. Disabled and credential-error
   * accounts never poll; accounts whose extension is not registered are skipped
   * in either pass, and an account already in flight is skipped either way.
   */
  async tick(
    now: Date = this.#clock.now(),
    options: PollTickOptions = {},
  ): Promise<TickReport> {
    const accounts = await this.#repo.listSiloAccounts();
    const selected = accounts
      .filter((account) => this.#registry.get(account.extensionId) !== undefined)
      .filter((account) =>
        options.force === true ? isPollable(account) : isDue(account, now),
      );
    const ready = selected.filter((account) => !this.#inFlight.has(account.id));
    const skippedInFlight = selected
      .filter((account) => this.#inFlight.has(account.id))
      .map((account) => account.id);

    // Reserved before anything is awaited, so a second pass over the same store
    // sees the account as taken rather than starting a poll beside this one.
    for (const account of ready) {
      this.#inFlight.add(account.id);
    }

    // Started together rather than one after another: a silo that long-polls
    // would otherwise hold up every other account's turn.
    const runs = await Promise.all(
      ready.map((account) =>
        this.#attempt(account, now).finally(() => this.#inFlight.delete(account.id)),
      ),
    );

    const after = await this.#repo.listSiloAccounts();
    return { runs, skippedInFlight, nextDueAt: earliestRun(after, this.#registry) };
  }

  /** Start the loop. Starting a started loop does nothing. */
  start(): void {
    this.#loop.start();
  }

  /**
   * Ask the loop to look at the store now instead of waiting out its current
   * wait. Called after an account is connected or disconnected so a fresh
   * grant becomes due without waiting for the idle ceiling.
   */
  wake(options?: ScheduledLoopWakeOptions): void {
    this.#loop.wake(options);
  }

  /** The loop's observable runtime state. */
  status(): ScheduledLoopStatus {
    return this.#loop.status();
  }

  /**
   * The earliest `nextPollAt` among registered extensions' enabled,
   * credential-valid accounts: the persisted business due time the Tasks tab
   * reports. Accounts of unregistered extensions are ignored.
   */
  async nextDueAt(): Promise<Date | undefined> {
    return earliestRun(await this.#repo.listSiloAccounts(), this.#registry);
  }

  /** Stop the loop and let any pass already under way finish. */
  async stop(): Promise<void> {
    await this.#loop.stop();
  }

  /** One account's turn: poll it, then write down when it is next due. */
  async #attempt(account: SiloAccountRecord, now: Date): Promise<PollRun> {
    const extension = this.#extension(account.extensionId);
    const bounds = usableBounds(extension.pollBounds, extension.id);

    let signal: PollSignal;
    try {
      const polled = await this.#poll(account.id);
      signal =
        polled.created + polled.updated === 0 ? { kind: 'quiet' } : { kind: 'new-interactions' };
    } catch (error) {
      if (error instanceof CredentialDecryptionError) {
        // The stored credential cannot be decrypted under the current key. It
        // is this account's fault alone: record the reason on the account, stop
        // polling it, and leave every other account's schedule alone.
        const current = await this.#repo.getSiloAccount(account.id);
        if (current !== undefined && current.credentialError === undefined) {
          // The shipped poll pipeline already records its own decryption
          // faults; this covers a poll adapter that only throws the typed error.
          await this.#repo.updateSiloAccount({ ...current, credentialError: error.message });
          this.#logger.warn('silo account needs its credential entered again', {
            siloAccountId: account.id,
            extensionId: extension.id,
            identity: account.identity.accountId,
            reason: error.message,
          });
        }
        return { siloAccountId: account.id, outcome: 'credential-error' };
      }
      const disposition = extension.classifyError(error);
      if (disposition === 'disable') {
        // The silo refused the credential: no interval makes this poll succeed,
        // so the account stops being polled until someone connects it again.
        await this.#update(account, { disabledAt: now, disabledReason: errorMessage(error) });
        this.#logger.warn('silo account disabled', {
          siloAccountId: account.id,
          extensionId: extension.id,
          identity: account.identity.accountId,
          error: String(error),
        });
        return { siloAccountId: account.id, outcome: 'disabled' };
      }
      signal =
        disposition === 'rateLimited'
          ? { kind: 'rate-limited', retryAfterMs: retryHintMs(error) }
          : { kind: 'failed', worthRetrying: disposition === 'transient' };
      this.#logger.warn('poll failed', {
        siloAccountId: account.id,
        extensionId: extension.id,
        identity: account.identity.accountId,
        disposition,
        error: String(error),
      });
    }

    const intervalMs = intervalAfter(
      bounds,
      account.pollIntervalMs,
      signal,
      this.#policy,
      extension.pollingMode,
    );
    // Measured from the end of the poll when that is later than the moment the
    // pass read the clock, so a poll slower than its own interval does not come
    // back to back with the next one.
    const from = later(now, this.#clock.now());
    const nextPollAt = nextRunAt(
      from,
      jitteredInterval(
        intervalMs,
        bounds,
        this.#random,
        this.#policy,
        // A rate limit's hint is the earliest the silo can be asked again.
        signal.kind === 'rate-limited' ? signal.retryAfterMs : undefined,
      ),
    );
    const scheduled = await this.#update(account, { pollIntervalMs: intervalMs, nextPollAt });

    this.#logger.info('poll scheduled', {
      siloAccountId: account.id,
      extensionId: extension.id,
      identity: account.identity.accountId,
      outcome: signal.kind,
      previousIntervalMs: account.pollIntervalMs,
      intervalMs,
      nextPollAt: scheduled.nextPollAt?.toISOString(),
    });
    return { siloAccountId: account.id, outcome: signal.kind };
  }

  /**
   * Write cadence onto the record as the poll left it.
   *
   * Read back first, never merged onto the copy this pass started with: the poll
   * has just written the cursor and the last-poll time, and writing a stale copy
   * of the row would undo that.
   */
  async #update(
    account: SiloAccountRecord,
    fields: Partial<SiloAccountRecord>,
  ): Promise<SiloAccountRecord> {
    const current = (await this.#repo.getSiloAccount(account.id)) ?? account;
    const updated = { ...current, ...fields };
    await this.#repo.updateSiloAccount(updated);
    return updated;
  }

  #extension(id: string): AnyExtension {
    const extension = this.#registry.get(id);
    if (extension === undefined) {
      throw new Error(`no extension registered: ${id}`);
    }
    return extension;
  }
}

/** An account is due when it is enabled and its scheduled time has arrived. */
function isDue(account: SiloAccountRecord, now: Date): boolean {
  if (!isPollable(account)) {
    return false;
  }
  // No scheduled time means "now": that is a newly connected account, or one
  // connected by a build from before there was a scheduler.
  return account.nextPollAt === undefined || account.nextPollAt.getTime() <= now.getTime();
}

/**
 * A disabled account, or one whose stored credential needs entering again, is
 * out of the rotation until someone connects it again.
 */
function isPollable(account: SiloAccountRecord): boolean {
  return account.disabledAt === undefined && account.credentialError === undefined;
}

function earliestRun(
  accounts: readonly SiloAccountRecord[],
  registry: ExtensionRegistry,
): Date | undefined {
  const scheduled = accounts
    .filter(
      (account) =>
        registry.get(account.extensionId) !== undefined && isPollable(account),
    )
    .map((account) => account.nextPollAt?.getTime())
    .filter((at): at is number => at !== undefined);

  return scheduled.length === 0 ? undefined : new Date(Math.min(...scheduled));
}

function later(left: Date, right: Date): Date {
  return left.getTime() >= right.getTime() ? left : right;
}

/** The silo's own retry hint, when the error it raised carried one. */
function retryHintMs(error: unknown): number | undefined {
  return error instanceof SiloError ? error.retryAfterMs : undefined;
}
