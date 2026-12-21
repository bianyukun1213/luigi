import {
  adminResourceUrl,
  fetchAdminJson,
  noticeForError,
  renderList,
  showLoading,
  showNotice,
} from './shared.js';

/**
 * The Own sites Admin page client (ticket 43).
 *
 * The Eta shell renders navigation and an empty mount; this native ES module
 * fetches the configured domains from the admin JSON API through the
 * same-origin admin cookie and renders the read-only list.
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

/**
 * Render the read-only own-site list through safe DOM text nodes.
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {readonly string[]} domains
 */
export function renderOwnSites(document, container, domains) {
  renderList(document, container, {
    items: domains,
    itemText: (domain) => domain,
    className: 'own-sites',
    emptyMessage: 'No own sites are configured.',
  });
}

/**
 * Load and render the configured own sites into one page mount.
 * @param {{ document: AdminDomDocument, fetch: typeof globalThis.fetch, adminRoot: string, container: AdminDomElement }} options
 * @returns {Promise<{ ok: true, domains: readonly string[] } | { ok: false, error: unknown }>}
 */
export async function loadOwnSites({ document, fetch: fetchImpl, adminRoot, container }) {
  showLoading(document, container, 'Loading own sites…');
  try {
    const payload = await fetchAdminJson(
      fetchImpl,
      adminResourceUrl(adminRoot, '/api/own-sites'),
    );
    if (!isRecord(payload) || !Array.isArray(payload['items'])) {
      throw new Error('the service returned an invalid own-sites list');
    }
    /** @type {string[]} */
    const domains = [];
    for (const item of payload['items']) {
      if (!isRecord(item) || typeof item['domain'] !== 'string') {
        throw new Error('the service returned an invalid own-sites list');
      }
      domains.push(item['domain']);
    }
    renderOwnSites(document, container, domains);
    return { ok: true, domains };
  } catch (error) {
    showNotice(document, container, noticeForError(error));
    return { ok: false, error };
  }
}

/**
 * Resolve the shell's mount attributes and load the page.
 * @param {{ document?: AdminDomDocument, fetch?: typeof globalThis.fetch, adminRoot?: string, container?: AdminDomElement }} [options]
 * @returns {Promise<{ ok: true, domains: readonly string[] } | { ok: false, error: unknown }>}
 */
export function mountOwnSitesPage(options = {}) {
  const globalDocument = /** @type {{ document?: AdminDomDocument }} */ (globalThis).document;
  const documentRef = options.document ?? globalDocument;
  if (documentRef === undefined) {
    return Promise.resolve({ ok: false, error: new Error('the document is unavailable') });
  }
  const container =
    options.container ??
    /** @type {AdminDomElement | null} */ (documentRef.querySelector('[data-own-sites-root]'));
  if (container === null) {
    return Promise.resolve({ ok: false, error: new Error('the own-sites mount is missing') });
  }
  const main = container.closest('[data-admin-root]');
  const adminRoot =
    options.adminRoot ??
    container.getAttribute('data-admin-root') ??
    main?.getAttribute('data-admin-root') ??
    documentRef.querySelector('main[data-admin-root]')?.getAttribute('data-admin-root') ??
    '/admin';
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  return loadOwnSites({ document: documentRef, fetch: fetchImpl, adminRoot, container });
}

const browserDocument = /** @type {{ document?: AdminDomDocument }} */ (globalThis).document;
if (browserDocument !== undefined) {
  void mountOwnSitesPage({ document: browserDocument });
}
