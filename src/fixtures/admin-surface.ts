import { AdminAuthenticator } from '../http/admin/auth.ts';
import type { AdminRouteSurface } from '../http/admin/surface.ts';

/**
 * A minimal `AdminRouteSurface` for tests that only need the route
 * registrations. Every operation throws unless a test overrides it, so an
 * unexpected call is visible instead of silently returning empty data.
 */
export function stubAdminSurface(
  overrides: Partial<AdminRouteSurface> = {},
): AdminRouteSurface {
  const adminRoot = overrides.adminRoot ?? '/admin';
  const base: AdminRouteSurface = {
    adminRoot,
    ownSites: [],
    auth: new AdminAuthenticator('management-secret', adminRoot),
    async listAccountViews() {
      throw new Error('stub admin: listAccountViews');
    },
    async getAccountView() {
      throw new Error('stub admin: getAccountView');
    },
    listExtensionViews() {
      throw new Error('stub admin: listExtensionViews');
    },
    async listAuthorViews() {
      throw new Error('stub admin: listAuthorViews');
    },
    async getAuthorView() {
      throw new Error('stub admin: getAuthorView');
    },
    async refreshAuthor() {
      throw new Error('stub admin: refreshAuthor');
    },
    async connectAccount() {
      throw new Error('stub admin: connectAccount');
    },
    async disconnectAccount() {
      throw new Error('stub admin: disconnectAccount');
    },
    startRedirectFlow() {
      throw new Error('stub admin: startRedirectFlow');
    },
    getRedirectFlow() {
      throw new Error('stub admin: getRedirectFlow');
    },
    async completeOAuthCallback() {
      throw new Error('stub admin: completeOAuthCallback');
    },
    async listBlocklistEntries() {
      throw new Error('stub admin: listBlocklistEntries');
    },
    async addBlocklistEntry() {
      throw new Error('stub admin: addBlocklistEntry');
    },
    async removeBlocklistEntry() {
      throw new Error('stub admin: removeBlocklistEntry');
    },
    async listInteractionViews() {
      throw new Error('stub admin: listInteractionViews');
    },
    async getInteractionView() {
      throw new Error('stub admin: getInteractionView');
    },
    async listExaminedViews() {
      throw new Error('stub admin: listExaminedViews');
    },
    async resendTarget() {
      throw new Error('stub admin: resendTarget');
    },
    async tombstoneSourcePage() {
      throw new Error('stub admin: tombstoneSourcePage');
    },
    async listSyndicationMappings() {
      throw new Error('stub admin: listSyndicationMappings');
    },
    async getDiscoveryState() {
      throw new Error('stub admin: getDiscoveryState');
    },
    async importSyndicationMappings() {
      throw new Error('stub admin: importSyndicationMappings');
    },
    async listTaskViews() {
      throw new Error('stub admin: listTaskViews');
    },
    triggerTask() {
      throw new Error('stub admin: triggerTask');
    },
    async createHistoryImport() {
      throw new Error('stub admin: createHistoryImport');
    },
    getHistoryImport() {
      throw new Error('stub admin: getHistoryImport');
    },
    async commitHistoryImport() {
      throw new Error('stub admin: commitHistoryImport');
    },
  };
  return { ...base, ...overrides };
}
