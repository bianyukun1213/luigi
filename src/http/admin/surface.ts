import type { CredentialFlow } from '../../extension/interface.ts';
import type {
  DiscoveryStateRecord,
  SyndicationMappingRecord,
} from '../../repository/interface.ts';
import type { AdminAuthenticator } from './auth.ts';
import type { AdminAccountView } from './views/accounts.ts';
import type {
  AdminExaminedView,
  AdminInteractionView,
  InteractionScope,
} from './views/interactions.ts';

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

/** What a resend response should do: redirect, report a missing target or refuse. */
export type AdminResendOutcome =
  | { readonly kind: 'resent'; readonly location: string }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'not-resendable'; readonly message: string };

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
  /** The recorded interactions for the chosen scope, as the Interactions list shows them. */
  listInteractionViews(scope: InteractionScope): Promise<AdminInteractionView[]>;
  /** One recorded interaction with its account, source page and targets, or undefined. */
  getInteractionView(interactionId: string): Promise<AdminInteractionView | undefined>;
  /** The process-local examined-without-a-Webmention window, with account labels. */
  listExaminedViews(): Promise<AdminExaminedView[]>;
  /** Stage one target through the delivery pipeline and resolve the redirect destination. */
  resendTarget(targetId: string): Promise<AdminResendOutcome>;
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
