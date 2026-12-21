import {
  AdminApiError,
  adminResourceUrl,
  createTextElement,
  fetchAdminJson,
  fetchAdminJsonWithStatus,
  noticeForError,
  showLoading,
  showNotice,
} from './shared.js';

/**
 * The Blocklist Admin page client.
 *
 * The Eta shell renders navigation, the static explanation and an empty mount;
 * this native ES module reads and writes the RESTful blocklist-entry
 * resources through the same-origin admin cookie. All untrusted text is
 * rendered through DOM text APIs.
 */

/** The fixed success feedback text for each acknowledgement code. */
export const BLOCKLIST_NOTICE_TEXT = {
  added: 'The blocklist entry was added.',
  exists: 'That blocklist entry already exists; its creation time is unchanged.',
  removed: 'The blocklist entry was removed.',
  absent: 'That blocklist entry was not present; nothing was removed.',
};

const DEFAULT_EXAMPLES = {
  scope: 'extension:channel-key',
  author: 'extension:author-identity',
  extensionWide: 'extension:*',
};

/**
 * @typedef {object} BlocklistEntry
 * @property {string} scope
 * @property {string} extensionId
 * @property {string} channelKey
 * @property {string} authorIdentity
 * @property {string} createdAt
 */

/**
 * @typedef {keyof typeof BLOCKLIST_NOTICE_TEXT} BlocklistNoticeCode
 */

/**
 * @typedef {{ kind: 'error' | 'session-expired' | 'success', title: string, message: string } | BlocklistNoticeCode} BlocklistFeedback
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

/**
 * @param {Record<string, unknown>} record
 * @returns {record is Record<string, string> & Record<string, unknown>}
 */
function isStringRecord(record) {
  return Object.values(record).every((value) => typeof value === 'string');
}

/**
 * @param {unknown} payload
 * @returns {BlocklistEntry}
 */
export function parseBlocklistEntry(payload) {
  if (
    !isRecord(payload) ||
    !isStringRecord(payload) ||
    typeof payload['scope'] !== 'string' ||
    typeof payload['extensionId'] !== 'string' ||
    typeof payload['channelKey'] !== 'string' ||
    typeof payload['authorIdentity'] !== 'string' ||
    typeof payload['createdAt'] !== 'string'
  ) {
    throw new Error('the service returned an invalid blocklist entry');
  }
  return {
    scope: payload['scope'],
    extensionId: payload['extensionId'],
    channelKey: payload['channelKey'],
    authorIdentity: payload['authorIdentity'],
    createdAt: payload['createdAt'],
  };
}

/**
 * @param {unknown} payload
 * @returns {BlocklistEntry[]}
 */
export function parseBlocklistList(payload) {
  if (!isRecord(payload) || !Array.isArray(payload['items'])) {
    throw new Error('the service returned an invalid blocklist list');
  }
  return payload['items'].map(parseBlocklistEntry);
}

/**
 * @param {BlocklistEntry} entry
 * @returns {string}
 */
export function blocklistEntryScope(entry) {
  return `${entry.extensionId}:${entry.channelKey}`;
}

/**
 * Build the admin-root-prefixed item URL with each composite-key segment
 * encoded as one path segment.
 * @param {string} adminRoot
 * @param {BlocklistEntry} entry
 * @returns {string}
 */
export function blocklistEntryUrl(adminRoot, entry) {
  return adminResourceUrl(
    adminRoot,
    `/api/blocklist-entries/${encodeURIComponent(entry.extensionId)}/` +
      `${encodeURIComponent(entry.channelKey)}/${encodeURIComponent(entry.authorIdentity)}`,
  );
}

/**
 * @param {string} adminRoot
 * @param {string | undefined} filter
 * @returns {string}
 */
function blocklistListUrl(adminRoot, filter) {
  const path =
    filter === undefined
      ? '/api/blocklist-entries'
      : `/api/blocklist-entries?${new URLSearchParams({ scope: filter }).toString()}`;
  return adminResourceUrl(adminRoot, path);
}

/**
 * Read the optional scope filter from a URL query string. An absent key means
 * no filter; a present empty value stays empty so the API can reject it.
 * @param {string | undefined} search
 * @returns {string | undefined}
 */
export function parseBlocklistFilter(search) {
  if (search === undefined || search === '') return undefined;
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  if (!params.has('scope')) return undefined;
  return params.get('scope') ?? '';
}

/**
 * @param {readonly string[]} values
 * @returns {string[]}
 */
function distinct(values) {
  return [...new Set(values)];
}

/**
 * @param {AdminDomDocument} document
 * @param {string} tagName
 * @param {{ className?: string, attributes?: Record<string, string> }} [options]
 * @returns {AdminDomElement}
 */
function element(document, tagName, options = {}) {
  const node = document.createElement(tagName);
  if (options.className !== undefined) node.className = options.className;
  if (options.attributes !== undefined) {
    for (const [name, value] of Object.entries(options.attributes)) {
      node.setAttribute(name, value);
    }
  }
  return node;
}

/**
 * Render one Blocklist page view from the current state.
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {object} state
 * @param {readonly BlocklistEntry[]} state.entries
 * @param {readonly string[]} state.scopes
 * @param {string | undefined} state.filter
 * @param {string} state.adminRoot
 * @param {{ scope: string, author: string, extensionWide: string }} state.examples
 * @param {string} state.submittedScope
 * @param {string} state.submittedAuthorIdentity
 * @param {boolean} state.busy
 * @param {BlocklistFeedback | undefined} state.feedback
 * @param {(scope: string, authorIdentity: string) => void} onAdd
 * @param {(entry: BlocklistEntry) => void} onRemove
 */
export function renderBlocklistView(document, container, state, onAdd, onRemove) {
  const feedback = element(document, 'div', { className: 'blocklist-feedback' });
  if (typeof state.feedback === 'string') {
    const code = state.feedback;
    feedback.appendChild(
      createTextElement(document, 'p', BLOCKLIST_NOTICE_TEXT[code], {
        className: `notice notice-${code}`,
        attributes: { role: 'status' },
      }),
    );
  } else if (state.feedback !== undefined) {
    showNotice(document, feedback, state.feedback);
  }

  /** @type {AdminDomElement[]} */
  const parts = [feedback];
  parts.push(createTextElement(document, 'h2', 'Filter by channel scope'));

  const filters = element(document, 'nav', {
    className: 'blocklist-filters',
    attributes: { 'aria-label': 'Blocklist scope filters' },
  });
  /**
   * @param {string} label
   * @param {string} href
   * @param {boolean} active
   */
  const addFilter = (label, href, active) => {
    const link = createTextElement(document, 'a', label, {
      className: active ? 'filter active' : 'filter',
      attributes: active ? { href, 'aria-current': 'page' } : { href },
    });
    filters.appendChild(link);
    filters.appendChild(document.createTextNode(' '));
    return link;
  };
  addFilter('All', `${state.adminRoot}/blocklist`, state.filter === undefined);
  for (const scope of state.scopes) {
    addFilter(
      scope,
      `${state.adminRoot}/blocklist?scope=${encodeURIComponent(scope)}`,
      state.filter === scope,
    );
  }
  parts.push(filters);

  const activeFilter = element(document, 'p', { className: 'active-filter' });
  if (state.filter === undefined) {
    activeFilter.textContent = 'Showing all blocklist entries.';
  } else {
    activeFilter.appendChild(document.createTextNode('Showing entries for channel scope '));
    activeFilter.appendChild(createTextElement(document, 'code', state.filter));
    activeFilter.appendChild(document.createTextNode('.'));
  }
  parts.push(activeFilter);

  const table = element(document, 'table', { className: 'blocklist' });
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const label of ['Channel scope', 'Author identity', 'Created', 'Remove']) {
    headRow.appendChild(createTextElement(document, 'th', label));
  }
  head.appendChild(headRow);
  table.appendChild(head);
  const body = document.createElement('tbody');

  if (state.entries.length === 0) {
    const row = element(document, 'tr', {
      className: state.filter === undefined ? 'blocklist-empty' : 'blocklist-filtered-empty',
    });
    const cell = element(document, 'td', { attributes: { colspan: '4' } });
    if (state.filter === undefined) {
      cell.textContent = 'The blocklist is empty. Every public interaction is allowed by default.';
    } else {
      cell.appendChild(
        createTextElement(document, 'span', 'No blocklist entries match channel scope '),
      );
      cell.appendChild(createTextElement(document, 'code', state.filter));
      cell.appendChild(
        createTextElement(document, 'span', '. Choose All to see every stored entry.'),
      );
    }
    row.appendChild(cell);
    body.appendChild(row);
  }

  for (const entry of state.entries) {
    const row = element(document, 'tr', { className: 'blocklist-entry' });
    row.appendChild(cellWithCode(document, 'scope', 'blocklist-scope', blocklistEntryScope(entry)));
    row.appendChild(
      cellWithCode(document, 'author', 'blocklist-author', entry.authorIdentity),
    );
    const created = element(document, 'td', { className: 'created' });
    const time = createTextElement(document, 'time', entry.createdAt);
    time.setAttribute('datetime', entry.createdAt);
    created.appendChild(time);
    row.appendChild(created);

    const removeCell = element(document, 'td', { className: 'remove' });
    const removeForm = element(document, 'form', { className: 'remove-entry' });
    const removeButton = createTextElement(document, 'button', 'Remove', {
      attributes: { type: 'submit' },
    });
    removeButton.disabled = state.busy;
    removeForm.appendChild(removeButton);
    removeForm.addEventListener('submit', (event) => {
      event.preventDefault();
      onRemove(entry);
    });
    removeCell.appendChild(removeForm);
    row.appendChild(removeCell);
    body.appendChild(row);
  }
  table.appendChild(body);
  parts.push(table);

  parts.push(createTextElement(document, 'h2', 'Add an entry'));
  const addForm = element(document, 'form', { className: 'add-entry' });

  const scopeParagraph = document.createElement('p');
  const scopeLabel = createTextElement(document, 'label', 'Channel scope');
  scopeLabel.setAttribute('for', 'blocklist-scope');
  const scopeInput = element(document, 'input', {
    attributes: {
      id: 'blocklist-scope',
      name: 'scope',
      type: 'text',
      list: 'blocklist-scopes',
      placeholder: state.examples.scope,
      size: '40',
    },
  });
  scopeInput.value = state.submittedScope;
  scopeParagraph.appendChild(scopeLabel);
  scopeParagraph.appendChild(document.createElement('br'));
  scopeParagraph.appendChild(scopeInput);
  addForm.appendChild(scopeParagraph);

  const datalist = element(document, 'datalist', { attributes: { id: 'blocklist-scopes' } });
  for (const scope of state.scopes) {
    const option = element(document, 'option', { attributes: { value: scope } });
    datalist.appendChild(option);
  }
  addForm.appendChild(datalist);

  const authorParagraph = document.createElement('p');
  const authorLabel = createTextElement(document, 'label', 'Author identity');
  authorLabel.setAttribute('for', 'blocklist-author');
  const authorInput = element(document, 'input', {
    attributes: {
      id: 'blocklist-author',
      name: 'authorIdentity',
      type: 'text',
      placeholder: state.examples.author,
      size: '40',
    },
  });
  authorInput.value = state.submittedAuthorIdentity;
  authorParagraph.appendChild(authorLabel);
  authorParagraph.appendChild(document.createElement('br'));
  authorParagraph.appendChild(authorInput);
  addForm.appendChild(authorParagraph);

  const submitParagraph = document.createElement('p');
  const addButton = createTextElement(document, 'button', 'Add entry', {
    attributes: { type: 'submit' },
  });
  addButton.disabled = state.busy;
  submitParagraph.appendChild(addButton);
  addForm.appendChild(submitParagraph);

  addForm.addEventListener('submit', (event) => {
    event.preventDefault();
    onAdd(scopeInput.value, authorInput.value);
  });
  parts.push(addForm);
  container.replaceChildren(...parts);
}

/**
 * @param {AdminDomDocument} document
 * @param {string} className
 * @param {string} codeClassName
 * @param {string} text
 * @returns {AdminDomElement}
 */
function cellWithCode(document, className, codeClassName, text) {
  const cell = element(document, 'td', { className });
  cell.appendChild(createTextElement(document, 'code', text, { className: codeClassName }));
  return cell;
}

/**
 * Create one page controller over an explicit mount, fetch and document.
 * @param {{ document: AdminDomDocument, fetch: typeof globalThis.fetch, adminRoot: string, container: AdminDomElement, examples?: { scope: string, author: string, extensionWide: string }, search?: string }} options
 */
export function createBlocklistPage(options) {
  const { document, fetch: fetchImpl, adminRoot, container } = options;
  const examples = options.examples ?? DEFAULT_EXAMPLES;
  const state = {
    adminRoot,
    examples,
    entries: /** @type {BlocklistEntry[]} */ ([]),
    scopes: /** @type {string[]} */ ([]),
    filter: parseBlocklistFilter(options.search),
    submittedScope: '',
    submittedAuthorIdentity: '',
    busy: false,
    feedback: /** @type {BlocklistFeedback | undefined} */ (undefined),
  };

  /** @type {AdminDomElement | undefined} */
  let scopeInput;
  /** @type {AdminDomElement | undefined} */
  let authorInput;

  const captureDraft = () => {
    if (scopeInput !== undefined) state.submittedScope = scopeInput.value;
    if (authorInput !== undefined) state.submittedAuthorIdentity = authorInput.value;
  };

  const render = () => {
    renderBlocklistView(
      document,
      container,
      state,
      (scope, authorIdentity) => {
        void addEntry(scope, authorIdentity);
      },
      (entry) => {
        void removeEntry(entry);
      },
    );
    scopeInput =
      container.querySelector('#blocklist-scope') ??
      container.querySelector('input[name="scope"]') ??
      undefined;
    authorInput =
      container.querySelector('#blocklist-author') ??
      container.querySelector('input[name="authorIdentity"]') ??
      undefined;
  };

  /**
   * @param {string | undefined} filter
   * @returns {Promise<BlocklistEntry[]>}
   */
  const fetchEntries = async (filter) => {
    const payload = await fetchAdminJson(
      fetchImpl,
      blocklistListUrl(adminRoot, filter),
    );
    return parseBlocklistList(payload);
  };

  /**
   * Refresh entries, scopes and the active filter. An invalid filter (400)
   * falls back to every stored entry and resolves with the validation failure.
   * @returns {Promise<AdminApiError | undefined>}
   */
  const refreshEntries = async () => {
    const all = await fetchEntries(undefined);
    let entries = all;
    let filter = state.filter;
    /** @type {AdminApiError | undefined} */
    let filterError;
    if (filter !== undefined) {
      try {
        entries = await fetchEntries(filter);
      } catch (error) {
        if (error instanceof AdminApiError && error.status === 400) {
          filterError = error;
          filter = undefined;
          entries = all;
        } else {
          throw error;
        }
      }
    }
    state.entries = entries;
    state.filter = filter;
    state.scopes = distinct(all.map(blocklistEntryScope));
    return filterError;
  };

  const load = async () => {
    showLoading(document, container, 'Loading blocklist…');
    state.busy = false;
    state.feedback = undefined;
    try {
      const filterError = await refreshEntries();
      state.feedback = filterError === undefined ? undefined : noticeForError(filterError);
      render();
      return { ok: true, entries: state.entries.slice(), filter: state.filter };
    } catch (error) {
      state.feedback = undefined;
      showNotice(document, container, noticeForError(error));
      return { ok: false, error };
    }
  };

  /**
   * @param {string} scope
   * @param {string} authorIdentity
   */
  const addEntry = async (scope, authorIdentity) => {
    if (state.busy) return { ok: false, error: new Error('a blocklist request is already in progress') };
    state.busy = true;
    state.feedback = undefined;
    state.submittedScope = scope;
    state.submittedAuthorIdentity = authorIdentity;
    render();
    try {
      const result = await fetchAdminJsonWithStatus(
        fetchImpl,
        adminResourceUrl(adminRoot, '/api/blocklist-entries'),
        { method: 'POST', body: { scope, authorIdentity } },
      );
      const entry = parseBlocklistEntry(result.payload);
      const filterError = await refreshEntries();
      state.submittedScope = '';
      state.submittedAuthorIdentity = '';
      state.busy = false;
      state.feedback =
        filterError === undefined
          ? result.status === 201
            ? 'added'
            : 'exists'
          : noticeForError(filterError);
      render();
      return { ok: true, created: result.status === 201, entry };
    } catch (error) {
      state.busy = false;
      state.feedback = noticeForError(error);
      render();
      return { ok: false, error };
    }
  };

  /**
   * @param {BlocklistEntry} entry
   */
  const removeEntry = async (entry) => {
    if (state.busy) {
      return { ok: false, error: new Error('a blocklist request is already in progress') };
    }
    captureDraft();
    state.busy = true;
    state.feedback = undefined;
    render();
    try {
      await fetchAdminJson(fetchImpl, blocklistEntryUrl(adminRoot, entry), {
        method: 'DELETE',
      });
      const filterError = await refreshEntries();
      state.busy = false;
      state.feedback = filterError === undefined ? 'removed' : noticeForError(filterError);
      render();
      return { ok: true, removed: true };
    } catch (error) {
      if (error instanceof AdminApiError && error.status === 404) {
        try {
          const filterError = await refreshEntries();
          state.busy = false;
          state.feedback = filterError === undefined ? 'absent' : noticeForError(filterError);
          render();
          return { ok: true, removed: false };
        } catch (reloadError) {
          state.busy = false;
          state.feedback = noticeForError(reloadError);
          render();
          return { ok: false, error: reloadError };
        }
      }
      state.busy = false;
      state.feedback = noticeForError(error);
      render();
      return { ok: false, error };
    }
  };

  return {
    get state() {
      return state;
    },
    load,
    render,
    addEntry,
    removeEntry,
  };
}

/**
 * Resolve the shell mount attributes and load the page.
 * @param {{ document?: AdminDomDocument, fetch?: typeof globalThis.fetch, adminRoot?: string, container?: AdminDomElement, examples?: { scope: string, author: string, extensionWide: string }, search?: string }} [options]
 */
export function mountBlocklistPage(options = {}) {
  const globals = /** @type {{ document?: AdminDomDocument, location?: { search?: string } }} */ (
    globalThis
  );
  const documentRef = options.document ?? globals.document;
  if (documentRef === undefined) {
    return Promise.resolve({ ok: false, error: new Error('the document is unavailable') });
  }
  const container =
    options.container ??
    /** @type {AdminDomElement | null} */ (documentRef.querySelector('[data-blocklist-root]'));
  if (container === null) {
    return Promise.resolve({ ok: false, error: new Error('the blocklist mount is missing') });
  }
  const main = container.closest('[data-admin-root]');
  const adminRoot =
    options.adminRoot ??
    container.getAttribute('data-admin-root') ??
    main?.getAttribute('data-admin-root') ??
    documentRef.querySelector('main[data-admin-root]')?.getAttribute('data-admin-root') ??
    '/admin';
  const examples =
    options.examples ?? {
      scope: container.getAttribute('data-scope-example') ?? DEFAULT_EXAMPLES.scope,
      author: container.getAttribute('data-author-example') ?? DEFAULT_EXAMPLES.author,
      extensionWide:
        container.getAttribute('data-extension-wide-example') ?? DEFAULT_EXAMPLES.extensionWide,
    };
  const search =
    options.search ??
    (typeof globals.location?.search === 'string' ? globals.location.search : '');
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const controller = createBlocklistPage({
    document: documentRef,
    fetch: fetchImpl,
    adminRoot,
    container,
    examples,
    search,
  });
  return controller.load();
}

const browserDocument = /** @type {{ document?: AdminDomDocument }} */ (globalThis).document;
if (browserDocument !== undefined) {
  void mountBlocklistPage({ document: browserDocument });
}
