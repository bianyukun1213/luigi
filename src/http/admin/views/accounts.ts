import type { LossWindow, SiloIdentity } from '../../../extension/interface.ts';
import type { DeliveryState } from '../../../repository/interface.ts';
import { renderTemplate } from '../../template-engine.ts';
import type { AdminTimestampView } from '../format.ts';
import { formatInterval, timestampView } from '../format.ts';
import { adminPageShell } from '../shell.ts';
import type { AdminExtensionView } from '../surface.ts';

/**
 * The Accounts family: the view types and the pure wrapper over the shared
 * Eta templates. The page keeps the account information and adds the browser
 * connect and disconnect forms introduced with the Fastify account routes in
 * ticket 35.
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
  readonly lossWindows?: readonly LossWindow[];
  readonly createdAt: Date;
  readonly connected: boolean;
}

type AccountStatePartView =
  | { readonly kind: 'disabled'; readonly since: AdminTimestampView; readonly reason: string }
  | { readonly kind: 'credential-error'; readonly message: string }
  | { readonly kind: 'connected' }
  | { readonly kind: 'disabled-unrecorded' }
  | {
      readonly kind: 'loss-window';
      readonly from: AdminTimestampView;
      readonly to: AdminTimestampView;
      readonly reason: string;
    };

interface AdminAccountRowView {
  readonly id: string;
  readonly extensionId: string;
  readonly extensionName?: string;
  readonly identity: { readonly accountId: string; readonly displayName?: string };
  readonly lastPoll: AdminTimestampView;
  readonly lastDelivery?: {
    readonly at: AdminTimestampView;
    readonly state?: DeliveryState;
  };
  readonly interval?: string;
  readonly stateParts: readonly AccountStatePartView[];
  readonly disconnectAction: string;
}

type AccountConnectView =
  | {
      readonly kind: 'credential';
      readonly id: string;
      readonly displayName: string;
      readonly headingId: string;
      readonly fieldId: string;
      readonly label: string;
      readonly hint?: string;
      readonly registrationUrl?: string;
      readonly action: string;
      readonly invalid: boolean;
    }
  | {
      readonly kind: 'redirect';
      readonly id: string;
      readonly displayName: string;
      readonly headingId: string;
      readonly action: string;
    };

/** The optional Accounts page state that a browser form submission supplies. */
export interface AccountsPageOptions {
  /** The registered extensions whose credential flows become connect forms. */
  readonly extensions?: readonly AdminExtensionView[];
  /** A validation or domain error to show above the page. */
  readonly error?: string;
  /** The extension a rejected form was submitted for, to mark its fields. */
  readonly submittedExtensionId?: string;
}

/**
 * The silo accounts and their state, plus the connect and disconnect controls
 * of the whole Accounts tab. Each tab owns its content, so interaction rows,
 * the examined window, and the mappings summary live on their own tabs.
 */
export function renderAccountsPage(
  accounts: readonly AdminAccountView[],
  adminRoot = '/admin',
  options: AccountsPageOptions = {},
): string {
  return renderTemplate('admin/accounts', {
    ...adminPageShell({ title: 'Accounts', adminRoot, activeTab: 'accounts' }),
    accounts: accounts.map((account) => accountRowView(account, adminRoot)),
    extensions: connectViews(options.extensions ?? [], adminRoot, options.submittedExtensionId),
    connectAction: `${adminRoot}/api/accounts`,
    ...(options.error === undefined ? {} : { error: options.error }),
  });
}

function accountRowView(account: AdminAccountView, adminRoot: string): AdminAccountRowView {
  const extensionName =
    account.extensionName !== undefined && account.extensionName !== account.extensionId
      ? account.extensionName
      : undefined;
  const displayName =
    account.identity.displayName !== '' && account.identity.displayName !== account.identity.accountId
      ? account.identity.displayName
      : undefined;
  return {
    id: account.id,
    extensionId: account.extensionId,
    ...(extensionName === undefined ? {} : { extensionName }),
    identity: {
      accountId: account.identity.accountId,
      ...(displayName === undefined ? {} : { displayName }),
    },
    lastPoll: timestampView(account.lastPolledAt, 'never'),
    ...(account.lastDeliveryAt === undefined
      ? {}
      : {
          lastDelivery: {
            at: timestampView(account.lastDeliveryAt, 'never'),
            ...(account.lastDeliveryState === undefined
              ? {}
              : { state: account.lastDeliveryState }),
          },
        }),
    ...(account.pollIntervalMs === undefined
      ? {}
      : { interval: formatInterval(account.pollIntervalMs) }),
    stateParts: accountStateParts(account),
    disconnectAction: `${adminRoot}/api/accounts/${encodeURIComponent(account.id)}/disconnect`,
  };
}

function connectViews(
  extensions: readonly AdminExtensionView[],
  adminRoot: string,
  submittedExtensionId: string | undefined,
): AccountConnectView[] {
  const views: AccountConnectView[] = [];
  for (const [index, extension] of extensions.entries()) {
    const displayName =
      extension.displayName === extension.id ? extension.id : `${extension.displayName} (${extension.id})`;
    const headingId = `connect-extension-${index}-heading`;
    const flow = extension.credentialFlow;
    if (flow.kind === 'redirect') {
      views.push({
        kind: 'redirect',
        id: extension.id,
        displayName,
        headingId,
        action: `${adminRoot}/api/connect/redirect`,
      });
      continue;
    }
    views.push({
      kind: 'credential',
      id: extension.id,
      displayName,
      headingId,
      fieldId: `connect-extension-${index}-credential`,
      label: flow.label,
      ...(flow.hint === undefined ? {} : { hint: flow.hint }),
      ...(flow.kind === 'pasteBotToken' ? { registrationUrl: flow.registrationUrl } : {}),
      action: `${adminRoot}/api/accounts`,
      invalid: submittedExtensionId === extension.id,
    });
  }
  return views;
}

function accountStateParts(account: AdminAccountView): AccountStatePartView[] {
  const parts: AccountStatePartView[] = [];
  if (account.disabledAt !== undefined) {
    parts.push({
      kind: 'disabled',
      since: timestampView(account.disabledAt, 'an unrecorded time'),
      reason: account.disabledReason ?? 'no reason was recorded',
    });
  }
  if (account.credentialError !== undefined) {
    parts.push({ kind: 'credential-error', message: account.credentialError });
  }
  if (parts.length === 0) {
    parts.push(account.connected ? { kind: 'connected' } : { kind: 'disabled-unrecorded' });
  }
  for (const window of account.lossWindows ?? []) {
    parts.push({
      kind: 'loss-window',
      from: timestampView(window.from, 'an unrecorded time'),
      to: timestampView(window.to, 'an unrecorded time'),
      reason: window.reason,
    });
  }
  return parts;
}
