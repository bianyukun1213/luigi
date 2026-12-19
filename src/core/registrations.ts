import type { ExtensionContext } from '../extension/interface.ts';
import type { AnyExtension, ExtensionRegistry } from '../extension/registry.ts';
import type { Repository, SiloAccountRecord } from '../repository/interface.ts';
import type { Logger } from './logger.ts';

/**
 * Reconciliation of extension-owned external registrations (for example, a
 * silo's per-language command menus). The core knows only opaque keys and a
 * desired/apply contract; the extension owns keys, credential use, API shapes
 * and redaction, while the core owns timing, retry classification and state.
 *
 * State here is in-process only: a successful key is not applied again on later
 * polls in this run, a transient failure is retried on later polls, and a
 * permanent failure waits for a restart or reconnect. Durable registration
 * records belong to a later lifecycle layered on these same apply calls.
 */

type RegistrationStatus = 'applied' | 'retry' | 'permanent';

export interface ExtensionRegistrationCoordinatorOptions {
  readonly repo: Pick<Repository, 'listSiloAccounts'>;
  readonly registry: ExtensionRegistry;
  readonly logger: Logger;
  /** Decrypt one stored account credential; a failure is logged and skipped. */
  readonly decryptCredential: (account: SiloAccountRecord) => Promise<string>;
  /** Build the extension context for one apply call. */
  readonly context: () => ExtensionContext;
}

export class ExtensionRegistrationCoordinator {
  readonly #repo: Pick<Repository, 'listSiloAccounts'>;
  readonly #registry: ExtensionRegistry;
  readonly #logger: Logger;
  readonly #decryptCredential: (account: SiloAccountRecord) => Promise<string>;
  readonly #context: () => ExtensionContext;
  /** Account id -> registration key -> in-process status. */
  readonly #state = new Map<string, Map<string, RegistrationStatus>>();

  constructor(options: ExtensionRegistrationCoordinatorOptions) {
    this.#repo = options.repo;
    this.#registry = options.registry;
    this.#logger = options.logger;
    this.#decryptCredential = options.decryptCredential;
    this.#context = options.context;
  }

  /**
   * Reassert every desired registration for every connected account. Resets
   * the in-process retry state first, so a permanent failure from a previous
   * run or connection is attempted again. Never throws.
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
   * Reassert every desired registration for one freshly connected account,
   * resetting its in-process state so retained keys are overwritten. The
   * caller supplies the credential it just stored. Never throws.
   */
  async reconcileAccount(account: SiloAccountRecord, credential: string): Promise<void> {
    await this.#reconcileAccount(account, credential);
  }

  /**
   * Retry only the keys whose previous attempt failed transiently or was rate
   * limited for this account. Never throws and never touches any other key.
   */
  async retryPending(account: SiloAccountRecord, credential: string): Promise<void> {
    try {
      const extension = this.#extensionWithRegistrations(account);
      if (extension === undefined) return;
      const state = this.#state.get(account.id);
      if (state === undefined) return;
      const retrying = [...state.entries()]
        .filter(([, status]) => status === 'retry')
        .map(([key]) => key);
      if (retrying.length === 0) return;
      const desired = this.#desiredKeys(extension, account);
      if (desired === undefined) return;
      const desiredSet = new Set(desired);
      for (const key of desired) {
        if (state.get(key) !== 'retry' || !desiredSet.has(key)) continue;
        await this.#attempt(extension, account, credential, key, true);
      }
    } catch (error) {
      this.#logger.warn('extension registration retry pass failed', {
        siloAccountId: account.id,
        extensionId: account.extensionId,
        error: redactSecret(errorText(error), credential),
      });
    }
  }

  /** Forget all in-process registration status for an account, e.g. on disconnect. */
  forgetAccount(accountId: string): void {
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
      if (desired === undefined || desired.length === 0) return;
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
      state.set(key, 'applied');
      this.#logger.debug('extension registration applied', {
        siloAccountId: account.id,
        extensionId: account.extensionId,
        key,
        desired,
      });
    } catch (error) {
      let retry = false;
      try {
        const disposition = extension.classifyError(error);
        retry = disposition === 'transient' || disposition === 'rateLimited';
      } catch {
        retry = false;
      }
      state.set(key, retry ? 'retry' : 'permanent');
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
    }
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
