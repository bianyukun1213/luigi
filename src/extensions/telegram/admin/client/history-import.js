/**
 * Telegram's standalone History import admin page browser module (ADR-0042).
 *
 * The module lives in the extension's own admin directory and is served at
 * `<adminRoot>/telegram/client/history-import.js` behind admin authentication.
 * The core admin layout publishes the admin browser toolkit under its bare
 * module specifier; this module imports that toolkit for the same-origin cookie
 * request, error and session-expiry notice, safe DOM and local-time helpers.
 * The shell supplies only generic metadata through data attributes, and all page
 * data comes from the admin JSON API through the existing same-origin HttpOnly
 * cookie. Untrusted silo text is rendered through DOM text APIs only.
 *
 * The native module reads the connected accounts and the import resource,
 * uploads the selected `.zip` file as raw `application/zip`, renders the
 * preview summary and commits only after an explicit confirmation. A successful
 * commit calls the optional supplied callback before the queued-target success
 * notice appears; no state is updated optimistically.
 */

import {
  AdminApiError,
  adminResourceUrl,
  appendChild,
  createTextElement,
  createTimeElement,
  fetchAdminJson,
  fetchAdminRawWithStatus,
  formatLocalTimestamp,
  isRecord,
  noticeForError,
  resolveAdminRoot,
  showLoading,
  showNotice,
} from 'luigi-admin-toolkit';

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
 * @typedef {object} HistoryImportOutcomes
 * @property {number} new
 * @property {number} updated
 * @property {number} unchanged
 * @property {number} ignored
 * @property {number} refusedNotPublic
 * @property {number} refusedBlocklist
 * @property {number} siloPosts
 * @property {number} sourcePages
 * @property {number} targets
 * @property {number} requeuedTargets
 */

/**
 * @typedef {object} HistoryImportBundle
 * @property {number} messages
 * @property {number} threads
 * @property {number} recognizedPosts
 * @property {number} directComments
 * @property {number} automaticForwardRoots
 * @property {number} nestedReplies
 * @property {{ requested: HistoryImportRequestedRange, coverage: HistoryImportCoverage }} rangeCoverage
 * @property {HistoryImportAvatarAvailability} avatarAvailability
 */

/**
 * @typedef {object} HistoryImportSummary
 * @property {HistoryImportOutcomes} outcomes
 * @property {HistoryImportBundle} bundle
 */

/**
 * @typedef {object} HistoryImportPreview
 * @property {string} id
 * @property {string} accountId
 * @property {'previewed'} status
 * @property {string} expiresAt
 * @property {HistoryImportSummary} summary
 */

/**
 * @typedef {object} HistoryImportCommitted
 * @property {string} id
 * @property {string} accountId
 * @property {'committed'} status
 * @property {HistoryImportSummary} summary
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
 * @param {HistoryImportSummary} summary
 * @returns {string}
 */
export function historyImportSuccessMessage(summary) {
  const outcomes = summary.outcomes;
  return (
    `Created ${outcomes.new} interaction(s); updated ${outcomes.updated}; ` +
    `unchanged ${outcomes.unchanged}; ignored ${outcomes.ignored}; ` +
    `refused ${outcomes.refusedNotPublic} as not public; ` +
    `refused ${outcomes.refusedBlocklist} by blocklist; ` +
    `recorded ${outcomes.siloPosts} silo post(s); ` +
    `created ${outcomes.sourcePages} source page(s); ` +
    `created ${outcomes.targets} target(s); ` +
    `requeued ${outcomes.requeuedTargets} target(s).`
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
 * @param {string} message
 * @returns {HistoryImportSummary}
 */
function parseSummary(value, message) {
  if (!isRecord(value)) throw new Error(message);
  const rawOutcomes = value['outcomes'];
  const rawBundle = value['bundle'];
  if (!isRecord(rawOutcomes) || !isRecord(rawBundle)) throw new Error(message);
  const rawRangeCoverage = rawBundle['rangeCoverage'];
  if (!isRecord(rawRangeCoverage)) throw new Error(message);
  const rawRequested = rawRangeCoverage['requested'];
  const rawCoverage = rawRangeCoverage['coverage'];
  if (!isRecord(rawRequested) || !isRecord(rawCoverage)) throw new Error(message);
  if (typeof rawCoverage['complete'] !== 'boolean') throw new Error(message);
  const rawAvatars = rawBundle['avatarAvailability'];
  if (!isRecord(rawAvatars)) throw new Error(message);

  return {
    outcomes: {
      new: requiredNumber(rawOutcomes, 'new', message),
      updated: requiredNumber(rawOutcomes, 'updated', message),
      unchanged: requiredNumber(rawOutcomes, 'unchanged', message),
      ignored: requiredNumber(rawOutcomes, 'ignored', message),
      refusedNotPublic: requiredNumber(rawOutcomes, 'refusedNotPublic', message),
      refusedBlocklist: requiredNumber(rawOutcomes, 'refusedBlocklist', message),
      siloPosts: requiredNumber(rawOutcomes, 'siloPosts', message),
      sourcePages: requiredNumber(rawOutcomes, 'sourcePages', message),
      targets: requiredNumber(rawOutcomes, 'targets', message),
      requeuedTargets: requiredNumber(rawOutcomes, 'requeuedTargets', message),
    },
    bundle: {
      messages: requiredNumber(rawBundle, 'messages', message),
      threads: requiredNumber(rawBundle, 'threads', message),
      recognizedPosts: requiredNumber(rawBundle, 'recognizedPosts', message),
      directComments: requiredNumber(rawBundle, 'directComments', message),
      automaticForwardRoots: requiredNumber(rawBundle, 'automaticForwardRoots', message),
      nestedReplies: requiredNumber(rawBundle, 'nestedReplies', message),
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
    summary: parseSummary(payload['summary'], message),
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
  return {
    id: payload['id'],
    accountId: payload['accountId'],
    status: 'committed',
    summary: parseSummary(payload['summary'], message),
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
  const outcomes = summary.outcomes;
  appendChild(container, createTextElement(document, 'h4', 'Import outcomes'));
  appendChild(
    container,
    definitionList(document, 'history-import-outcomes', [
      ['New interactions', String(outcomes.new)],
      ['Updated interactions', String(outcomes.updated)],
      ['Unchanged interactions', String(outcomes.unchanged)],
      ['Ignored', String(outcomes.ignored)],
      ['Refused as not public', String(outcomes.refusedNotPublic)],
      ['Refused by blocklist', String(outcomes.refusedBlocklist)],
      ['Silo posts', String(outcomes.siloPosts)],
      ['Source pages', String(outcomes.sourcePages)],
      ['Targets', String(outcomes.targets)],
      ['Requeued targets', String(outcomes.requeuedTargets)],
    ]),
  );

  const bundle = summary.bundle;
  appendChild(container, createTextElement(document, 'h4', 'Bundle contents'));
  appendChild(
    container,
    definitionList(document, 'history-import-summary', [
      ['Messages', String(bundle.messages)],
      ['Threads', String(bundle.threads)],
      ['Recognised channel posts', String(bundle.recognizedPosts)],
      ['Direct comments', String(bundle.directComments)],
      ['Automatic forward roots', String(bundle.automaticForwardRoots)],
      ['Nested replies', String(bundle.nestedReplies)],
    ]),
  );

  const requested = bundle.rangeCoverage.requested;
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

  const coverage = bundle.rangeCoverage.coverage;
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

  const avatars = bundle.avatarAvailability;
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
      'Importing binds the bundle to that account and updates existing interactions with its current content.',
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
      className: 'history-import-cancel button-secondary',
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
