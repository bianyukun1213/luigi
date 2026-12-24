import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type {
  ExtensionCli,
  ExtensionCliHost,
  ExtensionCliInvocation,
} from '../extension/interface.ts';
import {
  selectHistoryImportAccount as selectSharedHistoryImportAccount,
} from './telegram/admin/account-selection.ts';
import {
  HISTORY_IMPORT_COLLECTION,
  HISTORY_IMPORT_COMMAND,
  HISTORY_IMPORT_LABEL,
} from './telegram/admin/names.ts';

/**
 * The Telegram extension's CLI contribution (ADR-0043).
 *
 * `luigi telegram import <bundle.zip> [--account <id>] [--yes]` previews and
 * commits a Telegram history bundle through the running service's admin API.
 * The handler owns the whole command: help lines, response readers, output
 * formatting, account selection, the confirmation prompt and the HTTP calls.
 * It receives only the narrow admin API client host.
 */

interface AdminAccount {
  readonly id: string;
  readonly extensionId: string;
  readonly identity: {
    readonly accountId: string;
    readonly displayName: string;
  };
  readonly lastPolledAt?: string;
  readonly nextPollAt?: string;
  readonly pollIntervalMs?: number;
  readonly disabledAt?: string;
  readonly credentialError?: string;
  readonly createdAt: string;
  readonly connected: boolean;
}

interface AdminHistoryImportRangeRequested {
  readonly since: number | null;
  readonly until: number | null;
  readonly minPostId: number | null;
  readonly maxPostId: number | null;
}

interface AdminHistoryImportRangeCoverageValues {
  readonly complete: boolean;
  readonly oldestPostId: number | null;
  readonly newestPostId: number | null;
  readonly oldestPostAt: number | null;
  readonly newestPostAt: number | null;
}

interface AdminHistoryImportOutcomes {
  readonly new: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly ignored: number;
  readonly refusedNotPublic: number;
  readonly refusedBlocklist: number;
  readonly siloPosts: number;
  readonly sourcePages: number;
  readonly targets: number;
  readonly requeuedTargets: number;
}

interface AdminHistoryImportBundle {
  readonly messages: number;
  readonly threads: number;
  readonly recognizedPosts: number;
  readonly directComments: number;
  readonly automaticForwardRoots: number;
  readonly nestedReplies: number;
  readonly rangeCoverage: {
    readonly requested: AdminHistoryImportRangeRequested;
    readonly coverage: AdminHistoryImportRangeCoverageValues;
  };
  readonly avatarAvailability: {
    readonly available: number;
    readonly none: number;
    readonly unavailable: number;
    readonly files: number;
  };
}

interface AdminHistoryImportSummary {
  readonly outcomes: AdminHistoryImportOutcomes;
  readonly bundle: AdminHistoryImportBundle;
}

interface AdminHistoryImportPreview {
  readonly id: string;
  readonly accountId: string;
  readonly status: 'previewed';
  readonly expiresAt: string;
  readonly summary: AdminHistoryImportSummary;
}

interface AdminHistoryImportCommitted {
  readonly id: string;
  readonly accountId: string;
  readonly status: 'committed';
  readonly summary: AdminHistoryImportSummary;
}

function invalidHistoryImportResponse(): Error {
  return new Error('the service returned an invalid history import response');
}

function historyImportCount(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalidHistoryImportResponse();
  return value;
}

function historyImportNullableCount(
  record: Record<string, unknown>,
  key: string,
): number | null {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidHistoryImportResponse();
  }
  return value;
}

function readHistoryImportSummary(value: unknown): AdminHistoryImportSummary {
  if (!isRecord(value) || !isRecord(value['outcomes']) || !isRecord(value['bundle'])) {
    throw invalidHistoryImportResponse();
  }
  const outcomes = value['outcomes'];
  const bundle = value['bundle'];
  const rangeCoverage = bundle['rangeCoverage'];
  if (!isRecord(rangeCoverage)) throw invalidHistoryImportResponse();
  const requested = rangeCoverage['requested'];
  const coverage = rangeCoverage['coverage'];
  const avatars = bundle['avatarAvailability'];
  if (!isRecord(requested) || !isRecord(coverage) || !isRecord(avatars)) {
    throw invalidHistoryImportResponse();
  }
  if (typeof coverage['complete'] !== 'boolean') throw invalidHistoryImportResponse();
  return {
    outcomes: {
      new: historyImportCount(outcomes, 'new'),
      updated: historyImportCount(outcomes, 'updated'),
      unchanged: historyImportCount(outcomes, 'unchanged'),
      ignored: historyImportCount(outcomes, 'ignored'),
      refusedNotPublic: historyImportCount(outcomes, 'refusedNotPublic'),
      refusedBlocklist: historyImportCount(outcomes, 'refusedBlocklist'),
      siloPosts: historyImportCount(outcomes, 'siloPosts'),
      sourcePages: historyImportCount(outcomes, 'sourcePages'),
      targets: historyImportCount(outcomes, 'targets'),
      requeuedTargets: historyImportCount(outcomes, 'requeuedTargets'),
    },
    bundle: {
      messages: historyImportCount(bundle, 'messages'),
      threads: historyImportCount(bundle, 'threads'),
      recognizedPosts: historyImportCount(bundle, 'recognizedPosts'),
      directComments: historyImportCount(bundle, 'directComments'),
      automaticForwardRoots: historyImportCount(bundle, 'automaticForwardRoots'),
      nestedReplies: historyImportCount(bundle, 'nestedReplies'),
      rangeCoverage: {
        requested: {
          since: historyImportNullableCount(requested, 'since'),
          until: historyImportNullableCount(requested, 'until'),
          minPostId: historyImportNullableCount(requested, 'minPostId'),
          maxPostId: historyImportNullableCount(requested, 'maxPostId'),
        },
        coverage: {
          complete: coverage['complete'],
          oldestPostId: historyImportNullableCount(coverage, 'oldestPostId'),
          newestPostId: historyImportNullableCount(coverage, 'newestPostId'),
          oldestPostAt: historyImportNullableCount(coverage, 'oldestPostAt'),
          newestPostAt: historyImportNullableCount(coverage, 'newestPostAt'),
        },
      },
      avatarAvailability: {
        available: historyImportCount(avatars, 'available'),
        none: historyImportCount(avatars, 'none'),
        unavailable: historyImportCount(avatars, 'unavailable'),
        files: historyImportCount(avatars, 'files'),
      },
    },
  };
}

function readHistoryImportPreview(payload: unknown): AdminHistoryImportPreview {
  if (
    !isRecord(payload) ||
    typeof payload['id'] !== 'string' ||
    typeof payload['accountId'] !== 'string' ||
    payload['status'] !== 'previewed' ||
    typeof payload['expiresAt'] !== 'string' ||
    !isRecord(payload['summary'])
  ) {
    throw invalidHistoryImportResponse();
  }
  return {
    id: payload['id'],
    accountId: payload['accountId'],
    status: 'previewed',
    expiresAt: payload['expiresAt'],
    summary: readHistoryImportSummary(payload['summary']),
  };
}

function readHistoryImportCommitted(payload: unknown): AdminHistoryImportCommitted {
  if (
    !isRecord(payload) ||
    typeof payload['id'] !== 'string' ||
    typeof payload['accountId'] !== 'string' ||
    payload['status'] !== 'committed' ||
    !isRecord(payload['summary'])
  ) {
    throw invalidHistoryImportResponse();
  }
  return {
    id: payload['id'],
    accountId: payload['accountId'],
    status: 'committed',
    summary: readHistoryImportSummary(payload['summary']),
  };
}

function formatHistoryImportRangeValue(value: number | null): string {
  return value === null ? 'none' : String(value);
}

function selectHistoryImportAccount(
  accounts: readonly AdminAccount[],
  explicitAccount: string | undefined,
): AdminAccount {
  const result = selectSharedHistoryImportAccount(accounts, explicitAccount, {
    explicitOptionName: '--account',
  });
  if (!result.ok) throw new Error(result.message);
  return result.account;
}

function printHistoryImportPreview(
  stdout: (text: string) => void,
  account: AdminAccount,
  preview: AdminHistoryImportPreview,
): void {
  const summary = preview.summary;
  const outcomes = summary.outcomes;
  const bundle = summary.bundle;
  stdout(
    `${HISTORY_IMPORT_COMMAND} history import preview ${preview.id} for account ${account.id} ` +
      `(${HISTORY_IMPORT_COMMAND} ${account.identity.accountId})\n`,
  );
  stdout(`new interactions: ${outcomes.new}\n`);
  stdout(`updated interactions: ${outcomes.updated}\n`);
  stdout(`unchanged interactions: ${outcomes.unchanged}\n`);
  stdout(`ignored: ${outcomes.ignored}\n`);
  stdout(`refused as not public: ${outcomes.refusedNotPublic}\n`);
  stdout(`refused by blocklist: ${outcomes.refusedBlocklist}\n`);
  stdout(`silo posts: ${outcomes.siloPosts}\n`);
  stdout(`source pages: ${outcomes.sourcePages}\n`);
  stdout(`targets: ${outcomes.targets}\n`);
  stdout(`requeued targets: ${outcomes.requeuedTargets}\n`);
  stdout(`messages: ${bundle.messages}\n`);
  stdout(`threads: ${bundle.threads}\n`);
  stdout(`recognized channel posts: ${bundle.recognizedPosts}\n`);
  stdout(`direct comments: ${bundle.directComments}\n`);
  stdout(`automatic forward roots: ${bundle.automaticForwardRoots}\n`);
  stdout(`nested replies: ${bundle.nestedReplies}\n`);
  const requested = bundle.rangeCoverage.requested;
  const coverage = bundle.rangeCoverage.coverage;
  stdout(
    `requested range: since=${formatHistoryImportRangeValue(requested.since)} ` +
      `until=${formatHistoryImportRangeValue(requested.until)} ` +
      `minPostId=${formatHistoryImportRangeValue(requested.minPostId)} ` +
      `maxPostId=${formatHistoryImportRangeValue(requested.maxPostId)}\n`,
  );
  stdout(
    `coverage: complete=${coverage.complete ? 'yes' : 'no'} ` +
      `oldestPostId=${formatHistoryImportRangeValue(coverage.oldestPostId)} ` +
      `newestPostId=${formatHistoryImportRangeValue(coverage.newestPostId)} ` +
      `oldestPostAt=${formatHistoryImportRangeValue(coverage.oldestPostAt)} ` +
      `newestPostAt=${formatHistoryImportRangeValue(coverage.newestPostAt)}\n`,
  );
  const avatars = bundle.avatarAvailability;
  stdout(
    `avatars: available=${avatars.available} none=${avatars.none} ` +
      `unavailable=${avatars.unavailable} files=${avatars.files}\n`,
  );
}

function printHistoryImportCommitted(
  stdout: (text: string) => void,
  account: AdminAccount,
  committed: AdminHistoryImportCommitted,
): void {
  const summary = committed.summary;
  const outcomes = summary.outcomes;
  stdout(
    `${HISTORY_IMPORT_COMMAND} history import committed ${committed.id} for account ${account.id} ` +
      `(${HISTORY_IMPORT_COMMAND} ${account.identity.accountId})\n`,
  );
  stdout(`new interactions: ${outcomes.new}\n`);
  stdout(`updated interactions: ${outcomes.updated}\n`);
  stdout(`unchanged interactions: ${outcomes.unchanged}\n`);
  stdout(`ignored: ${outcomes.ignored}\n`);
  stdout(`refused as not public: ${outcomes.refusedNotPublic}\n`);
  stdout(`refused by blocklist: ${outcomes.refusedBlocklist}\n`);
  stdout(`silo posts: ${outcomes.siloPosts}\n`);
  stdout(`source pages: ${outcomes.sourcePages}\n`);
  stdout(`targets: ${outcomes.targets}\n`);
  stdout(`requeued targets: ${outcomes.requeuedTargets}\n`);
}

function readInputLine(
  prompt: string,
  stdin: NodeJS.ReadableStream | string | undefined,
  stdout: (text: string) => void,
  emptyMessage: string,
): Promise<string> {
  stdout(prompt);
  if (typeof stdin === 'string') {
    const newline = stdin.indexOf('\n');
    const line = (newline === -1 ? stdin : stdin.slice(0, newline)).replace(/\r$/, '');
    if (line === '') {
      return Promise.reject(new Error(emptyMessage));
    }
    return Promise.resolve(line);
  }
  if (stdin !== undefined && 'readableEnded' in stdin && stdin.readableEnded) {
    return Promise.reject(new Error(emptyMessage));
  }
  const input: NodeJS.ReadableStream = stdin ?? process.stdin;
  return new Promise<string>((resolveLine, reject) => {
    let buffer = '';
    let finished = false;
    const cleanup = (): void => {
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('error', onError);
      input.pause?.();
      // A piped stdin left open by the parent would otherwise keep the CLI
      // process alive after it has read its one line.
      const releasable = input as NodeJS.ReadableStream & {
        unref?: () => void;
        destroy?: () => void;
      };
      if (typeof releasable.unref === 'function') {
        releasable.unref();
      } else {
        releasable.destroy?.();
      }
    };
    const finish = (line: string | undefined, error?: Error): void => {
      if (finished) return;
      finished = true;
      cleanup();
      if (error !== undefined) reject(error);
      else resolveLine(line ?? '');
    };
    const onData = (chunk: Buffer | string): void => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const newline = /\r?\n/.exec(buffer);
      if (newline?.index !== undefined) {
        finish(buffer.slice(0, newline.index));
      }
    };
    const onEnd = (): void => {
      if (buffer.length > 0) finish(buffer.replace(/\r$/, ''));
      else finish(undefined, new Error(emptyMessage));
    };
    const onError = (error: Error): void => finish(undefined, error);
    input.on('data', onData);
    input.once('end', onEnd);
    input.once('error', onError);
    input.resume?.();
  });
}

function optionString(
  options: Readonly<Record<string, string | boolean | undefined>>,
  name: string,
): string | undefined {
  const value = options[name];
  return typeof value === 'string' ? value : undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function runTelegramImport(invocation: ExtensionCliInvocation): Promise<void> {
  const host: ExtensionCliHost = invocation.host;
  const file = invocation.args['bundle.zip'];
  if (typeof file !== 'string' || file === '') {
    throw new Error(
      `${HISTORY_IMPORT_COMMAND} import requires a bundle ZIP file: luigi ${HISTORY_IMPORT_COMMAND} import <bundle.zip> [--account <id>]`,
    );
  }
  const filePath = resolve(host.cwd, file);
  let zipBytes: Buffer;
  try {
    zipBytes = readFileSync(filePath);
  } catch (error) {
    throw new Error(
      `cannot read ${HISTORY_IMPORT_LABEL} history bundle ${filePath}: ${errorText(error)}`,
    );
  }

  const listed = (await host.request.json('GET', '/api/silo-accounts')) as {
    items?: unknown;
  };
  if (!Array.isArray(listed?.items)) {
    throw new Error('the service returned an invalid silo account list');
  }
  const account = selectHistoryImportAccount(
    listed.items as AdminAccount[],
    optionString(invocation.options, 'account'),
  );

  const collectionPath = `/api/${HISTORY_IMPORT_COLLECTION}`;
  const previewPayload = await host.request.bytes(
    'POST',
    `${collectionPath}?accountId=${encodeURIComponent(account.id)}`,
    'application/zip',
    zipBytes,
  );
  const preview = readHistoryImportPreview(previewPayload);
  printHistoryImportPreview(host.stdout, account, preview);

  if (invocation.options['yes'] !== true) {
    const answer = await readInputLine(
      `Commit this ${HISTORY_IMPORT_LABEL} history import? [y/N] `,
      host.stdin,
      host.stdout,
      'no confirmation was provided on stdin; pass --yes to commit the import without prompting',
    );
    const confirmation = answer.trim().toLowerCase();
    if (confirmation !== 'y' && confirmation !== 'yes') {
      host.stdout(`${HISTORY_IMPORT_COMMAND} history import cancelled\n`);
      return;
    }
  }

  const committedPayload = await host.request.json(
    'POST',
    `${collectionPath}/${encodeURIComponent(preview.id)}/commits`,
  );
  printHistoryImportCommitted(
    host.stdout,
    account,
    readHistoryImportCommitted(committedPayload),
  );
}

/** The Telegram CLI contribution: the `telegram import` command. */
export const telegramCli: ExtensionCli = {
  summary: `manage the ${HISTORY_IMPORT_LABEL} extension`,
  commands: [
    {
      name: 'import',
      summary: `preview and commit a ${HISTORY_IMPORT_LABEL} history bundle ZIP into a connected account`,
      arguments: [{ name: 'bundle.zip', required: true }],
      options: [
        {
          name: 'account',
          value: 'id',
          description: 'silo account id to import into (required with several connected accounts)',
        },
        {
          name: 'yes',
          description: 'commit the import without asking for confirmation',
        },
      ],
      handler: runTelegramImport,
    },
  ],
};
