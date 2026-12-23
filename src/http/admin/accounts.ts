import type { SiloAccountResource } from './schemas/accounts.ts';

/**
 * One silo account as the admin JSON API exposes it. The type is inferred from
 * the registered `SiloAccount` TypeBox schema, the one declaration of the
 * resource fields.
 */
export type AdminAccountView = SiloAccountResource;
