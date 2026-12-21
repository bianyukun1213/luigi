import {
  AdminApiError,
  adminResourceUrl,
  createTextElement,
  fetchAdminJson,
  fetchAdminRawWithStatus,
  noticeForError,
  showLoading,
  showNotice,
} from './shared.js';

/**
 * The bundle history import area at the top of the Interactions list page
 * (ticket 59).
 *
 * The native module receives only generic metadata from the shell (the import
 * collection, extension id, label and CLI command name). It reads the
 * connected accounts and the import resource through the admin JSON API with
 * the same-origin HttpOnly cookie, uploads the selected `.zip` file as raw
 * `application/zip`, renders the preview summary through DOM text APIs and
 * commits only after an explicit confirmation. After a successful commit the
 * supplied interaction refresh runs before the queued-target success notice
 * appears; no state is updated optimistically.
 */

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

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

/** @param {unknown} value @param {string} fallback @returns {string} */
function stringOr(value, fallback) {
  return typeof value === 'string' ? value : fallback;
}

/**
 * @param {AdminDomDocument} document
 * @param {string} tagName
 * @param {string} [text]
 * @param {ElementOptions} [options]
 * @returns {AdminDomElement}
 */
function el(document, tagName, text = '', options = {}) {
  return createTextElement(document, tagName, text, options);
}

/** @param {AdminDomElement} parent @param {AdminDomElement} child */
function append(parent, child) {
  parent.appendChild(child);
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
  const holder = el(document, 'span', '', { className: 'history-import-account-label' });
  if (account === undefined) {
    append(holder, el(document, 'code', fallbackAccountId));
    return holder;
  }
  const { displayName, accountId } = account.identity;
  if (displayName !== '') append(holder, el(document, 'span', displayName));
  if (displayName !== '' && accountId !== '') append(holder, el(document, 'span', ' '));
  if (accountId !== '') append(holder, el(document, 'code', accountId));
  if (displayName === '' && accountId === '') append(holder, el(document, 'code', account.id));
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
  if (iso === '') return el(document, 'span', fallback, { className: 'never' });
  const instant = new Date(iso);
  let label = iso;
  if (!Number.isNaN(instant.getTime())) {
    try {
      const carrier = /** @type {{ navigator?: { language?: string } }} */ (globalThis);
      label = new Intl.DateTimeFormat(carrier.navigator?.language, {
        dateStyle: 'medium',
        timeStyle: 'medium',
      }).format(instant);
    } catch {
      label = iso;
    }
  }
  return el(document, 'time', label, { attributes: { datetime: iso, title: iso } });
}

/**
 * Render one Unix-seconds instant as the raw number followed by its UTC ISO
 * form, so the operator can compare the reported range truthfully.
 * @param {number} seconds
 * @returns {string}
 */
function formatEpoch(seconds) {
  const instant = new Date(seconds * 1000);
  if (Number.isNaN(instant.getTime())) return String(seconds);
  try {
    return `${seconds} (${instant.toISOString()})`;
  } catch {
    return String(seconds);
  }
}

/** @param {number | null} value @returns {string} */
function timeBound(value) {
  return value === null ? 'any' : formatEpoch(value);
}

/** @param {number | null} value @returns {string} */
function idBound(value) {
  return value === null ? 'any' : String(value);
}

/** @param {number | null} value @returns {string} */
function coveredId(value) {
  return value === null ? 'none' : String(value);
}

/** @param {number | null} value @returns {string} */
function coveredTime(value) {
  return value === null ? 'none' : formatEpoch(value);
}

/**
 * Build one definition list from ordered term/value text pairs.
 * @param {AdminDomDocument} document
 * @param {string} className
 * @param {ReadonlyArray<[string, string]>} entries
 * @returns {AdminDomElement}
 */
function definitionList(document, className, entries) {
  const list = el(document, 'dl', '', { className });
  for (const [term, value] of entries) {
    append(list, el(document, 'dt', term));
    append(list, el(document, 'dd', value));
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
  append(container, el(document, 'h3', 'Preview summary'));
  const meta = el(document, 'p', '', { className: 'history-import-preview-meta' });
  append(meta, el(document, 'span', 'Preview '));
  append(meta, el(document, 'code', preview.id));
  append(meta, el(document, 'span', ' for '));
  append(meta, renderAccountLabel(document, account, preview.accountId));
  append(meta, el(document, 'span', ', expires '));
  append(meta, timeElement(document, preview.expiresAt, 'unknown'));
  append(meta, el(document, 'span', '.'));
  append(container, meta);

  const summary = preview.summary;
  append(container, el(document, 'h4', 'Bundle contents'));
  append(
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
  append(container, el(document, 'h4', 'Requested range'));
  append(
    container,
    definitionList(document, 'history-import-range', [
      ['Since', timeBound(requested.since)],
      ['Until', timeBound(requested.until)],
      ['Min post id', idBound(requested.minPostId)],
      ['Max post id', idBound(requested.maxPostId)],
    ]),
  );

  const coverage = summary.rangeCoverage.coverage;
  append(container, el(document, 'h4', 'Actual coverage'));
  append(
    container,
    definitionList(document, 'history-import-coverage', [
      ['Complete', coverage.complete ? 'yes' : 'no'],
      ['Oldest post id', coveredId(coverage.oldestPostId)],
      ['Newest post id', coveredId(coverage.newestPostId)],
      ['Oldest post at', coveredTime(coverage.oldestPostAt)],
      ['Newest post at', coveredTime(coverage.newestPostAt)],
    ]),
  );

  const avatars = summary.avatarAvailability;
  append(container, el(document, 'h4', 'Avatar availability'));
  append(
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
  const main = mount.closest('[data-admin-root]');
  const adminRoot =
    options.adminRoot ??
    mount.getAttribute('data-admin-root') ??
    main?.getAttribute('data-admin-root') ??
    document.querySelector('main[data-admin-root]')?.getAttribute('data-admin-root') ??
    '/admin';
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
  const heading = el(document, 'h2', historyImportHeading(label), {
    className: 'history-import-heading',
  });
  const intro = el(
    document,
    'p',
    `Choose a connected ${label} account and a local .zip history bundle, then preview it before confirming. ` +
      'Importing binds the bundle to that account and leaves existing interactions untouched.',
    { className: 'intro' },
  );
  const notices = el(document, 'div', '', { className: 'history-import-notices' });
  const status = el(document, 'div', '', { className: 'history-import-status' });
  const body = el(document, 'div', '', { className: 'history-import-body' });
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
      el(document, 'p', emptyHistoryImportMessage(label, command), {
        className: 'history-import-empty',
      }),
    );
    return { ok: true };
  }

  const firstAccount = accounts[0];
  let selectedAccountId = accounts.length === 1 && firstAccount !== undefined ? firstAccount.id : '';

  const form = el(document, 'div', '', { className: 'history-import-controls' });
  const accountField = el(document, 'p', '', { className: 'history-import-field' });
  append(
    accountField,
    el(document, 'label', `Connected ${label} account `, {
      attributes: { for: 'history-import-account' },
    }),
  );
  const select = el(document, 'select', '', {
    className: 'history-import-account',
    attributes: { id: 'history-import-account', name: 'accountId' },
  });
  if (accounts.length > 1) {
    const placeholder = el(document, 'option', 'Select an account…');
    placeholder.setAttribute('value', '');
    append(select, placeholder);
  }
  for (const account of accounts) {
    const option = el(document, 'option', accountOptionLabel(account));
    option.setAttribute('value', account.id);
    append(select, option);
  }
  select.value = selectedAccountId;
  append(accountField, select);
  append(form, accountField);

  const fileField = el(document, 'p', '', { className: 'history-import-field' });
  append(
    fileField,
    el(document, 'label', 'History bundle (.zip) ', {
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
  append(fileField, fileInput);
  append(fileField, el(document, 'span', ' '));
  const fileName = el(document, 'span', '', { className: 'history-import-file-name' });
  append(fileField, fileName);
  append(form, fileField);

  const previewButton = el(document, 'button', 'Preview', {
    className: 'history-import-preview-button',
    attributes: { type: 'button' },
  });
  append(form, previewButton);
  const previewContainer = el(document, 'div', '', { className: 'history-import-preview' });
  const actions = el(document, 'div', '', { className: 'history-import-actions' });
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
        `/api/${encodeURIComponent(collection)}/${encodeURIComponent(current.id)}/commits`,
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
    const confirm = el(document, 'button', 'Confirm import', {
      className: 'history-import-confirm',
      attributes: { type: 'button' },
    });
    const cancel = el(document, 'button', 'Cancel', {
      className: 'history-import-cancel',
      attributes: { type: 'button' },
    });
    confirm.addEventListener('click', () => confirmAction());
    cancel.addEventListener('click', () => cancelAction());
    confirmButton = confirm;
    cancelButton = cancel;
    append(actions, confirm);
    append(actions, cancel);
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
        `${adminResourceUrl(adminRoot, `/api/${encodeURIComponent(collection)}`)}` +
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
