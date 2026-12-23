import { AdminAuthenticator } from '../../../src/http/admin/auth.ts';
import type { AdminRouteSurface } from '../../../src/http/admin/surface.ts';

/**
 * The shared `AdminRouteSurface` double for the route-contract tests (ADR-0041).
 *
 * The tests need a surface that registers every route while failing loudly if
 * a handler is reached. Callers supply only the fields they want to override.
 */

export function stubAdminSurface(
  overrides: Partial<AdminRouteSurface> = {},
): AdminRouteSurface {
  const adminRoot = overrides.adminRoot ?? '/admin';
  const unavailable = (operation: string): never => {
    throw new Error(`stub admin: ${operation}`);
  };
  const base: AdminRouteSurface = {
    adminRoot,
    ownSites: [],
    auth: new AdminAuthenticator('management-secret', adminRoot),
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
