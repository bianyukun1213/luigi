/**
 * Logging.
 *
 * ADR-0008 rules that an item the extension classifies as nothing gets no record
 * and no audit trail beyond a log line, so the log is where "why did nothing
 * happen for this interaction" is answered.
 */
export interface Logger {
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
