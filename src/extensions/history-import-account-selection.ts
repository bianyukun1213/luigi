/**
 * Pure account selection shared by the history import admin resource and CLI.
 *
 * The caller supplies the account list and which connected flag to trust. The
 * returned failure keeps the HTTP status the admin resource maps and the exact
 * operator wording both callers print.
 */

import {
  HISTORY_IMPORT_COMMAND,
  HISTORY_IMPORT_EXTENSION_ID,
  HISTORY_IMPORT_LABEL,
} from './history-import-names.ts';

/** The structural account fields history import selection needs. */
export interface HistoryImportAccountCandidate {
  readonly id: string;
  readonly extensionId: string;
  readonly connected: boolean;
}

export type HistoryImportAccountSelection<Account> =
  | { readonly ok: true; readonly account: Account }
  | { readonly ok: false; readonly statusCode: 400 | 404; readonly message: string };

export interface HistoryImportAccountSelectionOptions {
  /** How the caller names an explicit account in its ambiguity message. */
  readonly explicitOptionName: string;
  /** The admin resource rejects a blank explicit id before matching. */
  readonly rejectBlankExplicit?: boolean;
}

/**
 * Choose the one account a history import binds to. An explicit id must name a
 * connected account of the importing extension; without one, exactly one
 * connected account of that extension must exist.
 */
export function selectHistoryImportAccount<Account extends HistoryImportAccountCandidate>(
  accounts: readonly Account[],
  explicitAccountId: string | undefined,
  options: HistoryImportAccountSelectionOptions,
): HistoryImportAccountSelection<Account> {
  if (explicitAccountId !== undefined) {
    if (options.rejectBlankExplicit === true && explicitAccountId.trim() === '') {
      return { ok: false, statusCode: 400, message: 'accountId must be a non-empty string' };
    }
    const account = accounts.find((candidate) => candidate.id === explicitAccountId);
    if (account === undefined) {
      return {
        ok: false,
        statusCode: 404,
        message: `no such silo account: ${explicitAccountId}`,
      };
    }
    if (account.extensionId !== HISTORY_IMPORT_EXTENSION_ID) {
      return {
        ok: false,
        statusCode: 400,
        message: `silo account ${explicitAccountId} is not a ${HISTORY_IMPORT_LABEL} account`,
      };
    }
    if (!account.connected) {
      return {
        ok: false,
        statusCode: 400,
        message: `silo account ${explicitAccountId} is not connected`,
      };
    }
    return { ok: true, account };
  }
  const connected = accounts.filter(
    (account) =>
      account.extensionId === HISTORY_IMPORT_EXTENSION_ID && account.connected,
  );
  if (connected.length === 0) {
    return {
      ok: false,
      statusCode: 400,
      message:
        `no connected ${HISTORY_IMPORT_LABEL} account; connect one with ` +
        `\`luigi connect ${HISTORY_IMPORT_COMMAND}\``,
    };
  }
  if (connected.length > 1) {
    return {
      ok: false,
      statusCode: 400,
      message:
        `multiple connected ${HISTORY_IMPORT_LABEL} accounts; choose one with ` +
        `${options.explicitOptionName}: ` +
        connected.map((account) => account.id).join(', '),
    };
  }
  return { ok: true, account: connected[0] as Account };
}
