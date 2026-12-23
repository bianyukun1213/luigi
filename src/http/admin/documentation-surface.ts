import { AdminAuthenticator } from './auth.ts';
import type { AdminRouteSurface } from './surface.ts';

/**
 * The `AdminRouteSurface` used while generating the static OpenAPI document.
 *
 * Documentation generation needs every route registered, and must never call
 * a handler. This surface belongs to that production workflow; the route
 * contract tests own their separate double.
 */
export function documentationAdminSurface(adminRoot = '/admin'): AdminRouteSurface {
  const unavailable = (operation: string): never => {
    throw new Error(`openapi generation must not call AdminRouteSurface.${operation}`);
  };
  return {
    adminRoot,
    ownSites: [],
    auth: new AdminAuthenticator('openapi-generation', adminRoot),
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
}
