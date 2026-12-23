import type { SiloAccountRecord } from '../../repository/interface.ts';
import type { SiloAccountResource } from './schemas/accounts.ts';

/**
 * One silo account as the admin JSON API exposes it. The type is inferred from
 * the registered `SiloAccount` TypeBox schema, the one declaration of the
 * resource fields.
 */
export type AdminAccountView = SiloAccountResource;

/** Whether one saved silo account is currently usable for work. */
export function isAccountConnected(account: SiloAccountRecord): boolean {
  return (
    account.credential !== '' &&
    account.disabledAt === undefined &&
    account.credentialError === undefined
  );
}
