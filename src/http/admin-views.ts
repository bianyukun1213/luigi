import { escapeHtml } from '../core/html.ts';
import type { SiloIdentity } from '../extension/interface.ts';
import type { DeliveryState } from '../repository/interface.ts';

/**
 * The server-rendered read-only views under `/admin` (ticket 05).
 *
 * The renderers are pure: every value they show is handed in, so nothing here
 * knows the management token, the repository, or the configuration file. A
 * token can therefore never leak into a link, an action, or page text.
 */

/** One silo account as the admin views and API expose it. */
export interface AdminAccountView {
  readonly id: string;
  readonly extensionId: string;
  readonly extensionName?: string;
  readonly identity: SiloIdentity;
  readonly lastPolledAt?: Date;
  readonly lastDeliveryAt?: Date;
  readonly lastDeliveryState?: DeliveryState;
  readonly nextPollAt?: Date;
  readonly pollIntervalMs?: number;
  readonly disabledAt?: Date;
  readonly disabledReason?: string;
  readonly credentialError?: string;
  readonly createdAt: Date;
  readonly connected: boolean;
}

/** The read-only list of silo accounts and their state. */
export function renderAccountsPage(accounts: readonly AdminAccountView[]): string {
  const rows =
    accounts.length === 0
      ? '<tr><td colspan="6">No silo accounts have been connected yet.</td></tr>'
      : accounts.map(renderAccountRow).join('');
  return page(
    'Accounts',
    '<h1>Silo accounts</h1>' +
      '<p class="intro">Read-only view of the silo accounts <code>luigi</code> polls. ' +
      'Connect or disconnect an account with the <code>luigi</code> CLI.</p>' +
      '<table class="accounts">' +
      '<thead><tr>' +
      '<th>Extension</th><th>Identity</th><th>Last successful poll</th>' +
      '<th>Last delivery</th><th>Current interval</th><th>State</th>' +
      '</tr></thead>' +
      `<tbody>${rows}</tbody>` +
      '</table>',
  );
}

/** The read-only list of domains configured as the user's own sites. */
export function renderOwnSitesPage(ownSites: readonly string[]): string {
  const entries = ownSites.map((domain) => `<li>${escapeHtml(domain)}</li>`).join('');
  return page(
    'Own sites',
    '<h1>Own sites</h1>' +
      '<p class="intro">The domains <code>luigi</code> accepts as targets. The list comes ' +
      'from the configuration file and is read-only here; change it in the file and restart ' +
      'the service.</p>' +
      `<ul class="own-sites">${entries}</ul>`,
  );
}

function renderAccountRow(account: AdminAccountView): string {
  const state = accountState(account);
  return (
    `<tr class="account" data-account-id="${escapeHtml(account.id)}">` +
    `<td class="extension">${extensionLabel(account)}</td>` +
    `<td class="identity">${identityLabel(account.identity)}</td>` +
    `<td class="last-poll">${timestamp(account.lastPolledAt, 'never')}</td>` +
    `<td class="last-delivery">${lastDelivery(account)}</td>` +
    `<td class="interval">${interval(account.pollIntervalMs)}</td>` +
    `<td class="state">${state}</td>` +
    '</tr>'
  );
}

function extensionLabel(account: AdminAccountView): string {
  const id = `<code>${escapeHtml(account.extensionId)}</code>`;
  if (account.extensionName === undefined || account.extensionName === account.extensionId) {
    return id;
  }
  return `${escapeHtml(account.extensionName)} ${id}`;
}

function identityLabel(identity: SiloIdentity): string {
  const account = `<code>${escapeHtml(identity.accountId)}</code>`;
  if (identity.displayName === '' || identity.displayName === identity.accountId) {
    return account;
  }
  return `${escapeHtml(identity.displayName)} ${account}`;
}

function lastDelivery(account: AdminAccountView): string {
  if (account.lastDeliveryAt === undefined) {
    return timestamp(undefined, 'never');
  }
  const state =
    account.lastDeliveryState === undefined
      ? ''
      : ` <span class="delivery-state">(${escapeHtml(account.lastDeliveryState)})</span>`;
  return `${timestamp(account.lastDeliveryAt, 'never')}${state}`;
}

function accountState(account: AdminAccountView): string {
  const parts: string[] = [];
  if (account.disabledAt !== undefined) {
    const reason = account.disabledReason ?? 'no reason was recorded';
    parts.push(
      '<p class="account-state state-disabled"><strong>Disabled</strong> since ' +
        `${timestamp(account.disabledAt, 'an unrecorded time')}: ${escapeHtml(reason)}</p>`,
    );
  }
  if (account.credentialError !== undefined) {
    parts.push(
      '<p class="account-state state-credential-error">' +
        '<strong>Needs its credential entered again</strong>: ' +
        `${escapeHtml(account.credentialError)}</p>`,
    );
  }
  if (parts.length === 0) {
    parts.push(
      account.connected
        ? '<p class="account-state state-connected"><strong>Connected</strong></p>'
        : '<p class="account-state state-disabled"><strong>Disabled</strong>: ' +
            'no reason was recorded</p>',
    );
  }
  return parts.join('');
}

function timestamp(instant: Date | undefined, fallback: string): string {
  if (instant === undefined) {
    return `<span class="never">${escapeHtml(fallback)}</span>`;
  }
  const iso = instant.toISOString();
  return `<time datetime="${iso}">${iso}</time>`;
}

/** A cadence as a person reads it, with the exact milliseconds kept visible. */
export function formatInterval(ms: number): string {
  const seconds = ms / 1000;
  let human: string;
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

function round(value: number): string {
  return String(Number(value.toFixed(1)));
}

function interval(ms: number | undefined): string {
  if (ms === undefined) {
    return '<span class="never">not set yet</span>';
  }
  return escapeHtml(formatInterval(ms));
}

function page(title: string, content: string): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>luigi admin — ${escapeHtml(title)}</title>` +
    '<style>' +
    'body{font-family:system-ui,sans-serif;margin:2rem;line-height:1.5}' +
    'table{border-collapse:collapse}' +
    'th,td{text-align:left;padding:.4rem .8rem;border-bottom:1px solid #ddd;vertical-align:top}' +
    'code{font-size:.9em}' +
    '.account-state{margin:0}' +
    '</style></head><body>' +
    '<header><nav aria-label="Admin views">' +
    '<a href="/admin">Accounts</a> <a href="/admin/own-sites">Own sites</a>' +
    '</nav></header>' +
    `<main>${content}</main>` +
    '</body></html>'
  );
}
