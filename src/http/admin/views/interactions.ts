import { isResendableTargetState } from '../../../core/delivery-policy.ts';
import type { ExaminedItem } from '../../../core/pipeline.ts';
import type { SiloIdentity } from '../../../extension/interface.ts';
import type {
  InteractionRecord,
  SourcePageRecord,
  TargetRecord,
} from '../../../repository/interface.ts';
import { renderTemplate } from '../../template-engine.ts';
import type { AdminTimestampView } from '../format.ts';
import { timestampView } from '../format.ts';
import { adminPageShell } from '../shell.ts';

/**
 * The Interactions family (ticket 36): the interaction list, the examined
 * window and one interaction's detail with its target delivery rows and
 * resend forms. Pure view wrappers hand finished view data to the shared Eta
 * templates; every external or request-derived value is escaped by Eta.
 */

/** One recorded interaction as an interaction view shows it. */
export interface AdminInteractionView {
  readonly interaction: InteractionRecord;
  readonly extensionId?: string;
  readonly extensionName?: string;
  readonly accountIdentity?: SiloIdentity;
  readonly sourcePage?: SourcePageRecord;
  /** The public `/i/<opaqueId>` URL, when a source page exists. */
  readonly sourceUrl?: string;
  readonly targets: readonly TargetRecord[];
}

/** Which recorded interactions the Interactions list shows. */
export type InteractionScope = 'default' | 'all';

/** One examined item that produced no Webmention, with the account it came from. */
export interface AdminExaminedView {
  readonly item: ExaminedItem;
  readonly extensionName?: string;
  readonly accountIdentity?: SiloIdentity;
}

/** The waiting wording for a recorded interaction that has no own-site target yet. */
export const NO_TARGETS_EXPLANATION =
  'No own-site target yet; no source page has been created.';

/** The explicit wording for a targetless interaction whose silo subject was deleted. */
export const GONE_EXPLANATION =
  'Gone: the silo subject was deleted before any source page was created.';

/** The path of one interaction view. */
export function interactionPath(interactionId: string, adminRoot = '/admin'): string {
  return `${adminRoot}/interactions/${encodeURIComponent(interactionId)}`;
}

/**
 * What a target's state means, in words that distinguish no endpoint found,
 * destination rejection, and temporary unreachability.
 */
export function describeTargetReason(target: TargetRecord): string {
  if (target.state === 'sent') {
    return 'the destination accepted it (2xx).';
  }
  if (target.state === 'unsent') {
    return 'due for delivery; no attempt has finished yet.';
  }
  switch (target.lastReason) {
    case 'no-endpoint':
      return 'no Webmention endpoint was found for this target.';
    case 'malformed-url':
      return 'the target URL is malformed, so there is no URL to send to.';
    case 'delivery-disabled':
      return 'delivery is disabled in this configuration.';
    case 'client-error':
      return 'the destination rejected it (client error).';
    case 'dns':
      return 'the destination host name did not resolve (DNS failure).';
    case 'ineligible-address':
      return 'the destination address is not permitted for delivery.';
    case 'oversized-response':
      return 'the response from the destination was too large.';
    case 'server-error':
      return 'the destination was temporarily unreachable (server error).';
    case 'timeout':
      return 'the destination was temporarily unreachable (timed out).';
    case 'rate-limited':
      return 'the destination was temporarily unreachable (rate limited).';
    default:
      if (target.state === 'error') {
        return 'the destination was temporarily unreachable; a retry is scheduled.';
      }
      if (target.state === 'failed') {
        return 'the destination rejected it.';
      }
      if (target.state === 'skipped') {
        return 'delivery was skipped.';
      }
      return 'no reason was recorded.';
  }
}

interface AdminIdentityView {
  readonly accountId: string;
  readonly displayName?: string;
}

interface AdminAccountLabelView {
  readonly unknown: boolean;
  readonly extensionName?: string;
  readonly extensionId?: string;
  readonly identity?: AdminIdentityView;
}

interface AdminScopeLinkView {
  readonly label: string;
  readonly href: string;
  readonly current: boolean;
}

interface AdminInteractionRowView {
  readonly id: string;
  readonly href: string;
  readonly type: string;
  readonly excerpt: string;
  readonly siloItemId: string;
  readonly authorIdentity: string;
  readonly account: AdminAccountLabelView;
  readonly targets: readonly { readonly state: string; readonly reasonCode?: string }[];
  readonly gone: boolean;
}

interface AdminExaminedRowView {
  readonly siloItemId: string;
  readonly type: string;
  readonly excerpt?: string;
  readonly authorIdentity?: string;
  readonly reason: string;
  readonly account: AdminAccountLabelView;
}

interface AdminTargetRowView {
  readonly id: string;
  readonly targetUrl: string;
  readonly state: string;
  readonly attempts: number;
  readonly reasonCode?: string;
  readonly reasonText: string;
  readonly lastError?: string;
  readonly statusCode?: number;
  readonly endpoint?: string;
  readonly lastAttemptAt: AdminTimestampView;
  readonly nextAttemptAt: AdminTimestampView;
  readonly resend?: { readonly action: string; readonly label: string };
}

interface AdminLinkView {
  readonly url: string;
  readonly role: string;
}

interface AdminSourcePageView {
  readonly present: boolean;
  readonly localPath?: string;
  readonly state?: string;
  readonly publicUrl?: string;
}

/**
 * The read-only list of recorded interactions, plus examined items that sent
 * nothing. The scope decides which rows and navigation link are shown.
 */
export function renderInteractionsPage(
  interactions: readonly AdminInteractionView[],
  examined: readonly AdminExaminedView[],
  adminRoot = '/admin',
  scope: InteractionScope = 'default',
): string {
  const scopeLinks: readonly AdminScopeLinkView[] = [
    {
      label: 'Own-site interactions',
      href: `${adminRoot}/interactions`,
      current: scope === 'default',
    },
    {
      label: 'All interactions',
      href: `${adminRoot}/interactions?scope=all`,
      current: scope === 'all',
    },
  ];
  return renderTemplate('admin/interactions', {
    ...adminPageShell({ title: 'Interactions', adminRoot, activeTab: 'interactions' }),
    scopeLinks,
    interactions: interactions.map((view) => interactionRowView(view, adminRoot)),
    examined: examined.map(examinedRowView),
    emptyMessage:
      scope === 'all'
        ? 'No interactions have been recorded yet.'
        : 'No own-site interactions have been recorded yet.',
    goneExplanation: GONE_EXPLANATION,
    noTargetsExplanation: NO_TARGETS_EXPLANATION,
  });
}

/** One interaction's view: its content, source page, and every target's delivery state. */
export function renderInteractionPage(
  view: AdminInteractionView,
  adminRoot = '/admin',
): string {
  const interaction = view.interaction;
  const gone = interaction.goneAt !== undefined;
  let sourcePage: AdminSourcePageView;
  if (view.sourcePage === undefined) {
    sourcePage = { present: false };
  } else {
    sourcePage = {
      present: true,
      localPath: `/i/${encodeURIComponent(view.sourcePage.opaqueId)}`,
      state: view.sourcePage.state,
      ...(view.sourceUrl === undefined ? {} : { publicUrl: view.sourceUrl }),
    };
  }
  return renderTemplate('admin/interaction-detail', {
    ...adminPageShell({ title: 'Interaction', adminRoot, activeTab: 'interactions' }),
    type: interaction.type,
    authorIdentity: interaction.authorIdentity,
    account: detailAccountView(view),
    siloItemId: interaction.siloItemId,
    publishedAt: timestampView(interaction.publishedAt, 'unknown'),
    ...(interaction.siloPermalink === undefined
      ? {}
      : { siloPermalink: interaction.siloPermalink }),
    body: interaction.body,
    links: interaction.links.map(
      (link): AdminLinkView => ({ url: link.url, role: link.role }),
    ),
    gone,
    sourcePage,
    targets: view.targets.map((target) => targetRowView(target, adminRoot)),
    ...(view.targets.length === 0
      ? { noTargetsExplanation: gone ? GONE_EXPLANATION : NO_TARGETS_EXPLANATION }
      : {}),
    goneExplanation: GONE_EXPLANATION,
  });
}

function identityView(identity: SiloIdentity | undefined): AdminIdentityView | undefined {
  if (identity === undefined) return undefined;
  const displayName =
    identity.displayName !== '' && identity.displayName !== identity.accountId
      ? identity.displayName
      : undefined;
  return {
    accountId: identity.accountId,
    ...(displayName === undefined ? {} : { displayName }),
  };
}

function detailAccountView(view: AdminInteractionView): AdminAccountLabelView {
  const extensionName =
    view.extensionName !== undefined && view.extensionName !== view.extensionId
      ? view.extensionName
      : undefined;
  const identity = identityView(view.accountIdentity);
  const unknown =
    extensionName === undefined && view.extensionId === undefined && identity === undefined;
  return {
    unknown,
    ...(extensionName === undefined ? {} : { extensionName }),
    ...(view.extensionId === undefined ? {} : { extensionId: view.extensionId }),
    ...(identity === undefined ? {} : { identity }),
  };
}

function listAccountView(view: AdminInteractionView): AdminAccountLabelView {
  if (view.extensionName === undefined && view.extensionId === undefined) {
    return { unknown: true };
  }
  const extensionName =
    view.extensionName !== undefined && view.extensionName !== view.extensionId
      ? view.extensionName
      : undefined;
  const identity = identityView(view.accountIdentity);
  return {
    unknown: false,
    ...(extensionName === undefined ? {} : { extensionName }),
    ...(view.extensionId === undefined ? {} : { extensionId: view.extensionId }),
    ...(identity === undefined ? {} : { identity }),
  };
}

function examinedAccountView(view: AdminExaminedView): AdminAccountLabelView {
  if (view.extensionName === undefined) return { unknown: true };
  const identity = identityView(view.accountIdentity);
  return {
    unknown: false,
    extensionName: view.extensionName,
    ...(identity === undefined ? {} : { identity }),
  };
}

function interactionRowView(
  view: AdminInteractionView,
  adminRoot: string,
): AdminInteractionRowView {
  const interaction = view.interaction;
  return {
    id: interaction.id,
    href: interactionPath(interaction.id, adminRoot),
    type: interaction.type,
    excerpt: excerpt(interaction.body),
    siloItemId: interaction.siloItemId,
    authorIdentity: interaction.authorIdentity,
    account: listAccountView(view),
    targets: view.targets.map((target) => ({
      state: target.state,
      ...(target.lastReason === undefined ? {} : { reasonCode: target.lastReason }),
    })),
    gone: interaction.goneAt !== undefined,
  };
}

function examinedRowView(view: AdminExaminedView): AdminExaminedRowView {
  const item = view.item;
  return {
    siloItemId: item.siloItemId,
    type: item.type,
    ...(item.body === undefined || item.body === '' ? {} : { excerpt: excerpt(item.body) }),
    ...(item.authorIdentity === undefined ? {} : { authorIdentity: item.authorIdentity }),
    reason: item.reason,
    account: examinedAccountView(view),
  };
}

function targetRowView(target: TargetRecord, adminRoot: string): AdminTargetRowView {
  const resendable = isResendableTargetState(target.state);
  return {
    id: target.id,
    targetUrl: target.targetUrl,
    state: target.state,
    attempts: target.attempts,
    ...(target.lastReason === undefined ? {} : { reasonCode: target.lastReason }),
    reasonText: describeTargetReason(target),
    ...(target.lastError === undefined ? {} : { lastError: target.lastError }),
    ...(target.statusCode === undefined ? {} : { statusCode: target.statusCode }),
    ...(target.endpoint === undefined ? {} : { endpoint: target.endpoint }),
    lastAttemptAt: timestampView(target.lastAttemptAt, 'never'),
    nextAttemptAt: timestampView(target.nextAttemptAt, 'none'),
    ...(resendable
      ? {
          resend: {
            action: `${adminRoot}/targets/${encodeURIComponent(target.id)}/resend`,
            label: target.state === 'sent' ? 'Re-send anyway' : 'Resend',
          },
        }
      : {}),
  };
}

function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= 160 ? flat : `${flat.slice(0, 157)}…`;
}
