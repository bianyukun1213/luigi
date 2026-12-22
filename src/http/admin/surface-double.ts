import { AdminAuthenticator } from './auth.ts';
import type { AdminRouteSurface } from './surface.ts';

/**
 * The one shared `AdminRouteSurface` double (ADR-0041).
 *
 * Both the static OpenAPI generator and the route-contract tests need a
 * surface that registers every route while failing loudly if a handler is
 * reached. The builder is parameterized by the admin root, credential secret
 * and unavailable-operation message so each caller keeps its own behavior
 * without duplicating the 26-operation method list.
 */

export interface AdminSurfaceDoubleOptions {
  readonly adminRoot?: string;
  readonly secret?: string;
  /** Build the error message for an operation the double does not implement. */
  readonly unavailableMessage?: (operation: string) => string;
}

export function createAdminSurfaceDouble(
  overrides: Partial<AdminRouteSurface> = {},
  options: AdminSurfaceDoubleOptions = {},
): AdminRouteSurface {
  const adminRoot = overrides.adminRoot ?? options.adminRoot ?? '/admin';
  const unavailableMessage =
    options.unavailableMessage ?? ((operation: string) => `stub admin: ${operation}`);
  const unavailable = (operation: string): never => {
    throw new Error(unavailableMessage(operation));
  };
  const base: AdminRouteSurface = {
    adminRoot,
    ownSites: [],
    auth: new AdminAuthenticator(options.secret ?? 'management-secret', adminRoot),
    async listAccountViews() {
      return unavailable('listAccountViews');
    },
    async getAccountView() {
      return unavailable('getAccountView');
    },
    listExtensionViews() {
      return unavailable('listExtensionViews');
    },
    async listAuthorViews() {
      return unavailable('listAuthorViews');
    },
    async getAuthorView() {
      return unavailable('getAuthorView');
    },
    async refreshAuthor() {
      return unavailable('refreshAuthor');
    },
    async connectAccount() {
      return unavailable('connectAccount');
    },
    async disconnectAccount() {
      return unavailable('disconnectAccount');
    },
    startRedirectFlow() {
      return unavailable('startRedirectFlow');
    },
    getRedirectFlow() {
      return unavailable('getRedirectFlow');
    },
    async completeOAuthCallback() {
      return unavailable('completeOAuthCallback');
    },
    async listBlocklistEntries() {
      return unavailable('listBlocklistEntries');
    },
    async addBlocklistEntry() {
      return unavailable('addBlocklistEntry');
    },
    async removeBlocklistEntry() {
      return unavailable('removeBlocklistEntry');
    },
    async listInteractionViews() {
      return unavailable('listInteractionViews');
    },
    async getInteractionView() {
      return unavailable('getInteractionView');
    },
    async listExaminedViews() {
      return unavailable('listExaminedViews');
    },
    async resendTarget() {
      return unavailable('resendTarget');
    },
    async tombstoneSourcePage() {
      return unavailable('tombstoneSourcePage');
    },
    async listSyndicationMappings() {
      return unavailable('listSyndicationMappings');
    },
    async getDiscoveryState() {
      return unavailable('getDiscoveryState');
    },
    async importSyndicationMappings() {
      return unavailable('importSyndicationMappings');
    },
    async listTaskViews() {
      return unavailable('listTaskViews');
    },
    triggerTask() {
      return unavailable('triggerTask');
    },
    async createHistoryImport() {
      return unavailable('createHistoryImport');
    },
    getHistoryImport() {
      return unavailable('getHistoryImport');
    },
    async commitHistoryImport() {
      return unavailable('commitHistoryImport');
    },
  };
  return { ...base, ...overrides };
}

/** The test-facing name for the shared surface double. */
export function stubAdminSurface(
  overrides: Partial<AdminRouteSurface> = {},
): AdminRouteSurface {
  return createAdminSurfaceDouble(overrides);
}
