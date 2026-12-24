/**
 * The shared Eta administration shell data (ticket 34).
 *
 * Every administration view hands the layout the same document metadata: the
 * page title, the configured admin root, the active tab key and the ordered
 * navigation links with their prefixed hrefs. Templates own the document,
 * navigation markup, inline style and inline script.
 */

import type { ExtensionAdminCoreTab } from '../../extension/admin.ts';
import { luigiVersion } from '../../package-version.ts';

/** The admin tabs the shell can mark as current: core tabs or extension page paths. */
export type AdminTabKey = string;

/** The fixed core admin tab keys an extension page may follow through `after`. */
export type AdminCoreTabKey = ExtensionAdminCoreTab;

/** One entry of the shared tab header. */
export interface AdminTab {
  readonly key: AdminTabKey;
  readonly label: string;
  /** The tab's path relative to the configured admin root; empty for Accounts. */
  readonly path: string;
}

/** The tabs the shared header renders, in display order. */
export const ADMIN_TABS: readonly AdminTab[] = [
  { key: 'accounts', label: 'Accounts', path: '' },
  { key: 'interactions', label: 'Interactions', path: 'interactions' },
  { key: 'authors', label: 'Authors', path: 'authors' },
  { key: 'blocklist', label: 'Blocklist', path: 'blocklist' },
  { key: 'mappings', label: 'Mappings', path: 'mappings' },
  { key: 'tasks', label: 'Tasks', path: 'tasks' },
  { key: 'own-sites', label: 'Own sites', path: 'own-sites' },
];

/** The bare specifier under which admin pages can import the core browser toolkit. */
export const ADMIN_BROWSER_TOOLKIT_SPECIFIER = 'luigi-admin-toolkit';

/** An import map published by the shared admin layout. */
export interface AdminImportMap {
  readonly imports: Readonly<Record<string, string>>;
}

/**
 * The import map that makes the core admin browser toolkit available under its
 * stable bare specifier. The toolkit itself stays served under the configured
 * admin root behind the existing admin authentication.
 */
export function adminBrowserToolkitImportMap(adminRoot: string): AdminImportMap {
  return {
    imports: {
      [ADMIN_BROWSER_TOOLKIT_SPECIFIER]: adminClientModuleHref('shared', adminRoot),
    },
  };
}

/**
 * Serialize an import map for a raw-text script element. Escaping `<` keeps a
 * value from closing the element; the remaining escapes preserve the same JSON
 * value while avoiding raw-text script hazards.
 */
export function serializeAdminImportMap(importMap: AdminImportMap): string {
  return JSON.stringify(importMap)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

/** One tab's public URL under the configured admin root. */
export function adminTabHref(tab: AdminTab, adminRoot: string): string {
  return tab.path === '' ? adminRoot : `${adminRoot}/${tab.path}`;
}

/** One navigation link as the Eta navigation partial renders it. */
export interface AdminNavItem {
  readonly key: AdminTabKey;
  readonly label: string;
  readonly href: string;
  readonly current: boolean;
}

/** The data the shared layout and navigation partials read. */
export interface AdminPageShell {
  readonly title: string;
  readonly adminRoot: string;
  readonly activeTab: AdminTabKey;
  readonly tabs: readonly AdminNavItem[];
  /** The running build's package.json version, or null when unavailable. */
  readonly version: string | null;
  /** The admin-root-prefixed URL of the page's native browser ES module entry. */
  readonly clientModule?: string;
}

/** The admin-root-prefixed URL of a native browser ES module entry. */
export function adminClientModuleHref(moduleName: string, adminRoot: string): string {
  return `${adminRoot}/client/${moduleName}.js`;
}

export function adminPageShell(options: {
  readonly title: string;
  readonly adminRoot: string;
  readonly activeTab: AdminTabKey;
  readonly clientModule?: string;
  /** Defaults to the cached package.json version shared by every consumer. */
  readonly version?: string | null;
  /** The full ordered tab list; defaults to the core tabs. */
  readonly tabs?: readonly AdminTab[];
}): AdminPageShell {
  const tabs = options.tabs ?? ADMIN_TABS;
  return {
    title: options.title,
    adminRoot: options.adminRoot,
    activeTab: options.activeTab,
    version: options.version === undefined ? luigiVersion : options.version,
    tabs: tabs.map((tab) => ({
      key: tab.key,
      label: tab.label,
      href: adminTabHref(tab, options.adminRoot),
      current: tab.key === options.activeTab,
    })),
    ...(options.clientModule === undefined ? {} : { clientModule: options.clientModule }),
  };
}

/** The page metadata one core administration shell supplies to the layout. */
export interface CoreAdminPageShellOptions {
  readonly title: string;
  readonly adminRoot?: string;
  readonly activeTab: AdminTabKey;
  /** The core browser module name without its `.js` suffix. */
  readonly clientModule: string;
  /** The full ordered tab list; defaults to the core tabs. */
  readonly tabs?: readonly AdminTab[];
}

/**
 * Build the shared layout data for one core administration page: its active
 * tab, the ordered tabs of the running admin surface and the admin-root-
 * prefixed client module URL. Extension page shells use `adminPageShell`
 * directly because they declare their own client path.
 */
export function coreAdminPageShell(options: CoreAdminPageShellOptions): AdminPageShell {
  const adminRoot = options.adminRoot ?? '/admin';
  return adminPageShell({
    title: options.title,
    adminRoot,
    activeTab: options.activeTab,
    clientModule: adminClientModuleHref(options.clientModule, adminRoot),
    ...(options.tabs === undefined ? {} : { tabs: options.tabs }),
  });
}
