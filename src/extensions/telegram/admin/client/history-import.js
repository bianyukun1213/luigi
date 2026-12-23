/**
 * Telegram's standalone History import admin page browser module (ADR-0042).
 *
 * The module lives in the extension's own admin directory and is served at
 * `<adminRoot>/telegram/client/history-import.js` behind admin authentication.
 * It is self-contained: the extension reaches no core source, the shell
 * supplies only generic metadata through data attributes, and all page data
 * comes from the admin JSON API through the existing same-origin HttpOnly
 * cookie. Untrusted silo text is rendered through DOM text APIs only.
 *
 * The native module reads the connected accounts and the import resource,
 * uploads the selected `.zip` file as raw `application/zip`, renders the
 * preview summary and commits only after an explicit confirmation. A successful
 * commit calls the optional supplied callback before the queued-target success
 * notice appears; no state is updated optimistically.
 *
 * The generic request, notice and DOM helpers below are a deliberate copy of
 * `src/http/client/shared.js`. Core serves only the declared page entry under
 * the extension's own client URL, so a sibling `shared.js` route would widen
 * the page contract; a browser-relative import of the core toolkit depends on
 * the configured admin root while this source file is also imported directly
 * by its tests. Keep these helpers consistent with the core toolkit.
 */

/** The failure of one admin JSON request, carrying the standard API fields. */
class AdminApiError extends Error {
  /** @type {number} */
  status;
  /** @type {unknown} */
  payload;

  /**
   * @param {number} status
   * @param {string} message
   * @param {unknown} [payload]
   */
  constructor(status, message, payload) {
    super(message);
    this.name = 'AdminApiError';
    this.status = status;
    this.payload = payload;
  }
}

/** The recovery notice shown when the admin session or cookie has expired. */
const SESSION_EXPIRED_MESSAGE =
  'Your admin session has expired. Run `luigi link` in a terminal and open the printed link again.';

/**
 * Join the configured administration root with an admin-relative API path.
 * @param {string} adminRoot
 * @param {string} path
 * @returns {string}
 */
function adminResourceUrl(adminRoot, path) {
  const root = adminRoot.replace(/\/+$/, '');
  return `${root}/${path.replace(/^\/+/, '')}`;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

/**
 * Resolve the configured admin root from the mount, its nearest ancestor or
 * the document's main element, falling back to the default root.
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {string} [explicit]
 * @returns {string}
 */
function resolveAdminRoot(document, container, explicit) {
  if (explicit !== undefined) return explicit;
  const main = container.closest('[data-admin-root]');
  return (
    container.getAttribute('data-admin-root') ??
    main?.getAttribute('data-admin-root') ??
    document.querySelector('main[data-admin-root]')?.getAttribute('data-admin-root') ??
    '/admin'
  );
}

/**
 * Send one prepared admin request and decode its JSON response. Both JSON and
 * raw upload helpers share this transport, cookie and error treatment.
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {string} url
 * @param {RequestInit} init
 * @returns {Promise<{ status: number, payload: unknown }>}
 */
async function sendAdminRequest(fetchImpl, url, init) {
  let response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    throw new AdminApiError(0, error instanceof Error ? error.message : String(error));
  }

  const text = await response.text();
  /** @type {unknown} */
  let payload;
  try {
    payload = text === '' ? undefined : JSON.parse(text);
  } catch {
    payload = undefined;
  }

  if (!response.ok) {
    const message =
      isRecord(payload) && typeof payload['message'] === 'string'
        ? payload['message']
        : `HTTP ${response.status}`;
    throw new AdminApiError(response.status, message, payload);
  }
  return { status: response.status, payload };
}

/**
 * Fetch and decode one Admin JSON API resource through the same-origin cookie.
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {string} url
 * @param {{ method?: string, body?: unknown, headers?: Record<string, string> }} [options]
 * @returns {Promise<unknown>}
 */
async function fetchAdminJson(fetchImpl, url, options = {}) {
  /** @type {Record<string, string>} */
  const headers = { accept: 'application/json', ...(options.headers ?? {}) };
  /** @type {RequestInit} */
  const init = {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    headers,
  };
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  return (await sendAdminRequest(fetchImpl, url, init)).payload;
}

/**
 * Send one raw upload body to an Admin API resource through the same-origin
 * cookie and decode its JSON response.
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {string} url
 * @param {{ method?: string, body?: RequestInit['body'], contentType: string }} options
 * @returns {Promise<{ status: number, payload: unknown }>}
 */
async function fetchAdminRawWithStatus(fetchImpl, url, options) {
  /** @type {Record<string, string>} */
  const headers = { accept: 'application/json', 'content-type': options.contentType };
  /** @type {RequestInit} */
  const init = {
    method: options.method ?? 'POST',
    credentials: 'same-origin',
    headers,
  };
  if (options.body !== undefined) init.body = options.body;
  return sendAdminRequest(fetchImpl, url, init);
}

/**
 * Create an element whose text is set through the DOM text API.
 * @param {AdminDomDocument} document
 * @param {string} tagName
 * @param {string} [text]
 * @param {{ className?: string, attributes?: Record<string, string> }} [options]
 * @returns {AdminDomElement}
 */
function createTextElement(document, tagName, text = '', options = {}) {
  const element = document.createElement(tagName);
  if (options.className !== undefined) element.className = options.className;
  if (options.attributes !== undefined) {
    for (const [name, value] of Object.entries(options.attributes)) {
      element.setAttribute(name, value);
    }
  }
  element.textContent = text;
  return element;
}

/**
 * Append one child element and return it.
 * @template {AdminDomElement} T
 * @param {AdminDomElement} parent
 * @param {T} child
 * @returns {T}
 */
function appendChild(parent, child) {
  parent.appendChild(child);
  return child;
}

/**
 * Format one ISO instant in the active browser locale and timezone. An
 * unparseable value keeps its raw text so operators still see the value.
 * @param {string} iso
 * @param {string} [locale]
 * @returns {string}
 */
function formatLocalTimestamp(iso, locale) {
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) return iso;
  try {
    const carrier = /** @type {{ navigator?: { language?: string } }} */ (globalThis);
    const resolvedLocale = locale ?? carrier.navigator?.language;
    return new Intl.DateTimeFormat(resolvedLocale, {
      dateStyle: 'medium',
      timeStyle: 'medium',
    }).format(instant);
  } catch {
    return iso;
  }
}

/**
 * Create a `<time datetime title>` element with a localized label and the
 * exact server instant kept in both attributes.
 * @param {AdminDomDocument} document
 * @param {string} iso
 * @param {{ className?: string, locale?: string }} [options]
 * @returns {AdminDomElement}
 */
function createTimeElement(document, iso, options = {}) {
  return createTextElement(document, 'time', formatLocalTimestamp(iso, options.locale), {
    ...(options.className === undefined ? {} : { className: options.className }),
    attributes: { datetime: iso, title: iso },
  });
}

/**
 * Show a loading placeholder using only DOM text nodes and elements.
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {string} [message]
 */
function showLoading(document, container, message = 'Loading…') {
  container.replaceChildren(
    createTextElement(document, 'p', message, {
      className: 'loading',
      attributes: { role: 'status' },
    }),
  );
}

/**
 * Convert a failure into the notice the admin page shows. A 401 shows the
 * session-expired recovery notice pointing to `luigi link`; any other failure
 * preserves the API message.
 * @param {unknown} error
 * @returns {{ kind: 'error' | 'session-expired' | 'success', title: string, message: string }}
 */
function noticeForError(error) {
  if (error instanceof AdminApiError && error.status === 401) {
    return { kind: 'session-expired', title: 'Session expired', message: SESSION_EXPIRED_MESSAGE };
  }
  let message;
  if (error instanceof AdminApiError) message = error.message;
  else if (error instanceof Error) message = error.message;
  else message = String(error);
  return { kind: 'error', title: 'Request failed', message: message || 'Request failed' };
}

/**
 * Render one notice with a title and message, never as markup.
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {{ kind: 'error' | 'session-expired' | 'success', title: string, message: string }} notice
 */
function showNotice(document, container, notice) {
  const box = document.createElement('div');
  box.className = `notice notice-${notice.kind}`;
  box.setAttribute('role', 'alert');
  box.appendChild(createTextElement(document, 'strong', notice.title, { className: 'notice-title' }));
  box.appendChild(
    createTextElement(document, 'p', notice.message, { className: 'notice-message' }),
  );
  container.replaceChildren(box);
}

/**
 * @typedef {object} HistoryImportAccount
 * @property {string} id
 * @property {string} extensionId
 * @property {boolean} connected
 * @property {{ accountId: string, displayName: string }} identity
 */

/**
 * @typedef {object} HistoryImportRequestedRange
 * @property {number | null} since
 * @property {number | null} until
 * @property {number | null} minPostId
 * @property {number | null} maxPostId
 */

/**
 * @typedef {object} HistoryImportCoverage
 * @property {boolean} complete
 * @property {number | null} oldestPostId
 * @property {number | null} newestPostId
 * @property {number | null} oldestPostAt
 * @property {number | null} newestPostAt
 */

/**
 * @typedef {object} HistoryImportAvatarAvailability
 * @property {number} available
 * @property {number} none
 * @property {number} unavailable
 * @property {number} files
 */

/**
 * @typedef {object} HistoryImportPreviewSummary
 * @property {number} messages
 * @property {number} threads
 * @property {number} recognizedPosts
 * @property {number} directComments
 * @property {number} automaticForwardRoots
 * @property {number} nestedReplies
 * @property {number} ignored
 * @property {number} skippedExisting
 * @property {number} blocked
 * @property {number} sourcePagesToCreate
 * @property {number} targetsToCreate
 * @property {{ requested: HistoryImportRequestedRange, coverage: HistoryImportCoverage }} rangeCoverage
 * @property {HistoryImportAvatarAvailability} avatarAvailability
 */

/**
 * @typedef {object} HistoryImportPreview
 * @property {string} id
 * @property {string} accountId
 * @property {'previewed'} status
 * @property {string} expiresAt
 * @property {HistoryImportPreviewSummary} summary
 */

/**
 * @typedef {object} HistoryImportCommitSummary
 * @property {number} created
 * @property {number} skippedExisting
 * @property {number} blocked
 * @property {number} ignored
 * @property {number} sourcePagesCreated
 * @property {number} targetsQueued
 */

/**
 * @typedef {object} HistoryImportCommitted
 * @property {string} id
 * @property {string} accountId
 * @property {'committed'} status
 * @property {HistoryImportCommitSummary} summary
 */

/**
 * @typedef {{ className?: string, attributes?: Record<string, string> }} ElementOptions
 */

/**
 * The heading of the import area for the configured extension label.
 * @param {string} label
 * @returns {string}
 */
export function historyImportHeading(label) {
  return `${label} history import`;
}

/**
 * The admin API collection path, keeping each configured path segment intact.
 * @param {string} collection
 * @returns {string}
 */
function collectionApiPath(collection) {
  return `/api/${collection.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * The empty-state message shown when the extension has no connected account.
 * @param {string} label
 * @param {string} command
 * @returns {string}
 */
export function emptyHistoryImportMessage(label, command) {
  return (
    `No connected ${label} account. Connect one with \`luigi connect ${command}\` ` +
    'or from the Accounts page, then import a local history bundle here.'
  );
}

/**
 * The success notice wording for a committed import, including every queued
 * and skipped counter the service returned.
 * @param {HistoryImportCommitSummary} summary
 * @returns {string}
 */
export function historyImportSuccessMessage(summary) {
  return (
    `Created ${summary.created} interaction(s); skipped ${summary.skippedExisting} existing; ` +
    `blocked ${summary.blocked}; ignored ${summary.ignored}; ` +
    `created ${summary.sourcePagesCreated} source page(s); ` +
    `queued ${summary.targetsQueued} target(s).`
  );
}

/** @param {unknown} value @param {string} fallback @returns {string} */
function stringOr(value, fallback) {
  return typeof value === 'string' ? value : fallback;
}

/**
 * @param {Record<string, unknown>} record
 * @param {string} key
 * @param {string} message
 * @returns {number}
 */
function requiredNumber(record, key, message) {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(message);
  return value;
}

/**
 * @param {Record<string, unknown>} record
 * @param {string} key
 * @param {string} message
 * @returns {number | null}
 */
function nullableNumber(record, key, message) {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(message);
  return value;
}

/**
 * @param {unknown} payload
 * @returns {HistoryImportAccount[]}
 */
function parseAccounts(payload) {
  const message = 'the service returned an invalid silo accounts list';
  if (!isRecord(payload) || !Array.isArray(payload['items'])) throw new Error(message);
  /** @type {HistoryImportAccount[]} */
  const accounts = [];
  for (const raw of payload['items']) {
    if (
      !isRecord(raw) ||
      typeof raw['id'] !== 'string' ||
      typeof raw['extensionId'] !== 'string' ||
      typeof raw['connected'] !== 'boolean'
    ) {
      throw new Error(message);
    }
    const rawIdentity = isRecord(raw['identity']) ? raw['identity'] : {};
    accounts.push({
      id: raw['id'],
      extensionId: raw['extensionId'],
      connected: raw['connected'],
      identity: {
        accountId: stringOr(rawIdentity['accountId'], ''),
        displayName: stringOr(rawIdentity['displayName'], ''),
      },
    });
  }
  return accounts;
}

/**
 * @param {unknown} value
 * @returns {HistoryImportPreviewSummary}
 */
function parsePreviewSummary(value) {
  const message = 'the service returned an invalid history import preview';
  if (!isRecord(value)) throw new Error(message);
  const rawRangeCoverage = value['rangeCoverage'];
  if (!isRecord(rawRangeCoverage)) throw new Error(message);
  const rawRequested = rawRangeCoverage['requested'];
  const rawCoverage = rawRangeCoverage['coverage'];
  if (!isRecord(rawRequested) || !isRecord(rawCoverage)) throw new Error(message);
  if (typeof rawCoverage['complete'] !== 'boolean') throw new Error(message);
  const rawAvatars = value['avatarAvailability'];
  if (!isRecord(rawAvatars)) throw new Error(message);

  return {
    messages: requiredNumber(value, 'messages', message),
    threads: requiredNumber(value, 'threads', message),
    recognizedPosts: requiredNumber(value, 'recognizedPosts', message),
    directComments: requiredNumber(value, 'directComments', message),
    automaticForwardRoots: requiredNumber(value, 'automaticForwardRoots', message),
    nestedReplies: requiredNumber(value, 'nestedReplies', message),
    ignored: requiredNumber(value, 'ignored', message),
    skippedExisting: requiredNumber(value, 'skippedExisting', message),
    blocked: requiredNumber(value, 'blocked', message),
    sourcePagesToCreate: requiredNumber(value, 'sourcePagesToCreate', message),
    targetsToCreate: requiredNumber(value, 'targetsToCreate', message),
    rangeCoverage: {
      requested: {
        since: nullableNumber(rawRequested, 'since', message),
        until: nullableNumber(rawRequested, 'until', message),
        minPostId: nullableNumber(rawRequested, 'minPostId', message),
        maxPostId: nullableNumber(rawRequested, 'maxPostId', message),
      },
      coverage: {
        complete: rawCoverage['complete'],
        oldestPostId: nullableNumber(rawCoverage, 'oldestPostId', message),
        newestPostId: nullableNumber(rawCoverage, 'newestPostId', message),
        oldestPostAt: nullableNumber(rawCoverage, 'oldestPostAt', message),
        newestPostAt: nullableNumber(rawCoverage, 'newestPostAt', message),
      },
    },
    avatarAvailability: {
      available: requiredNumber(rawAvatars, 'available', message),
      none: requiredNumber(rawAvatars, 'none', message),
      unavailable: requiredNumber(rawAvatars, 'unavailable', message),
      files: requiredNumber(rawAvatars, 'files', message),
    },
  };
}

/**
 * @param {unknown} payload
 * @returns {HistoryImportPreview}
 */
function parsePreview(payload) {
  const message = 'the service returned an invalid history import preview';
  if (
    !isRecord(payload) ||
    typeof payload['id'] !== 'string' ||
    typeof payload['accountId'] !== 'string' ||
    payload['status'] !== 'previewed' ||
    typeof payload['expiresAt'] !== 'string'
  ) {
    throw new Error(message);
  }
  return {
    id: payload['id'],
    accountId: payload['accountId'],
    status: 'previewed',
    expiresAt: payload['expiresAt'],
    summary: parsePreviewSummary(payload['summary']),
  };
}

/**
 * @param {unknown} payload
 * @returns {HistoryImportCommitted}
 */
function parseCommitted(payload) {
  const message = 'the service returned an invalid history import commit';
  if (
    !isRecord(payload) ||
    typeof payload['id'] !== 'string' ||
    typeof payload['accountId'] !== 'string' ||
    payload['status'] !== 'committed'
  ) {
    throw new Error(message);
  }
  const rawSummary = payload['summary'];
  if (!isRecord(rawSummary)) throw new Error(message);
  return {
    id: payload['id'],
    accountId: payload['accountId'],
    status: 'committed',
    summary: {
      created: requiredNumber(rawSummary, 'created', message),
      skippedExisting: requiredNumber(rawSummary, 'skippedExisting', message),
      blocked: requiredNumber(rawSummary, 'blocked', message),
      ignored: requiredNumber(rawSummary, 'ignored', message),
      sourcePagesCreated: requiredNumber(rawSummary, 'sourcePagesCreated', message),
      targetsQueued: requiredNumber(rawSummary, 'targetsQueued', message),
    },
  };
}

/**
 * @param {HistoryImportAccount} account
 * @returns {string}
 */
function accountOptionLabel(account) {
  const { displayName, accountId } = account.identity;
  if (displayName !== '' && accountId !== '') return `${displayName} (${accountId})`;
  if (displayName !== '') return displayName;
  if (accountId !== '') return accountId;
  return account.id;
}

/**
 * Render the account's display name and identity as DOM text, or the raw
 * account id when the account is no longer in the loaded list.
 * @param {AdminDomDocument} document
 * @param {HistoryImportAccount | undefined} account
 * @param {string} fallbackAccountId
 * @returns {AdminDomElement}
 */
function renderAccountLabel(document, account, fallbackAccountId) {
  const holder = createTextElement(document, 'span', '', { className: 'history-import-account-label' });
  if (account === undefined) {
    appendChild(holder, createTextElement(document, 'code', fallbackAccountId));
    return holder;
  }
  const { displayName, accountId } = account.identity;
  if (displayName !== '') appendChild(holder, createTextElement(document, 'span', displayName));
  if (displayName !== '' && accountId !== '') appendChild(holder, createTextElement(document, 'span', ' '));
  if (accountId !== '') appendChild(holder, createTextElement(document, 'code', accountId));
  if (displayName === '' && accountId === '') appendChild(holder, createTextElement(document, 'code', account.id));
  return holder;
}

/**
 * Render a timestamp as a `<time datetime title>` element with a localized
 * label, or the fallback text. The raw server string is the fallback label so
 * an unparseable or hostile value still stays a text node.
 * @param {AdminDomDocument} document
 * @param {string} iso
 * @param {string} fallback
 * @returns {AdminDomElement}
 */
function timeElement(document, iso, fallback) {
  if (iso === '') {
    return createTextElement(document, 'span', fallback, { className: 'never' });
  }
  return createTimeElement(document, iso);
}

/**
 * Render one Unix-seconds instant as the raw number followed by its localized
 * form, with the exact instant kept in `datetime` and `title`.
 * @param {AdminDomDocument} document
 * @param {number} seconds
 * @returns {string | AdminDomElement}
 */
function epochElement(document, seconds) {
  const instant = new Date(seconds * 1000);
  if (Number.isNaN(instant.getTime())) return String(seconds);
  const iso = instant.toISOString();
  return createTextElement(
    document,
    'time',
    `${seconds} (${formatLocalTimestamp(iso)})`,
    { attributes: { datetime: iso, title: iso } },
  );
}

/** @param {AdminDomDocument} document @param {number | null} value @returns {string | AdminDomElement} */
function timeBound(document, value) {
  return value === null ? 'any' : epochElement(document, value);
}

/** @param {number | null} value @returns {string} */
function idBound(value) {
  return value === null ? 'any' : String(value);
}

/** @param {number | null} value @returns {string} */
function coveredId(value) {
  return value === null ? 'none' : String(value);
}

/** @param {AdminDomDocument} document @param {number | null} value @returns {string | AdminDomElement} */
function coveredTime(document, value) {
  return value === null ? 'none' : epochElement(document, value);
}

/**
 * Build one definition list from ordered term/value text pairs.
 * @param {AdminDomDocument} document
 * @param {string} className
 * @param {ReadonlyArray<[string, string | AdminDomElement]>} entries
 * @returns {AdminDomElement}
 */
function definitionList(document, className, entries) {
  const list = createTextElement(document, 'dl', '', { className });
  for (const [term, value] of entries) {
    appendChild(list, createTextElement(document, 'dt', term));
    if (typeof value === 'string') {
      appendChild(list, createTextElement(document, 'dd', value));
    } else {
      appendChild(appendChild(list, createTextElement(document, 'dd')), value);
    }
  }
  return list;
}

/**
 * Render the full preview resource into the preview container.
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {HistoryImportPreview} preview
 * @param {HistoryImportAccount | undefined} account
 */
function renderPreview(document, container, preview, account) {
  container.replaceChildren();
  appendChild(container, createTextElement(document, 'h3', 'Preview summary'));
  const meta = createTextElement(document, 'p', '', { className: 'history-import-preview-meta' });
  appendChild(meta, createTextElement(document, 'span', 'Preview '));
  appendChild(meta, createTextElement(document, 'code', preview.id));
  appendChild(meta, createTextElement(document, 'span', ' for '));
  appendChild(meta, renderAccountLabel(document, account, preview.accountId));
  appendChild(meta, createTextElement(document, 'span', ', expires '));
  appendChild(meta, timeElement(document, preview.expiresAt, 'unknown'));
  appendChild(meta, createTextElement(document, 'span', '.'));
  appendChild(container, meta);

  const summary = preview.summary;
  appendChild(container, createTextElement(document, 'h4', 'Bundle contents'));
  appendChild(
    container,
    definitionList(document, 'history-import-summary', [
      ['Messages', String(summary.messages)],
      ['Threads', String(summary.threads)],
      ['Recognised channel posts', String(summary.recognizedPosts)],
      ['Direct comments', String(summary.directComments)],
      ['Automatic forward roots', String(summary.automaticForwardRoots)],
      ['Nested replies', String(summary.nestedReplies)],
      ['Skipped existing', String(summary.skippedExisting)],
      ['Ignored', String(summary.ignored)],
      ['Blocked', String(summary.blocked)],
      ['Source pages to create', String(summary.sourcePagesToCreate)],
      ['Targets to create', String(summary.targetsToCreate)],
    ]),
  );

  const requested = summary.rangeCoverage.requested;
  appendChild(container, createTextElement(document, 'h4', 'Requested range'));
  appendChild(
    container,
    definitionList(document, 'history-import-range', [
      ['Since', timeBound(document, requested.since)],
      ['Until', timeBound(document, requested.until)],
      ['Min post id', idBound(requested.minPostId)],
      ['Max post id', idBound(requested.maxPostId)],
    ]),
  );

  const coverage = summary.rangeCoverage.coverage;
  appendChild(container, createTextElement(document, 'h4', 'Actual coverage'));
  appendChild(
    container,
    definitionList(document, 'history-import-coverage', [
      ['Complete', coverage.complete ? 'yes' : 'no'],
      ['Oldest post id', coveredId(coverage.oldestPostId)],
      ['Newest post id', coveredId(coverage.newestPostId)],
      ['Oldest post at', coveredTime(document, coverage.oldestPostAt)],
      ['Newest post at', coveredTime(document, coverage.newestPostAt)],
    ]),
  );

  const avatars = summary.avatarAvailability;
  appendChild(container, createTextElement(document, 'h4', 'Avatar availability'));
  appendChild(
    container,
    definitionList(document, 'history-import-avatars', [
      ['Available', String(avatars.available)],
      ['None', String(avatars.none)],
      ['Unavailable', String(avatars.unavailable)],
      ['Files', String(avatars.files)],
    ]),
  );
}

/**
 * Mount the history import area into the shell's mount element and load its
 * connected accounts. The returned promise settles once the initial accounts
 * load has rendered controls, the empty state or an error notice.
 * @param {{
 *   document: AdminDomDocument,
 *   fetch: typeof globalThis.fetch,
 *   container?: AdminDomElement | null,
 *   adminRoot?: string,
 *   onCommitted?: (committed: HistoryImportCommitted) => Promise<unknown> | unknown
 * }} options
 * @returns {Promise<{ ok: boolean, error?: unknown }>}
 */
export async function mountHistoryImport(options) {
  const { document, fetch: fetchImpl } = options;
  const mount =
    options.container ??
    /** @type {AdminDomElement | null} */ (document.querySelector('[data-history-import-root]'));
  if (mount === null || mount === undefined) {
    return { ok: false, error: new Error('the history import mount is missing') };
  }
  const adminRoot = resolveAdminRoot(document, mount, options.adminRoot);
  const collection = mount.getAttribute('data-import-collection') ?? '';
  const extensionId = mount.getAttribute('data-import-extension-id') ?? '';
  const label = mount.getAttribute('data-import-label') ?? '';
  const command = mount.getAttribute('data-import-command') ?? extensionId;
  if (collection === '' || extensionId === '' || label === '') {
    const error = new Error('the history import mount is missing its configuration');
    showNotice(document, mount, noticeForError(error));
    return { ok: false, error };
  }

  mount.replaceChildren();
  mount.className = 'history-import';
  const heading = createTextElement(document, 'h2', historyImportHeading(label), {
    className: 'history-import-heading',
  });
  const intro = createTextElement(
    document,
    'p',
    `Choose a connected ${label} account and a local .zip history bundle, then preview it before confirming. ` +
      'Importing binds the bundle to that account and leaves existing interactions untouched.',
    { className: 'intro' },
  );
  const notices = createTextElement(document, 'div', '', { className: 'history-import-notices' });
  const status = createTextElement(document, 'div', '', { className: 'history-import-status' });
  const body = createTextElement(document, 'div', '', { className: 'history-import-body' });
  mount.replaceChildren(heading, intro, notices, status, body);
  showLoading(document, body, `Loading connected ${label} accounts…`);

  /** @type {HistoryImportAccount[]} */
  let accounts;
  try {
    const payload = await fetchAdminJson(
      fetchImpl,
      adminResourceUrl(adminRoot, '/api/silo-accounts'),
    );
    accounts = parseAccounts(payload).filter(
      (account) => account.extensionId === extensionId && account.connected,
    );
  } catch (error) {
    body.replaceChildren();
    showNotice(document, notices, noticeForError(error));
    return { ok: false, error };
  }

  if (accounts.length === 0) {
    body.replaceChildren(
      createTextElement(document, 'p', emptyHistoryImportMessage(label, command), {
        className: 'history-import-empty',
      }),
    );
    return { ok: true };
  }

  const firstAccount = accounts[0];
  let selectedAccountId = accounts.length === 1 && firstAccount !== undefined ? firstAccount.id : '';

  const form = createTextElement(document, 'div', '', { className: 'history-import-controls' });
  const accountField = createTextElement(document, 'p', '', { className: 'history-import-field' });
  appendChild(
    accountField,
    createTextElement(document, 'label', `Connected ${label} account `, {
      attributes: { for: 'history-import-account' },
    }),
  );
  const select = createTextElement(document, 'select', '', {
    className: 'history-import-account',
    attributes: { id: 'history-import-account', name: 'accountId' },
  });
  if (accounts.length > 1) {
    const placeholder = createTextElement(document, 'option', 'Select an account…');
    placeholder.setAttribute('value', '');
    appendChild(select, placeholder);
  }
  for (const account of accounts) {
    const option = createTextElement(document, 'option', accountOptionLabel(account));
    option.setAttribute('value', account.id);
    appendChild(select, option);
  }
  select.value = selectedAccountId;
  appendChild(accountField, select);
  appendChild(form, accountField);

  const fileField = createTextElement(document, 'p', '', { className: 'history-import-field' });
  appendChild(
    fileField,
    createTextElement(document, 'label', 'History bundle (.zip) ', {
      attributes: { for: 'history-import-file' },
    }),
  );
  const fileInput = document.createElement('input');
  fileInput.setAttribute('type', 'file');
  fileInput.setAttribute('accept', '.zip,application/zip');
  fileInput.setAttribute('name', 'historyBundle');
  fileInput.setAttribute('id', 'history-import-file');
  fileInput.className = 'history-import-file';
  fileInput.value = '';
  appendChild(fileField, fileInput);
  appendChild(fileField, createTextElement(document, 'span', ' '));
  const fileName = createTextElement(document, 'span', '', { className: 'history-import-file-name' });
  appendChild(fileField, fileName);
  appendChild(form, fileField);

  const previewButton = createTextElement(document, 'button', 'Preview', {
    className: 'history-import-preview-button',
    attributes: { type: 'button' },
  });
  appendChild(form, previewButton);
  const previewContainer = createTextElement(document, 'div', '', { className: 'history-import-preview' });
  const actions = createTextElement(document, 'div', '', { className: 'history-import-actions' });
  body.replaceChildren(form, previewContainer, actions);

  /** @type {AdminDomFile | null} */
  let selectedFile = null;
  /** @type {HistoryImportPreview | null} */
  let preview = null;
  let busy = false;
  /** @type {AdminDomElement | null} */
  let confirmButton = null;
  /** @type {AdminDomElement | null} */
  let cancelButton = null;

  /** @param {string} accountId @returns {HistoryImportAccount | undefined} */
  const accountFor = (accountId) =>
    accounts.find((candidate) => candidate.id === accountId);

  const clearPreview = () => {
    preview = null;
    previewContainer.replaceChildren();
    actions.replaceChildren();
    confirmButton = null;
    cancelButton = null;
  };

  const syncControls = () => {
    select.disabled = busy;
    fileInput.disabled = busy;
    previewButton.disabled = busy || selectedAccountId === '' || selectedFile === null;
    if (confirmButton !== null) confirmButton.disabled = busy;
    if (cancelButton !== null) cancelButton.disabled = busy;
  };

  const confirmAction = async () => {
    if (busy || preview === null) return;
    const current = preview;
    busy = true;
    syncControls();
    notices.replaceChildren();
    showLoading(document, status, 'Committing import…');
    let commitSucceeded = false;
    try {
      const commitsUrl = adminResourceUrl(
        adminRoot,
        `${collectionApiPath(collection)}/${encodeURIComponent(current.id)}/commits`,
      );
      const payload = await fetchAdminJson(fetchImpl, commitsUrl, { method: 'POST' });
      const committed = parseCommitted(payload);
      commitSucceeded = true;
      if (options.onCommitted !== undefined) {
        showLoading(document, status, 'Refreshing interactions…');
        await options.onCommitted(committed);
      }
      clearPreview();
      notices.replaceChildren();
      showNotice(document, notices, {
        kind: 'success',
        title: 'Import committed',
        message: historyImportSuccessMessage(committed.summary),
      });
    } catch (error) {
      if (commitSucceeded) {
        clearPreview();
      } else if (error instanceof AdminApiError && (error.status === 404 || error.status === 409)) {
        // The preview is gone or already consumed; keep the selected account
        // and file so the operator can upload a fresh preview.
        clearPreview();
      }
      showNotice(document, notices, noticeForError(error));
    } finally {
      status.replaceChildren();
      busy = false;
      syncControls();
    }
  };

  const cancelAction = () => {
    if (busy) return;
    clearPreview();
    notices.replaceChildren();
    syncControls();
  };

  const renderActions = () => {
    if (confirmButton !== null) return;
    const confirm = createTextElement(document, 'button', 'Confirm import', {
      className: 'history-import-confirm',
      attributes: { type: 'button' },
    });
    const cancel = createTextElement(document, 'button', 'Cancel', {
      className: 'history-import-cancel',
      attributes: { type: 'button' },
    });
    confirm.addEventListener('click', () => confirmAction());
    cancel.addEventListener('click', () => cancelAction());
    confirmButton = confirm;
    cancelButton = cancel;
    appendChild(actions, confirm);
    appendChild(actions, cancel);
  };

  const previewAction = async () => {
    if (busy) return;
    const accountId = selectedAccountId;
    const file = selectedFile;
    if (accountId === '' || file === null) return;
    busy = true;
    syncControls();
    notices.replaceChildren();
    showLoading(document, status, 'Uploading bundle for preview…');
    try {
      if (file.arrayBuffer === undefined) {
        throw new Error('the selected file cannot be read as bytes');
      }
      const bytes = await file.arrayBuffer();
      const uploadUrl =
        `${adminResourceUrl(adminRoot, collectionApiPath(collection))}` +
        `?accountId=${encodeURIComponent(accountId)}`;
      const result = await fetchAdminRawWithStatus(fetchImpl, uploadUrl, {
        method: 'POST',
        contentType: 'application/zip',
        body: bytes,
      });
      const parsed = parsePreview(result.payload);
      preview = parsed;
      renderPreview(document, previewContainer, parsed, accountFor(parsed.accountId));
      renderActions();
    } catch (error) {
      showNotice(document, notices, noticeForError(error));
    } finally {
      status.replaceChildren();
      busy = false;
      syncControls();
    }
  };

  select.addEventListener('change', () => {
    selectedAccountId = select.value;
    if (preview !== null) clearPreview();
    syncControls();
  });
  fileInput.addEventListener('change', () => {
    const files = fileInput.files;
    const next = files !== null && files !== undefined && files.length > 0 ? (files[0] ?? null) : null;
    selectedFile = next;
    fileName.textContent = next?.name ?? '';
    if (preview !== null) clearPreview();
    syncControls();
  });
  previewButton.addEventListener('click', () => previewAction());
  syncControls();
  return { ok: true };
}

const browserDocument = /** @type {{ document?: AdminDomDocument }} */ (globalThis).document;
if (browserDocument !== undefined) {
  void mountHistoryImport({
    document: browserDocument,
    fetch: globalThis.fetch.bind(globalThis),
  });
}
