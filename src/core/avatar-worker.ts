import { setTimeout as delay } from 'node:timers/promises';

import type { Logger } from './logger.ts';
import { silentLogger } from './logger.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import { inspectAvatarImage } from './avatar.ts';
import type { AvatarMediaType } from './avatar.ts';
import type { AvatarUploader } from './avatar-storage.ts';
import { AvatarUploadError } from './avatar-storage.ts';
import { errorMessage } from './errors.ts';
import type { AvatarJobRecord, Repository } from '../repository/interface.ts';
import { NoSuchRecordError } from '../repository/errors.ts';
import type { Sleep } from '../scheduling/poll-scheduler.ts';

/**
 * Durable avatar work: upload validated bytes, retry transient failures without
 * an attempt cap, and discard work that a newer observation or a tombstone
 * superseded. The job queue persists the next attempt time, so a restart
 * resumes where the previous process left off.
 */

export const AVATAR_RETRY_BASE_MS = 5_000;
export const AVATAR_RETRY_MAX_MS = 30 * 60_000;
export const DEFAULT_AVATAR_IDLE_SLEEP_MS = 30_000;

/**
 * Delay before the attempt after `attempts` failures: 5s, 10s, 20s ... capped at
 * 30 minutes. There is no upper bound on `attempts`.
 */
export function avatarRetryDelayMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  // 2 ** 30 already dwarfs the cap; clamping the exponent keeps the product
  // finite however long an outage has lasted.
  return Math.min(AVATAR_RETRY_MAX_MS, AVATAR_RETRY_BASE_MS * 2 ** Math.min(exponent, 30));
}

export interface AvatarJobRunSummary {
  /** Uploads actually attempted in this pass. */
  readonly attempted: number;
  readonly succeeded: number;
  readonly failed: number;
  /** Jobs discarded as invalid, stale, or belonging to a missing interaction/account. */
  readonly discarded: number;
  /** Jobs left untouched (download work this build does not run, disabled accounts). */
  readonly skipped: number;
}

export interface RunAvatarJobsOptions {
  readonly repo: Repository;
  readonly uploader?: AvatarUploader;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly signal?: AbortSignal;
  /** Informed after a successful upload, so a caller can remember the public URL. */
  readonly onUploaded?: (contentHash: string, url: string) => void;
}

function emptySummary(): {
  attempted: number;
  succeeded: number;
  failed: number;
  discarded: number;
  skipped: number;
} {
  return { attempted: 0, succeeded: 0, failed: 0, discarded: 0, skipped: 0 };
}

/** One pass over every due job. */
export async function runAvatarJobs(options: RunAvatarJobsOptions): Promise<AvatarJobRunSummary> {
  const { repo, uploader, clock, logger } = options;
  const summary = emptySummary();
  const jobs = await repo.listDueAvatarJobs(clock.now());

  for (const job of jobs) {
    if (options.signal?.aborted === true) break;
    if (job.mode !== 'upload') {
      // Download work is owned by a later build. Skipping without touching the
      // row keeps the job durable and leaves the loop to its idle cadence.
      summary.skipped += 1;
      continue;
    }
    await processUploadJob(job, {
      repo,
      uploader,
      clock,
      logger,
      summary,
      ...(options.onUploaded === undefined ? {} : { onUploaded: options.onUploaded }),
    });
  }

  return summary;
}

async function processUploadJob(
  job: AvatarJobRecord,
  context: {
    readonly repo: Repository;
    readonly uploader?: AvatarUploader;
    readonly clock: Clock;
    readonly logger: Logger;
    readonly summary: ReturnType<typeof emptySummary>;
    readonly onUploaded?: (contentHash: string, url: string) => void;
  },
): Promise<void> {
  const { repo, uploader, clock, logger, summary, onUploaded } = context;

  // The job row must still be the one this pass listed; a replaced or deleted
  // job means the snapshot moved on.
  const current = await repo.getAvatarJob(job.interactionId);
  if (current === undefined || current.id !== job.id) {
    logger.info('avatar upload discarded as stale', {
      jobId: job.id,
      interactionId: job.interactionId,
      mode: job.mode,
      reason: 'the job was replaced or deleted before its attempt started',
    });
    summary.discarded += 1;
    return;
  }

  const interaction = await repo.getInteraction(job.interactionId);
  if (interaction === undefined) {
    // SQLite cascades this; the in-memory store is cleaned up here.
    await repo.deleteAvatarJob(job.id);
    logger.warn('avatar permanently discarded', {
      jobId: job.id,
      interactionId: job.interactionId,
      mode: job.mode,
      reason: 'the interaction no longer exists',
    });
    summary.discarded += 1;
    return;
  }

  const account = await repo.getSiloAccount(interaction.siloAccountId);
  if (account === undefined) {
    await repo.deleteAvatarJob(job.id);
    logger.warn('avatar permanently discarded', {
      jobId: job.id,
      interactionId: job.interactionId,
      mode: job.mode,
      reason: 'the silo account no longer exists',
    });
    summary.discarded += 1;
    return;
  }

  // A disconnected, disabled, or undecryptable account leaves its jobs
  // untouched for a later connection; the row keeps its attempt state.
  if (
    account.disabledAt !== undefined ||
    account.credentialError !== undefined ||
    account.credential === ''
  ) {
    summary.skipped += 1;
    return;
  }

  if (interaction.kind === 'own-post' || interaction.avatarVersion !== job.snapshotVersion) {
    await repo.deleteAvatarJob(job.id);
    logger.info('avatar job discarded as stale', {
      jobId: job.id,
      interactionId: job.interactionId,
      mode: job.mode,
      jobVersion: job.snapshotVersion,
      currentVersion: interaction.avatarVersion,
      reason: 'a newer observation superseded this job',
    });
    summary.discarded += 1;
    return;
  }

  if (uploader === undefined) {
    // No storage configured means the pipeline creates no jobs; a stray job is
    // left untouched rather than guessed at.
    summary.skipped += 1;
    return;
  }

  if (
    job.bytes === undefined ||
    job.mediaType === undefined ||
    job.contentHash === undefined
  ) {
    await repo.deleteAvatarJob(job.id);
    logger.warn('avatar permanently discarded', {
      jobId: job.id,
      interactionId: job.interactionId,
      mode: job.mode,
      reason: 'missing-upload-data',
      detail: 'the upload job does not carry bytes, a media type, and a content hash',
    });
    summary.discarded += 1;
    return;
  }

  const inspection = inspectAvatarImage(job.bytes, job.mediaType);
  if (
    !inspection.ok ||
    inspection.avatar.mediaType !== job.mediaType ||
    inspection.avatar.contentHash !== job.contentHash
  ) {
    await repo.deleteAvatarJob(job.id);
    logger.warn('avatar permanently discarded', {
      jobId: job.id,
      interactionId: job.interactionId,
      mode: job.mode,
      ...(inspection.ok
        ? { reason: 'content-mismatch', detail: 'the job bytes do not match its recorded hash or media type' }
        : { reason: inspection.reason, detail: inspection.detail }),
    });
    summary.discarded += 1;
    return;
  }

  const attempts = job.attempts + 1;
  const now = clock.now();
  logger.info('avatar upload attempted', {
    jobId: job.id,
    interactionId: job.interactionId,
    siloAccountId: interaction.siloAccountId,
    mode: 'upload',
    attempt: attempts,
    snapshotVersion: job.snapshotVersion,
    contentHash: job.contentHash,
    contentType: inspection.avatar.mediaType,
  });
  summary.attempted += 1;

  try {
    const result = await uploader.upload({
      bytes: job.bytes,
      mediaType: inspection.avatar.mediaType,
      key: inspection.avatar.key,
      contentHash: job.contentHash,
    });

    // The upload is asynchronous and a newer observation or a tombstone could
    // have replaced the job while it was in flight. Only the still-current job
    // for the still-current snapshot may write the URL.
    const latestJob = await repo.getAvatarJob(job.interactionId);
    const latestInteraction = await repo.getInteraction(job.interactionId);
    if (
      latestJob === undefined ||
      latestJob.id !== job.id ||
      latestInteraction === undefined ||
      latestInteraction.avatarVersion !== job.snapshotVersion
    ) {
      logger.info('avatar upload completion discarded as stale', {
        jobId: job.id,
        interactionId: job.interactionId,
        mode: 'upload',
        attempt: attempts,
        snapshotVersion: job.snapshotVersion,
        currentJobId: latestJob?.id ?? null,
        currentVersion: latestInteraction?.avatarVersion ?? null,
        reason: 'the interaction snapshot moved on while the upload was in flight',
      });
      summary.discarded += 1;
      return;
    }

    await repo.updateInteraction({ ...latestInteraction, authorAvatarUrl: result.url });
    await repo.deleteAvatarJob(job.id);
    onUploaded?.(job.contentHash, result.url);
    summary.succeeded += 1;
    logger.info('avatar upload recovered', {
      jobId: job.id,
      interactionId: job.interactionId,
      siloAccountId: interaction.siloAccountId,
      mode: 'upload',
      attempt: attempts,
      snapshotVersion: job.snapshotVersion,
      contentHash: job.contentHash,
      authorAvatarUrl: result.url,
    });
  } catch (error) {
    if (error instanceof NoSuchRecordError) {
      // The interaction or job vanished under the attempt (tombstone/replace).
      logger.info('avatar upload completion discarded as stale', {
        jobId: job.id,
        interactionId: job.interactionId,
        mode: 'upload',
        attempt: attempts,
        reason: 'the job or interaction was removed while the upload was in flight',
      });
      summary.discarded += 1;
      return;
    }

    const message = sanitizeFailureMessage(error);
    const nextAttemptAt = new Date(now.getTime() + avatarRetryDelayMs(attempts));
    const failedJob: AvatarJobRecord = {
      ...job,
      attempts,
      lastError: message,
      nextAttemptAt,
      updatedAt: now,
    };
    try {
      await repo.updateAvatarJob(failedJob);
    } catch (updateError) {
      if (updateError instanceof NoSuchRecordError) {
        logger.info('avatar upload completion discarded as stale', {
          jobId: job.id,
          interactionId: job.interactionId,
          mode: 'upload',
          attempt: attempts,
          reason: 'the job was replaced or deleted while the upload was in flight',
        });
        summary.discarded += 1;
        return;
      }
      throw updateError;
    }
    summary.failed += 1;
    logger.warn('avatar upload failed', {
      jobId: job.id,
      interactionId: job.interactionId,
      siloAccountId: interaction.siloAccountId,
      mode: 'upload',
      attempt: attempts,
      ...(error instanceof AvatarUploadError && error.status !== undefined
        ? { status: error.status }
        : {}),
      ...(error instanceof AvatarUploadError && error.code !== undefined
        ? { code: error.code }
        : {}),
      error: message,
      nextAttemptAt: nextAttemptAt.toISOString(),
    });
  }
}

/** Best-effort scrub of anything credential-shaped from a thrown failure. */
function sanitizeFailureMessage(error: unknown): string {
  let message = error instanceof AvatarUploadError ? error.message : errorMessage(error);
  message = message
    .replace(/authorization\s*[:=]\s*[^\r\n]+/gi, 'authorization: [redacted]')
    .replace(/Credential=[^,\s]+/gi, 'Credential=[redacted]')
    .replace(/Signature=[0-9a-f]+/gi, 'Signature=[redacted]');
  if (message.length > 500) message = `${message.slice(0, 500)}…`;
  return message === '' ? 'the upload failed without a message' : message;
}

// -- the background loop -----------------------------------------------------

export interface AvatarWorkerOptions {
  readonly repo: Repository;
  readonly uploader?: AvatarUploader;
  readonly clock?: Clock;
  readonly logger?: Logger;
  /** Aborted on service shutdown. */
  readonly signal?: AbortSignal;
  /** Upper bound on how long the loop sleeps between checks. */
  readonly idleSleepMs?: number;
  readonly sleep?: Sleep;
}

/**
 * The background loop that starts and stops with the service. `wake()` cuts a
 * sleep short for newly enqueued work; startup runs a pass immediately, so due
 * jobs persisted by a previous process resume without a new poll.
 */
export class AvatarWorker {
  readonly #repo: Repository;
  readonly #uploader: AvatarUploader | undefined;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #shutdown: AbortSignal | undefined;
  readonly #idleSleepMs: number;
  readonly #sleep: Sleep;
  #running = false;
  #stopped: AbortController | undefined;
  #loop: Promise<void> | undefined;
  #wakeController: AbortController | undefined;
  #wakeRequested = false;

  constructor(options: AvatarWorkerOptions) {
    this.#repo = options.repo;
    this.#uploader = options.uploader;
    this.#clock = options.clock ?? systemClock;
    this.#logger = options.logger ?? silentLogger;
    this.#shutdown = options.signal;
    this.#idleSleepMs = options.idleSleepMs ?? DEFAULT_AVATAR_IDLE_SLEEP_MS;
    this.#sleep = options.sleep ?? abortableSleep;
    options.signal?.addEventListener('abort', () => void this.stop(), { once: true });
  }

  /** One pass over due jobs, exposed so a caller can drive it directly. */
  runOnce(): Promise<AvatarJobRunSummary> {
    return runAvatarJobs({
      repo: this.#repo,
      uploader: this.#uploader,
      clock: this.#clock,
      logger: this.#logger,
      ...(this.#shutdown === undefined ? {} : { signal: this.#shutdown }),
    });
  }

  start(): void {
    if (this.#running || this.#shutdown?.aborted === true) return;
    this.#running = true;
    this.#stopped = new AbortController();
    this.#loop = this.#run(this.#stopped.signal);
  }

  wake(): void {
    this.#wakeRequested = true;
    this.#wakeController?.abort();
  }

  async stop(): Promise<void> {
    this.#running = false;
    this.#stopped?.abort();
    await this.#loop;
    this.#loop = undefined;
  }

  async #run(stopping: AbortSignal): Promise<void> {
    while (this.#running) {
      this.#wakeRequested = false;
      let waitMs = this.#idleSleepMs;
      try {
        await this.runOnce();
        const next = await this.#repo.nextAvatarJobAt();
        if (next !== undefined) {
          const delta = next.getTime() - this.#clock.now().getTime();
          // A job already in the past that this pass intentionally skipped
          // (download mode, disabled account) waits on the idle cadence so the
          // loop never spins.
          waitMs = delta <= 0 ? this.#idleSleepMs : Math.min(delta, this.#idleSleepMs);
        }
      } catch (error) {
        this.#logger.error('an avatar pass failed', { error: errorMessage(error) });
      }
      if (!this.#running) break;
      if (this.#wakeRequested) continue;
      const wake = new AbortController();
      this.#wakeController = wake;
      try {
        await this.#sleep(waitMs, AbortSignal.any([stopping, wake.signal]));
      } finally {
        this.#wakeController = undefined;
      }
    }
  }
}

const abortableSleep: Sleep = async (ms, signal) => {
  try {
    await delay(ms, undefined, { signal });
  } catch {
    // The wait was interrupted, which is what stopping or waking looks like.
  }
};

// Re-exported so the pipeline and tests share one spelling of the job type.
export type { AvatarMediaType };
