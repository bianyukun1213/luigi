import { CredentialDecryptionError } from './credential-cipher.ts';
import type { CredentialCipher } from './credential-cipher.ts';
import { errorMessage } from './errors.ts';
import type { Logger } from './logger.ts';
import { silentLogger } from './logger.ts';
import { siloAccountConnection } from './silo-account-state.ts';
import type { AnyExtension, ExtensionRegistry } from '../extension/registry.ts';
import type { Repository, SiloAccountRecord } from '../repository/interface.ts';

/** A stored account and the enabled extension whose work it can perform. */
export interface UsableSiloAccount {
  readonly account: SiloAccountRecord;
  readonly extension: AnyExtension;
}

/** Why an account cannot be handed to silo-facing work. */
export type SiloAccountUnavailableReason =
  | 'account-missing'
  | 'extension-not-enabled'
  | 'account-disabled'
  | 'missing-credential'
  | 'credential-error'
  | 'credential-unreadable';

/** The stored state a worker observes before it asks for a credential. */
export type SiloAccountAvailability =
  | ({ readonly kind: 'usable' } & UsableSiloAccount)
  | {
      readonly kind: 'unavailable';
      readonly reason: Exclude<
        SiloAccountUnavailableReason,
        'account-missing' | 'credential-unreadable'
      >;
    };

/** A credential ready for one silo call, bound to the state it was read with. */
export type SiloAccountCredential =
  | ({
      readonly kind: 'credential';
      readonly credential: string;
    } & UsableSiloAccount)
  | { readonly kind: 'unavailable'; readonly reason: SiloAccountUnavailableReason };

/** A caller asked to start silo work after the account stopped being usable. */
export class SiloAccountUnavailableError extends Error {
  readonly siloAccountId: string;
  readonly reason: SiloAccountUnavailableReason;

  constructor(siloAccountId: string, reason: SiloAccountUnavailableReason) {
    super(`silo account ${siloAccountId} is not usable for silo work: ${reason}`);
    this.name = 'SiloAccountUnavailableError';
    this.siloAccountId = siloAccountId;
    this.reason = reason;
  }
}

export interface SiloAccountAccessOptions {
  readonly repo: Pick<
    Repository,
    | 'listSiloAccounts'
    | 'getSiloAccount'
    | 'markSiloAccountCredentialError'
  >;
  readonly registry: ExtensionRegistry;
  readonly credentialCipher: CredentialCipher;
  readonly logger?: Logger;
}

/**
 * Whether an account and an enabled extension can take silo-facing work.
 * This is the shared policy; callers add their own scheduling, capability and
 * disposition rules.
 */
export function assessSiloAccount(
  account: SiloAccountRecord,
  registry: ExtensionRegistry,
): SiloAccountAvailability {
  const extension = registry.get(account.extensionId);
  if (extension === undefined) {
    return { kind: 'unavailable', reason: 'extension-not-enabled' };
  }
  switch (siloAccountConnection(account)) {
    case 'connected':
      return { kind: 'usable', account, extension };
    case 'disabled':
      return { kind: 'unavailable', reason: 'account-disabled' };
    case 'missing-credential':
      return { kind: 'unavailable', reason: 'missing-credential' };
    case 'credential-error':
      return { kind: 'unavailable', reason: 'credential-error' };
  }
}

/** Enabled, connected accounts in the order supplied by storage. */
export function usableSiloAccounts(
  accounts: readonly SiloAccountRecord[],
  registry: ExtensionRegistry,
): UsableSiloAccount[] {
  const usable: UsableSiloAccount[] = [];
  for (const account of accounts) {
    const assessment = assessSiloAccount(account, registry);
    if (assessment.kind === 'usable') {
      usable.push({ account: assessment.account, extension: assessment.extension });
    }
  }
  return usable;
}

/**
 * One deep module for silo-account work. It owns the enabled-extension gate,
 * stored connection checks and credential handoff; callers keep their own
 * due-time, concurrency, capability and retention rules.
 */
export class SiloAccountAccess {
  readonly #repo: SiloAccountAccessOptions['repo'];
  readonly #registry: ExtensionRegistry;
  readonly #cipher: CredentialCipher;
  readonly #logger: Logger;

  constructor(options: SiloAccountAccessOptions) {
    this.#repo = options.repo;
    this.#registry = options.registry;
    this.#cipher = options.credentialCipher;
    this.#logger = options.logger ?? silentLogger;
  }

  /** The shared state and extension assessment, without decrypting anything. */
  assess(account: SiloAccountRecord): SiloAccountAvailability {
    return assessSiloAccount(account, this.#registry);
  }

  /** Enabled, connected candidates in storage order; credentials stay encrypted. */
  async eligibleAccounts(): Promise<UsableSiloAccount[]> {
    return usableSiloAccounts(await this.#repo.listSiloAccounts(), this.#registry);
  }

  /**
   * Hand out a credential for one silo call. Read and check the latest account
   * first. An unreadable credential is recorded only while it is still the
   * stored ciphertext; a reconnect that replaced it is retried instead.
   */
  async credentialFor(
    accountId: string,
    signal?: AbortSignal,
  ): Promise<SiloAccountCredential> {
    signal?.throwIfAborted();
    let current = await this.#repo.getSiloAccount(accountId);
    signal?.throwIfAborted();
    if (current === undefined) {
      return { kind: 'unavailable', reason: 'account-missing' };
    }
    for (;;) {
      const assessment = this.assess(current);
      if (assessment.kind === 'unavailable') return assessment;

      let credential: string;
      try {
        credential = this.#cipher.decrypt(current.credential);
      } catch (error) {
        if (!(error instanceof CredentialDecryptionError)) throw error;
        signal?.throwIfAborted();
        const latest = await this.#repo.getSiloAccount(accountId);
        signal?.throwIfAborted();
        if (latest === undefined) {
          return { kind: 'unavailable', reason: 'account-missing' };
        }
        if (latest.credential !== current.credential) {
          current = latest;
          continue;
        }
        const latestAssessment = this.assess(latest);
        if (latestAssessment.kind === 'unavailable') return latestAssessment;

        this.#logger.warn('stored credential cannot be decrypted', {
          siloAccountId: latest.id,
          extensionId: latest.extensionId,
          reason: error.message,
        });
        signal?.throwIfAborted();
        let recorded: boolean;
        try {
          recorded = await this.#repo.markSiloAccountCredentialError(
            latest.id,
            latest.credential,
            error.message,
          );
        } catch (writeError) {
          signal?.throwIfAborted();
          this.#logger.warn('silo account credential error could not be recorded', {
            siloAccountId: latest.id,
            extensionId: latest.extensionId,
            error: errorMessage(writeError),
          });
          return { kind: 'unavailable', reason: 'credential-unreadable' };
        }
        signal?.throwIfAborted();
        if (!recorded) {
          const reread = await this.#repo.getSiloAccount(accountId);
          signal?.throwIfAborted();
          if (reread === undefined) {
            return { kind: 'unavailable', reason: 'account-missing' };
          }
          current = reread;
          continue;
        }
        return { kind: 'unavailable', reason: 'credential-unreadable' };
      }
      return {
        kind: 'credential',
        account: current,
        extension: assessment.extension,
        credential,
      };
    }
  }
}
