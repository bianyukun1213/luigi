import type { LossWindow, SiloIdentity } from '../../../extension/interface.ts';
import type { DeliveryState } from '../../../repository/interface.ts';
import { renderTemplate } from '../../template-engine.ts';
import type { AdminTimestampView } from '../format.ts';
import { formatInterval, timestampView } from '../format.ts';
import { adminPageShell } from '../shell.ts';

/**
 * The read-only Accounts family (ticket 34): the view types and the pure
 * wrapper over the shared Eta templates. Account connection and OAuth write
 * controls arrive with their routes in ticket 35 through this same module and
 * template family.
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
}

/**
 * The read-only list of silo accounts and their state: the whole Accounts tab.
 * Each tab owns its content, so interaction rows, the examined window, and the
 * mappings summary live on their own tabs. This table is not a form.
 */
export function renderAccountsPage(
  accounts: readonly AdminAccountView[],
  adminRoot = '/admin',
): string {
  return renderTemplate('admin/accounts', {
    ...adminPageShell({ title: 'Accounts', adminRoot, activeTab: 'accounts' }),
    accounts: accounts.map(accountRowView),
  });
}

function accountRowView(account: AdminAccountView): AdminAccountRowView {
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
  };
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
