import {
  createReadStream,
  createWriteStream,
  existsSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import type { ReadStream, WriteStream } from 'node:fs';
import { createGzip } from 'node:zlib';
import type { Gzip } from 'node:zlib';

/**
 * Compresses rotated log files after their rotated write stream has settled.
 *
 * `winston-daily-rotate-file`'s own archive listener runs synchronously on the
 * `rotate` event and checks for the old file before a burst's just-ended write
 * stream has created it, silently skipping compression. This archiver listens
 * to the same transport rotation events, waits for each old plain file to
 * appear and stop changing, writes a complete temporary gzip file, renames it
 * to `.gz`, and only then removes the plain file. No plain rotated archive is
 * left behind when compression is enabled.
 */

interface ArchiveJob {
  readonly plain: string;
  readonly gzip: string;
  readonly temp: string;
  readonly createdAt: number;
  lastSize: number | null;
  stableTicks: number;
  state: 'waiting' | 'compressing';
  failed: boolean;
  outputFinished: boolean;
  read?: ReadStream;
  gzipStream?: Gzip;
  write?: WriteStream;
}

const TICK_INTERVAL_MS = 10;
const STABLE_TICKS = 2;
const MISSING_FILE_GRACE_MS = 5_000;

export class RotatedLogArchiver {
  readonly #jobs = new Map<string, ArchiveJob>();
  readonly #onError: (error: unknown) => void;
  #active: string | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #sequence = 0;
  #closed = false;
  #closePromise: Promise<void> | undefined;
  #idleResolvers: (() => void)[] = [];

  constructor(onError: (error: unknown) => void) {
    this.#onError = onError;
  }

  /** Remember the file the transport is currently writing; it is never archived. */
  setActive(file: string): void {
    this.#active = file;
    const job = this.#jobs.get(file);
    if (job !== undefined) {
      this.#cancel(job);
      this.#jobs.delete(file);
      this.#notifyIfIdle();
    }
  }

  /** A rotation produced `oldFile`; compress it once its stream has flushed. */
  rotated(oldFile: string): void {
    if (this.#closed || oldFile === this.#active || oldFile.endsWith('.gz')) return;
    if (this.#jobs.has(oldFile)) return;
    const job: ArchiveJob = {
      plain: oldFile,
      gzip: `${oldFile}.gz`,
      temp: `${oldFile}.gz.tmp-${process.pid}-${(this.#sequence += 1)}`,
      createdAt: Date.now(),
      lastSize: null,
      stableTicks: 0,
      state: 'waiting',
      failed: false,
      outputFinished: false,
    };
    this.#jobs.set(oldFile, job);
    this.#ensureTimer();
  }

  /**
   * The transport's audit retention removed `name`. Its gzip sibling belongs to
   * the same retained identity, so remove it (and cancel an in-flight archive).
   */
  removed(name: string): void {
    const plain = name.endsWith('.gz') ? name.slice(0, -3) : name;
    const job = this.#jobs.get(plain);
    if (job !== undefined) {
      this.#cancel(job);
      this.#jobs.delete(plain);
    }
    safeUnlink(plain);
    safeUnlink(`${plain}.gz`);
    this.#notifyIfIdle();
  }

  /** Wait for every accepted rotation to finish compressing. Idempotent. */
  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    this.#closed = true;
    this.#closePromise = this.#drain();
    return this.#closePromise;
  }

  async #drain(): Promise<void> {
    while (this.#jobs.size > 0) {
      this.#ensureTimer();
      this.#tick();
      if (this.#jobs.size === 0) break;
      await new Promise<void>((resolve) => {
        this.#idleResolvers.push(resolve);
      });
    }
    this.#stopTimer();
  }

  #ensureTimer(): void {
    if (this.#timer !== undefined) return;
    this.#timer = setInterval(() => this.#tick(), TICK_INTERVAL_MS);
  }

  #stopTimer(): void {
    if (this.#timer === undefined) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  #tick(): void {
    for (const job of [...this.#jobs.values()]) {
      if (job.state === 'compressing') continue;
      if (job.plain === this.#active) {
        this.#jobs.delete(job.plain);
        continue;
      }
      let size: number;
      try {
        const stats = statSync(job.plain);
        if (!stats.isFile()) continue;
        size = stats.size;
      } catch {
        if (Date.now() - job.createdAt > MISSING_FILE_GRACE_MS) {
          this.#jobs.delete(job.plain);
        }
        continue;
      }
      if (job.lastSize === size) {
        job.stableTicks += 1;
      } else {
        job.lastSize = size;
        job.stableTicks = 0;
      }
      if (job.stableTicks >= STABLE_TICKS) {
        this.#startCompression(job);
      }
    }
    this.#notifyIfIdle();
  }

  #startCompression(job: ArchiveJob): void {
    job.state = 'compressing';
    let size: number;
    try {
      size = statSync(job.plain).size;
    } catch {
      this.#jobs.delete(job.plain);
      return;
    }
    if (size !== job.lastSize) {
      job.state = 'waiting';
      job.stableTicks = 0;
      job.lastSize = size;
      return;
    }

    const read = createReadStream(job.plain);
    const gzip = createGzip();
    const write = createWriteStream(job.temp, { flags: 'wx' });
    job.read = read;
    job.gzipStream = gzip;
    job.write = write;
    let failed = false;

    const fail = (error: unknown): void => {
      if (failed) return;
      failed = true;
      try {
        read.destroy();
      } catch {
        // The read side is already gone.
      }
      try {
        gzip.destroy();
      } catch {
        // The gzip stream is already gone.
      }
      try {
        write.destroy();
      } catch {
        // The write side is already gone.
      }
      safeUnlink(job.temp);
      if (job.failed) return;
      job.failed = true;
      if (this.#jobs.get(job.plain) === job) {
        this.#jobs.delete(job.plain);
      }
      try {
        this.#onError(error);
      } catch {
        // A broken error sink must not break the archiver.
      }
      this.#notifyIfIdle();
    };

    read.on('error', fail);
    gzip.on('error', fail);
    write.on('error', fail);
    write.on('finish', () => {
      job.outputFinished = true;
    });
    write.on('close', () => {
      if (failed || job.failed) {
        safeUnlink(job.temp);
        return;
      }
      if (!job.outputFinished) {
        fail(new Error(`gzip archive closed before finish for ${job.plain}`));
        return;
      }
      if (this.#jobs.get(job.plain) !== job) {
        safeUnlink(job.temp);
        return;
      }
      try {
        if (existsSync(job.gzip)) unlinkSync(job.gzip);
        renameSync(job.temp, job.gzip);
        unlinkSync(job.plain);
      } catch (error) {
        fail(error);
        return;
      }
      this.#jobs.delete(job.plain);
      this.#notifyIfIdle();
    });
    read.pipe(gzip).pipe(write);
  }

  #cancel(job: ArchiveJob): void {
    job.failed = true;
    try {
      job.read?.destroy();
    } catch {
      // Already destroyed.
    }
    try {
      job.gzipStream?.destroy();
    } catch {
      // Already destroyed.
    }
    try {
      job.write?.destroy();
    } catch {
      // Already destroyed.
    }
    safeUnlink(job.temp);
  }

  #notifyIfIdle(): void {
    if (this.#jobs.size !== 0) return;
    this.#stopTimer();
    const resolvers = this.#idleResolvers;
    this.#idleResolvers = [];
    for (const resolve of resolvers) resolve();
  }
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // The file is already gone or the filesystem refused the removal.
  }
}
