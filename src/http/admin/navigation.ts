import { resolve } from 'node:path';

import type { ExtensionRegistry } from '../../extension/registry.ts';
import { adminClientModulePath } from './client-modules.ts';
import { ADMIN_TABS } from './shell.ts';
import type { AdminTab, AdminTabKey } from './shell.ts';

/**
 * The admin navigation assembled once while the admin surface starts (ADR-0042).
 *
 * Core tabs keep their fixed order; each registered extension's pages become
 * tabs after the page's chosen core anchor, defaulting to the end of the core
 * tabs and following registry and declaration order within one anchor. Every
 * page has a fixed address `<adminRoot>/<extensionId>/<pageId>` and a client
 * entry declared relative to its extension's own admin `client/` directory.
 */
export interface AdminExtensionPageEntry {
  readonly extensionId: string;
  readonly pageId: string;
  /** The tab key, equal to the page path. */
  readonly key: AdminTabKey;
  /** The page path relative to the configured admin root. */
  readonly path: string;
  readonly label: string;
  readonly title: string;
  /** The extension-supplied body HTML fragment wrapped by the core layout. */
  readonly body: string;
  /** The browser module entry relative to the extension's admin `client/` directory. */
  readonly client: string;
  /** The browser module path relative to the configured admin root. */
  readonly clientPath: string;
  /** The resolved disk file of the declared browser module entry. */
  readonly clientFile: string;
  /** The resolved extension admin `client/` directory. */
  readonly clientRoot: string;
}

/** The tabs and extension admin pages fixed for one admin surface. */
export interface AdminNavigation {
  readonly tabs: readonly AdminTab[];
  readonly pages: readonly AdminExtensionPageEntry[];
  page(extensionId: string, pageId: string): AdminExtensionPageEntry | undefined;
  /**
   * Resolve one requested module path under `<extensionId>/client/...` to the
   * declared file. Undeclared files, unregistered extensions and any escaping
   * or malformed path answer undefined.
   */
  clientFile(extensionId: string, requested: string): string | undefined;
}

const CORE_TAB_KEYS = new Set<string>(ADMIN_TABS.map((tab) => tab.key));

class BuiltAdminNavigation implements AdminNavigation {
  readonly tabs: readonly AdminTab[];
  readonly pages: readonly AdminExtensionPageEntry[];
  readonly #pagesByPath = new Map<string, AdminExtensionPageEntry>();
  readonly #clientsByExtension = new Map<string, Map<string, AdminExtensionPageEntry>>();

  constructor(
    tabs: readonly AdminTab[],
    pages: readonly AdminExtensionPageEntry[],
  ) {
    this.tabs = tabs;
    this.pages = pages;
    for (const page of pages) {
      this.#pagesByPath.set(page.path, page);
      let clients = this.#clientsByExtension.get(page.extensionId);
      if (clients === undefined) {
        clients = new Map();
        this.#clientsByExtension.set(page.extensionId, clients);
      }
      if (!clients.has(page.client)) clients.set(page.client, page);
    }
  }

  page(extensionId: string, pageId: string): AdminExtensionPageEntry | undefined {
    return this.#pagesByPath.get(`${extensionId}/${pageId}`);
  }

  clientFile(extensionId: string, requested: string): string | undefined {
    const declared = this.#clientsByExtension.get(extensionId)?.get(requested);
    if (declared === undefined) return undefined;
    const resolved = adminClientModulePath(requested, declared.clientRoot);
    return resolved === declared.clientFile ? resolved : undefined;
  }
}

/** Build and validate the admin navigation from the startup extension registry. */
export function buildAdminNavigation(registry: ExtensionRegistry): AdminNavigation {
  const tabsByAnchor = new Map<string, AdminTab[]>();
  const endTabs: AdminTab[] = [];
  const pages: AdminExtensionPageEntry[] = [];
  const seenPaths = new Set<string>();

  for (const extensionId of registry.ids()) {
    const extension = registry.get(extensionId);
    if (extension === undefined) continue;
    const admin = extension.admin;
    if (admin === undefined) continue;
    assertPageSegment(extensionId, 'extension id');
    const seenIds = new Set<string>();
    for (const page of admin.pages) {
      if (seenIds.has(page.id)) {
        throw new Error(`duplicate extension admin page id: ${extensionId}/${page.id}`);
      }
      seenIds.add(page.id);
      assertPageSegment(page.id, 'page id');
      const path = `${extensionId}/${page.id}`;
      if (seenPaths.has(path)) {
        throw new Error(`duplicate extension admin page path: ${path}`);
      }
      seenPaths.add(path);
      if (page.after !== undefined && !CORE_TAB_KEYS.has(page.after)) {
        throw new Error(
          `extension admin page ${path} follows an unknown core tab: ${String(page.after)}`,
        );
      }
      const document = page.render();
      if (
        typeof document.title !== 'string' ||
        typeof document.body !== 'string' ||
        typeof document.client !== 'string'
      ) {
        throw new Error(`extension admin page ${path} rendered an invalid page document`);
      }
      const clientRoot = resolve(admin.directory, 'client');
      const clientFile = adminClientModulePath(document.client, clientRoot);
      if (clientFile === undefined) {
        throw new Error(
          `extension admin page ${path} declares an invalid client entry: ${document.client}`,
        );
      }
      const entry: AdminExtensionPageEntry = {
        extensionId,
        pageId: page.id,
        key: path,
        path,
        label: page.label,
        title: document.title,
        body: document.body,
        client: document.client,
        clientPath: `${extensionId}/client/${document.client}`,
        clientFile,
        clientRoot,
      };
      pages.push(entry);
      const tab: AdminTab = { key: path, label: page.label, path };
      if (page.after === undefined) {
        endTabs.push(tab);
      } else {
        const bucket = tabsByAnchor.get(page.after) ?? [];
        bucket.push(tab);
        tabsByAnchor.set(page.after, bucket);
      }
    }
  }

  const tabs: AdminTab[] = [];
  for (const core of ADMIN_TABS) {
    tabs.push(core);
    tabs.push(...(tabsByAnchor.get(core.key) ?? []));
  }
  tabs.push(...endTabs);
  return new BuiltAdminNavigation(tabs, pages);
}

function assertPageSegment(value: string, what: string): void {
  if (value === '' || value === '.' || value === '..' || /[\\/?#%\s]/.test(value)) {
    throw new Error(`invalid extension admin ${what}: ${JSON.stringify(value)}`);
  }
}
