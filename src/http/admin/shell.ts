/**
 * The shared Eta administration shell data (ticket 34).
 *
 * Every administration view hands the layout the same document metadata: the
 * page title, the configured admin root, the active tab key and the ordered
 * navigation links with their prefixed hrefs. Templates own the document,
 * navigation markup, inline style and inline script.
 */

/** The admin tabs the shell can mark as current. */
export type AdminTabKey =
  | 'accounts'
  | 'interactions'
  | 'authors'
  | 'blocklist'
  | 'mappings'
  | 'tasks'
  | 'own-sites';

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
  /** The admin-root-prefixed URL of the page's native browser ES module entry. */
  readonly clientModule?: string;
  readonly refreshSeconds?: number;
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
  readonly refreshSeconds?: number;
}): AdminPageShell {
  return {
    title: options.title,
    adminRoot: options.adminRoot,
    activeTab: options.activeTab,
    tabs: ADMIN_TABS.map((tab) => ({
      key: tab.key,
      label: tab.label,
      href: adminTabHref(tab, options.adminRoot),
      current: tab.key === options.activeTab,
    })),
    ...(options.clientModule === undefined ? {} : { clientModule: options.clientModule }),
    ...(options.refreshSeconds === undefined ? {} : { refreshSeconds: options.refreshSeconds }),
  };
}
