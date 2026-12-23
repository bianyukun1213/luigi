import { builtInExtensionAdminDeclarations } from '../../extensions/index.ts';
import { AdminAuthenticator } from './auth.ts';
import { composeExtensionAdmin } from './contributions.ts';
import type { ExtensionAdminDeclarationSource } from './contributions.ts';
import type { AdminRouteSurface } from './surface.ts';

/**
 * The `AdminRouteSurface` used while generating the static OpenAPI document.
 *
 * Documentation generation composes every canonical built-in extension's
 * static admin declarations, independent of any deployment's enabled set, and
 * must never call a handler. No extension instance is constructed and no
 * runtime service is supplied. This surface belongs to that production
 * workflow; the route contract tests own their separate double.
 *
 * The declaration list is injectable so contract tests can add a fixture
 * declaration; production callers omit it and compose the built-ins.
 */
export function documentationAdminSurface(
  adminRoot = '/admin',
  adminDeclarations: readonly ExtensionAdminDeclarationSource[] = builtInExtensionAdminDeclarations(),
): AdminRouteSurface {
  const unavailable = (operation: string): never => {
    throw new Error(`openapi generation must not call AdminRouteSurface.${operation}`);
  };
  const extensionAdmin = composeExtensionAdmin(adminDeclarations);
  return {
    adminRoot,
    extensionAdmin,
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
  };
}
