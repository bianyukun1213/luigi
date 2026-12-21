import type { CredentialFlow } from '../../extension/interface.ts';
import type {
  DiscoveryStateRecord,
  SyndicationMappingRecord,
} from '../../repository/interface.ts';
import type { AdminAuthorRefreshResponse, AdminAuthorView } from './authors.ts';
import type { AdminAuthenticator } from './auth.ts';
import type { AdminAccountView } from './views/accounts.ts';

/**
 * The administration surface the protected Fastify plugin depends on. The
 * concrete `AdminSurface` implements it; later family tickets extend it with
 * the operations their route modules need instead of editing the bridge.
 */

export interface AdminExtensionView {
  readonly id: string;
  readonly displayName: string;
  readonly credentialFlow: CredentialFlow;
}

export interface AdminRouteSurface {
  readonly adminRoot: string;
  /** The canonical own-site domains from configuration, shown read-only. */
  readonly ownSites: readonly string[];
  /** Luigi's administration credential policy and cookie settings. */
  readonly auth: AdminAuthenticator;
  /** The account list as the JSON API exposes it. */
  listAccountViews(): Promise<AdminAccountView[]>;
  /** The account list with extension display names, as the page shows it. */
  listAccountPageViews(): Promise<AdminAccountView[]>;
  /** The registered extensions as the JSON API exposes them. */
  listExtensionViews(): AdminExtensionView[];
  /**
   * The recorded authors as the JSON API exposes them. `rawFilter` is the
   * first submitted `extension` or legacy `extensionId` value, untrimmed; the
   * application trims it and rejects a blank filter with a public 400.
   */
  listAuthorViews(rawFilter?: string): Promise<AdminAuthorView[]>;
  /**
   * Refresh one author by extension and untrimmed reference. The application
   * trims both fields and maps domain failures to the standard HTTP errors.
   */
  refreshAuthorByReference(
    extensionId: string,
    reference: string,
  ): Promise<AdminAuthorRefreshResponse>;
  /** Every stored syndication mapping, as the mappings page and list API expose it. */
  listSyndicationMappings(): Promise<SyndicationMappingRecord[]>;
  /** The discovery state, including the time of the last completed run. */
  getDiscoveryState(): Promise<DiscoveryStateRecord>;
  /**
   * Parse one mapping import document with the existing domain parser and
   * persist its entries through the pipeline. A malformed document throws the
   * domain `MappingImportError` for the route to map to Luigi's public 400.
   */
  importSyndicationMappings(document: unknown): Promise<SyndicationMappingRecord[]>;
}
