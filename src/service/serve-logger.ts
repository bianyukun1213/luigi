import {
  closeSync,
  mkdirSync,
  openSync,
  statSync,
} from 'node:fs';

import winston from 'winston';
import DailyRotateFile from 'winston-daily-rotate-file';

import type { Configuration } from '../config/configuration.ts';
import { errorMessage } from '../core/errors.ts';
import { LOG_DATA, LOG_TIMESTAMP, formatLogLine } from '../core/log-line.ts';
import type { Logger } from '../core/logger.ts';
import { RotatedLogArchiver } from './log-archive.ts';
import {
  reconcilePreExistingLogs,
  resolveActiveLogFile,
} from './log-retention.ts';

export { expandLogFileName, resolveActiveLogFile } from './log-retention.ts';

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
  // Startup-only reconciliation for older rotated files the transport did not
  // audit. Live rotation and retention remain the transport's own job.
  reconcilePreExistingLogs(settings);
  const activePath = resolveActiveLogFile(settings);
  prepareLogDestination(settings.directory, activePath);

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
      dirname: settings.directory,
      filename: settings.fileName,
      level: settings.level,
      datePattern: 'YYYY-MM-DD',
      maxSize: settings.maxSize,
      maxFiles: settings.maxFiles,
      // The plugin's synchronous rotate-time gzip misses files that a burst's
      // just-ended stream has not created yet. Compression is owned by
      // RotatedLogArchiver below; disabling it here also avoids double gzip.
      // The transport's audit retention still emits logRemoved for each plain
      // identity, which the archiver maps to its `.gz` sibling.
      zippedArchive: false,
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

  const archiver = settings.zippedArchive
    ? new RotatedLogArchiver(reportRuntimeError)
    : undefined;
  if (archiver !== undefined) {
    fileTransport.on('new', (file: unknown) => {
      if (typeof file === 'string') archiver.setActive(file);
    });
    fileTransport.on('rotate', (oldFile: unknown, newFile: unknown) => {
      if (typeof newFile === 'string') archiver.setActive(newFile);
      if (typeof oldFile === 'string') archiver.rotated(oldFile);
    });
    fileTransport.on('logRemoved', (name: unknown) => {
      if (typeof name === 'string') archiver.removed(name);
    });
  }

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
    await archiver?.close();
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

function prepareLogDestination(directory: string, activePath: string): void {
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
