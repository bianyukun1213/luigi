import {
  adminResourceUrl,
  createTextElement,
  fetchAdminJson,
  noticeForError,
  showLoading,
  showNotice,
} from './shared.js';

/**
 * The Accounts Admin page client (ticket 44).
 *
 * The Eta shell renders navigation and an empty mount; this native ES module
 * reads the silo-account and extension resources through the same-origin admin
 * cookie, renders every account field and state, connects pasted and bot
 * credentials, starts redirect flows and disconnects through the credential
 * resource. No helper reads or stores the management token.
 */

/**
 * @typedef {{ accountId: string, displayName?: string }} AccountIdentityResource
 * @typedef {{ from: string, to: string, reason: string }} LossWindowResource
 * @typedef {object} AccountResource
 * @property {string} id
 * @property {string} extensionId
 * @property {AccountIdentityResource} identity
 * @property {string} [lastPolledAt]
 * @property {string} [lastDeliveryAt]
 * @property {string} [lastDeliveryState]
 * @property {string} [nextPollAt]
 * @property {number} [pollIntervalMs]
 * @property {string} [disabledAt]
 * @property {string} [disabledReason]
 * @property {string} [credentialError]
 * @property {readonly LossWindowResource[]} [lossWindows]
 * @property {string} [createdAt]
 * @property {boolean} connected
 *
 * @typedef {{ kind: 'pasteToken' | 'pasteBotToken', label: string, hint?: string, registrationUrl?: string } | { kind: 'redirect', startUrl: string, scopes: readonly string[] }} CredentialFlowResource
 * @typedef {{ id: string, displayName: string, credentialFlow: CredentialFlowResource }} ExtensionResource
 * @typedef {{ kind: 'success', title: string, message: string } | { kind: 'error' | 'session-expired', title: string, message: string }} AccountsNotice
 *
 * @typedef {object} AccountsLoadOptions
 * @property {AdminDomDocument} document
 * @property {typeof globalThis.fetch} fetch
 * @property {string} adminRoot
 * @property {AdminDomElement} container
 * @property {(url: string) => void} [navigate]
 * @property {AccountsNotice} [notice]
 *
 * @typedef {{ ok: true, accounts: readonly AccountResource[], extensions: readonly ExtensionResource[] } | { ok: false, error: unknown }} AccountsLoadResult
 *
 * @typedef {object} AccountsPageContext
 * @property {AdminDomDocument} document
 * @property {typeof globalThis.fetch} fetchImpl
 * @property {string} adminRoot
 * @property {AdminDomElement} container
 * @property {(url: string) => void} navigate
 * @property {AdminDomElement} noticeHost
 * @property {(notice?: AccountsNotice) => Promise<AccountsLoadResult>} reload
 */

const ACCOUNTS_LIST_ERROR = 'the service returned an invalid silo-accounts list';
const EXTENSIONS_LIST_ERROR = 'the service returned an invalid extensions list';
const ACCOUNT_RESOURCE_ERROR = 'the service returned an invalid silo-account resource';
const FLOW_RESOURCE_ERROR = 'the service returned an invalid authorization flow';

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

/**
 * @param {Record<string, unknown>} record
 * @param {string} key
 * @param {string} errorMessage
 * @returns {string | undefined}
 */
function optionalString(record, key, errorMessage) {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(errorMessage);
  return value;
}

/**
 * @param {Record<string, unknown>} record
 * @param {string} key
 * @param {string} errorMessage
 * @returns {number | undefined}
 */
function optionalNumber(record, key, errorMessage) {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(errorMessage);
  return value;
}

/**
 * @param {unknown} value
 * @param {string} errorMessage
 * @returns {AccountIdentityResource}
 */
function parseIdentity(value, errorMessage) {
  if (!isRecord(value) || typeof value['accountId'] !== 'string') {
    throw new Error(errorMessage);
  }
  const displayName = value['displayName'];
  if (displayName !== undefined && typeof displayName !== 'string') {
    throw new Error(errorMessage);
  }
  return {
    accountId: value['accountId'],
    ...(displayName === undefined ? {} : { displayName }),
  };
}

/**
 * @param {unknown} value
 * @param {string} errorMessage
 * @returns {readonly LossWindowResource[] | undefined}
 */
function parseLossWindows(value, errorMessage) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(errorMessage);
  return value.map((/** @type {unknown} */ window) => {
    if (
      !isRecord(window) ||
      typeof window['from'] !== 'string' ||
      typeof window['to'] !== 'string' ||
      typeof window['reason'] !== 'string'
    ) {
      throw new Error(errorMessage);
    }
    return { from: window['from'], to: window['to'], reason: window['reason'] };
  });
}

/**
 * @param {unknown} value
 * @param {string} errorMessage
 * @returns {AccountResource}
 */
function parseAccount(value, errorMessage = ACCOUNT_RESOURCE_ERROR) {
  if (
    !isRecord(value) ||
    typeof value['id'] !== 'string' ||
    typeof value['extensionId'] !== 'string' ||
    typeof value['connected'] !== 'boolean'
  ) {
    throw new Error(errorMessage);
  }
  const identity = parseIdentity(value['identity'], errorMessage);
  const lossWindows = parseLossWindows(value['lossWindows'], errorMessage);
  const lastPolledAt = optionalString(value, 'lastPolledAt', errorMessage);
  const lastDeliveryAt = optionalString(value, 'lastDeliveryAt', errorMessage);
  const lastDeliveryState = optionalString(value, 'lastDeliveryState', errorMessage);
  const nextPollAt = optionalString(value, 'nextPollAt', errorMessage);
  const pollIntervalMs = optionalNumber(value, 'pollIntervalMs', errorMessage);
  const disabledAt = optionalString(value, 'disabledAt', errorMessage);
  const disabledReason = optionalString(value, 'disabledReason', errorMessage);
  const credentialError = optionalString(value, 'credentialError', errorMessage);
  const createdAt = optionalString(value, 'createdAt', errorMessage);
  return {
    id: value['id'],
    extensionId: value['extensionId'],
    identity,
    connected: value['connected'],
    ...(lastPolledAt === undefined ? {} : { lastPolledAt }),
    ...(lastDeliveryAt === undefined ? {} : { lastDeliveryAt }),
    ...(lastDeliveryState === undefined ? {} : { lastDeliveryState }),
    ...(nextPollAt === undefined ? {} : { nextPollAt }),
    ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
    ...(disabledAt === undefined ? {} : { disabledAt }),
    ...(disabledReason === undefined ? {} : { disabledReason }),
    ...(credentialError === undefined ? {} : { credentialError }),
    ...(lossWindows === undefined ? {} : { lossWindows }),
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

/**
 * @param {unknown} value
 * @returns {readonly AccountResource[]}
 */
function parseAccountsPayload(value) {
  if (!isRecord(value) || !Array.isArray(value['items'])) {
    throw new Error(ACCOUNTS_LIST_ERROR);
  }
  return value['items'].map((item) => parseAccount(item, ACCOUNTS_LIST_ERROR));
}

/**
 * @param {unknown} value
 * @returns {readonly ExtensionResource[]}
 */
function parseExtensionsPayload(value) {
  if (!isRecord(value) || !Array.isArray(value['items'])) {
    throw new Error(EXTENSIONS_LIST_ERROR);
  }
  return value['items'].map((item) => {
    if (
      !isRecord(item) ||
      typeof item['id'] !== 'string' ||
      typeof item['displayName'] !== 'string' ||
      !isRecord(item['credentialFlow']) ||
      typeof item['credentialFlow']['kind'] !== 'string'
    ) {
      throw new Error(EXTENSIONS_LIST_ERROR);
    }
    const id = item['id'];
    const displayName = item['displayName'];
    const flow = item['credentialFlow'];
    const kind = flow['kind'];
    if (kind === 'redirect') {
      if (
        typeof flow['startUrl'] !== 'string' ||
        !Array.isArray(flow['scopes']) ||
        !flow['scopes'].every((scope) => typeof scope === 'string')
      ) {
        throw new Error(EXTENSIONS_LIST_ERROR);
      }
      return {
        id,
        displayName,
        credentialFlow: {
          kind: 'redirect',
          startUrl: flow['startUrl'],
          scopes: flow['scopes'],
        },
      };
    }
    if (kind === 'pasteToken' || kind === 'pasteBotToken') {
      if (typeof flow['label'] !== 'string') throw new Error(EXTENSIONS_LIST_ERROR);
      const hint = optionalString(flow, 'hint', EXTENSIONS_LIST_ERROR);
      if (kind === 'pasteBotToken') {
        if (typeof flow['registrationUrl'] !== 'string') {
          throw new Error(EXTENSIONS_LIST_ERROR);
        }
        return {
          id,
          displayName,
          credentialFlow: {
            kind,
            label: flow['label'],
            ...(hint === undefined ? {} : { hint }),
            registrationUrl: flow['registrationUrl'],
          },
        };
      }
      return {
        id,
        displayName,
        credentialFlow: { kind, label: flow['label'], ...(hint === undefined ? {} : { hint }) },
      };
    }
    throw new Error(EXTENSIONS_LIST_ERROR);
  });
}

/** @param {number} value */
function round(value) {
  return String(Number(value.toFixed(1)));
}

/**
 * Format an account poll interval exactly as the shared Eta view did.
 * @param {number} ms
 * @returns {string}
 */
export function formatAccountInterval(ms) {
  const seconds = ms / 1000;
  let human;
  if (seconds < 60) {
    human = `${round(seconds)}s`;
  } else {
    const minutes = seconds / 60;
    if (minutes < 60) {
      human = `${round(minutes)} min`;
    } else {
      const hours = minutes / 60;
      human = hours < 24 ? `${round(hours)} h` : `${round(hours / 24)} d`;
    }
  }
  return `${human} (${ms} ms)`;
}

/**
 * @param {AdminDomDocument} document
 * @param {string} iso
 * @returns {AdminDomElement}
 */
function createTimeElement(document, iso) {
  return createTextElement(document, 'time', iso, {
    attributes: { datetime: iso, title: iso },
  });
}

/**
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {string} title
 * @param {string} message
 */
function showSuccessNotice(document, container, title, message) {
  const box = document.createElement('div');
  box.className = 'notice notice-success';
  box.setAttribute('role', 'status');
  box.appendChild(createTextElement(document, 'strong', title, { className: 'notice-title' }));
  box.appendChild(
    createTextElement(document, 'p', message, { className: 'notice-message' }),
  );
  container.replaceChildren(box);
}

/**
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} container
 * @param {AccountsNotice} notice
 */
function showAccountsNotice(document, container, notice) {
  if (notice.kind === 'success') {
    showSuccessNotice(document, container, notice.title, notice.message);
    return;
  }
  showNotice(document, container, notice);
}

/**
 * @param {AdminDomDocument} document
 * @param {AdminDomElement} parent
 * @param {string} text
 */
function appendText(document, parent, text) {
  parent.appendChild(document.createTextNode(text));
}

/**
 * @param {AdminDomDocument} document
 * @param {AccountsPageContext} page
 * @param {AccountResource} account
 * @param {ReadonlyMap<string, ExtensionResource>} extensionsById
 * @returns {AdminDomElement}
 */
function renderAccountRow(document, page, account, extensionsById) {
  const row = document.createElement('tr');
  row.className = 'account';
  row.setAttribute('data-account-id', account.id);

  const extensionCell = createTextElement(document, 'td', '', { className: 'extension' });
  const extension = extensionsById.get(account.extensionId);
  if (extension !== undefined && extension.displayName !== extension.id) {
    appendText(document, extensionCell, `${extension.displayName} `);
  }
  extensionCell.appendChild(createTextElement(document, 'code', account.extensionId));
  row.appendChild(extensionCell);

  const identityCell = createTextElement(document, 'td', '', { className: 'identity' });
  const displayName = account.identity.displayName;
  if (
    displayName !== undefined &&
    displayName !== '' &&
    displayName !== account.identity.accountId
  ) {
    appendText(document, identityCell, `${displayName} `);
  }
  identityCell.appendChild(createTextElement(document, 'code', account.identity.accountId));
  row.appendChild(identityCell);

  const pollCell = createTextElement(document, 'td', '', { className: 'last-poll' });
  if (account.lastPolledAt === undefined) {
    pollCell.appendChild(createTextElement(document, 'span', 'never', { className: 'never' }));
  } else {
    pollCell.appendChild(createTimeElement(document, account.lastPolledAt));
  }
  row.appendChild(pollCell);

  const deliveryCell = createTextElement(document, 'td', '', { className: 'last-delivery' });
  if (account.lastDeliveryAt === undefined) {
    deliveryCell.appendChild(createTextElement(document, 'span', 'never', { className: 'never' }));
  } else {
    deliveryCell.appendChild(createTimeElement(document, account.lastDeliveryAt));
    if (account.lastDeliveryState !== undefined) {
      appendText(document, deliveryCell, ' ');
      deliveryCell.appendChild(
        createTextElement(document, 'span', `(${account.lastDeliveryState})`, {
          className: 'delivery-state',
        }),
      );
    }
  }
  row.appendChild(deliveryCell);

  const intervalCell = createTextElement(document, 'td', '', { className: 'interval' });
  if (account.pollIntervalMs === undefined) {
    intervalCell.appendChild(
      createTextElement(document, 'span', 'not set yet', { className: 'never' }),
    );
  } else {
    appendText(document, intervalCell, formatAccountInterval(account.pollIntervalMs));
  }
  if (account.nextPollAt !== undefined) {
    const next = createTextElement(document, 'p', 'Next poll: ', { className: 'next-poll' });
    next.appendChild(createTimeElement(document, account.nextPollAt));
    intervalCell.appendChild(next);
  }
  row.appendChild(intervalCell);

  const stateCell = createTextElement(document, 'td', '', { className: 'state' });
  const hasDisabled = account.disabledAt !== undefined;
  const hasCredentialError = account.credentialError !== undefined;
  if (hasDisabled) {
    const part = createTextElement(document, 'p', '', {
      className: 'account-state state-disabled',
    });
    part.appendChild(createTextElement(document, 'strong', 'Disabled'));
    appendText(document, part, ' since ');
    if (account.disabledAt !== undefined) part.appendChild(createTimeElement(document, account.disabledAt));
    appendText(
      document,
      part,
      `: ${account.disabledReason ?? 'no reason was recorded'}`,
    );
    stateCell.appendChild(part);
  }
  if (hasCredentialError && account.credentialError !== undefined) {
    const part = createTextElement(document, 'p', '', {
      className: 'account-state state-credential-error',
    });
    part.appendChild(
      createTextElement(document, 'strong', 'Needs its credential entered again'),
    );
    appendText(document, part, `: ${account.credentialError}`);
    stateCell.appendChild(part);
  }
  if (!hasDisabled && !hasCredentialError) {
    if (account.connected) {
      const part = createTextElement(document, 'p', '', {
        className: 'account-state state-connected',
      });
      part.appendChild(createTextElement(document, 'strong', 'Connected'));
      stateCell.appendChild(part);
    } else {
      const part = createTextElement(document, 'p', '', {
        className: 'account-state state-disabled',
      });
      part.appendChild(createTextElement(document, 'strong', 'Disabled'));
      appendText(document, part, ': no reason was recorded');
      stateCell.appendChild(part);
    }
  }
  for (const window of account.lossWindows ?? []) {
    const part = createTextElement(document, 'p', '', { className: 'loss-window' });
    part.appendChild(createTextElement(document, 'strong', 'Loss window'));
    appendText(document, part, ': interactions may have been lost from ');
    part.appendChild(createTimeElement(document, window.from));
    appendText(document, part, ' to ');
    part.appendChild(createTimeElement(document, window.to));
    appendText(document, part, ` — ${window.reason}`);
    stateCell.appendChild(part);
  }
  row.appendChild(stateCell);

  const actionsCell = createTextElement(document, 'td', '', { className: 'actions' });
  const disconnectButton = createTextElement(document, 'button', 'Disconnect', {
    className: 'disconnect-button',
    attributes: {
      type: 'button',
      'aria-label': `Disconnect ${account.identity.accountId}`,
      'data-disconnect-account-id': account.id,
    },
  });
  disconnectButton.addEventListener('click', () => {
    void submitDisconnect(page, account, disconnectButton);
  });
  actionsCell.appendChild(disconnectButton);
  row.appendChild(actionsCell);
  return row;
}

/**
 * @param {AdminDomDocument} document
 * @param {AccountsPageContext} page
 * @param {readonly ExtensionResource[]} extensions
 * @returns {AdminDomElement}
 */
function createConnectSection(document, page, extensions) {
  const section = document.createElement('section');
  section.className = 'connect';
  section.setAttribute('aria-labelledby', 'connect-heading');
  section.appendChild(
    createTextElement(document, 'h2', 'Connect an account', {
      attributes: { id: 'connect-heading' },
    }),
  );
  if (extensions.length === 0) {
    section.appendChild(
      createTextElement(
        document,
        'p',
        'No extensions are registered, so there is nothing to connect.',
        { className: 'no-extensions' },
      ),
    );
    return section;
  }
  for (const [index, extension] of extensions.entries()) {
    const headingId = `connect-extension-${index}-heading`;
    const extensionSection = document.createElement('section');
    extensionSection.className = 'connect-extension';
    extensionSection.setAttribute('data-extension-id', extension.id);
    extensionSection.setAttribute('aria-labelledby', headingId);
    const displayName =
      extension.displayName === extension.id
        ? extension.id
        : `${extension.displayName} (${extension.id})`;
    extensionSection.appendChild(
      createTextElement(document, 'h3', displayName, { attributes: { id: headingId } }),
    );
    const flow = extension.credentialFlow;
    const form = document.createElement('form');
    form.className =
      flow.kind === 'redirect' ? 'connect-form connect-redirect' : 'connect-form';
    form.setAttribute('data-extension-id', extension.id);
    if (flow.kind === 'redirect') {
      const button = createTextElement(document, 'button', 'Connect', {
        attributes: { type: 'submit' },
      });
      const paragraph = document.createElement('p');
      paragraph.appendChild(button);
      form.appendChild(paragraph);
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        void submitRedirectConnect(page, extension, button);
      });
    } else {
      const fieldId = `connect-extension-${index}-credential`;
      const labelParagraph = document.createElement('p');
      const label = createTextElement(document, 'label', flow.label, {
        attributes: { for: fieldId },
      });
      labelParagraph.appendChild(label);
      form.appendChild(labelParagraph);
      if (flow.hint !== undefined && flow.hint !== '') {
        form.appendChild(createTextElement(document, 'p', flow.hint, { className: 'hint' }));
      }
      if (flow.kind === 'pasteBotToken' && flow.registrationUrl !== undefined) {
        const registrationParagraph = document.createElement('p');
        registrationParagraph.className = 'registration';
        const link = createTextElement(document, 'a', flow.registrationUrl, {
          attributes: { href: flow.registrationUrl, rel: 'noreferrer' },
        });
        registrationParagraph.appendChild(link);
        form.appendChild(registrationParagraph);
      }
      const inputParagraph = document.createElement('p');
      const input = document.createElement('input');
      input.setAttribute('id', fieldId);
      input.setAttribute('name', 'credential');
      input.setAttribute('type', 'password');
      input.setAttribute('autocomplete', 'off');
      inputParagraph.appendChild(input);
      form.appendChild(inputParagraph);
      const buttonParagraph = document.createElement('p');
      const button = createTextElement(document, 'button', 'Connect', {
        attributes: { type: 'submit' },
      });
      buttonParagraph.appendChild(button);
      form.appendChild(buttonParagraph);
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        void submitCredentialConnect(page, extension, input, button);
      });
    }
    extensionSection.appendChild(form);
    section.appendChild(extensionSection);
  }
  return section;
}

/**
 * @param {AccountsPageContext} page
 * @param {ExtensionResource} extension
 * @param {AdminDomElement} input
 * @param {AdminDomElement} button
 * @returns {Promise<void>}
 */
async function submitCredentialConnect(page, extension, input, button) {
  button.setAttribute('disabled', '');
  let connected;
  try {
    const payload = await fetchAdminJson(
      page.fetchImpl,
      adminResourceUrl(page.adminRoot, '/api/silo-accounts'),
      {
        method: 'POST',
        body: { extensionId: extension.id, credential: input.value ?? '' },
      },
    );
    connected = parseAccount(payload);
  } catch (error) {
    showNotice(page.document, page.noticeHost, noticeForError(error));
    input.setAttribute('aria-invalid', 'true');
    button.removeAttribute('disabled');
    return;
  }
  await page.reload({
    kind: 'success',
    title: 'Connected',
    message: `Connected ${connected.extensionId} ${connected.identity.accountId}.`,
  });
}

/**
 * @param {AccountsPageContext} page
 * @param {ExtensionResource} extension
 * @param {AdminDomElement} button
 * @returns {Promise<void>}
 */
async function submitRedirectConnect(page, extension, button) {
  button.setAttribute('disabled', '');
  let authorizationUrl;
  try {
    const payload = await fetchAdminJson(
      page.fetchImpl,
      adminResourceUrl(page.adminRoot, '/api/authorization-flows'),
      { method: 'POST', body: { extensionId: extension.id } },
    );
    if (
      !isRecord(payload) ||
      typeof payload['authorizationUrl'] !== 'string' ||
      payload['authorizationUrl'] === ''
    ) {
      throw new Error(FLOW_RESOURCE_ERROR);
    }
    authorizationUrl = payload['authorizationUrl'];
  } catch (error) {
    showNotice(page.document, page.noticeHost, noticeForError(error));
    button.removeAttribute('disabled');
    return;
  }
  button.removeAttribute('disabled');
  try {
    page.navigate(authorizationUrl);
  } catch (error) {
    showNotice(page.document, page.noticeHost, noticeForError(error));
  }
}

/**
 * @param {AccountsPageContext} page
 * @param {AccountResource} account
 * @param {AdminDomElement} button
 * @returns {Promise<void>}
 */
async function submitDisconnect(page, account, button) {
  button.setAttribute('disabled', '');
  try {
    await fetchAdminJson(
      page.fetchImpl,
      adminResourceUrl(
        page.adminRoot,
        `/api/silo-accounts/${encodeURIComponent(account.id)}/credential`,
      ),
      { method: 'DELETE' },
    );
  } catch (error) {
    showNotice(page.document, page.noticeHost, noticeForError(error));
    button.removeAttribute('disabled');
    return;
  }
  await page.reload({
    kind: 'success',
    title: 'Disconnected',
    message: `Disconnected ${account.identity.accountId}.`,
  });
}

/**
 * @param {AccountsPageContext} page
 * @param {readonly AccountResource[]} accounts
 * @param {readonly ExtensionResource[]} extensions
 */
function renderAccountsView(page, accounts, extensions) {
  const { document, container, noticeHost } = page;
  const extensionsById = new Map(extensions.map((extension) => [extension.id, extension]));

  const table = document.createElement('table');
  table.className = 'accounts';
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const label of [
    'Extension',
    'Identity',
    'Last successful poll',
    'Last delivery',
    'Current interval',
    'State',
    'Actions',
  ]) {
    headRow.appendChild(createTextElement(document, 'th', label));
  }
  head.appendChild(headRow);
  table.appendChild(head);
  const body = document.createElement('tbody');
  if (accounts.length === 0) {
    const row = document.createElement('tr');
    const cell = createTextElement(document, 'td', 'No silo accounts have been connected yet.');
    cell.setAttribute('colspan', '7');
    row.appendChild(cell);
    body.appendChild(row);
  } else {
    for (const account of accounts) {
      body.appendChild(renderAccountRow(document, page, account, extensionsById));
    }
  }
  table.appendChild(body);

  const connectSection = createConnectSection(document, page, extensions);
  container.replaceChildren(noticeHost, table, connectSection);
}

/**
 * Load and render the Accounts page into one mount.
 * @param {AccountsLoadOptions} options
 * @returns {Promise<AccountsLoadResult>}
 */
export async function loadAccountsPage(options) {
  const { document, fetch: fetchImpl, adminRoot, container, notice } = options;
  const navigate = options.navigate ?? (() => {
    throw new Error('navigation is unavailable');
  });
  showLoading(document, container, 'Loading silo accounts…');
  try {
    const [accountsPayload, extensionsPayload] = await Promise.all([
      fetchAdminJson(fetchImpl, adminResourceUrl(adminRoot, '/api/silo-accounts')),
      fetchAdminJson(fetchImpl, adminResourceUrl(adminRoot, '/api/extensions')),
    ]);
    const accounts = parseAccountsPayload(accountsPayload);
    const extensions = parseExtensionsPayload(extensionsPayload);
    const noticeHost = document.createElement('div');
    noticeHost.className = 'accounts-notices';
    noticeHost.setAttribute('data-accounts-notices', '');
    /** @type {AccountsPageContext} */
    const page = {
      document,
      fetchImpl,
      adminRoot,
      container,
      navigate,
      noticeHost,
      reload: (nextNotice) =>
        loadAccountsPage({
          document,
          fetch: fetchImpl,
          adminRoot,
          container,
          navigate,
          ...(nextNotice === undefined ? {} : { notice: nextNotice }),
        }),
    };
    renderAccountsView(page, accounts, extensions);
    if (notice !== undefined) showAccountsNotice(document, noticeHost, notice);
    return { ok: true, accounts, extensions };
  } catch (error) {
    showNotice(document, container, noticeForError(error));
    return { ok: false, error };
  }
}

/**
 * Resolve the shell's mount attributes and load the page.
 * @param {{ document?: AdminDomDocument, fetch?: typeof globalThis.fetch, adminRoot?: string, container?: AdminDomElement, navigate?: (url: string) => void }} [options]
 * @returns {Promise<AccountsLoadResult>}
 */
export function mountAccountsPage(options = {}) {
  const globalDocument = /** @type {{ document?: AdminDomDocument }} */ (globalThis).document;
  const documentRef = options.document ?? globalDocument;
  if (documentRef === undefined) {
    return Promise.resolve({ ok: false, error: new Error('the document is unavailable') });
  }
  const container =
    options.container ??
    /** @type {AdminDomElement | null} */ (documentRef.querySelector('[data-accounts-root]'));
  if (container === null) {
    return Promise.resolve({ ok: false, error: new Error('the accounts mount is missing') });
  }
  const main = container.closest('[data-admin-root]');
  const adminRoot =
    options.adminRoot ??
    container.getAttribute('data-admin-root') ??
    main?.getAttribute('data-admin-root') ??
    documentRef.querySelector('main[data-admin-root]')?.getAttribute('data-admin-root') ??
    '/admin';
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const navigate = options.navigate ?? ((url) => {
    const browserLocation = /** @type {{ location?: { href: string } }} */ (globalThis).location;
    if (browserLocation === undefined) {
      throw new Error('the browser location is unavailable');
    }
    browserLocation.href = url;
  });
  return loadAccountsPage({
    document: documentRef,
    fetch: fetchImpl,
    adminRoot,
    container,
    navigate,
  });
}

const browserDocument = /** @type {{ document?: AdminDomDocument }} */ (globalThis).document;
if (browserDocument !== undefined) {
  void mountAccountsPage({ document: browserDocument });
}
