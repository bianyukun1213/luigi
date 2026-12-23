/**
 * The host contract for extension-contributed administration pages (ADR-0042).
 *
 * An extension declares its optional admin contribution on `SiloExtension.admin`.
 * The core owns the document chrome: the Eta layout, navigation, styles, the
 * script tag, authentication and the API contract gate. The extension owns each
 * page's title, body HTML fragment and browser module entry, plus the JSON API
 * that supplies the page's data. Every admin page remains a client of the Admin
 * JSON API (ADR-0035).
 *
 * This module is re-exported from `interface.ts`; extensions import the contract
 * from there like every other part of the extension seam.
 */

/** The core admin tabs an extension page may follow through its `after` anchor. */
export type ExtensionAdminCoreTab =
  | 'accounts'
  | 'interactions'
  | 'authors'
  | 'blocklist'
  | 'mappings'
  | 'tasks'
  | 'own-sites';

/** One extension admin page's full-document content, before the core wraps it in the layout. */
export interface ExtensionAdminPageDocument {
  /** The page title; the core renders it in the shared document title. */
  readonly title: string;
  /**
   * An HTML fragment the core places inside the admin layout's `<main>`. It
   * holds empty mount points; page data comes from the extension's JSON API.
   */
  readonly body: string;
  /**
   * The browser ES module entry, relative to the extension admin directory's
   * `client/` directory (for example `history-import.js`). The core serves it at
   * `<adminRoot>/<extensionId>/client/<client>` and names it in the layout's
   * module script tag; only entries declared by registered pages are reachable.
   */
  readonly client: string;
}

/** One page an enabled extension contributes to the admin navigation. */
export interface ExtensionAdminPage {
  /**
   * The page id, unique within its extension. The core fixes the page address
   * to `<adminRoot>/<extensionId>/<id>`.
   */
  readonly id: string;
  /** The navigation label of this page's tab. */
  readonly label: string;
  /**
   * The core tab this page's tab follows. Absence places the tab at the end of
   * the core tabs. Pages sharing an anchor follow registry and declaration order.
   */
  readonly after?: ExtensionAdminCoreTab;
  /**
   * Render the page's title, body HTML fragment and client entry. The core
   * invokes this once while building the admin surface.
   */
  render(): ExtensionAdminPageDocument;
}

/** An extension's optional admin contribution, invoked for enabled extensions only. */
export interface ExtensionAdmin {
  /**
   * The extension's own admin directory on disk. Its `client/` subdirectory
   * holds the browser modules the pages declare.
   */
  readonly directory: string;
  /** The pages this extension contributes, in declaration order. */
  readonly pages: readonly ExtensionAdminPage[];
}
