import {
  adminResourceUrl,
  appendChild,
  createTextElement,
  createTimeElement,
  fetchAdminJson,
  isRecord,
  noticeForError,
  resolveAdminRoot,
  showLoading,
  showNotice,
} from './shared.js';
import { mountHistoryImport } from './history-import.js';

/**
 * The Interactions Admin page client (ticket 49).
 *
 * One native ES module serves the list and detail shells. It reads the admin
 * JSON API through the existing same-origin HttpOnly cookie, renders the
 * scoped interaction list, the examined-without-a-Webmention collection, one
 * interaction's embedded source page and targets, and the target resend
 * actions. Untrusted silo text is rendered through DOM text APIs only; every
 * success re-fetches the affected detail instead of updating optimistically.
 */

/** The waiting wording for a recorded interaction that has no own-site target yet. */
export const NO_TARGETS_EXPLANATION =
  'No own-site target yet; no source page has been created.';

/** The explicit wording for a targetless interaction whose silo subject was deleted. */
export const GONE_EXPLANATION =
  'Gone: the silo subject was deleted before any source page was created.';

/**
 * @typedef {{ extensionId: string | null, extensionName: string | null, accountId: string | null, displayName: string | null }} InteractionAccount
 * @typedef {{ id: string, state: string, lastReason: string | null }} TargetSummary
 * @typedef {{ id: string, type: string, authorIdentity: string, siloItemId: string, body: string, excerpt: string, siloPermalink: string | null, publishedAt: string, gone: boolean, goneAt: string | null, account: InteractionAccount | null }} InteractionSummaryFields
 * @typedef {InteractionSummaryFields & { targets: TargetSummary[] }} InteractionSummary
 * @typedef {{ id: string, sourcePageId: string, targetUrl: string, state: string, attempts: number, lastAttemptAt: string | null, nextAttemptAt: string | null, endpoint: string | null, statusCode: number | null, statusUrl: string | null, lastReason: string | null, lastError: string | null, createdAt: string, updatedAt: string, reasonText: string, resendable: boolean, resendLabel: string | null }} TargetResource
 * @typedef {{ id: string, interactionId: string, opaqueId: string, state: string, tombstoneCause: string | null, localPath: string, publicUrl: string | null, createdAt: string, updatedAt: string }} SourcePageResource
 * @typedef {{ url: string, role: string }} InteractionLink
 * @typedef {InteractionSummaryFields & { links: InteractionLink[], sourcePage: SourcePageResource | null, targets: TargetResource[], createdAt: string, updatedAt: string }} InteractionDetail
 * @typedef {{ siloAccountId: string, siloItemId: string, type: string, authorIdentity: string | null, channelScope: string | null, body: string | null, excerpt: string | null, reason: string, examinedAt: string, account: InteractionAccount | null }} ExaminedResource
 * @typedef {{ search?: string, pathname?: string }} PageLocation
 * @typedef {{ className?: string, attributes?: Record<string, string> }} ElementOptions
 * @typedef {{ pageId: string, queuedTargets: number, confirmButton: AdminDomElement, cancelButton: AdminDomElement }} TombstoneConfirmation
 * @typedef {(confirmation: TombstoneConfirmation) => unknown} TombstoneConfirmHandler
 */

/** @param {unknown} value @returns {string | null} */
function stringOrNull(value) {
  return typeof value === 'string' ? value : null;
}

/** @param {unknown} value @param {string} fallback @returns {string} */
function stringOr(value, fallback) {
  return typeof value === 'string' ? value : fallback;
}

/** @param {unknown} value @returns {number | null} */
function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * @param {unknown} payload
 * @param {string} message
 * @returns {unknown[]}
 */
function collectionItems(payload, message) {
  if (!isRecord(payload) || !Array.isArray(payload['items'])) throw new Error(message);
  return /** @type {unknown[]} */ (payload['items']);
}

/**
 * @param {unknown} value
 * @returns {InteractionAccount | null}
 */
function parseAccount(value) {
  if (!isRecord(value)) return null;
  return {
    extensionId: stringOrNull(value['extensionId']),
    extensionName: stringOrNull(value['extensionName']),
    accountId: stringOrNull(value['accountId']),
    displayName: stringOrNull(value['displayName']),
  };
}

/**
 * @param {unknown} item
 * @param {string} message
 * @returns {InteractionSummary}
 */
function parseSummaryItem(item, message) {
  if (!isRecord(item) || typeof item['id'] !== 'string' || typeof item['type'] !== 'string') {
    throw new Error(message);
  }
  const rawTargets = item['targets'];
  if (!Array.isArray(rawTargets)) throw new Error(message);
  /** @type {TargetSummary[]} */
  const targets = [];
  for (const rawTarget of rawTargets) {
    if (
      !isRecord(rawTarget) ||
      typeof rawTarget['id'] !== 'string' ||
      typeof rawTarget['state'] !== 'string'
    ) {
      throw new Error(message);
    }
    targets.push({
      id: rawTarget['id'],
      state: rawTarget['state'],
      lastReason: stringOrNull(rawTarget['lastReason']),
    });
  }
  return {
    id: item['id'],
    type: item['type'],
    authorIdentity: stringOr(item['authorIdentity'], ''),
    siloItemId: stringOr(item['siloItemId'], ''),
    body: stringOr(item['body'], ''),
    excerpt: stringOr(item['excerpt'], ''),
    siloPermalink: stringOrNull(item['siloPermalink']),
    publishedAt: stringOr(item['publishedAt'], ''),
    gone: item['gone'] === true,
    goneAt: stringOrNull(item['goneAt']),
    account: parseAccount(item['account']),
    targets,
  };
}

/**
 * @param {unknown} payload
 * @returns {InteractionSummary[]}
 */
function parseSummaries(payload) {
  const message = 'the service returned an invalid interactions list';
  const items = collectionItems(payload, message);
  return items.map((item) => parseSummaryItem(item, message));
}

/**
 * @param {unknown} raw
 * @param {string} message
 * @returns {TargetResource}
 */
function parseTarget(raw, message) {
  if (
    !isRecord(raw) ||
    typeof raw['id'] !== 'string' ||
    typeof raw['state'] !== 'string' ||
    typeof raw['targetUrl'] !== 'string'
  ) {
    throw new Error(message);
  }
  return {
    id: raw['id'],
    sourcePageId: stringOr(raw['sourcePageId'], ''),
    targetUrl: raw['targetUrl'],
    state: raw['state'],
    attempts: typeof raw['attempts'] === 'number' ? raw['attempts'] : 0,
    lastAttemptAt: stringOrNull(raw['lastAttemptAt']),
    nextAttemptAt: stringOrNull(raw['nextAttemptAt']),
    endpoint: stringOrNull(raw['endpoint']),
    statusCode: numberOrNull(raw['statusCode']),
    statusUrl: stringOrNull(raw['statusUrl']),
    lastReason: stringOrNull(raw['lastReason']),
    lastError: stringOrNull(raw['lastError']),
    createdAt: stringOr(raw['createdAt'], ''),
    updatedAt: stringOr(raw['updatedAt'], ''),
    reasonText: stringOr(raw['reasonText'], ''),
    resendable: raw['resendable'] === true,
    resendLabel: stringOrNull(raw['resendLabel']),
  };
}

/**
 * @param {unknown} value
 * @param {string} message
 * @returns {SourcePageResource | null}
 */
function parseSourcePage(value, message) {
  if (value === null || value === undefined) return null;
  if (
    !isRecord(value) ||
    typeof value['id'] !== 'string' ||
    typeof value['localPath'] !== 'string' ||
    typeof value['state'] !== 'string'
  ) {
    throw new Error(message);
  }
  return {
    id: value['id'],
    interactionId: stringOr(value['interactionId'], ''),
    opaqueId: stringOr(value['opaqueId'], ''),
    state: value['state'],
    tombstoneCause: stringOrNull(value['tombstoneCause']),
    localPath: value['localPath'],
    publicUrl: stringOrNull(value['publicUrl']),
    createdAt: stringOr(value['createdAt'], ''),
    updatedAt: stringOr(value['updatedAt'], ''),
  };
}

/**
 * @param {unknown} payload
 * @returns {InteractionDetail}
 */
function parseDetail(payload) {
  const message = 'the service returned an invalid interaction';
  if (!isRecord(payload)) throw new Error(message);
  const base = parseSummaryItem(payload, message);
  const rawLinks = payload['links'];
  if (!Array.isArray(rawLinks)) throw new Error(message);
  /** @type {InteractionLink[]} */
  const links = [];
  for (const rawLink of rawLinks) {
    if (!isRecord(rawLink) || typeof rawLink['url'] !== 'string') throw new Error(message);
    links.push({ url: rawLink['url'], role: stringOr(rawLink['role'], '') });
  }
  const rawTargets = payload['targets'];
  if (!Array.isArray(rawTargets)) throw new Error(message);
  return {
    ...base,
    links,
    sourcePage: parseSourcePage(payload['sourcePage'], message),
    targets: rawTargets.map((rawTarget) => parseTarget(rawTarget, message)),
    createdAt: stringOr(payload['createdAt'], ''),
    updatedAt: stringOr(payload['updatedAt'], ''),
  };
}

/**
 * @param {unknown} payload
 * @returns {ExaminedResource[]}
 */
function parseExamined(payload) {
  const message = 'the service returned an invalid examined-interactions list';
  const rawItems = collectionItems(payload, message);
  /** @type {ExaminedResource[]} */
  const items = [];
  for (const raw of rawItems) {
    if (
      !isRecord(raw) ||
      typeof raw['siloItemId'] !== 'string' ||
      typeof raw['type'] !== 'string' ||
      typeof raw['reason'] !== 'string'
    ) {
      throw new Error(message);
    }
    items.push({
      siloAccountId: stringOr(raw['siloAccountId'], ''),
      siloItemId: raw['siloItemId'],
      type: raw['type'],
      authorIdentity: stringOrNull(raw['authorIdentity']),
      channelScope: stringOrNull(raw['channelScope']),
      body: stringOrNull(raw['body']),
      excerpt: stringOrNull(raw['excerpt']),
      reason: raw['reason'],
      examinedAt: stringOr(raw['examinedAt'], ''),
      account: parseAccount(raw['account']),
    });
  }
  return items;
}

/**
 * Render a timestamp as a `<time datetime title>` element with a localized
 * label, or the page's "never"/"none"/"unknown" fallback as plain text.
 * @param {AdminDomDocument} document
 * @param {string | null} iso
 * @param {string} fallback
 * @returns {AdminDomElement}
 */
function timestampElement(document, iso, fallback) {
  if (iso === null || iso === '') {
    return createTextElement(document, 'span', fallback, { className: 'never' });
  }
  return createTimeElement(document, iso);
}

/**
 * Append the account's extension name, extension id, display name and account
 * id as DOM text, or the "unknown account" placeholder.
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} parent
 * @param {InteractionAccount | null} account
 */
function appendAccount(document, parent, account) {
  if (account === null) {
    appendChild(parent, createTextElement(document, 'span', 'unknown account', { className: 'never' }));
    return;
  }
  if (account.extensionName !== null && account.extensionName !== '') {
    appendChild(parent, createTextElement(document, 'span', `${account.extensionName} `));
  }
  if (account.extensionId !== null && account.extensionId !== '') {
    appendChild(parent, createTextElement(document, 'code', account.extensionId));
  }
  if (
    (account.extensionName !== null && account.extensionName !== '') ||
    (account.extensionId !== null && account.extensionId !== '')
  ) {
    if (account.accountId !== null || account.displayName !== null) {
      appendChild(parent, createTextElement(document, 'br'));
    }
  }
  if (account.displayName !== null && account.displayName !== '') {
    appendChild(parent, createTextElement(document, 'span', `${account.displayName} `));
  }
  if (account.accountId !== null && account.accountId !== '') {
    appendChild(parent, createTextElement(document, 'code', account.accountId));
  }
}

/**
 * @param {AdminDomDocument} document
 * @param {string} adminRoot
 * @param {'default' | 'all'} scope
 * @returns {AdminDomElement}
 */
function renderScopeNavigation(document, adminRoot, scope) {
  const nav = createTextElement(document, 'nav', '', {
    className: 'interaction-scope',
    attributes: { 'aria-label': 'Interaction scope' },
  });
  const base = adminResourceUrl(adminRoot, 'interactions');
  const links = [
    { key: 'default', label: 'Own-site interactions', href: base },
    { key: 'all', label: 'All interactions', href: `${base}?scope=all` },
  ];
  for (const link of links) {
    const current = link.key === scope;
    appendChild(
      nav,
      createTextElement(document, 'a', link.label, {
        className: `filter${current ? ' active' : ''}`,
        attributes: {
          href: link.href,
          ...(current ? { 'aria-current': 'page' } : {}),
        },
      }),
    );
    appendChild(nav, createTextElement(document, 'span', ' '));
  }
  return nav;
}

/**
 * @param {AdminDomDocument} document
 * @param {string[]} labels
 * @returns {AdminDomElement}
 */
function headerRow(document, labels) {
  const row = createTextElement(document, 'tr');
  for (const label of labels) appendChild(row, createTextElement(document, 'th', label));
  return row;
}

/**
 * @param {AdminDomDocument} document
 * @param {InteractionSummary[]} items
 * @param {string} adminRoot
 * @param {'default' | 'all'} scope
 * @returns {AdminDomElement}
 */
function renderInteractionsTable(document, items, adminRoot, scope) {
  const table = createTextElement(document, 'table', '', { className: 'interactions' });
  const head = createTextElement(document, 'thead');
  appendChild(
    head,
    headerRow(document, ['Interaction', 'Author', 'Account', 'Targets', 'Outcome']),
  );
  appendChild(table, head);
  const body = createTextElement(document, 'tbody');
  if (items.length === 0) {
    const row = createTextElement(document, 'tr');
    const cell = createTextElement(document, 'td', '', { attributes: { colspan: '5' } });
    appendChild(
      cell,
      createTextElement(
        document,
        'span',
        scope === 'all'
          ? 'No interactions have been recorded yet.'
          : 'No own-site interactions have been recorded yet.',
        { className: 'empty' },
      ),
    );
    appendChild(row, cell);
    appendChild(body, row);
  } else {
    const base = adminResourceUrl(adminRoot, 'interactions');
    for (const item of items) {
      const row = createTextElement(document, 'tr', '', { className: 'interaction' });
      row.setAttribute('data-interaction-id', item.id);

      const interactionCell = createTextElement(document, 'td', '', { className: 'interaction' });
      const anchor = createTextElement(document, 'a', '', {
        attributes: { href: `${base}/${encodeURIComponent(item.id)}` },
      });
      appendChild(anchor, createTextElement(document, 'code', item.type));
      appendChild(interactionCell, anchor);
      appendChild(interactionCell, createTextElement(document, 'div', item.excerpt, { className: 'body' }));
      appendChild(
        interactionCell,
        createTextElement(document, 'code', item.siloItemId, { className: 'silo-item-id' }),
      );
      appendChild(row, interactionCell);

      const authorCell = createTextElement(document, 'td', '', { className: 'author' });
      appendChild(authorCell, createTextElement(document, 'span', item.authorIdentity, { className: 'author' }));
      appendChild(row, authorCell);

      const accountCell = createTextElement(document, 'td', '', { className: 'account' });
      appendAccount(document, accountCell, item.account);
      appendChild(row, accountCell);

      const targetsCell = createTextElement(document, 'td', '', { className: 'targets' });
      if (item.targets.length === 0) {
        appendChild(
          targetsCell,
          createTextElement(document, 'span', item.gone ? 'gone' : 'no targets', { className: 'never' }),
        );
      } else {
        item.targets.forEach((target, index) => {
          if (index > 0) appendChild(targetsCell, createTextElement(document, 'br'));
          appendChild(
            targetsCell,
            createTextElement(document, 'span', target.state, { className: 'delivery-state' }),
          );
          if (target.lastReason !== null) {
            appendChild(targetsCell, createTextElement(document, 'span', ' '));
            appendChild(targetsCell, createTextElement(document, 'code', target.lastReason, { className: 'reason-code' }));
          }
        });
      }
      appendChild(row, targetsCell);

      const outcomeCell = createTextElement(document, 'td', '', { className: 'outcome' });
      if (item.targets.length === 0) {
        appendChild(
          outcomeCell,
          item.gone
            ? createTextElement(document, 'span', GONE_EXPLANATION, { className: 'gone-state' })
            : createTextElement(document, 'span', NO_TARGETS_EXPLANATION, { className: 'no-webmention' }),
        );
      } else {
        const count = item.targets.length;
        appendChild(
          outcomeCell,
          createTextElement(document, 'span', `${count} target${count === 1 ? '' : 's'}`, {
            className: 'target-count',
          }),
        );
      }
      appendChild(row, outcomeCell);
      appendChild(body, row);
    }
  }
  appendChild(table, body);
  return table;
}

/**
 * @param {AdminDomDocument} document
 * @param {ExaminedResource[]} items
 * @returns {AdminDomElement}
 */
function renderExaminedTable(document, items) {
  const table = createTextElement(document, 'table', '', { className: 'examined' });
  const head = createTextElement(document, 'thead');
  appendChild(
    head,
    headerRow(document, ['Classification', 'Item', 'Author', 'Reason', 'Account']),
  );
  appendChild(table, head);
  const body = createTextElement(document, 'tbody');
  if (items.length === 0) {
    const row = createTextElement(document, 'tr');
    const cell = createTextElement(document, 'td', '', { attributes: { colspan: '5' } });
    appendChild(cell, createTextElement(document, 'span', 'No examined items were refused or dropped.', { className: 'empty' }));
    appendChild(row, cell);
    appendChild(body, row);
  } else {
    for (const item of items) {
      const row = createTextElement(document, 'tr', '', { className: 'examined-item' });
      row.setAttribute('data-silo-item-id', item.siloItemId);

      const kindCell = createTextElement(document, 'td', '', { className: 'kind' });
      appendChild(kindCell, createTextElement(document, 'code', item.type));
      appendChild(row, kindCell);

      const itemCell = createTextElement(document, 'td', '', { className: 'item' });
      appendChild(itemCell, createTextElement(document, 'code', item.siloItemId));
      if (item.excerpt !== null && item.excerpt !== '') {
        appendChild(itemCell, createTextElement(document, 'div', item.excerpt, { className: 'body' }));
      }
      appendChild(row, itemCell);

      const authorCell = createTextElement(document, 'td', '', { className: 'author' });
      if (item.authorIdentity === null || item.authorIdentity === '') {
        appendChild(authorCell, createTextElement(document, 'span', 'unknown', { className: 'never' }));
      } else {
        appendChild(authorCell, createTextElement(document, 'span', item.authorIdentity));
      }
      appendChild(row, authorCell);

      const reasonCell = createTextElement(document, 'td', '', { className: 'reason' });
      appendChild(reasonCell, createTextElement(document, 'span', item.reason));
      appendChild(row, reasonCell);

      const accountCell = createTextElement(document, 'td', '', { className: 'account' });
      appendAccount(document, accountCell, item.account);
      appendChild(row, accountCell);

      appendChild(body, row);
    }
  }
  appendChild(table, body);
  return table;
}

/**
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} content
 * @param {InteractionSummary[]} interactions
 * @param {ExaminedResource[]} examined
 * @param {string} adminRoot
 * @param {'default' | 'all'} scope
 */
function renderInteractionsContent(
  document,
  content,
  interactions,
  examined,
  adminRoot,
  scope,
) {
  content.replaceChildren();
  appendChild(content, renderInteractionsTable(document, interactions, adminRoot, scope));
  appendChild(content, createTextElement(document, 'h2', 'Examined without a Webmention'));
  appendChild(
    content,
    createTextElement(
      document,
      'p',
      'A recent, process-local window of interactions luigi examined that produced no Webmention. They have no stored interaction record; this window keeps the latest 200 explanations in memory and is cleared on restart.',
      { className: 'intro' },
    ),
  );
  appendChild(content, renderExaminedTable(document, examined));
}

/**
 * Read the page's scope link query: only `all` selects the all-interactions
 * view, every other or absent value keeps the default own-site view.
 * @param {PageLocation | undefined} location
 * @returns {'default' | 'all'}
 */
function scopeFromLocation(location) {
  const search = location?.search ?? '';
  try {
    return new URLSearchParams(search).get('scope') === 'all' ? 'all' : 'default';
  } catch {
    return 'default';
  }
}

/**
 * Load and render the Interactions list, its scope navigation and the
 * examined-without-a-Webmention collection.
 * @param {{ document: AdminDomDocument, fetch: typeof globalThis.fetch, adminRoot: string, container: AdminDomElement, location?: PageLocation }} options
 * @returns {Promise<{ ok: true } | { ok: false, error: unknown }>}
 */
export async function loadInteractionsPage({
  document,
  fetch: fetchImpl,
  adminRoot,
  container,
  location,
}) {
  const scope = scopeFromLocation(location);
  const nav = renderScopeNavigation(document, adminRoot, scope);
  const content = createTextElement(document, 'div', '', { className: 'interactions-content' });
  container.replaceChildren(nav, content);
  showLoading(document, content, 'Loading interactions…');
  try {
    const [interactionsPayload, examinedPayload] = await Promise.all([
      fetchAdminJson(fetchImpl, adminResourceUrl(adminRoot, `/api/interactions?scope=${scope}`)),
      fetchAdminJson(fetchImpl, adminResourceUrl(adminRoot, '/api/examined-interactions')),
    ]);
    const interactions = parseSummaries(interactionsPayload);
    const examined = parseExamined(examinedPayload);
    renderInteractionsContent(
      document,
      content,
      interactions,
      examined,
      adminRoot,
      scope,
    );
    return { ok: true };
  } catch (error) {
    showNotice(document, content, noticeForError(error));
    return { ok: false, error };
  }
}

/**
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} table
 * @param {TargetResource} target
 * @param {(targetId: string, button: AdminDomElement) => unknown} onResend
 */
function renderTargetRow(document, table, target, onResend) {
  const row = createTextElement(document, 'tr', '', { className: 'target' });
  row.setAttribute('data-target-id', target.id);

  const urlCell = createTextElement(document, 'td', '', { className: 'target-url' });
  appendChild(urlCell, createTextElement(document, 'code', target.targetUrl));
  appendChild(row, urlCell);

  const stateCell = createTextElement(document, 'td', '', { className: 'state' });
  appendChild(stateCell, createTextElement(document, 'span', target.state, { className: 'delivery-state' }));
  appendChild(row, stateCell);

  appendChild(row, createTextElement(document, 'td', String(target.attempts), { className: 'attempts' }));

  const reasonCell = createTextElement(document, 'td', '', { className: 'reason' });
  if (target.lastReason === null) {
    appendChild(reasonCell, createTextElement(document, 'span', 'none', { className: 'never' }));
  } else {
    appendChild(reasonCell, createTextElement(document, 'code', target.lastReason, { className: 'reason-code' }));
  }
  appendChild(reasonCell, createTextElement(document, 'p', target.reasonText, { className: 'reason-text' }));
  if (target.lastError !== null) {
    appendChild(reasonCell, createTextElement(document, 'p', target.lastError, { className: 'last-error' }));
  }
  appendChild(row, reasonCell);

  const statusCell = createTextElement(document, 'td', '', { className: 'status-code' });
  if (target.statusCode === null) {
    appendChild(statusCell, createTextElement(document, 'span', 'none', { className: 'never' }));
  } else {
    appendChild(statusCell, createTextElement(document, 'span', String(target.statusCode)));
  }
  appendChild(row, statusCell);

  const endpointCell = createTextElement(document, 'td', '', { className: 'endpoint' });
  if (target.endpoint === null) {
    appendChild(endpointCell, createTextElement(document, 'span', 'none', { className: 'never' }));
  } else {
    appendChild(endpointCell, createTextElement(document, 'code', target.endpoint));
  }
  appendChild(row, endpointCell);

  const lastAttemptCell = createTextElement(document, 'td', '', { className: 'last-attempt' });
  appendChild(lastAttemptCell, timestampElement(document, target.lastAttemptAt, 'never'));
  appendChild(row, lastAttemptCell);

  const nextAttemptCell = createTextElement(document, 'td', '', { className: 'next-attempt' });
  appendChild(nextAttemptCell, timestampElement(document, target.nextAttemptAt, 'none'));
  appendChild(row, nextAttemptCell);

  const resendCell = createTextElement(document, 'td', '', { className: 'resend' });
  if (!target.resendable) {
    appendChild(resendCell, createTextElement(document, 'span', 'not resendable', { className: 'never' }));
  } else {
    const label =
      target.resendLabel ??
      (target.state === 'sent' ? 'Re-send anyway' : 'Resend');
    const button = createTextElement(document, 'button', label, { attributes: { type: 'submit' } });
    button.addEventListener('click', () => onResend(target.id, button));
    appendChild(resendCell, button);
  }
  appendChild(row, resendCell);

  appendChild(table, row);
}

/**
 * Render one interaction detail into the given content element.
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} content
 * @param {InteractionDetail} detail
 * @param {(targetId: string, button: AdminDomElement) => unknown} onResend
 * @param {TombstoneConfirmHandler} [onTombstoneConfirm]
 */
function renderDetailContent(document, content, detail, onResend, onTombstoneConfirm) {
  content.replaceChildren();

  const meta = createTextElement(document, 'dl', '', { className: 'interaction-meta' });
  /**
   * @param {string} term
   * @param {AdminDomElement} value
   */
  const metaRow = (term, value) => {
    appendChild(meta, createTextElement(document, 'dt', term));
    const cell = createTextElement(document, 'dd');
    appendChild(cell, value);
    appendChild(meta, cell);
  };
  metaRow('Type', createTextElement(document, 'code', detail.type));
  metaRow('Author', createTextElement(document, 'span', detail.authorIdentity));
  const accountValue = createTextElement(document, 'span');
  appendAccount(document, accountValue, detail.account);
  metaRow('Account', accountValue);
  metaRow('Silo item', createTextElement(document, 'code', detail.siloItemId));
  metaRow('Published', timestampElement(document, detail.publishedAt, 'unknown'));
  if (detail.siloPermalink !== null) {
    metaRow('Silo permalink', createTextElement(document, 'code', detail.siloPermalink));
  }
  metaRow('Body', createTextElement(document, 'span', detail.body, { className: 'body' }));

  const linksValue = createTextElement(document, 'span');
  if (detail.links.length === 0) {
    appendChild(
      linksValue,
      createTextElement(document, 'p', 'No links were reported on the silo.', { className: 'links none' }),
    );
  } else {
    const list = createTextElement(document, 'ul', '', { className: 'links' });
    for (const link of detail.links) {
      const item = createTextElement(document, 'li');
      appendChild(item, createTextElement(document, 'code', link.url));
      appendChild(item, createTextElement(document, 'span', ' '));
      appendChild(item, createTextElement(document, 'span', `(${link.role})`, { className: 'link-role' }));
      appendChild(list, item);
    }
    appendChild(linksValue, list);
  }
  metaRow('Links', linksValue);
  appendChild(content, meta);

  const sourceLine = createTextElement(document, 'p', '', { className: 'source-page' });
  if (detail.sourcePage === null) {
    appendChild(sourceLine, createTextElement(document, 'span', 'No source page has been minted for this item.'));
    if (detail.gone) {
      appendChild(sourceLine, createTextElement(document, 'span', ' '));
      appendChild(
        sourceLine,
        createTextElement(document, 'span', GONE_EXPLANATION, { className: 'interaction-state gone' }),
      );
    }
  } else {
    const page = detail.sourcePage;
    appendChild(sourceLine, createTextElement(document, 'span', 'Source page: '));
    appendChild(
      sourceLine,
      createTextElement(document, 'a', page.localPath, { attributes: { href: page.localPath } }),
    );
    appendChild(sourceLine, createTextElement(document, 'span', ' '));
    appendChild(sourceLine, createTextElement(document, 'span', `(${page.state})`, { className: 'source-state' }));
    if (page.publicUrl !== null) {
      appendChild(sourceLine, createTextElement(document, 'span', ' — public URL '));
      appendChild(sourceLine, createTextElement(document, 'code', page.publicUrl));
    }
  }
  appendChild(content, sourceLine);

  if (
    detail.sourcePage !== null &&
    detail.sourcePage.state === 'live' &&
    onTombstoneConfirm !== undefined
  ) {
    const page = detail.sourcePage;
    const queuedTargets = detail.targets.length;
    const actions = createTextElement(document, 'div', '', { className: 'tombstone-actions' });
    const trigger = createTextElement(document, 'button', 'Tombstone source page', {
      attributes: { type: 'submit' },
    });
    trigger.addEventListener('click', () => {
      actions.replaceChildren();
      const countLabel = `${queuedTargets} historical target${queuedTargets === 1 ? '' : 's'}`;
      appendChild(
        actions,
        createTextElement(
          document,
          'p',
          `Tombstoning this source page makes its public URL answer 410 and queues ${countLabel} for redelivery.`,
          { className: 'tombstone-confirmation' },
        ),
      );
      const confirmButton = createTextElement(document, 'button', 'Confirm', {
        attributes: { type: 'submit' },
      });
      const cancelButton = createTextElement(document, 'button', 'Cancel', {
        attributes: { type: 'submit' },
      });
      cancelButton.addEventListener('click', () => {
        actions.replaceChildren(trigger);
      });
      confirmButton.addEventListener('click', () =>
        onTombstoneConfirm({
          pageId: page.id,
          queuedTargets,
          confirmButton,
          cancelButton,
        }),
      );
      appendChild(actions, confirmButton);
      appendChild(actions, createTextElement(document, 'span', ' '));
      appendChild(actions, cancelButton);
    });
    appendChild(actions, trigger);
    appendChild(content, actions);
  }

  appendChild(content, createTextElement(document, 'h2', 'Targets'));
  const table = createTextElement(document, 'table', '', { className: 'targets' });
  const head = createTextElement(document, 'thead');
  appendChild(
    head,
    headerRow(document, [
      'Target',
      'State',
      'Attempts',
      'Last reason or error',
      'Status code',
      'Endpoint',
      'Last attempt',
      'Next attempt',
      'Resend',
    ]),
  );
  appendChild(table, head);
  const body = createTextElement(document, 'tbody');
  if (detail.targets.length === 0) {
    const row = createTextElement(document, 'tr', '', { className: 'no-targets' });
    const cell = createTextElement(document, 'td', '', { attributes: { colspan: '9' } });
    appendChild(
      cell,
      createTextElement(document, 'span', detail.gone ? GONE_EXPLANATION : NO_TARGETS_EXPLANATION),
    );
    appendChild(row, cell);
    appendChild(body, row);
  } else {
    for (const target of detail.targets) renderTargetRow(document, body, target, onResend);
  }
  appendChild(table, body);
  appendChild(content, table);
}

/**
 * Perform one target resend: disable the button, POST the resend subresource,
 * then re-fetch and re-render the interaction detail. A failed request shows
 * the shared API or session-expired notice and restores the button; the
 * previous detail stays visible until the refreshed detail arrives.
 * @param {{ document: AdminDomDocument, fetch: typeof globalThis.fetch, adminRoot: string, interactionId: string, targetId: string, button: AdminDomElement, notices: AdminDomElement, content: AdminDomElement, onResend?: (targetId: string, button: AdminDomElement) => unknown, onTombstoneConfirm?: TombstoneConfirmHandler }} options
 * @returns {Promise<{ ok: true } | { ok: false, error: unknown }>}
 */
export async function resendTargetAction(options) {
  const { document, fetch: fetchImpl, adminRoot, interactionId, targetId, button, notices, content } =
    options;
  button.setAttribute('disabled', '');
  notices.replaceChildren();
  try {
    await fetchAdminJson(
      fetchImpl,
      adminResourceUrl(adminRoot, `/api/targets/${encodeURIComponent(targetId)}/resends`),
      { method: 'POST' },
    );
    const payload = await fetchAdminJson(
      fetchImpl,
      adminResourceUrl(adminRoot, `/api/interactions/${encodeURIComponent(interactionId)}`),
    );
    const detail = parseDetail(payload);
    renderDetailContent(
      document,
      content,
      detail,
      options.onResend ?? (() => undefined),
      options.onTombstoneConfirm,
    );
    return { ok: true };
  } catch (error) {
    button.removeAttribute('disabled');
    showNotice(document, notices, noticeForError(error));
    return { ok: false, error };
  }
}

/**
 * Confirm one operator tombstone: disable the confirmation buttons, DELETE the
 * source-page resource, re-fetch the interaction detail and only then render
 * the tombstone state. A failure shows the shared API or session-expired
 * notice, re-enables the buttons and keeps the previous detail.
 * @param {{ document: AdminDomDocument, fetch: typeof globalThis.fetch, adminRoot: string, interactionId: string, pageId: string, queuedTargets: number, confirmButton: AdminDomElement, cancelButton: AdminDomElement, notices: AdminDomElement, content: AdminDomElement, onResend?: (targetId: string, button: AdminDomElement) => unknown, onTombstoneConfirm?: TombstoneConfirmHandler }} options
 * @returns {Promise<{ ok: true, detail: InteractionDetail } | { ok: false, error: unknown }>}
 */
export async function tombstoneSourcePageAction(options) {
  const {
    document,
    fetch: fetchImpl,
    adminRoot,
    interactionId,
    pageId,
    queuedTargets,
    confirmButton,
    cancelButton,
    notices,
    content,
    onResend,
  } = options;
  confirmButton.setAttribute('disabled', '');
  cancelButton.setAttribute('disabled', '');
  showLoading(document, notices, 'Tombstoning source page…');
  try {
    await fetchAdminJson(
      fetchImpl,
      adminResourceUrl(adminRoot, `/api/source-pages/${encodeURIComponent(pageId)}`),
      { method: 'DELETE' },
    );
    const payload = await fetchAdminJson(
      fetchImpl,
      adminResourceUrl(adminRoot, `/api/interactions/${encodeURIComponent(interactionId)}`),
    );
    const detail = parseDetail(payload);
    renderDetailContent(
      document,
      content,
      detail,
      onResend ?? (() => undefined),
      options.onTombstoneConfirm,
    );
    const countLabel = `${queuedTargets} historical target${queuedTargets === 1 ? '' : 's'}`;
    showNotice(document, notices, {
      kind: 'success',
      title: 'Source page tombstoned',
      message: `Queued ${countLabel} for redelivery; the source page now answers 410.`,
    });
    return { ok: true, detail };
  } catch (error) {
    confirmButton.removeAttribute('disabled');
    cancelButton.removeAttribute('disabled');
    showNotice(document, notices, noticeForError(error));
    return { ok: false, error };
  }
}

/**
 * Load and render one interaction detail by its resource id.
 * @param {{ document: AdminDomDocument, fetch: typeof globalThis.fetch, adminRoot: string, container: AdminDomElement, interactionId: string }} options
 * @returns {Promise<{ ok: true, detail: InteractionDetail } | { ok: false, error: unknown }>}
 */
export async function loadInteractionDetail({
  document,
  fetch: fetchImpl,
  adminRoot,
  container,
  interactionId,
}) {
  const notices = createTextElement(document, 'div', '', { className: 'interaction-notices' });
  const content = createTextElement(document, 'div', '', { className: 'interaction-content' });
  container.replaceChildren(notices, content);
  showLoading(document, content, 'Loading interaction…');
  /** @param {string} targetId @param {AdminDomElement} button */
  const onResend = (targetId, button) =>
    resendTargetAction({
      document,
      fetch: fetchImpl,
      adminRoot,
      interactionId,
      targetId,
      button,
      notices,
      content,
      onResend,
      onTombstoneConfirm,
    });
  /** @type {TombstoneConfirmHandler} */
  const onTombstoneConfirm = (confirmation) =>
    tombstoneSourcePageAction({
      document,
      fetch: fetchImpl,
      adminRoot,
      interactionId,
      pageId: confirmation.pageId,
      queuedTargets: confirmation.queuedTargets,
      confirmButton: confirmation.confirmButton,
      cancelButton: confirmation.cancelButton,
      notices,
      content,
      onResend,
      onTombstoneConfirm,
    });
  try {
    const payload = await fetchAdminJson(
      fetchImpl,
      adminResourceUrl(adminRoot, `/api/interactions/${encodeURIComponent(interactionId)}`),
    );
    const detail = parseDetail(payload);
    renderDetailContent(document, content, detail, onResend, onTombstoneConfirm);
    return { ok: true, detail };
  } catch (error) {
    content.replaceChildren();
    showNotice(document, notices, noticeForError(error));
    return { ok: false, error };
  }
}

/**
 * Read the interaction id from the page URL below the configured admin root's
 * `/interactions/` path.
 * @param {string} pathname
 * @param {string} adminRoot
 * @returns {string}
 */
function interactionIdFromPathname(pathname, adminRoot) {
  const root = adminRoot.replace(/\/+$/, '');
  const prefix = `${root}/interactions/`;
  let raw;
  if (pathname.startsWith(prefix)) {
    raw = pathname.slice(prefix.length);
  } else {
    const marker = '/interactions/';
    const index = pathname.lastIndexOf(marker);
    raw = index === -1 ? '' : pathname.slice(index + marker.length);
  }
  if (raw === '') return '';
  return decodeURIComponent(raw);
}

/**
 * Resolve the shell's list mount attributes and load the page.
 * @param {{ document?: AdminDomDocument, fetch?: typeof globalThis.fetch, adminRoot?: string, container?: AdminDomElement, location?: PageLocation }} [options]
 * @returns {Promise<{ ok: true } | { ok: false, error: unknown }>}
 */
export function mountInteractionsPage(options = {}) {
  const globalDocument = /** @type {{ document?: AdminDomDocument }} */ (globalThis).document;
  const documentRef = options.document ?? globalDocument;
  if (documentRef === undefined) {
    return Promise.resolve({ ok: false, error: new Error('the document is unavailable') });
  }
  const container =
    options.container ??
    /** @type {AdminDomElement | null} */ (documentRef.querySelector('[data-interactions-root]'));
  if (container === null || container === undefined) {
    return Promise.resolve({ ok: false, error: new Error('the interactions mount is missing') });
  }
  const adminRoot = resolveAdminRoot(documentRef, container, options.adminRoot);
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const location =
    options.location ??
    /** @type {PageLocation} */ (/** @type {{ location?: PageLocation }} */ (globalThis).location) ??
    {};
  return loadInteractionsPage({
    document: documentRef,
    fetch: fetchImpl,
    adminRoot,
    container,
    location,
  });
}

/**
 * Resolve the shell's detail mount attributes, read the interaction id from
 * the page URL and load the detail resource.
 * @param {{ document?: AdminDomDocument, fetch?: typeof globalThis.fetch, adminRoot?: string, container?: AdminDomElement, location?: PageLocation }} [options]
 * @returns {Promise<{ ok: true, detail: InteractionDetail } | { ok: false, error: unknown }>}
 */
export function mountInteractionDetailPage(options = {}) {
  const globalDocument = /** @type {{ document?: AdminDomDocument }} */ (globalThis).document;
  const documentRef = options.document ?? globalDocument;
  if (documentRef === undefined) {
    return Promise.resolve({ ok: false, error: new Error('the document is unavailable') });
  }
  const container =
    options.container ??
    /** @type {AdminDomElement | null} */ (
      documentRef.querySelector('[data-interaction-detail-root]')
    );
  if (container === null || container === undefined) {
    return Promise.resolve({
      ok: false,
      error: new Error('the interaction detail mount is missing'),
    });
  }
  const adminRoot = resolveAdminRoot(documentRef, container, options.adminRoot);
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const location =
    options.location ??
    /** @type {PageLocation} */ (/** @type {{ location?: PageLocation }} */ (globalThis).location) ??
    {};
  const pathname = location.pathname ?? '';
  let interactionId;
  try {
    interactionId = interactionIdFromPathname(pathname, adminRoot);
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    showNotice(documentRef, container, noticeForError(failure));
    return Promise.resolve({ ok: false, error });
  }
  if (interactionId === '') {
    const error = new Error('the interaction id is missing from the page URL');
    showNotice(documentRef, container, noticeForError(error));
    return Promise.resolve({ ok: false, error });
  }
  return loadInteractionDetail({
    document: documentRef,
    fetch: fetchImpl,
    adminRoot,
    container,
    interactionId,
  });
}

/**
 * Mount the Interactions list page: the bundle history import area at the
 * top of the page and the interaction collections below it. The import
 * area's commit handler re-fetches both collections through the same loader,
 * so a successful commit refreshes the recorded interactions and a failed
 * refresh reports its error instead of claiming success.
 * @param {{
 *   document?: AdminDomDocument,
 *   fetch?: typeof globalThis.fetch,
 *   adminRoot?: string,
 *   container?: AdminDomElement,
 *   importContainer?: AdminDomElement | null,
 *   location?: PageLocation
 * }} [options]
 * @returns {Promise<{ ok: boolean, interactions?: { ok: true } | { ok: false, error: unknown }, historyImport?: { ok: boolean, error?: unknown } }>}
 */
export async function mountInteractionsListPage(options = {}) {
  const globalDocument = /** @type {{ document?: AdminDomDocument }} */ (globalThis).document;
  const documentRef = options.document ?? globalDocument;
  if (documentRef === undefined) {
    return {
      ok: false,
      interactions: { ok: false, error: new Error('the document is unavailable') },
      historyImport: { ok: false, error: new Error('the document is unavailable') },
    };
  }
  const container =
    options.container ??
    /** @type {AdminDomElement | null} */ (documentRef.querySelector('[data-interactions-root]'));
  if (container === null || container === undefined) {
    return {
      ok: false,
      interactions: { ok: false, error: new Error('the interactions mount is missing') },
      historyImport: { ok: false, error: new Error('the interactions mount is missing') },
    };
  }
  const adminRoot = resolveAdminRoot(documentRef, container, options.adminRoot);
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const location =
    options.location ??
    /** @type {PageLocation} */ (/** @type {{ location?: PageLocation }} */ (globalThis).location) ??
    {};
  const importContainer =
    options.importContainer ?? documentRef.querySelector('[data-history-import-root]');
  const interactionsPromise = loadInteractionsPage({
    document: documentRef,
    fetch: fetchImpl,
    adminRoot,
    container,
    location,
  });
  const historyImportPromise =
    importContainer === null || importContainer === undefined
      ? Promise.resolve({ ok: true })
      : mountHistoryImport({
          document: documentRef,
          fetch: fetchImpl,
          adminRoot,
          container: importContainer,
          onCommitted: async () => {
            const refreshed = await loadInteractionsPage({
              document: documentRef,
              fetch: fetchImpl,
              adminRoot,
              container,
              location,
            });
            if (!refreshed.ok) {
              throw refreshed.error instanceof Error
                ? refreshed.error
                : new Error(String(refreshed.error));
            }
          },
        });
  const [interactions, historyImport] = await Promise.all([
    interactionsPromise,
    historyImportPromise,
  ]);
  return { ok: interactions.ok && historyImport.ok, interactions, historyImport };
}

const browserDocument = /** @type {{ document?: AdminDomDocument }} */ (globalThis).document;
if (browserDocument !== undefined) {
  const listRoot = browserDocument.querySelector('[data-interactions-root]');
  if (listRoot !== null) {
    void mountInteractionsListPage({ document: browserDocument, container: listRoot });
  } else {
    const detailRoot = browserDocument.querySelector('[data-interaction-detail-root]');
    if (detailRoot !== null) {
      void mountInteractionDetailPage({ document: browserDocument, container: detailRoot });
    }
  }
}
