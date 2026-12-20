import type { ExtensionContext } from '../extension/interface.ts';
import type { AnyExtension, ExtensionRegistry } from '../extension/registry.ts';
import type {
  RegistrationLedgerKey,
  Repository,
  SiloAccountRecord,
} from '../repository/interface.ts';
import type { Logger } from './logger.ts';

/**
 * Reconciliation of extension-owned external registrations (for example, a
 * silo's per-language command menus). The core knows only opaque keys and a
 * desired/apply contract; the extension owns keys, credential use, API shapes
 * and redaction, while the core owns timing, retry classification and state.
 *
 * In-process state remembers what happened this run: a successful key is not
 * applied again on later polls, a transient failure is retried on later polls,
 * and a permanent failure waits for a restart or reconnect. The repository
 * ledger remembers the dedicated registrations that actually succeeded on the
 * external side, keyed by the extension's stable identity, so a later
 * configuration that stops desiring one can remove exactly those and nothing
 * else. The reserved fallback key `'default'` is always reasserted and is never
 * recorded or removed.
 *
 * The ledger is written only after the extension's external call succeeds, and
 * pruned only after its removal call succeeds. A failed ledger write after a
 * successful call leaves the in-process work pending, so a later poll repeats
 * the idempotent call and converges the ledger.
 */

type RegistrationStatus = 'applied' | 'retry' | 'permanent';

interface RegistrationAttemptState {
  readonly desired: boolean;
  readonly status: RegistrationStatus;
}

const FALLBACK_REGISTRATION_KEY = 'default';

export interface ExtensionRegistrationCoordinatorOptions {
  readonly repo: Pick<
    Repository,
    | 'listSiloAccounts'
    | 'listRegistrationLedgerEntries'
    | 'getRegistrationLedgerEntry'
    | 'addRegistrationLedgerEntry'
    | 'removeRegistrationLedgerEntry'
  >;
  readonly registry: ExtensionRegistry;
  readonly logger: Logger;
  /** Decrypt one stored account credential; a failure is logged and skipped. */
  readonly decryptCredential: (account: SiloAccountRecord) => Promise<string>;
  /** Build the extension context for one apply call. */
  readonly context: () => ExtensionContext;
}

export class ExtensionRegistrationCoordinator {
  readonly #repo: ExtensionRegistrationCoordinatorOptions['repo'];
  readonly #registry: ExtensionRegistry;
  readonly #logger: Logger;
  readonly #decryptCredential: (account: SiloAccountRecord) => Promise<string>;
  readonly #context: () => ExtensionContext;
  /** Account id -> registration key -> in-process attempt state. */
  readonly #state = new Map<string, Map<string, RegistrationAttemptState>>();

  constructor(options: ExtensionRegistrationCoordinatorOptions) {
    this.#repo = options.repo;
    this.#registry = options.registry;
    this.#logger = options.logger;
    this.#decryptCredential = options.decryptCredential;
    this.#context = options.context;
  }

  /**
   * Reassert every desired registration for every connected account and clean
   * up every recorded registration that is no longer desired. Resets the
   * in-process retry state first, so a permanent failure from a previous run or
   * connection is attempted again. Disconnected accounts keep their durable
   * ledger rows and are cleaned when they next connect. Never throws.
   */
  async reconcileAll(): Promise<void> {
    let accounts: SiloAccountRecord[];
    try {
      accounts = await this.#repo.listSiloAccounts();
    } catch (error) {
      this.#logger.warn('extension registrations could not be listed for startup reconciliation', {
        error: errorText(error),
      });
      return;
    }
    for (const account of accounts) {
      if (!isConnected(account)) {
        this.#state.delete(account.id);
        continue;
      }
      await this.#reconcileAccount(account, undefined);
    }
  }

  /**
   * Reassert every desired registration and clean up stale ledger keys for one
   * freshly connected account, resetting its in-process state so retained keys
   * are overwritten. The caller supplies the credential it just stored. Never
   * throws.
   */
  async reconcileAccount(account: SiloAccountRecord, credential: string): Promise<void> {
    await this.#reconcileAccount(account, credential);
  }

  /**
   * Retry only work whose previous attempt failed transiently or was rate
   * limited for this account: desired registrations that still need applying
   * and pending removals whose ledger row still exists. Never throws and never
   * touches successful sibling keys or permanent failures.
   */
  async retryPending(account: SiloAccountRecord, credential: string): Promise<void> {
    try {
      const extension = this.#extensionWithRegistrations(account);
      if (extension === undefined) return;
      const state = this.#state.get(account.id);
      if (state === undefined) return;
      const retrying = [...state.entries()].filter(
        ([, attempt]) => attempt.status === 'retry',
      );
      if (retrying.length === 0) return;
      const desired = this.#desiredKeys(extension, account);
      if (desired === undefined) return;
      const desiredSet = new Set(desired);
      for (const [key, attempt] of retrying) {
        if (attempt.desired) {
          if (!desiredSet.has(key)) continue;
          await this.#attempt(extension, account, credential, key, true);
          continue;
        }
        if (key === FALLBACK_REGISTRATION_KEY || desiredSet.has(key)) continue;
        const ledgerKey = this.#ledgerKey(account, key);
        let stillRecorded: boolean;
        try {
          stillRecorded = (await this.#repo.getRegistrationLedgerEntry(ledgerKey)) !== undefined;
        } catch (error) {
          this.#logger.warn(
            'extension registration removal could not be checked against the ledger; it will be retried on a later poll',
            {
              siloAccountId: account.id,
              extensionId: account.extensionId,
              key,
              desired: false,
              retry: true,
              error: redactSecret(errorText(error), credential),
            },
          );
          continue;
        }
        if (!stillRecorded) {
          // The durable record is already gone, so there is nothing left to
          // remove; converge the in-process state without another delete call.
          state.set(key, { desired: false, status: 'applied' });
          continue;
        }
        await this.#attempt(extension, account, credential, key, false);
      }
    } catch (error) {
      this.#logger.warn('extension registration retry pass failed', {
        siloAccountId: account.id,
        extensionId: account.extensionId,
        error: redactSecret(errorText(error), credential),
      });
    }
  }

  /** Forget in-process registration status for an account, e.g. on disconnect. */
  forgetAccount(accountId: string): void {
    // The durable ledger deliberately survives disconnection; only the
    // in-process retry state is dropped. Reconnecting reconciles the ledger
    // with the fresh credential.
    this.#state.delete(accountId);
  }

  async #reconcileAccount(
    account: SiloAccountRecord,
    suppliedCredential: string | undefined,
  ): Promise<void> {
    let credential = suppliedCredential;
    try {
      const extension = this.#extensionWithRegistrations(account);
      if (extension === undefined) {
        this.#state.delete(account.id);
        return;
      }
      // Reset before applying: retained keys are overwritten on every
      // startup/reconnect and a previously permanent key is attempted again.
      this.#state.set(account.id, new Map());
      const desired = this.#desiredKeys(extension, account);
      if (desired === undefined) return;
      const desiredSet = new Set(desired);

      let removals: string[] = [];
      try {
        const recorded = await this.#repo.listRegistrationLedgerEntries({
          extensionId: account.extensionId,
          identityAccount: account.identity.accountId,
        });
        removals = recorded
          .map((entry) => entry.registrationKey)
          .filter(
            (key) => key !== FALLBACK_REGISTRATION_KEY && !desiredSet.has(key),
          );
      } catch (error) {
        this.#logger.warn(
          'extension registration ledger could not be read; recorded removals wait for the next reconciliation',
          {
            siloAccountId: account.id,
            extensionId: account.extensionId,
            error: redactSecret(errorText(error), credential ?? ''),
          },
        );
      }

      if (desired.length === 0 && removals.length === 0) return;
      if (credential === undefined) {
        try {
          credential = await this.#decryptCredential(account);
        } catch {
          this.#logger.warn('extension registrations skipped because the credential could not be decrypted', {
            siloAccountId: account.id,
            extensionId: account.extensionId,
          });
          return;
        }
      }
      for (const key of desired) {
        await this.#attempt(extension, account, credential, key, true);
      }
      for (const key of removals) {
        await this.#attempt(extension, account, credential, key, false);
      }
    } catch (error) {
      this.#logger.warn('extension registration reconciliation failed', {
        siloAccountId: account.id,
        extensionId: account.extensionId,
        error: redactSecret(errorText(error), credential ?? ''),
      });
    }
  }

  #extensionWithRegistrations(account: SiloAccountRecord): AnyExtension | undefined {
    const extension = this.#registry.get(account.extensionId);
    if (
      extension === undefined ||
      extension.desiredRegistrations === undefined ||
      extension.applyRegistration === undefined
    ) {
      return undefined;
    }
    return extension;
  }

  #desiredKeys(extension: AnyExtension, account: SiloAccountRecord): readonly string[] | undefined {
    let raw: readonly string[];
    try {
      raw = extension.desiredRegistrations!(account.identity);
    } catch (error) {
      this.#logger.warn('extension desired registrations could not be read', {
        siloAccountId: account.id,
        extensionId: account.extensionId,
        error: errorText(error),
      });
      return undefined;
    }
    if (!Array.isArray(raw)) return undefined;
    const seen = new Set<string>();
    const keys: string[] = [];
    for (const key of raw) {
      if (typeof key !== 'string' || key === '' || seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
    return keys;
  }

  #ledgerKey(account: SiloAccountRecord, registrationKey: string): RegistrationLedgerKey {
    return {
      extensionId: account.extensionId,
      identityAccount: account.identity.accountId,
      registrationKey,
    };
  }

  async #attempt(
    extension: AnyExtension,
    account: SiloAccountRecord,
    credential: string,
    key: string,
    desired: boolean,
  ): Promise<void> {
    let state = this.#state.get(account.id);
    if (state === undefined) {
      state = new Map();
      this.#state.set(account.id, state);
    }
    try {
      await extension.applyRegistration!(
        this.#context(),
        account.identity,
        key,
        desired,
        credential,
      );
    } catch (error) {
      let retry = false;
      try {
        const disposition = extension.classifyError(error);
        retry = disposition === 'transient' || disposition === 'rateLimited';
      } catch {
        retry = false;
      }
      state.set(key, { desired, status: retry ? 'retry' : 'permanent' });
      this.#logger.warn(
        retry
          ? 'extension registration failed; it will be retried on a later poll'
          : 'extension registration failed and needs operator action; it will be retried after restart or reconnect',
        {
          siloAccountId: account.id,
          extensionId: account.extensionId,
          key,
          desired,
          retry,
          error: redactSecret(errorText(error), credential),
        },
      );
      return;
    }

    // The external call succeeded. The record of a dedicated registration, or
    // its pruning after a successful removal, must not be lost silently: a
    // failed ledger write leaves this key pending so a later poll repeats the
    // idempotent external call and converges the ledger.
    if (key !== FALLBACK_REGISTRATION_KEY) {
      const ledgerKey = this.#ledgerKey(account, key);
      if (desired) {
        try {
          await this.#repo.addRegistrationLedgerEntry(ledgerKey);
        } catch (error) {
          state.set(key, { desired: true, status: 'retry' });
          this.#logger.warn(
            'extension registration succeeded but could not be recorded in the ledger; it will be retried on a later poll',
            {
              siloAccountId: account.id,
              extensionId: account.extensionId,
              key,
              desired,
              retry: true,
              error: redactSecret(errorText(error), credential),
            },
          );
          return;
        }
      } else {
        try {
          await this.#repo.removeRegistrationLedgerEntry(ledgerKey);
        } catch (error) {
          state.set(key, { desired: false, status: 'retry' });
          this.#logger.warn(
            'extension registration was removed but its ledger record could not be pruned; it will be retried on a later poll',
            {
              siloAccountId: account.id,
              extensionId: account.extensionId,
              key,
              desired,
              retry: true,
              error: redactSecret(errorText(error), credential),
            },
          );
          return;
        }
      }
    }

    state.set(key, { desired, status: 'applied' });
    this.#logger.debug('extension registration applied', {
      siloAccountId: account.id,
      extensionId: account.extensionId,
      key,
      desired,
    });
  }
}

function isConnected(account: SiloAccountRecord): boolean {
  return (
    account.credential !== '' &&
    account.disabledAt === undefined &&
    account.credentialError === undefined
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function redactSecret(text: string, secret: string): string {
  if (secret === '') return text;
  let redacted = text.split(secret).join('[redacted]');
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret) redacted = redacted.split(encoded).join('[redacted]');
  return redacted;
}
