import {
  adminResourceUrl,
  createTextElement,
  fetchAdminJson,
  noticeForError,
  showLoading,
  showNotice,
} from './shared.js';

/**
 * The Syndication mappings Admin page client (ticket 47).
 *
 * The Eta shell renders navigation and an empty mount; this native ES module
 * fetches the read-only mapping collection from the admin JSON API through the
 * same-origin admin cookie, renders it with DOM text APIs, and submits imported
 * mapping documents to the imports subresource.
 */

const MAPPINGS_PATH = '/api/syndication-mappings';
const MAPPINGS_IMPORTS_PATH = '/api/syndication-mappings/imports';
const IMPORT_PLACEHOLDER =
  '{"mappings":[{"siloCopyUrl":"https://silo.example/@you/123",' +
  '"ownSiteUrl":"https://example.com/posts/hello/"}]}';

/**
 * @typedef {object} MappingView
 * @property {string} id
 * @property {string} siloCopyUrl
 * @property {string} ownSiteUrl
 * @property {boolean} manual
 * @property {boolean} discovered
 * @property {boolean} active
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * @typedef {object} MappingCollection
 * @property {MappingView[]} items
 * @property {number} activeCount
 * @property {string | null} lastDiscoveryAt
 */

/**
 * @typedef {object} MappingsPageElements
 * @property {AdminDomElement} list
 * @property {AdminDomElement} importSection
 * @property {AdminDomElement} form
 * @property {AdminDomElement} textarea
 * @property {AdminDomElement} fileInput
 * @property {AdminDomElement} submitButton
 * @property {AdminDomElement} notice
 */

/**
 * @typedef {object} MappingsPage
 * @property {MappingsPageElements} elements
 * @property {() => Promise<{ ok: true, collection: MappingCollection } | { ok: false, error: unknown }>} load
 * @property {(file: AdminDomFile | null | undefined) => Promise<{ ok: true, loaded: boolean } | { ok: false, error: unknown }>} chooseFile
 * @property {() => Promise<{ ok: true, imported: number, items: MappingView[] } | { ok: false, error: unknown }>} submit
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {MappingView | undefined}
 */
function parseMapping(value) {
  if (!isRecord(value)) return undefined;
  const id = value['id'];
  const siloCopyUrl = value['siloCopyUrl'];
  const ownSiteUrl = value['ownSiteUrl'];
  const manual = value['manual'];
  const discovered = value['discovered'];
  const active = value['active'];
  const createdAt = value['createdAt'];
  const updatedAt = value['updatedAt'];
  if (
    typeof id !== 'string' ||
    typeof siloCopyUrl !== 'string' ||
    typeof ownSiteUrl !== 'string' ||
    typeof manual !== 'boolean' ||
    typeof discovered !== 'boolean' ||
    typeof active !== 'boolean' ||
    typeof createdAt !== 'string' ||
    typeof updatedAt !== 'string'
  ) {
    return undefined;
  }
  return { id, siloCopyUrl, ownSiteUrl, manual, discovered, active, createdAt, updatedAt };
}

/**
 * @param {unknown} payload
 * @returns {MappingCollection | undefined}
 */
function parseCollection(payload) {
  if (!isRecord(payload)) return undefined;
  const rawItems = payload['items'];
  const activeCount = payload['activeCount'];
  const lastDiscoveryAt = payload['lastDiscoveryAt'];
  if (
    !Array.isArray(rawItems) ||
    typeof activeCount !== 'number' ||
    (lastDiscoveryAt !== null && typeof lastDiscoveryAt !== 'string')
  ) {
    return undefined;
  }
  /** @type {MappingView[]} */
  const items = [];
  for (const rawItem of rawItems) {
    const item = parseMapping(rawItem);
    if (item === undefined) return undefined;
    items.push(item);
  }
  return { items, activeCount, lastDiscoveryAt };
}

/**
 * @param {unknown} payload
 * @returns {{ imported: number, items: MappingView[] } | undefined}
 */
function parseImportResult(payload) {
  if (!isRecord(payload)) return undefined;
  const imported = payload['imported'];
  const rawItems = payload['items'];
  if (
    typeof imported !== 'number' ||
    !Number.isInteger(imported) ||
    imported < 0 ||
    !Array.isArray(rawItems)
  ) {
    return undefined;
  }
  /** @type {MappingView[]} */
  const items = [];
  for (const rawItem of rawItems) {
    const item = parseMapping(rawItem);
    if (item === undefined) return undefined;
    items.push(item);
  }
  return { imported, items };
}

/**
 * @param {AdminDomDocument} document
 * @param {string} className
 * @param {string} value
 * @returns {AdminDomElement}
 */
function codeCell(document, className, value) {
  const cell = document.createElement('td');
  cell.className = className;
  cell.appendChild(createTextElement(document, 'code', value));
  return cell;
}

/**
 * Render the read-only mapping summary and table through DOM text nodes.
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {MappingCollection} collection
 */
export function renderMappings(document, container, collection) {
  const summary = document.createElement('p');
  summary.className = 'mappings-summary';
  summary.setAttribute('data-mappings-summary', '');
  summary.appendChild(createTextElement(document, 'span', 'Mappings: '));
  summary.appendChild(
    createTextElement(document, 'span', String(collection.items.length), {
      className: 'mapping-count',
    }),
  );
  summary.appendChild(createTextElement(document, 'span', ' total, '));
  summary.appendChild(
    createTextElement(document, 'span', String(collection.activeCount), {
      className: 'active-mapping-count',
    }),
  );
  summary.appendChild(createTextElement(document, 'span', ' active. Last discovery run: '));
  if (collection.lastDiscoveryAt === null) {
    summary.appendChild(createTextElement(document, 'span', 'never', { className: 'never' }));
  } else {
    summary.appendChild(
      createTextElement(document, 'time', collection.lastDiscoveryAt, {
        className: 'last-discovery',
        attributes: { datetime: collection.lastDiscoveryAt },
      }),
    );
  }
  summary.appendChild(createTextElement(document, 'span', '.'));

  /** @type {AdminDomNode[]} */
  const nodes = [summary];
  if (collection.items.length === 0) {
    nodes.push(
      createTextElement(
        document,
        'p',
        'No syndication mappings have been discovered or imported yet.',
        { className: 'empty' },
      ),
    );
  } else {
    const table = document.createElement('table');
    table.className = 'mappings';
    table.setAttribute('data-mappings-table', '');
    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    for (const label of [
      'Own-site post',
      'Silo copy',
      'State',
      'Manual claim',
      'Discovered claim',
      'Updated',
    ]) {
      headerRow.appendChild(createTextElement(document, 'th', label));
    }
    thead.appendChild(headerRow);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    for (const item of collection.items) {
      const row = document.createElement('tr');
      row.className = 'mapping';
      row.setAttribute('data-mapping-id', item.id);
      row.setAttribute('data-active', item.active ? 'true' : 'false');
      row.appendChild(codeCell(document, 'own-site-url', item.ownSiteUrl));
      row.appendChild(codeCell(document, 'silo-copy-url', item.siloCopyUrl));
      row.appendChild(
        createTextElement(document, 'td', item.active ? 'active' : 'inactive', {
          className: 'mapping-state',
        }),
      );
      row.appendChild(
        createTextElement(document, 'td', item.manual ? 'yes' : 'no', {
          className: 'manual-claim',
        }),
      );
      row.appendChild(
        createTextElement(document, 'td', item.discovered ? 'yes' : 'no', {
          className: 'discovered-claim',
        }),
      );
      const updatedCell = document.createElement('td');
      updatedCell.className = 'updated';
      updatedCell.appendChild(
        createTextElement(document, 'time', item.updatedAt, {
          attributes: { datetime: item.updatedAt },
        }),
      );
      row.appendChild(updatedCell);
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    nodes.push(table);
  }
  container.replaceChildren(...nodes);
}

/**
 * Create the page controller: the read-only list mount, the import form with
 * its shared textarea/file input, and the request handlers behind them.
 * @param {{ document: AdminDomDocument, fetch: typeof globalThis.fetch, adminRoot: string, container: AdminDomElement }} options
 * @returns {MappingsPage}
 */
export function createMappingsPage(options) {
  const { document, fetch: fetchImpl, adminRoot, container } = options;

  const list = document.createElement('div');
  list.className = 'mappings-list';
  list.setAttribute('data-mappings-list', '');
  const importSection = document.createElement('section');
  importSection.className = 'mappings-import';
  importSection.setAttribute('data-mappings-import', '');
  const notice = document.createElement('div');
  notice.className = 'mappings-notices';
  notice.setAttribute('data-mappings-notice', '');

  const heading = createTextElement(document, 'h2', 'Import mappings');
  const hint = createTextElement(
    document,
    'p',
    'Paste a JSON import document or choose one local .json file. The file replaces the textarea text; nothing is imported until you submit.',
    { className: 'hint' },
  );
  const form = document.createElement('form');
  form.className = 'mapping-import-form';
  form.setAttribute('data-mapping-import-form', '');
  const label = createTextElement(document, 'label', 'Mapping import JSON');
  const textarea = document.createElement('textarea');
  textarea.setAttribute('name', 'mappings');
  textarea.setAttribute('placeholder', IMPORT_PLACEHOLDER);
  textarea.setAttribute('spellcheck', 'false');
  textarea.setAttribute('rows', '8');
  textarea.className = 'mapping-import-text';
  textarea.value = '';
  const fileInput = document.createElement('input');
  fileInput.setAttribute('type', 'file');
  fileInput.setAttribute('accept', '.json,application/json');
  fileInput.setAttribute('name', 'mappingFile');
  fileInput.className = 'mapping-import-file';
  fileInput.value = '';
  const submitButton = document.createElement('button');
  submitButton.setAttribute('type', 'submit');
  submitButton.className = 'mapping-import-submit';
  submitButton.textContent = 'Import mappings';
  submitButton.disabled = false;

  form.appendChild(label);
  form.appendChild(textarea);
  form.appendChild(fileInput);
  form.appendChild(submitButton);
  importSection.appendChild(heading);
  importSection.appendChild(hint);
  importSection.appendChild(form);
  container.replaceChildren(list, importSection, notice);

  let pendingRequests = 0;
  const updateDisabled = () => {
    submitButton.disabled = pendingRequests > 0;
  };
  const beginRequest = () => {
    pendingRequests += 1;
    updateDisabled();
  };
  const endRequest = () => {
    pendingRequests = Math.max(0, pendingRequests - 1);
    updateDisabled();
  };

  /** @returns {Promise<{ ok: true, collection: MappingCollection } | { ok: false, error: unknown }>} */
  const load = async () => {
    beginRequest();
    showLoading(document, list, 'Loading syndication mappings…');
    try {
      const payload = await fetchAdminJson(
        fetchImpl,
        adminResourceUrl(adminRoot, MAPPINGS_PATH),
      );
      const collection = parseCollection(payload);
      if (collection === undefined) {
        throw new Error('the service returned an invalid syndication mapping list');
      }
      renderMappings(document, list, collection);
      return { ok: true, collection };
    } catch (error) {
      showNotice(document, list, noticeForError(error));
      return { ok: false, error };
    } finally {
      endRequest();
    }
  };

  /**
   * @param {AdminDomFile | null | undefined} file
   * @returns {Promise<{ ok: true, loaded: boolean } | { ok: false, error: unknown }>}
   */
  const chooseFile = async (file) => {
    if (file === null || file === undefined) return { ok: true, loaded: false };
    beginRequest();
    try {
      const text = await file.text();
      textarea.value = text;
      notice.replaceChildren();
      return { ok: true, loaded: true };
    } catch (error) {
      showNotice(document, notice, noticeForError(error));
      return { ok: false, error };
    } finally {
      endRequest();
    }
  };

  /** @returns {Promise<{ ok: true, imported: number, items: MappingView[] } | { ok: false, error: unknown }>} */
  const submit = async () => {
    beginRequest();
    try {
      let parsed;
      try {
        parsed = JSON.parse(textarea.value);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`The mapping import is not valid JSON: ${detail}`);
      }
      const payload = await fetchAdminJson(
        fetchImpl,
        adminResourceUrl(adminRoot, MAPPINGS_IMPORTS_PATH),
        { method: 'POST', body: parsed },
      );
      const result = parseImportResult(payload);
      if (result === undefined) {
        throw new Error('the service returned an invalid mapping import result');
      }
      showNotice(document, notice, {
        kind: 'success',
        title: 'Import complete',
        message: `Imported ${result.imported} mapping(s)`,
      });
      const refreshed = await load();
      if (!refreshed.ok) {
        showNotice(document, notice, noticeForError(refreshed.error));
        return { ok: false, error: refreshed.error };
      }
      return { ok: true, imported: result.imported, items: result.items };
    } catch (error) {
      showNotice(document, notice, noticeForError(error));
      return { ok: false, error };
    } finally {
      endRequest();
    }
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void submit();
  });
  fileInput.addEventListener('change', () => {
    const files = fileInput.files;
    if (files === null || files === undefined || files.length === 0) return;
    void chooseFile(files[0]);
  });

  return {
    elements: { list, importSection, form, textarea, fileInput, submitButton, notice },
    load,
    chooseFile,
    submit,
  };
}

/**
 * Resolve the shell's mount attributes and load the page.
 * @param {{ document?: AdminDomDocument, fetch?: typeof globalThis.fetch, adminRoot?: string, container?: AdminDomElement }} [options]
 * @returns {Promise<{ ok: true, collection: MappingCollection } | { ok: false, error: unknown }>}
 */
export function mountMappingsPage(options = {}) {
  const globalDocument = /** @type {{ document?: AdminDomDocument }} */ (globalThis).document;
  const documentRef = options.document ?? globalDocument;
  if (documentRef === undefined) {
    return Promise.resolve({ ok: false, error: new Error('the document is unavailable') });
  }
  const container =
    options.container ??
    /** @type {AdminDomElement | null} */ (documentRef.querySelector('[data-mappings-root]'));
  if (container === null) {
    return Promise.resolve({ ok: false, error: new Error('the mappings mount is missing') });
  }
  const main = container.closest('[data-admin-root]');
  const adminRoot =
    options.adminRoot ??
    container.getAttribute('data-admin-root') ??
    main?.getAttribute('data-admin-root') ??
    documentRef.querySelector('main[data-admin-root]')?.getAttribute('data-admin-root') ??
    '/admin';
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const page = createMappingsPage({ document: documentRef, fetch: fetchImpl, adminRoot, container });
  return page.load();
}

const browserDocument = /** @type {{ document?: AdminDomDocument }} */ (globalThis).document;
if (browserDocument !== undefined) {
  void mountMappingsPage({ document: browserDocument });
}
