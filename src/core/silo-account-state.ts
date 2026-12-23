import type { SiloAccountRecord } from '../repository/interface.ts';

/**
 * The stored connection state of one silo account. Extension registration and
 * the capability needed by a particular operation are separate facts.
 */
export type SiloAccountConnection =
  | 'connected'
  | 'disabled'
  | 'missing-credential'
  | 'credential-error';

/** The account's own connection state, independent of any extension registry. */
export function siloAccountConnection(account: SiloAccountRecord): SiloAccountConnection {
  if (account.disabledAt !== undefined) return 'disabled';
  if (account.credentialError !== undefined) return 'credential-error';
  if (account.credential === '') return 'missing-credential';
  return 'connected';
}

/**
 * Whether the stored account is connected. This reads persisted facts only:
 * checking it never decrypts the credential or changes the account.
 */
export function isAccountConnected(account: SiloAccountRecord): boolean {
  return siloAccountConnection(account) === 'connected';
}
