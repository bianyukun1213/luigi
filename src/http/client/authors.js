import {
  adminResourceUrl,
  createTextElement,
  fetchAdminJson,
  noticeForError,
  showLoading,
  showNotice,
} from './shared.js';

/**
 * The Authors Admin page client (ticket 45).
 *
 * The Eta shell renders navigation and an empty mount; this native ES module
 * fetches recorded authors from the admin JSON API through the same-origin
 * admin cookie, renders the deterministic `(extensionId, authorNativeId)`
 * list with an extension filter and refreshes any author by its server-issued
 * resource id through the `refreshes` subresource.
 */

/**
 * @typedef {object} AuthorRefreshStateView
 * @property {string} state
 * @property {string | null} lastAttemptAt
 * @property {string | null} lastSuccessAt
 * @property {string | null} nextDueAt
 * @property {number} consecutiveFailures
 * @property {string | null} lastError
 * @property {string | null} unavailableAt
 */

/**
 * @typedef {object} AuthorResource
 * @property {string} id
 * @property {string} extensionId
 * @property {string} authorNativeId
 * @property {string} authorIdentity
 * @property {string | null} displayName
 * @property {string | null} handle
 * @property {string | null} profileUrl
 * @property {string | null} avatarUrl
 * @property {number} avatarVersion
 * @property {AuthorRefreshStateView} refresh
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * @typedef {object} AuthorAvatarView
 * @property {string} outcome
 * @property {string | null} mode
 * @property {number | null} version
 */

/**
 * @typedef {object} AuthorRefreshResult
 * @property {boolean} ok
 * @property {string} outcome
 * @property {number} updatedPages
 * @property {boolean} profileChanged
 * @property {AuthorAvatarView} avatar
 * @property {string | null} reason
 * @property {AuthorResource} author
 */

/**
 * @typedef {object} PageLocationLike
 * @property {string} [pathname]
 * @property {string} [search]
 * @property {string} [hash]
 */

/**
 * @typedef {object} PageHistoryLike
 * @property {(state: unknown, title: string, url?: string | URL | null) => void} replaceState
 */

const TABLE_HEADERS = [
  'Extension',
  'Native id',
  'Identity',
  'Display name',
  'Handle',
  'Profile URL',
  'Avatar',
  'Refresh state',
  'Last success',
  'Next due',
  'Last error',
  'Actions',
];

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

/** @returns {Error} */
function invalidAuthorsList() {
  return new Error('the service returned an invalid authors list');
}

/** @returns {Error} */
function invalidRefreshResult() {
  return new Error('the service returned an invalid refresh result');
}

/**
 * @param {Record<string, unknown>} record
 * @param {string} key
 * @param {() => Error} createError
 * @returns {string}
 */
function requiredString(record, key, createError) {
  const value = record[key];
  if (typeof value !== 'string') throw createError();
  return value;
}

/**
 * @param {Record<string, unknown>} record
 * @param {string} key
 * @param {() => Error} createError
 * @returns {number}
 */
function requiredNumber(record, key, createError) {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw createError();
  return value;
}

/**
 * @param {Record<string, unknown>} record
 * @param {string} key
 * @param {() => Error} createError
 * @returns {string | null}
 */
function nullableString(record, key, createError) {
  const value = record[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw createError();
  return value;
}

/**
 * @param {unknown} value
 * @param {() => Error} createError
 * @returns {AuthorRefreshStateView}
 */
function parseRefreshState(value, createError) {
  if (!isRecord(value)) throw createError();
  return {
    state: requiredString(value, 'state', createError),
    lastAttemptAt: nullableString(value, 'lastAttemptAt', createError),
    lastSuccessAt: nullableString(value, 'lastSuccessAt', createError),
    nextDueAt: nullableString(value, 'nextDueAt', createError),
    consecutiveFailures: requiredNumber(value, 'consecutiveFailures', createError),
    lastError: nullableString(value, 'lastError', createError),
    unavailableAt: nullableString(value, 'unavailableAt', createError),
  };
}

/**
 * @param {unknown} value
 * @param {() => Error} createError
 * @returns {AuthorResource}
 */
function parseAuthor(value, createError) {
  if (!isRecord(value)) throw createError();
  return {
    id: requiredString(value, 'id', createError),
    extensionId: requiredString(value, 'extensionId', createError),
    authorNativeId: requiredString(value, 'authorNativeId', createError),
    authorIdentity: requiredString(value, 'authorIdentity', createError),
    displayName: nullableString(value, 'displayName', createError),
    handle: nullableString(value, 'handle', createError),
    profileUrl: nullableString(value, 'profileUrl', createError),
    avatarUrl: nullableString(value, 'avatarUrl', createError),
    avatarVersion: requiredNumber(value, 'avatarVersion', createError),
    refresh: parseRefreshState(value['refresh'], createError),
    createdAt: requiredString(value, 'createdAt', createError),
    updatedAt: requiredString(value, 'updatedAt', createError),
  };
}

/**
 * @param {unknown} payload
 * @returns {AuthorResource[]}
 */
function parseAuthorList(payload) {
  const createError = invalidAuthorsList;
  if (!isRecord(payload) || !Array.isArray(payload['items'])) throw createError();
  /** @type {AuthorResource[]} */
  const authors = [];
  for (const item of payload['items']) {
    authors.push(parseAuthor(item, createError));
  }
  return authors;
}

/**
 * @param {unknown} payload
 * @returns {AuthorRefreshResult}
 */
function parseRefreshResult(payload) {
  const createError = invalidRefreshResult;
  if (!isRecord(payload)) throw createError();
  if (typeof payload['ok'] !== 'boolean') throw createError();
  if (typeof payload['profileChanged'] !== 'boolean') throw createError();
  const avatar = payload['avatar'];
  if (!isRecord(avatar)) throw createError();
  const avatarOutcome = avatar['outcome'];
  if (typeof avatarOutcome !== 'string') throw createError();
  const rawMode = avatar['mode'];
  if (rawMode !== undefined && rawMode !== null && typeof rawMode !== 'string') {
    throw createError();
  }
  const rawVersion = avatar['version'];
  if (
    rawVersion !== undefined &&
    rawVersion !== null &&
    (typeof rawVersion !== 'number' || !Number.isFinite(rawVersion))
  ) {
    throw createError();
  }
  return {
    ok: payload['ok'],
    outcome: requiredString(payload, 'outcome', createError),
    updatedPages: requiredNumber(payload, 'updatedPages', createError),
    profileChanged: payload['profileChanged'],
    avatar: {
      outcome: avatarOutcome,
      mode: typeof rawMode === 'string' ? rawMode : null,
      version: typeof rawVersion === 'number' ? rawVersion : null,
    },
    reason: nullableString(payload, 'reason', createError),
    author: parseAuthor(payload['author'], createError),
  };
}

/**
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The one listing order: ascending extension id, then author native id.
 * @param {readonly AuthorResource[]} authors
 * @returns {AuthorResource[]}
 */
export function sortAuthors(authors) {
  return [...authors].sort(
    (left, right) =>
      compareText(left.extensionId, right.extensionId) ||
      compareText(left.authorNativeId, right.authorNativeId),
  );
}

/**
 * The extension filter choices derived from the recorded authors.
 * @param {readonly AuthorResource[]} authors
 * @returns {string[]}
 */
export function extensionChoices(authors) {
  return [...new Set(authors.map((author) => author.extensionId))].sort(compareText);
}

/**
 * @param {readonly AuthorResource[]} authors
 * @param {string} extensionId Empty means All.
 * @returns {AuthorResource[]}
 */
export function filterAuthors(authors, extensionId) {
  if (extensionId === '') return [...authors];
  return authors.filter((author) => author.extensionId === extensionId);
}

/**
 * Format one ISO instant in the browser locale for the admin views.
 * @param {string} iso
 * @param {string | undefined} [locale]
 * @returns {string}
 */
export function formatLocalTimestamp(iso, locale) {
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' }).format(
    instant,
  );
}

/**
 * @param {string | null} iso
 * @param {string | undefined} locale
 * @returns {string}
 */
function formatTimeOrNever(iso, locale) {
  return iso === null ? 'never' : formatLocalTimestamp(iso, locale);
}

/**
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {string} iso
 * @param {string | undefined} locale
 */
function appendTime(document, container, iso, locale) {
  container.appendChild(
    createTextElement(document, 'time', formatLocalTimestamp(iso, locale), {
      attributes: { datetime: iso, title: iso },
    }),
  );
}

/**
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} row
 * @param {string} name
 * @param {string} text
 * @returns {AdminDomElement}
 */
function appendTextCell(document, row, name, text) {
  const cell = createTextElement(document, 'td', text);
  cell.setAttribute('data-column', name);
  row.appendChild(cell);
  return cell;
}

/**
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} row
 * @param {string} name
 * @param {string | null} iso
 * @param {string | undefined} locale
 */
function appendTimeCell(document, row, name, iso, locale) {
  const cell = document.createElement('td');
  cell.setAttribute('data-column', name);
  if (iso === null) {
    cell.appendChild(createTextElement(document, 'span', 'never', { className: 'never' }));
  } else {
    appendTime(document, cell, iso, locale);
  }
  row.appendChild(cell);
}

/**
 * @param {AdminDomDocument} document
 * @param {AuthorResource} author
 * @param {string | undefined} locale
 * @param {((author: AuthorResource, button: AdminDomElement) => void) | undefined} onRefresh
 * @returns {AdminDomElement}
 */
function createAuthorRow(document, author, locale, onRefresh) {
  const row = document.createElement('tr');
  row.className = 'author';
  row.setAttribute('data-author-id', author.id);
  appendTextCell(document, row, 'extension', author.extensionId);
  appendTextCell(document, row, 'nativeId', author.authorNativeId);
  appendTextCell(document, row, 'identity', author.authorIdentity);
  appendTextCell(document, row, 'displayName', author.displayName ?? '—');
  appendTextCell(document, row, 'handle', author.handle ?? '—');
  appendTextCell(document, row, 'profileUrl', author.profileUrl ?? '—');
  appendTextCell(
    document,
    row,
    'avatar',
    `${author.avatarUrl ?? 'none'} (v${author.avatarVersion})`,
  );
  appendTextCell(document, row, 'refreshState', author.refresh.state);
  appendTimeCell(document, row, 'lastSuccess', author.refresh.lastSuccessAt, locale);
  appendTimeCell(document, row, 'nextDue', author.refresh.nextDueAt, locale);
  appendTextCell(document, row, 'lastError', author.refresh.lastError ?? '—');

  const actions = document.createElement('td');
  actions.setAttribute('data-column', 'actions');
  const button = createTextElement(document, 'button', 'Refresh', {
    className: 'refresh-author',
    attributes: {
      type: 'button',
      'data-author-id': author.id,
      'data-refresh-author': '',
      'aria-label': `Refresh author ${author.authorIdentity}`,
    },
  });
  button.disabled = false;
  if (onRefresh !== undefined) {
    button.addEventListener('click', () => onRefresh(author, button));
  }
  actions.appendChild(button);
  row.appendChild(actions);
  return row;
}

/**
 * Render the deterministic author table into one page region.
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {{ authors: readonly AuthorResource[], locale?: string, emptyMessage?: string, onRefresh?: (author: AuthorResource, button: AdminDomElement) => void }} options
 */
export function renderAuthorsTable(document, container, options) {
  if (options.authors.length === 0) {
    container.replaceChildren(
      createTextElement(document, 'p', options.emptyMessage ?? 'No recorded authors.', {
        className: 'empty',
      }),
    );
    return;
  }
  const table = document.createElement('table');
  table.className = 'authors';
  table.setAttribute('data-authors-table', '');
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const label of TABLE_HEADERS) {
    headRow.appendChild(createTextElement(document, 'th', label));
  }
  thead.appendChild(headRow);
  const tbody = document.createElement('tbody');
  for (const author of options.authors) {
    tbody.appendChild(createAuthorRow(document, author, options.locale, options.onRefresh));
  }
  table.appendChild(thead);
  table.appendChild(tbody);
  container.replaceChildren(table);
}

/**
 * Render the extension filter select derived from recorded authors plus All.
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {{ authors: readonly AuthorResource[], filter: string, onFilterChange: (filter: string) => void }} options
 */
export function renderAuthorsFilter(document, container, options) {
  const label = createTextElement(document, 'label', 'Extension', {
    attributes: { for: 'authors-extension-filter' },
  });
  const select = document.createElement('select');
  select.className = 'authors-extension-filter';
  select.setAttribute('id', 'authors-extension-filter');
  select.setAttribute('data-authors-filter', '');
  /** @type {string[]} */
  const values = [''];
  for (const extensionId of extensionChoices(options.authors)) values.push(extensionId);
  if (options.filter !== '' && !values.includes(options.filter)) {
    values.push(options.filter);
  }
  for (const value of values) {
    const option = createTextElement(document, 'option', value === '' ? 'All' : value, {
      attributes: { value },
    });
    if (value === options.filter) option.setAttribute('selected', '');
    select.appendChild(option);
  }
  select.value = options.filter;
  select.addEventListener('change', () => {
    options.onFilterChange(select.value);
  });
  container.replaceChildren(label, select);
}

/**
 * @param {AuthorRefreshResult['avatar']} avatar
 * @returns {string}
 */
function describeAvatar(avatar) {
  return `avatar: outcome=${avatar.outcome} mode=${avatar.mode ?? '—'} version=${avatar.version ?? '—'}`;
}

/**
 * @param {AuthorRefreshResult} result
 * @returns {string}
 */
function describeRefreshResult(result) {
  return [
    `ok: ${result.ok}`,
    `outcome: ${result.outcome}`,
    `updatedPages: ${result.updatedPages}`,
    `profileChanged: ${result.profileChanged}`,
    describeAvatar(result.avatar),
    `reason: ${result.reason ?? '—'}`,
  ].join(' · ');
}

/**
 * @param {AuthorResource} author
 * @param {string | undefined} locale
 * @returns {string}
 */
function describeUpdatedAuthor(author, locale) {
  return [
    `${author.extensionId} ${author.authorNativeId} (${author.authorIdentity})`,
    `display name: ${author.displayName ?? '—'}`,
    `handle: ${author.handle ?? '—'}`,
    `profile URL: ${author.profileUrl ?? '—'}`,
    `avatar URL: ${author.avatarUrl ?? 'none'}`,
    `version ${author.avatarVersion}`,
    `refresh state: ${author.refresh.state}`,
    `last success: ${formatTimeOrNever(author.refresh.lastSuccessAt, locale)}`,
    `next due: ${formatTimeOrNever(author.refresh.nextDueAt, locale)}`,
    `last error: ${author.refresh.lastError ?? '—'}`,
    `unavailable at: ${formatTimeOrNever(author.refresh.unavailableAt, locale)}`,
  ].join('; ');
}

/**
 * Render one refresh result notice, including of:false results and the updated author.
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {AuthorRefreshResult} result
 * @param {string | undefined} [locale]
 */
export function renderRefreshNotice(document, container, result, locale) {
  const box = document.createElement('div');
  box.className = `notice notice-refresh ${result.ok ? 'notice-refresh-ok' : 'notice-refresh-failed'}`;
  box.setAttribute('role', 'status');
  box.appendChild(
    createTextElement(
      document,
      'strong',
      result.ok ? 'Author refresh succeeded' : 'Author refresh failed',
      { className: 'notice-title' },
    ),
  );
  box.appendChild(
    createTextElement(document, 'p', describeRefreshResult(result), {
      className: 'notice-message refresh-summary',
    }),
  );
  box.appendChild(
    createTextElement(
      document,
      'p',
      `updated author: ${describeUpdatedAuthor(result.author, locale)}`,
      { className: 'notice-message refresh-author' },
    ),
  );
  container.replaceChildren(box);
}

/**
 * @param {PageLocationLike} location
 * @param {PageHistoryLike | undefined} history
 * @param {string} filter
 */
function updateFilterLocation(location, history, filter) {
  if (history === undefined) return;
  const params = new URLSearchParams(location.search ?? '');
  if (filter === '') params.delete('extensionId');
  else params.set('extensionId', filter);
  const query = params.toString();
  const url = `${location.pathname ?? ''}${query === '' ? '' : `?${query}`}${location.hash ?? ''}`;
  try {
    history.replaceState(null, '', url);
  } catch {
    // A restricted browser environment can refuse history updates; the
    // in-page filter still works for the current view.
  }
}

/**
 * @param {string | undefined} search
 * @returns {string}
 */
function filterFromSearch(search) {
  if (search === undefined || search === '') return '';
  return (new URLSearchParams(search).get('extensionId') ?? '').trim();
}

/**
 * @param {{
 *   document: AdminDomDocument,
 *   fetch: typeof globalThis.fetch,
 *   adminRoot: string,
 *   container: AdminDomElement,
 *   location: PageLocationLike,
 *   history: PageHistoryLike | undefined,
 *   locale: string | undefined,
 * }} options
 * @returns {Promise<{ ok: true, authors: readonly AuthorResource[], allAuthors: readonly AuthorResource[], filter: string } | { ok: false, error: unknown }>}
 */
async function loadAuthorsPage(options) {
  const { document, fetch: fetchImpl, adminRoot, container, location, history, locale } = options;
  let filter = filterFromSearch(location.search);

  showLoading(document, container, 'Loading authors…');
  /** @type {AuthorResource[]} */
  let allAuthors;
  try {
    const payload = await fetchAdminJson(fetchImpl, adminResourceUrl(adminRoot, '/api/authors'));
    allAuthors = sortAuthors(parseAuthorList(payload));
  } catch (error) {
    showNotice(document, container, noticeForError(error));
    return { ok: false, error };
  }

  const noticeRegion = document.createElement('div');
  noticeRegion.className = 'authors-notice';
  noticeRegion.setAttribute('data-authors-notice', '');
  const filterRegion = document.createElement('div');
  filterRegion.className = 'authors-filter';
  filterRegion.setAttribute('data-authors-filter', '');
  const listRegion = document.createElement('div');
  listRegion.className = 'authors-list';
  listRegion.setAttribute('data-authors-list', '');
  container.replaceChildren(noticeRegion, filterRegion, listRegion);

  const renderList = () => {
    renderAuthorsTable(document, listRegion, {
      authors: filterAuthors(allAuthors, filter),
      locale,
      emptyMessage:
        filter === '' ? 'No recorded authors.' : 'No authors match this extension filter.',
      onRefresh: (author, button) => {
        void refreshAuthor(author, button);
      },
    });
  };

  const renderFilter = () => {
    renderAuthorsFilter(document, filterRegion, {
      authors: allAuthors,
      filter,
      onFilterChange: (next) => {
        filter = next;
        updateFilterLocation(location, history, filter);
        renderList();
      },
    });
  };

  /** @param {AuthorResource} author @param {AdminDomElement} button */
  const refreshAuthor = async (author, button) => {
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = 'Refreshing…';
    showLoading(document, noticeRegion, 'Refreshing author…');

    /** @type {AuthorRefreshResult} */
    let result;
    try {
      const payload = await fetchAdminJson(
        fetchImpl,
        adminResourceUrl(adminRoot, `/api/authors/${encodeURIComponent(author.id)}/refreshes`),
        { method: 'POST' },
      );
      result = parseRefreshResult(payload);
    } catch (error) {
      showNotice(document, noticeRegion, noticeForError(error));
      button.disabled = false;
      button.textContent = 'Refresh';
      return;
    }

    // Success re-fetches the affected collection; the rows are never updated
    // optimistically from the response.
    try {
      const payload = await fetchAdminJson(fetchImpl, adminResourceUrl(adminRoot, '/api/authors'));
      allAuthors = sortAuthors(parseAuthorList(payload));
    } catch (error) {
      showNotice(document, noticeRegion, noticeForError(error));
      button.disabled = false;
      button.textContent = 'Refresh';
      return;
    }
    renderFilter();
    renderList();
    renderRefreshNotice(document, noticeRegion, result, locale);
  };

  renderFilter();
  renderList();
  return { ok: true, authors: filterAuthors(allAuthors, filter), allAuthors, filter };
}

/**
 * Resolve the shell's mount attributes and load the page.
 * @param {{ document?: AdminDomDocument, fetch?: typeof globalThis.fetch, adminRoot?: string, container?: AdminDomElement, location?: PageLocationLike, history?: PageHistoryLike, locale?: string }} [options]
 * @returns {Promise<{ ok: true, authors: readonly AuthorResource[], allAuthors: readonly AuthorResource[], filter: string } | { ok: false, error: unknown }>}
 */
export function mountAuthorsPage(options = {}) {
  const globals = /** @type {{ document?: AdminDomDocument, location?: PageLocationLike, history?: PageHistoryLike, navigator?: { language?: string } }} */ (
    globalThis
  );
  const documentRef = options.document ?? globals.document;
  if (documentRef === undefined) {
    return Promise.resolve({ ok: false, error: new Error('the document is unavailable') });
  }
  const container =
    options.container ??
    /** @type {AdminDomElement | null} */ (documentRef.querySelector('[data-authors-root]'));
  if (container === null) {
    return Promise.resolve({ ok: false, error: new Error('the authors mount is missing') });
  }
  const main = container.closest('[data-admin-root]');
  const adminRoot =
    options.adminRoot ??
    container.getAttribute('data-admin-root') ??
    main?.getAttribute('data-admin-root') ??
    documentRef.querySelector('main[data-admin-root]')?.getAttribute('data-admin-root') ??
    '/admin';
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const location = options.location ?? globals.location ?? { pathname: '', search: '', hash: '' };
  const history = options.history ?? globals.history;
  const locale = options.locale ?? globals.navigator?.language;
  return loadAuthorsPage({
    document: documentRef,
    fetch: fetchImpl,
    adminRoot,
    container,
    location,
    history,
    locale,
  });
}

const browserGlobals = /** @type {{ document?: AdminDomDocument }} */ (globalThis);
if (browserGlobals.document !== undefined) {
  void mountAuthorsPage({ document: browserGlobals.document });
}
