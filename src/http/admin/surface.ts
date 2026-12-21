import type { CredentialFlow } from '../../extension/interface.ts';
import type {
  DiscoveryStateRecord,
  SyndicationMappingRecord,
} from '../../repository/interface.ts';
import type { ScheduledLoopWakeOptions } from '../../scheduling/scheduled-loop.ts';
import type { TaskDescriptor, TaskView } from '../../scheduling/task-registry.ts';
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
  /** Every registered task's current state, as the Tasks page and JSON API show it. */
  listTaskViews(): Promise<TaskView[]>;
  /** Wake one scheduled task's loop; rejections carry a public HTTP status. */
  triggerTask(id: string, options?: ScheduledLoopWakeOptions): TaskDescriptor;
}
