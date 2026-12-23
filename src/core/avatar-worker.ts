import type { Logger } from './logger.ts';
import { silentLogger } from './logger.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import { inspectAvatarImage } from './avatar.ts';
import type { AvatarMediaType } from './avatar.ts';
import type { AvatarUploader } from './avatar-storage.ts';
import { AvatarUploadError } from './avatar-storage.ts';
import { scrubCredentialText } from './avatar-redaction.ts';
import type { CredentialCipher } from './credential-cipher.ts';
import { CredentialDecryptionError } from './credential-cipher.ts';
import { errorMessage } from './errors.ts';
import type { ExtensionContext, DeferredAvatarResult } from '../extension/interface.ts';
import type { ExtensionRegistry } from '../extension/registry.ts';
import type {
  AuthorRecord,
  AvatarJobRecord,
  Repository,
  SiloAccountRecord,
} from '../repository/interface.ts';
import { NoSuchRecordError } from '../repository/errors.ts';
import type {
  ScheduledLoopStatus,
  ScheduledLoopWakeOptions,
  WaitUntil,
} from '../scheduling/scheduled-loop.ts';
import { ScheduledLoop } from '../scheduling/scheduled-loop.ts';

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
  /** Job attempts actually made in this pass (downloads and uploads). */
  readonly attempted: number;
  readonly succeeded: number;
  readonly failed: number;
  /** Jobs discarded as invalid, stale, or belonging to a missing interaction/account. */
  readonly discarded: number;
  /**
   * Jobs left untouched (unregistered extensions, disabled or undecryptable
   * accounts, no storage configured).
   */
  readonly skipped: number;
}

/** Options for one avatar pass. A bare pass is ordinary and respects `nextAttemptAt`. */
export interface AvatarPassOptions {
  /** Process every queued avatar job regardless of its next attempt time. */
  readonly force?: boolean;
}

export interface RunAvatarJobsOptions extends AvatarPassOptions {
  readonly repo: Repository;
  readonly uploader?: AvatarUploader;
  /** Resolves the extension that can run a deferred avatar download. */
  readonly registry?: ExtensionRegistry;
  /** Decrypts the account's current credential for a deferred download. */
  readonly credentialCipher?: CredentialCipher;
  /** The instrumented client handed to the extension's deferred operation. */
  readonly fetch?: typeof globalThis.fetch;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly signal?: AbortSignal;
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

/** One pass over every due job, or over every queued job when forced. */
export async function runAvatarJobs(options: RunAvatarJobsOptions): Promise<AvatarJobRunSummary> {
  const { repo, uploader, clock, logger } = options;
  const summary = emptySummary();
  const jobs =
    options.force === true
      ? await repo.listAllAvatarJobs()
      : await repo.listDueAvatarJobs(clock.now());

  const passContext: PassContext = {
    repo,
    uploader,
    clock,
    logger,
    summary,
    ...(options.registry === undefined ? {} : { registry: options.registry }),
    ...(options.credentialCipher === undefined
      ? {}
      : { credentialCipher: options.credentialCipher }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };

  for (const job of jobs) {
    if (options.signal?.aborted === true) break;
    if (job.mode === 'download') {
      const uploadJob = await processDownloadJob(job, passContext);
      // A successful download becomes the same job in upload mode; process it
      // in this pass so recovery is not left to the next wake-up.
      if (uploadJob !== undefined) await processUploadJob(uploadJob, passContext);
      continue;
    }
    await processUploadJob(job, passContext);
  }

  return summary;
}

interface PassContext {
  readonly repo: Repository;
  readonly uploader?: AvatarUploader;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly summary: ReturnType<typeof emptySummary>;
  readonly registry?: ExtensionRegistry;
  readonly credentialCipher?: CredentialCipher;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
}

interface CurrentJobContext {
  readonly author: AuthorRecord;
  readonly account: SiloAccountRecord;
  readonly uploader: AvatarUploader;
}

/**
 * The guard shared by both job kinds: the job must still be the one this pass
 * listed, its author must still exist with at least one live source page, the
 * author avatar version must still be current, a usable silo account of the
 * extension must exist, and avatar storage must be configured. Returns
 * undefined when the caller should stop without doing more work; the skip or
 * discard has already been counted and logged.
 */
async function loadCurrentJobContext(
  job: AvatarJobRecord,
  context: PassContext,
): Promise<CurrentJobContext | undefined> {
  const { repo, uploader, logger, summary } = context;

  // The job row must still be the one this pass listed; a replaced or deleted
  // job means the snapshot moved on.
  const current = await repo.getAvatarJob(job.authorId);
  if (current === undefined || current.id !== job.id) {
    logger.info(`avatar ${job.mode} discarded as stale`, {
      jobId: job.id,
      authorId: job.authorId,
      mode: job.mode,
      reason: 'the job was replaced or deleted before its attempt started',
    });
    summary.discarded += 1;
    return undefined;
  }

  const author = await repo.getAuthor(job.authorId);
  if (author === undefined) {
    await repo.deleteAvatarJob(job.id);
    logger.warn('avatar permanently discarded', {
      jobId: job.id,
      authorId: job.authorId,
      mode: job.mode,
      reason: 'the author no longer exists',
    });
    summary.discarded += 1;
    return undefined;
  }

  if (author.avatarVersion !== job.snapshotVersion) {
    await repo.deleteAvatarJob(job.id);
    logger.info('avatar job discarded as stale', {
      jobId: job.id,
      authorId: job.authorId,
      mode: job.mode,
      jobVersion: job.snapshotVersion,
      currentVersion: author.avatarVersion,
      reason: 'a newer observation superseded this job',
    });
    summary.discarded += 1;
    return undefined;
  }

  if (!(await repo.authorHasLiveSourcePage(author.id))) {
    await repo.deleteAvatarJob(job.id);
    logger.info('avatar job discarded as stale', {
      jobId: job.id,
      authorId: job.authorId,
      mode: job.mode,
      jobVersion: job.snapshotVersion,
      reason: 'the author has no live source page',
    });
    summary.discarded += 1;
    return undefined;
  }

  // Every silo account of the extension is a candidate; prefer the earliest
  // usable one. A disabled or undecryptable account leaves its jobs untouched
  // for a later connection, while another usable account may still run them.
  const accounts = (await repo.listSiloAccounts()).filter(
    (candidate) => candidate.extensionId === author.extensionId,
  );
  if (accounts.length === 0) {
    await repo.deleteAvatarJob(job.id);
    logger.warn('avatar permanently discarded', {
      jobId: job.id,
      authorId: job.authorId,
      mode: job.mode,
      reason: 'the silo account no longer exists',
    });
    summary.discarded += 1;
    return undefined;
  }
  const account = accounts.find(
    (candidate) =>
      candidate.disabledAt === undefined &&
      candidate.credentialError === undefined &&
      candidate.credential !== '',
  );
  if (account === undefined) {
    summary.skipped += 1;
    return undefined;
  }

  // A disabled or absent extension keeps its durable avatar job untouched for a
  // later start that registers it again. Only an extension present in this
  // start's registry can reach the download capability check below, where a
  // missing capability keeps its permanent-discard meaning.
  if (context.registry !== undefined && context.registry.get(account.extensionId) === undefined) {
    summary.skipped += 1;
    return undefined;
  }

  if (uploader === undefined) {
    // No storage configured means the pipeline creates no jobs; a stray job is
    // left untouched rather than guessed at.
    summary.skipped += 1;
    return undefined;
  }

  return { author, account, uploader };
}

/**
 * One attempt at a deferred download. Returns the in-place upload job on a
 * valid image, or undefined when the job was skipped, retried or discarded.
 */
async function processDownloadJob(
  job: AvatarJobRecord,
  context: PassContext,
): Promise<AvatarJobRecord | undefined> {
  const { repo, clock, logger, summary, registry, credentialCipher } = context;
  const ready = await loadCurrentJobContext(job, context);
  if (ready === undefined) return undefined;
  const { author, account, uploader } = ready;

  if (typeof job.descriptor !== 'string' || job.descriptor.trim() === '') {
    await repo.deleteAvatarJob(job.id);
    logger.warn('avatar permanently discarded', {
      jobId: job.id,
      authorId: job.authorId,
      mode: job.mode,
      reason: 'invalid-descriptor',
      detail: 'the download job does not carry a usable descriptor',
    });
    summary.discarded += 1;
    return undefined;
  }

  if (registry === undefined || credentialCipher === undefined) {
    // Without the core collaborators a download cannot be attempted; keep the
    // durable row for a runner that has them.
    summary.skipped += 1;
    return undefined;
  }

  const extension = registry.get(account.extensionId);
  if (extension === undefined) {
    // The extension is absent from this start's registry; keep the durable job
    // so a later start that registers it resumes the work.
    summary.skipped += 1;
    return undefined;
  }
  if (extension.fetchAvatar === undefined) {
    await repo.deleteAvatarJob(job.id);
    logger.warn('avatar permanently discarded', {
      jobId: job.id,
      authorId: job.authorId,
      siloAccountId: account.id,
      mode: job.mode,
      reason: 'the silo extension has no deferred avatar operation',
    });
    summary.discarded += 1;
    return undefined;
  }

  // The credential is decrypted afresh from the account on every attempt, so
  // a reconnect while work was paused uses the new credential immediately.
  const credential = await decryptCurrentCredential(
    credentialCipher,
    account,
    repo,
    logger,
  );
  if (credential === undefined) {
    summary.skipped += 1;
    return undefined;
  }

  const attempts = job.attempts + 1;
  const now = clock.now();
  logger.info('avatar download attempted', {
    jobId: job.id,
    authorId: job.authorId,
    siloAccountId: account.id,
    mode: 'download',
    attempt: attempts,
    snapshotVersion: job.snapshotVersion,
  });
  summary.attempted += 1;

  const fetchImpl: typeof globalThis.fetch =
    context.fetch ??
    (async () => {
      throw new Error('no HTTP client is wired up for avatar downloads');
    });
  const extensionContext: ExtensionContext = {
    fetch: fetchImpl,
    signal: context.signal ?? new AbortController().signal,
    logger,
    avatarsEnabled: uploader !== undefined,
  };

  let result: DeferredAvatarResult;
  try {
    result = await extension.fetchAvatar(
      extensionContext,
      account.identity,
      author.authorIdentity,
      job.descriptor,
      credential,
    );
  } catch (error) {
    await recordDownloadFailure({
      context,
      job,
      accountId: account.id,
      error,
      credential,
      attempts,
      now,
    });
    return undefined;
  }

  const resultKind =
    typeof result === 'object' && result !== null
      ? (result as { readonly kind?: unknown }).kind
      : undefined;
  if (resultKind === 'unavailable') {
    await repo.deleteAvatarJob(job.id);
    logger.warn('avatar permanently discarded', {
      jobId: job.id,
      authorId: job.authorId,
      siloAccountId: account.id,
      mode: 'download',
      attempt: attempts,
      reason: 'the extension reported the avatar unavailable',
    });
    summary.discarded += 1;
    return undefined;
  }
  if (resultKind !== 'bytes') {
    await repo.deleteAvatarJob(job.id);
    logger.warn('avatar permanently discarded', {
      jobId: job.id,
      authorId: job.authorId,
      siloAccountId: account.id,
      mode: 'download',
      attempt: attempts,
      reason: 'unexpected-result',
      detail: 'the deferred avatar operation returned neither bytes nor unavailable',
    });
    summary.discarded += 1;
    return undefined;
  }

  const rawBytes = (result as { readonly bytes?: unknown }).bytes;
  const declaredMediaType = (result as { readonly mediaType?: unknown }).mediaType;
  if (!(rawBytes instanceof Uint8Array)) {
    await repo.deleteAvatarJob(job.id);
    logger.warn('avatar permanently discarded', {
      jobId: job.id,
      authorId: job.authorId,
      siloAccountId: account.id,
      mode: 'download',
      attempt: attempts,
      reason: 'invalid-bytes',
      detail: 'the deferred avatar operation did not return a Uint8Array',
    });
    summary.discarded += 1;
    return undefined;
  }
  const inspection = inspectAvatarImage(
    rawBytes,
    typeof declaredMediaType === 'string' ? declaredMediaType : undefined,
  );
  if (!inspection.ok) {
    await repo.deleteAvatarJob(job.id);
    logger.warn('avatar permanently discarded', {
      jobId: job.id,
      authorId: job.authorId,
      siloAccountId: account.id,
      mode: 'download',
      attempt: attempts,
      reason: inspection.reason,
      detail: inspection.detail,
      byteLength: rawBytes.byteLength,
      ...(typeof declaredMediaType === 'string'
        ? { declaredMediaType }
        : {}),
    });
    summary.discarded += 1;
    return undefined;
  }

  // The download is asynchronous and a newer observation or a tombstone could
  // have replaced the job while it was in flight. Only the still-current job
  // for the still-current author avatar version may become the upload job.
  const latestJob = await repo.getAvatarJob(job.authorId);
  const latestAuthor = await repo.getAuthor(job.authorId);
  const stillHasLivePage =
    latestAuthor !== undefined && (await repo.authorHasLiveSourcePage(latestAuthor.id));
  if (
    latestJob === undefined ||
    latestJob.id !== job.id ||
    latestJob.mode !== 'download' ||
    latestJob.snapshotVersion !== job.snapshotVersion ||
    latestAuthor === undefined ||
    latestAuthor.avatarVersion !== job.snapshotVersion ||
    !stillHasLivePage
  ) {
    logger.info('avatar download completion discarded as stale', {
      jobId: job.id,
      authorId: job.authorId,
      mode: 'download',
      attempt: attempts,
      snapshotVersion: job.snapshotVersion,
      currentJobId: latestJob?.id ?? null,
      currentVersion: latestAuthor?.avatarVersion ?? null,
      reason: 'the author avatar moved on while the download was in flight',
    });
    summary.discarded += 1;
    return undefined;
  }

  // Transition the same row in place: same id and snapshot version, upload
  // fields filled, download fields cleared, due immediately with attempts reset.
  const uploadJob: AvatarJobRecord = {
    id: job.id,
    authorId: job.authorId,
    mode: 'upload',
    bytes: rawBytes,
    mediaType: inspection.avatar.mediaType,
    contentHash: inspection.avatar.contentHash,
    snapshotVersion: job.snapshotVersion,
    attempts: 0,
    nextAttemptAt: now,
    createdAt: job.createdAt,
    updatedAt: now,
  };
  try {
    await repo.updateAvatarJob(uploadJob);
  } catch (error) {
    if (error instanceof NoSuchRecordError) {
      logger.info('avatar download completion discarded as stale', {
        jobId: job.id,
        authorId: job.authorId,
        mode: 'download',
        attempt: attempts,
        reason: 'the job was replaced or deleted while the download was in flight',
      });
      summary.discarded += 1;
      return undefined;
    }
    throw error;
  }
  logger.info('avatar download recovered', {
    jobId: job.id,
    authorId: job.authorId,
    siloAccountId: account.id,
    mode: 'download',
    attempt: attempts,
    snapshotVersion: job.snapshotVersion,
    contentHash: inspection.avatar.contentHash,
    contentType: inspection.avatar.mediaType,
    byteLength: inspection.avatar.byteLength,
  });
  return uploadJob;
}

async function recordDownloadFailure(input: {
  readonly context: PassContext;
  readonly job: AvatarJobRecord;
  readonly accountId: string;
  readonly error: unknown;
  readonly credential: string;
  readonly attempts: number;
  readonly now: Date;
}): Promise<void> {
  const { context, job, accountId, error, credential, attempts, now } = input;
  const { repo, logger, summary } = context;

  const message = sanitizeFailureMessage(error, [credential]);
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
      logger.info('avatar download completion discarded as stale', {
        jobId: job.id,
        authorId: job.authorId,
        mode: 'download',
        attempt: attempts,
        reason: 'the job was replaced or deleted while the download was in flight',
      });
      summary.discarded += 1;
      return;
    }
    throw updateError;
  }
  const status =
    typeof error === 'object' && error !== null && 'status' in error
      ? (error as { readonly status?: unknown }).status
      : undefined;
  summary.failed += 1;
  logger.warn('avatar download failed', {
    jobId: job.id,
    authorId: job.authorId,
    siloAccountId: accountId,
    mode: 'download',
    attempt: attempts,
    ...(typeof status === 'number' ? { status } : {}),
    error: message,
    nextAttemptAt: nextAttemptAt.toISOString(),
  });
}

async function decryptCurrentCredential(
  cipher: CredentialCipher,
  account: SiloAccountRecord,
  repo: Repository,
  logger: Logger,
): Promise<string | undefined> {
  let current = account;
  for (;;) {
    try {
      return cipher.decrypt(current.credential);
    } catch (error) {
      if (!(error instanceof CredentialDecryptionError)) {
        throw error;
      }
      const latest = (await repo.getSiloAccount(current.id)) ?? current;
      if (latest.credential !== current.credential) {
        current = latest;
        continue;
      }
      try {
        await repo.updateSiloAccount({ ...latest, credentialError: error.message });
      } catch (updateError) {
        if (!(updateError instanceof NoSuchRecordError)) throw updateError;
      }
      logger.warn('stored credential cannot be decrypted', {
        siloAccountId: current.id,
        extensionId: current.extensionId,
        reason: error.message,
      });
      return undefined;
    }
  }
}

async function processUploadJob(
  job: AvatarJobRecord,
  context: PassContext,
): Promise<void> {
  const { repo, clock, logger, summary } = context;
  const ready = await loadCurrentJobContext(job, context);
  if (ready === undefined) return;
  const { account, uploader } = ready;

  if (
    job.bytes === undefined ||
    job.mediaType === undefined ||
    job.contentHash === undefined
  ) {
    await repo.deleteAvatarJob(job.id);
    logger.warn('avatar permanently discarded', {
      jobId: job.id,
      authorId: job.authorId,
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
      authorId: job.authorId,
      mode: job.mode,
      ...(inspection.ok
        ? { reason: 'content-mismatch', detail: 'the job bytes do not match its recorded hash or media type' }
        : { reason: inspection.reason, detail: inspection.detail }),
    });
    summary.discarded += 1;
    return;
  }

  // Avatar objects are content addressed and immutable, so bytes another
  // author already published need no second upload. Completing this author's
  // current version with the same URL keeps the ordinary versioned
  // completion path while storing and uploading identical bytes once.
  const publicUrl = uploader.publicUrl(inspection.avatar.key);
  const alreadyPublished = (await repo.listAuthors()).some(
    (author) => author.id !== job.authorId && author.avatarUrl === publicUrl,
  );
  if (alreadyPublished) {
    const applied = await repo.completeAuthorAvatar(
      job.authorId,
      job.snapshotVersion,
      publicUrl,
    );
    if (!applied) {
      logger.info('avatar upload completion discarded as stale', {
        jobId: job.id,
        authorId: job.authorId,
        siloAccountId: account.id,
        mode: 'upload',
        snapshotVersion: job.snapshotVersion,
        reason: 'the author avatar moved on while the upload was in flight',
      });
      summary.discarded += 1;
      return;
    }
    await repo.deleteAvatarJob(job.id);
    summary.succeeded += 1;
    logger.info('avatar upload recovered', {
      jobId: job.id,
      authorId: job.authorId,
      siloAccountId: account.id,
      mode: 'upload',
      attempt: job.attempts,
      snapshotVersion: job.snapshotVersion,
      contentHash: job.contentHash,
      authorAvatarUrl: publicUrl,
      reusedExistingUpload: true,
    });
    return;
  }

  const attempts = job.attempts + 1;
  const now = clock.now();
  logger.info('avatar upload attempted', {
    jobId: job.id,
    authorId: job.authorId,
    siloAccountId: account.id,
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
    // for the still-current author avatar version may write the URL.
    const latestJob = await repo.getAvatarJob(job.authorId);
    const latestAuthor = await repo.getAuthor(job.authorId);
    const stillHasLivePage =
      latestAuthor !== undefined && (await repo.authorHasLiveSourcePage(latestAuthor.id));
    if (
      latestJob === undefined ||
      latestJob.id !== job.id ||
      latestAuthor === undefined ||
      latestAuthor.avatarVersion !== job.snapshotVersion ||
      !stillHasLivePage
    ) {
      logger.info('avatar upload completion discarded as stale', {
        jobId: job.id,
        authorId: job.authorId,
        mode: 'upload',
        attempt: attempts,
        snapshotVersion: job.snapshotVersion,
        currentJobId: latestJob?.id ?? null,
        currentVersion: latestAuthor?.avatarVersion ?? null,
        reason: 'the author avatar moved on while the upload was in flight',
      });
      summary.discarded += 1;
      return;
    }

    // The repository applies the URL to the author and every live snapshot of
    // that author in one write, refusing a completion whose version moved on.
    const applied = await repo.completeAuthorAvatar(
      job.authorId,
      job.snapshotVersion,
      result.url,
    );
    if (!applied) {
      logger.info('avatar upload completion discarded as stale', {
        jobId: job.id,
        authorId: job.authorId,
        mode: 'upload',
        attempt: attempts,
        snapshotVersion: job.snapshotVersion,
        reason: 'the author avatar moved on while the upload was in flight',
      });
      summary.discarded += 1;
      return;
    }
    await repo.deleteAvatarJob(job.id);
    summary.succeeded += 1;
    logger.info('avatar upload recovered', {
      jobId: job.id,
      authorId: job.authorId,
      siloAccountId: account.id,
      mode: 'upload',
      attempt: attempts,
      snapshotVersion: job.snapshotVersion,
      contentHash: job.contentHash,
      authorAvatarUrl: result.url,
    });
  } catch (error) {
    if (error instanceof NoSuchRecordError) {
      // The author or job vanished under the attempt (tombstone/replace).
      logger.info('avatar upload completion discarded as stale', {
        jobId: job.id,
        authorId: job.authorId,
        mode: 'upload',
        attempt: attempts,
        reason: 'the job or author was removed while the upload was in flight',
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
          authorId: job.authorId,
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
      authorId: job.authorId,
      siloAccountId: account.id,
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
function sanitizeFailureMessage(error: unknown, secrets: readonly string[] = []): string {
  const message = scrubCredentialText(
    error instanceof AvatarUploadError ? error.message : errorMessage(error),
    secrets,
  );
  return message === '' ? 'the avatar attempt failed without a message' : message;
}

// -- the background loop -----------------------------------------------------

export interface AvatarWorkerOptions {
  readonly repo: Repository;
  readonly uploader?: AvatarUploader;
  readonly registry?: ExtensionRegistry;
  readonly credentialCipher?: CredentialCipher;
  readonly fetch?: typeof globalThis.fetch;
  readonly clock?: Clock;
  readonly logger?: Logger;
  /** Aborted on service shutdown. */
  readonly signal?: AbortSignal;
  /** Upper bound on how long the loop waits between checks. */
  readonly idleSleepMs?: number;
  /** How the loop waits. Defaults to the Croner one-shot timer. */
  readonly waitUntil?: WaitUntil;
}

/**
 * The background loop that starts and stops with the service. `wake()` cuts a
 * wait short for newly enqueued work; startup runs a pass immediately, so due
 * jobs persisted by a previous process resume without a new poll.
 */
export class AvatarWorker {
  readonly #repo: Repository;
  readonly #uploader: AvatarUploader | undefined;
  readonly #registry: ExtensionRegistry | undefined;
  readonly #credentialCipher: CredentialCipher | undefined;
  readonly #fetch: typeof globalThis.fetch | undefined;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #shutdown: AbortSignal | undefined;
  readonly #idleSleepMs: number;
  readonly #loop: ScheduledLoop;

  constructor(options: AvatarWorkerOptions) {
    this.#repo = options.repo;
    this.#uploader = options.uploader;
    this.#registry = options.registry;
    this.#credentialCipher = options.credentialCipher;
    this.#fetch = options.fetch;
    this.#clock = options.clock ?? systemClock;
    this.#logger = options.logger ?? silentLogger;
    this.#shutdown = options.signal;
    this.#idleSleepMs = options.idleSleepMs ?? DEFAULT_AVATAR_IDLE_SLEEP_MS;
    this.#loop = new ScheduledLoop({
      run: (context) => this.runOnce({ force: context.force }),
      nextDueAt: () => this.#repo.nextAvatarJobAt(),
      intervalMs: this.#idleSleepMs,
      failureMessage: 'an avatar pass failed',
      clock: this.#clock,
      logger: this.#logger,
      signal: this.#shutdown,
      waitUntil: options.waitUntil,
    });
  }

  /** One pass over due jobs (or every job when forced), exposed so a caller can drive it directly. */
  runOnce(options: AvatarPassOptions = {}): Promise<AvatarJobRunSummary> {
    return runAvatarJobs({
      repo: this.#repo,
      uploader: this.#uploader,
      force: options.force === true,
      ...(this.#registry === undefined ? {} : { registry: this.#registry }),
      ...(this.#credentialCipher === undefined
        ? {}
        : { credentialCipher: this.#credentialCipher }),
      ...(this.#fetch === undefined ? {} : { fetch: this.#fetch }),
      clock: this.#clock,
      logger: this.#logger,
      ...(this.#shutdown === undefined ? {} : { signal: this.#shutdown }),
    });
  }

  start(): void {
    this.#loop.start();
  }

  wake(options?: ScheduledLoopWakeOptions): void {
    this.#loop.wake(options);
  }

  /** The loop's observable runtime state. */
  status(): ScheduledLoopStatus {
    return this.#loop.status();
  }

  async stop(): Promise<void> {
    await this.#loop.stop();
  }
}

// Re-exported so the pipeline and tests share one spelling of the job type.
export type { AvatarMediaType };
