/**
 * The Admin browser toolkit: shared browser helpers for the Admin JSON API
 * clients (ADR-0035, ADR-0042).
 *
 * Core admin pages import this module relatively. Extension admin pages import
 * it through the `luigi-admin-toolkit` bare specifier that the shared layout
 * publishes in its import map. Every export in this module belongs to that
 * shared browser toolkit interface; generic admin-page browser helpers belong
 * here so every admin page can reuse them.
 *
 * The module is served as a native ES module under the configured admin root
 * behind the existing admin authentication. It uses the HTTP-only,
 * SameSite=Strict admin cookie and never reads, stores or attaches the
 * management token. All untrusted text is rendered through DOM text APIs; no
 * helper uses innerHTML.
 */

/** The failure of one admin JSON request, carrying the standard API fields. */
export class AdminApiError extends Error {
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
export const SESSION_EXPIRED_MESSAGE =
  'Your admin session has expired. Run `luigi link` in a terminal and open the printed link again.';

/**
 * @typedef {{ kind: 'error' | 'session-expired' | 'success', title: string, message: string }} AdminNotice
 */

/**
 * @typedef {object} AdminRequestOptions
 * @property {string} [method]
 * @property {unknown} [body]
 * @property {Record<string, string>} [headers]
 */

/**
 * Join the configured administration root with an admin-relative API path.
 * @param {string} adminRoot
 * @param {string} path
 * @returns {string}
 */
export function adminResourceUrl(adminRoot, path) {
  const root = adminRoot.replace(/\/+$/, '');
  return `${root}/${path.replace(/^\/+/, '')}`;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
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
export function resolveAdminRoot(document, container, explicit) {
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
 * Fetch and decode one Admin JSON API resource. Browser authentication is the
 * existing same-origin cookie; this helper never reads or attaches a token.
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {string} url
 * @param {AdminRequestOptions} [options]
 * @returns {Promise<{ status: number, payload: unknown }>}
 */
export async function fetchAdminJsonWithStatus(fetchImpl, url, options = {}) {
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
  return sendAdminRequest(fetchImpl, url, init);
}

/**
 * Fetch and decode one Admin JSON API resource. Browser authentication is the
 * existing same-origin cookie; this helper never reads or attaches a token.
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {string} url
 * @param {AdminRequestOptions} [options]
 * @returns {Promise<unknown>}
 */
export async function fetchAdminJson(fetchImpl, url, options = {}) {
  return (await fetchAdminJsonWithStatus(fetchImpl, url, options)).payload;
}

/**
 * @typedef {object} AdminRawRequestOptions
 * @property {string} [method]
 * @property {RequestInit['body']} [body]
 * @property {string} contentType
 */

/**
 * Send one raw upload body to an Admin API resource through the existing
 * same-origin cookie and decode its JSON response. The explicit content type
 * keeps binary uploads out of JSON serialization; this helper never reads,
 * stores or attaches the management token.
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {string} url
 * @param {AdminRawRequestOptions} options
 * @returns {Promise<{ status: number, payload: unknown }>}
 */
export async function fetchAdminRawWithStatus(fetchImpl, url, options) {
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
export function createTextElement(document, tagName, text = '', options = {}) {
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
 * Remove all current children from an element.
 * @param {AdminDomElement} element
 */
export function clearElement(element) {
  element.replaceChildren();
}

/**
 * Append one child element and return it.
 * @template {AdminDomElement} T
 * @param {AdminDomElement} parent
 * @param {T} child
 * @returns {T}
 */
export function appendChild(parent, child) {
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
export function formatLocalTimestamp(iso, locale) {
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
 * exact server instant kept in both attributes for truthful inspection.
 * @param {AdminDomDocument} document
 * @param {string} iso
 * @param {{ className?: string, locale?: string }} [options]
 * @returns {AdminDomElement}
 */
export function createTimeElement(document, iso, options = {}) {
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
export function showLoading(document, container, message = 'Loading…') {
  container.replaceChildren(
    createTextElement(document, 'p', message, {
      className: 'loading',
      attributes: { role: 'status' },
    }),
  );
}

/**
 * Convert a failure into the notice the admin pages show. A 401 always shows
 * the session-expired recovery notice pointing to `luigi link`; any other
 * failure preserves the API message.
 * @param {unknown} error
 * @returns {AdminNotice}
 */
export function noticeForError(error) {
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
 * @param {AdminNotice} notice
 */
export function showNotice(document, container, notice) {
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
 * Render a positive status notice with a title and message, never as markup.
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {string} title
 * @param {string} message
 */
export function showSuccessNotice(document, container, title, message) {
  const box = document.createElement('div');
  box.className = 'notice notice-success';
  box.setAttribute('role', 'status');
  box.appendChild(createTextElement(document, 'strong', title, { className: 'notice-title' }));
  box.appendChild(createTextElement(document, 'p', message, { className: 'notice-message' }));
  container.replaceChildren(box);
}

/**
 * Render a list of values as DOM text, never as markup.
 * @template T
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {{ items: readonly T[], itemText: (item: T) => string, className?: string, emptyMessage?: string }} options
 */
export function renderList(document, container, options) {
  if (options.items.length === 0) {
    container.replaceChildren(
      createTextElement(document, 'p', options.emptyMessage ?? 'Nothing to show.', {
        className: 'empty',
      }),
    );
    return;
  }
  const list = document.createElement('ul');
  if (options.className !== undefined) list.className = options.className;
  for (const item of options.items) {
    list.appendChild(createTextElement(document, 'li', options.itemText(item)));
  }
  container.replaceChildren(list);
}
