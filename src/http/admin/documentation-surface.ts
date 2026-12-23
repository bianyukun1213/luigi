import type { Pipeline } from '../../core/pipeline.ts';
import { createBuiltInExtensionRegistry } from '../../extensions/index.ts';
import type { Repository } from '../../repository/interface.ts';
import { AdminAuthenticator } from './auth.ts';
import { buildExtensionAdminRoutes } from './extension-routes.ts';
import { buildAdminNavigation } from './navigation.ts';
import type { AdminRouteSurface } from './surface.ts';

/**
 * The `AdminRouteSurface` used while generating the static OpenAPI document.
 *
 * Documentation generation needs every built-in extension's admin pages and
 * routes registered, independent of any deployment's enabled set, and must
 * never call a handler. This surface belongs to that production workflow; the
 * route contract tests own their separate double.
 */
export function documentationAdminSurface(adminRoot = '/admin'): AdminRouteSurface {
  const unavailable = (operation: string): never => {
    throw new Error(`openapi generation must not call AdminRouteSurface.${operation}`);
  };
  const registry = createBuiltInExtensionRegistry();
  const navigation = buildAdminNavigation(registry);
  const extensionRoutes = buildExtensionAdminRoutes(registry, {
    adminRoot,
    pipeline: unavailableService<Pipeline>('pipeline'),
    repository: unavailableService<Repository>('repository'),
    registry,
    ownSites: [],
    now: () => new Date(0),
  });
  return {
    adminRoot,
    navigation,
    extensionRoutes,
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

function unavailableService<T extends object>(service: string): T {
  return new Proxy({} as T, {
    get(_target, property) {
      if (property === 'then') return undefined;
      return (): never => {
        throw new Error(`openapi generation must not call ${service}.${String(property)}`);
      };
    },
  });
}
