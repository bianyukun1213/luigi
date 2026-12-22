/**
 * Domain failures of the production `telegram-history-bundle/v2` importer.
 *
 * The error carries the stable contract issue codes so the preview/commit API
 * can report `400` for malformed, incomplete or inconsistent bundles and `413`
 * for archives beyond an export budget.
 */

export interface TelegramHistoryBundleIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export type TelegramHistoryBundleErrorStatus = 400 | 413;

export class TelegramHistoryBundleError extends Error {
  readonly statusCode: TelegramHistoryBundleErrorStatus;
  readonly issues: readonly TelegramHistoryBundleIssue[];

  constructor(statusCode: TelegramHistoryBundleErrorStatus, issues: readonly TelegramHistoryBundleIssue[]) {
    super(describe(statusCode, issues));
    this.name = 'TelegramHistoryBundleError';
    this.statusCode = statusCode;
    this.issues = issues;
  }
}

export function bundleIssue(code: string, path: string, message: string): TelegramHistoryBundleIssue {
  return { code, path, message };
}

function describe(
  statusCode: TelegramHistoryBundleErrorStatus,
  issues: readonly TelegramHistoryBundleIssue[],
): string {
  const prefix =
    statusCode === 413
      ? 'telegram history bundle exceeds an archive budget'
      : 'invalid telegram history bundle';
  const shown = issues
    .slice(0, 3)
    .map((entry) => `${entry.code}${entry.path === '' ? '' : ` (${entry.path})`}: ${entry.message}`)
    .join('; ');
  const rest = issues.length > 3 ? `; and ${issues.length - 3} more` : '';
  return `${prefix}: ${shown}${rest}`;
}
