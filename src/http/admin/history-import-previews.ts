import { randomUUID } from 'node:crypto';

import type { Pipeline } from '../../core/pipeline.ts';
import {
  HISTORY_IMPORT_COMMAND,
  HISTORY_IMPORT_EXTENSION_ID,
  HISTORY_IMPORT_LABEL,
} from '../../extensions/history-import-names.ts';
import { selectHistoryImportAccount } from '../../extensions/history-import-account-selection.ts';
import {
  HistoryImportBundleError,
  historyImportObservations,
  parseHistoryImportBundle,
  previewHistoryImport,
} from '../../extensions/history-import-runtime.ts';
import type { ParsedHistoryImport } from '../../extensions/history-import-runtime.ts';
import type { ExtensionRegistry } from '../../extension/registry.ts';
import type { Repository, SiloAccountRecord } from '../../repository/interface.ts';
import { AdminHttpError } from './errors.ts';
import { historyImportPlanContext } from './history-imports.ts';
import type {
  AdminHistoryImportCommitSummary,
  AdminHistoryImportCommittedResource,
  AdminHistoryImportCreateInput,
  AdminHistoryImportPreviewResource,
  AdminHistoryImportResource,
} from './history-imports.ts';
import type { HistoryImportPreviewSummary } from './schemas/history-imports.ts';

/** How long one history import preview stays usable in process memory. */
const HISTORY_IMPORT_TTL_MS = 10 * 60 * 1000;

interface HistoryImportEntry {
  readonly id: string;
  readonly accountId: string;
  readonly expiresAt: Date;
  readonly previewSummary: HistoryImportPreviewSummary;
  status: 'previewed' | 'committed';
  commitSummary?: AdminHistoryImportCommitSummary;
  /** Parsed snapshot and avatar bytes stay only until the one successful commit. */
  snapshot?: ParsedHistoryImport;
  committing: boolean;
}

/** Whether one saved silo account is currently usable for work. */
export function isAccountConnected(account: SiloAccountRecord): boolean {
  return (
    account.credential !== '' &&
    account.disabledAt === undefined &&
    account.credentialError === undefined
  );
}

export interface HistoryImportPreviewsOptions {
  readonly pipeline: Pipeline;
  readonly repository: Repository;
  readonly registry: ExtensionRegistry;
  readonly ownSites: readonly string[];
  readonly now: () => Date;
}

/**
 * Owns the process-local history import preview/TTL state, account binding,
 * one-shot commit transition and public resource shapes. `AdminSurface`
 * resolves these operations and owns no preview state itself.
 */
export class HistoryImportPreviews {
  readonly #pipeline: Pipeline;
  readonly #repository: Repository;
  readonly #registry: ExtensionRegistry;
  readonly #ownSites: readonly string[];
  readonly #now: () => Date;
  readonly #entries = new Map<string, HistoryImportEntry>();

  constructor(options: HistoryImportPreviewsOptions) {
    this.#pipeline = options.pipeline;
    this.#repository = options.repository;
    this.#registry = options.registry;
    this.#ownSites = options.ownSites;
    this.#now = options.now;
  }

  /**
   * Validate one uploaded bundle and keep its parsed snapshot and avatar bytes
   * as an in-memory preview for ten minutes. Account selection accepts an
   * explicit connected account id, or defaults when exactly one connected
   * account of the importing extension exists.
   */
  async create(
    input: AdminHistoryImportCreateInput,
  ): Promise<AdminHistoryImportPreviewResource> {
    const now = this.#now();
    this.#purgeExpired(now);
    const account = await this.#selectAccount(input.accountId);
    let parsed: ParsedHistoryImport;
    try {
      parsed = parseHistoryImportBundle(input.zipBytes);
    } catch (error) {
      if (error instanceof HistoryImportBundleError) {
        throw new AdminHttpError(error.statusCode, error.message);
      }
      throw error;
    }
    const planContext = await historyImportPlanContext({
      repository: this.#repository,
      registry: this.#registry,
      blocklist: this.#pipeline.blocklist,
      account,
      ownSites: this.#ownSites,
    });
    const summary = await previewHistoryImport(
      parsed,
      planContext,
      account.identity,
    );
    const entry: HistoryImportEntry = {
      id: randomUUID(),
      accountId: account.id,
      expiresAt: new Date(now.getTime() + HISTORY_IMPORT_TTL_MS),
      previewSummary: summary,
      status: 'previewed',
      snapshot: parsed,
      committing: false,
    };
    this.#entries.set(entry.id, entry);
    return previewResource(entry);
  }

  /** Read one still-live preview or committed history import resource. */
  get(importId: string): AdminHistoryImportResource {
    const entry = this.#require(importId, this.#now());
    return entry.status === 'committed'
      ? committedResource(entry)
      : previewResource(entry);
  }

  /**
   * Commit one preview once. The bound account is revalidated against current
   * repository state, and the ordinary create-only pipeline records the
   * bundle's observations with today's interactions, blocklist and targets.
   */
  async commit(importId: string): Promise<AdminHistoryImportCommittedResource> {
    const entry = this.#require(importId, this.#now());
    if (entry.status === 'committed') {
      throw new AdminHttpError(
        409,
        `${HISTORY_IMPORT_COMMAND} import ${importId} was already committed`,
      );
    }
    if (entry.committing) {
      throw new AdminHttpError(
        409,
        `${HISTORY_IMPORT_COMMAND} import ${importId} is already being committed`,
      );
    }
    const snapshot = entry.snapshot;
    if (snapshot === undefined) {
      throw new AdminHttpError(
        409,
        `${HISTORY_IMPORT_COMMAND} import ${importId} was already committed`,
      );
    }
    // Claim the one shot before the first await so concurrent commits conflict
    // instead of both importing the same snapshot.
    entry.committing = true;
    try {
      const account = await this.#repository.getSiloAccount(entry.accountId);
      if (account === undefined) {
        throw new AdminHttpError(
          409,
          `silo account ${entry.accountId} for ${HISTORY_IMPORT_COMMAND} import ${importId} no longer exists`,
        );
      }
      if (account.extensionId !== HISTORY_IMPORT_EXTENSION_ID) {
        throw new AdminHttpError(
          409,
          `silo account ${entry.accountId} for ${HISTORY_IMPORT_COMMAND} import ${importId} is not a ${HISTORY_IMPORT_LABEL} account`,
        );
      }
      if (!isAccountConnected(account)) {
        throw new AdminHttpError(
          409,
          `silo account ${entry.accountId} for ${HISTORY_IMPORT_COMMAND} import ${importId} is not connected`,
        );
      }
      const result = await this.#pipeline.importObservedItems(
        entry.accountId,
        historyImportObservations(snapshot),
      );
      const summary: AdminHistoryImportCommitSummary = {
        created: result.created,
        skippedExisting: result.skippedExisting,
        blocked: result.suppressed,
        ignored: result.dropped,
        sourcePagesCreated: result.sourcePagesMinted.length,
        targetsQueued: result.targetsCreated.length,
      };
      entry.status = 'committed';
      entry.commitSummary = summary;
      entry.snapshot = undefined;
      return committedResource(entry);
    } finally {
      entry.committing = false;
    }
  }

  #purgeExpired(now: Date): void {
    for (const [id, entry] of this.#entries) {
      if (entry.expiresAt.getTime() <= now.getTime()) {
        this.#entries.delete(id);
      }
    }
  }

  #require(importId: string, now: Date): HistoryImportEntry {
    const entry = this.#entries.get(importId);
    if (entry === undefined) {
      throw new AdminHttpError(404, `no such ${HISTORY_IMPORT_COMMAND} import: ${importId}`);
    }
    if (entry.expiresAt.getTime() <= now.getTime()) {
      this.#entries.delete(importId);
      throw new AdminHttpError(
        404,
        `${HISTORY_IMPORT_COMMAND} import ${importId} expired; upload the bundle again to preview it`,
      );
    }
    return entry;
  }

  async #selectAccount(accountId: string | undefined): Promise<SiloAccountRecord> {
    const accounts = await this.#repository.listSiloAccounts();
    const result = selectHistoryImportAccount(
      accounts.map((account) => ({
        account,
        id: account.id,
        extensionId: account.extensionId,
        connected: isAccountConnected(account),
      })),
      accountId,
      { explicitOptionName: 'the accountId query parameter', rejectBlankExplicit: true },
    );
    if (!result.ok) throw new AdminHttpError(result.statusCode, result.message);
    return result.account.account;
  }
}

function previewResource(entry: HistoryImportEntry): AdminHistoryImportPreviewResource {
  return {
    id: entry.id,
    accountId: entry.accountId,
    status: 'previewed',
    expiresAt: entry.expiresAt.toISOString(),
    summary: entry.previewSummary,
  };
}

function committedResource(
  entry: HistoryImportEntry,
): AdminHistoryImportCommittedResource {
  const summary = entry.commitSummary;
  if (summary === undefined) {
    throw new Error(`${HISTORY_IMPORT_COMMAND} import ${entry.id} is not committed`);
  }
  return {
    id: entry.id,
    accountId: entry.accountId,
    status: 'committed',
    summary,
  };
}
