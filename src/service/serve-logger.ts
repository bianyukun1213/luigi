import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';

import winston from 'winston';
import DailyRotateFile from 'winston-daily-rotate-file';

import type { Configuration, LoggingSettings } from '../config/configuration.ts';
import { errorMessage } from '../core/errors.ts';
import { LOG_DATA, LOG_TIMESTAMP, formatLogLine } from '../core/log-line.ts';
import type { Logger } from '../core/logger.ts';

/**
 * The serving command's production logger: one shared timestamped line is sent
 * to the injected stderr sink through a winston console transport and to a
 * `winston-daily-rotate-file` transport. Construction is owned here so core
 * modules keep the small {@link Logger} interface.
 */

export interface ServeLogger {
  readonly logger: Logger;
  /** Resolves once the file transport has actually opened its active file. */
  ready(): Promise<void>;
  /** Flush pending writes and close the transports. Idempotent. */
  close(): Promise<void>;
}

const MESSAGE: symbol = Symbol.for('message');

export function createServeLogger(
  config: Configuration,
  stderr: (text: string) => void,
): ServeLogger {
  const settings = config.logging;
  const activePath = resolveActiveLogFile(settings);
  prepareLogTarget(settings.directory, activePath);
  pruneLogFiles(settings);

  const sharedFormat = winston.format.printf((info) => {
    const record = info as unknown as Record<PropertyKey, unknown>;
    const level = typeof record['level'] === 'string' ? record['level'] : 'info';
    const message = typeof record['message'] === 'string' ? record['message'] : '';
    const timestamp =
      typeof record[LOG_TIMESTAMP] === 'string'
        ? record[LOG_TIMESTAMP]
        : new Date().toISOString();
    return formatLogLine(level, message, record[LOG_DATA], timestamp);
  });

  let closed = false;
  let openedState: 'pending' | 'opened' | 'failed' = 'pending';
  let lastErrorText = '';
  let lastErrorAt = 0;
  const reportRuntimeError = (error: unknown): void => {
    let message: string;
    try {
      message = errorMessage(error);
    } catch {
      message = 'unknown logging error';
    }
    const now = Date.now();
    if (message === lastErrorText && now - lastErrorAt < 1_000) return;
    lastErrorText = message;
    lastErrorAt = now;
    try {
      stderr(`luigi: logging error: ${message}\n`);
    } catch {
      // A broken stderr sink leaves nothing further to report to.
    }
  };

  const consoleTransport = new winston.transports.Console({
    level: settings.level,
    format: sharedFormat,
    log: (info: Record<PropertyKey, unknown>, callback?: () => void): void => {
      try {
        const line = typeof info[MESSAGE] === 'string' ? info[MESSAGE] : '';
        stderr(`${line}\n`);
      } catch {
        // Logging never throws into service code when the stderr sink fails.
      }
      if (typeof callback === 'function') callback();
    },
  });

  let fileTransport: DailyRotateFile | undefined;
  try {
    fileTransport = new DailyRotateFile({
      level: settings.level,
      format: sharedFormat,
      dirname: settings.directory,
      filename: settings.fileName,
      datePattern: 'YYYY-MM-DD',
      maxSize: settings.maxSize,
      maxFiles: settings.maxFiles,
      zippedArchive: settings.zippedArchive,
      eol: '\n',
      options: { flags: 'a' },
    });
  } catch (error) {
    throw new Error(`cannot open log file ${activePath}: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  const logStream = fileTransport.logStream as NodeJS.WritableStream & {
    once(event: string, listener: (...args: unknown[]) => void): unknown;
    on(event: string, listener: (...args: unknown[]) => void): unknown;
  };

  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let streamFinished = false;
  let streamClosed = false;

  logStream.on('open', () => {
    if (openedState !== 'pending') return;
    openedState = 'opened';
    if (startupTimer !== undefined) clearTimeout(startupTimer);
    resolveReady();
  });
  logStream.on('error', (error: unknown) => {
    if (openedState === 'pending') {
      openedState = 'failed';
      if (startupTimer !== undefined) clearTimeout(startupTimer);
      rejectReady(
        new Error(`cannot open log file ${activePath}: ${errorMessage(error)}`, {
          cause: error,
        }),
      );
      return;
    }
    reportRuntimeError(error);
  });
  logStream.once('finish', () => {
    streamFinished = true;
  });
  logStream.once('close', () => {
    streamClosed = true;
    streamFinished = true;
  });
  startupTimer = setTimeout(() => {
    if (openedState !== 'pending') return;
    openedState = 'failed';
    rejectReady(
      new Error(`timed out opening log file ${activePath} for append`),
    );
  }, 5_000);
  startupTimer.unref?.();

  let winstonLogger: winston.Logger;
  try {
    winstonLogger = winston.createLogger({
      level: settings.level,
      format: sharedFormat,
      transports: [consoleTransport, fileTransport],
      exitOnError: false,
      silent: false,
    });
  } catch (error) {
    openedState = 'failed';
    if (startupTimer !== undefined) clearTimeout(startupTimer);
    try {
      fileTransport.close?.();
    } catch {
      // Nothing more can be released if the transport never attached.
    }
    throw new Error(`cannot initialize logging for ${activePath}: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  // Winston re-emits transport errors on the logger; keep them from becoming
  // uncaught while surfacing the diagnostic without recursing through logging.
  winstonLogger.on('error', (error: unknown) => {
    reportRuntimeError(error);
  });

  // The transport's own retention is driven by the audit entries it created.
  // Reconcile files that predate this process (including files rotated by an
  // earlier run whose audit state was lost) with the same configured policy so
  // pre-aged files are expired and a retention count bounds the directory.
  let pruneTimer: ReturnType<typeof setTimeout> | undefined;
  const prune = (): void => {
    try {
      pruneLogFiles(settings);
    } catch {
      // Retention reconciliation is best-effort; logging keeps working.
    }
  };
  const schedulePrune = (): void => {
    if (closed || pruneTimer !== undefined) return;
    pruneTimer = setTimeout(() => {
      pruneTimer = undefined;
      prune();
    }, 50);
    pruneTimer.unref?.();
  };
  fileTransport.on('new', schedulePrune);
  fileTransport.on('rotate', schedulePrune);
  fileTransport.on('archive', schedulePrune);

  const logger: Logger = {
    debug: (message, data) => write('debug', message, data),
    info: (message, data) => write('info', message, data),
    warn: (message, data) => write('warn', message, data),
    error: (message, data) => write('error', message, data),
  };

  function write(level: string, message: string, data: unknown): void {
    if (closed) return;
    const timestamp = new Date().toISOString();
    try {
      winstonLogger.log({
        level,
        message,
        [LOG_DATA]: data,
        [LOG_TIMESTAMP]: timestamp,
      });
    } catch (error) {
      // A transport failure must not throw into a service call. Put the line on
      // stderr directly so the operator still has it.
      try {
        stderr(`${formatLogLine(level, message, data, timestamp)}\n`);
      } catch {
        // Nothing else is safe to do from a logging call.
      }
      reportRuntimeError(error);
    }
  }

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= closeTransports();
    return closing;
  };

  async function closeTransports(): Promise<void> {
    closed = true;
    if (openedState === 'pending') {
      openedState = 'failed';
      if (startupTimer !== undefined) clearTimeout(startupTimer);
      rejectReady(new Error(`log file ${activePath} was closed before it opened`));
    }
    await finishLogger(winstonLogger);
    await closeFileTransport();
    if (pruneTimer !== undefined) {
      clearTimeout(pruneTimer);
      pruneTimer = undefined;
    }
    prune();
  }

  async function closeFileTransport(): Promise<void> {
    if (streamFinished || streamClosed) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, openedState === 'opened' ? 5_000 : 250);
      timer.unref?.();
      logStream.once('finish', finish);
      logStream.once('close', finish);
      try {
        fileTransport?.close?.();
      } catch {
        finish();
      }
    });
  }

  return { logger, ready: () => ready, close };
}

/** The active file path for today's local date, matching the transport's %DATE%. */
export function resolveActiveLogFile(
  settings: Pick<LoggingSettings, 'directory' | 'fileName'>,
  at: Date = new Date(),
): string {
  const expanded = expandLogFileName(settings.fileName, at);
  return join(settings.directory, expanded);
}

/** Expand the daily-rotate placeholder with the local calendar date (YYYY-MM-DD). */
export function expandLogFileName(pattern: string, at: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  const date = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  return pattern.replaceAll('%DATE%', date);
}

function prepareLogTarget(directory: string, activePath: string): void {
  let exists = false;
  try {
    const stats = statSync(directory);
    if (!stats.isDirectory()) {
      throw new Error(`log directory ${directory} is not a directory`);
    }
    exists = true;
  } catch (error) {
    if (error instanceof Error && error.message === `log directory ${directory} is not a directory`) {
      throw error;
    }
    const code = (error as { code?: unknown }).code;
    if (code !== 'ENOENT') {
      throw new Error(
        `cannot create log directory ${directory}: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }
  if (!exists) {
    try {
      mkdirSync(directory, { recursive: true });
    } catch (error) {
      throw new Error(
        `cannot create log directory ${directory}: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }
  try {
    const fd = openSync(activePath, 'a');
    closeSync(fd);
  } catch (error) {
    throw new Error(
      `cannot open log file ${activePath} for append: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

/**
 * Apply the configured retention to files matching the configured log pattern.
 * The transport removes what its audit knows about; this adds the phase for
 * pre-existing rotated files (whose mtime represents their age) and keeps a
 * count-bounded directory when earlier runs left untracked files. The active
 * date file is never removed here.
 */
function pruneLogFiles(settings: LoggingSettings, now: Date = new Date()): void {
  let names: string[];
  try {
    names = readdirSync(settings.directory);
  } catch {
    return;
  }
  const activeName = expandLogFileName(settings.fileName, now);
  const matcher = logFileMatcher(settings.fileName);
  const candidates: { name: string; path: string; mtimeMs: number }[] = [];
  for (const name of names) {
    if (name === activeName || !matcher.test(name)) continue;
    const path = join(settings.directory, name);
    try {
      const stats = statSync(path);
      if (!stats.isFile()) continue;
      candidates.push({ name, path, mtimeMs: stats.mtimeMs });
    } catch {
      // A file that vanished between readdir and stat is already gone.
    }
  }
  const remove = (path: string): void => {
    try {
      unlinkSync(path);
    } catch {
      // Another sweeper or the transport may have removed it already.
    }
  };
  if (/^\d+[dD]$/.test(settings.maxFiles)) {
    const days = Number(settings.maxFiles.slice(0, -1));
    const cutoff = now.getTime() - days * 24 * 60 * 60 * 1000;
    for (const candidate of candidates) {
      if (candidate.mtimeMs <= cutoff) remove(candidate.path);
    }
    return;
  }
  const keep = /^\d+$/.test(settings.maxFiles) ? Number(settings.maxFiles) : 0;
  if (keep <= 0) return;
  const activeExists = names.some((name) => name === activeName);
  const budget = Math.max(0, keep - (activeExists ? 1 : 0));
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name));
  for (const candidate of candidates.slice(budget)) remove(candidate.path);
}

function logFileMatcher(fileName: string): RegExp {
  const datePlaceholder = '\u0000DATE\u0000';
  const escaped = fileName
    .replaceAll('%DATE%', datePlaceholder)
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replaceAll(datePlaceholder, '\\d{4}-\\d{2}-\\d{2}');
  return new RegExp(`^${escaped}(?:\\.\\d+)?(?:\\.gz)?$`);
}

async function finishLogger(logger: winston.Logger): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 5_000);
    timer.unref?.();
    try {
      logger.end(finish);
    } catch {
      finish();
    }
  });
}
