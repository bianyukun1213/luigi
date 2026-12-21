import { isResendableTargetState } from '../../../core/delivery-policy.ts';
import type { ExaminedItem } from '../../../core/pipeline.ts';
import type { SiloIdentity } from '../../../extension/interface.ts';
import type {
  InteractionRecord,
  SourcePageRecord,
  TargetRecord,
} from '../../../repository/interface.ts';

/**
 * The Interactions family (ticket 49): the JSON resource shapes the
 * Interactions browser clients read from the RESTful admin API.
 *
 * Every resource embeds read-only snapshots built from the administration
 * surface's interaction views. Optional facts are serialized as `null` so the
 * clients always see the same keys, and the Resend / Re-send anyway action is
 * derived from the one delivery state policy the core resend gate uses.
 */

/** One recorded interaction as the administration surface exposes it. */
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
  readonly extensionId?: string;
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

/** The account labels embedded in an interaction or examined resource. */
export interface AdminInteractionAccountResource {
  readonly extensionId: string | null;
  readonly extensionName: string | null;
  readonly accountId: string | null;
  readonly displayName: string | null;
}

/** One target's summary row inside an interaction summary. */
export interface AdminTargetSummaryResource {
  readonly id: string;
  readonly state: string;
  readonly lastReason: string | null;
}

/** The read-only source page resource embedded in an interaction detail. */
export interface AdminSourcePageResource {
  readonly id: string;
  readonly interactionId: string;
  readonly opaqueId: string;
  readonly state: string;
  /** `silo-deleted` for an automatic tombstone, `operator` for an operator one, null while live. */
  readonly tombstoneCause: string | null;
  /** The internal site-relative source page path (`/i/<opaqueId>`). */
  readonly localPath: string;
  /** The public source page URL, when the service can address one. */
  readonly publicUrl: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** The complete target resource embedded in an interaction detail or returned from resend. */
export interface AdminTargetResource {
  readonly id: string;
  readonly sourcePageId: string;
  readonly targetUrl: string;
  readonly state: string;
  readonly attempts: number;
  readonly lastAttemptAt: string | null;
  readonly nextAttemptAt: string | null;
  readonly endpoint: string | null;
  readonly statusCode: number | null;
  readonly statusUrl: string | null;
  readonly lastReason: string | null;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly reasonText: string;
  readonly resendable: boolean;
  /** `Resend` for failed/error targets, `Re-send anyway` for sent targets, else null. */
  readonly resendLabel: string | null;
}

/** One interaction row in the Interactions list collection. */
export interface AdminInteractionSummaryResource {
  readonly id: string;
  readonly type: string;
  readonly authorIdentity: string;
  readonly siloItemId: string;
  readonly body: string;
  readonly excerpt: string;
  readonly siloPermalink: string | null;
  readonly publishedAt: string;
  readonly gone: boolean;
  readonly goneAt: string | null;
  readonly account: AdminInteractionAccountResource | null;
  readonly targets: readonly AdminTargetSummaryResource[];
}

/** One interaction's detail resource, embedding its read-only page and targets. */
export interface AdminInteractionDetailResource
  extends Omit<AdminInteractionSummaryResource, 'targets'> {
  readonly links: readonly { readonly url: string; readonly role: string }[];
  readonly sourcePage: AdminSourcePageResource | null;
  readonly targets: readonly AdminTargetResource[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** One examined-without-a-Webmention resource. */
export interface AdminExaminedInteractionResource {
  readonly siloAccountId: string;
  readonly siloItemId: string;
  readonly type: string;
  readonly authorIdentity: string | null;
  readonly channelScope: string | null;
  readonly body: string | null;
  readonly excerpt: string | null;
  readonly reason: string;
  readonly examinedAt: string;
  readonly account: AdminInteractionAccountResource | null;
}

function accountResource(
  extensionId: string | undefined,
  extensionName: string | undefined,
  identity: SiloIdentity | undefined,
): AdminInteractionAccountResource | null {
  const id = extensionId ?? null;
  const name =
    extensionName !== undefined && extensionName !== extensionId ? extensionName : null;
  const accountId = identity === undefined ? null : identity.accountId;
  const displayName =
    identity !== undefined &&
    identity.displayName !== '' &&
    identity.displayName !== identity.accountId
      ? identity.displayName
      : null;
  if (id === null && name === null && accountId === null && displayName === null) {
    return null;
  }
  return { extensionId: id, extensionName: name, accountId, displayName };
}

function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= 160 ? flat : `${flat.slice(0, 157)}…`;
}

/** Serialize one target as the complete read-only target resource. */
export function targetResource(target: TargetRecord): AdminTargetResource {
  const resendable = isResendableTargetState(target.state);
  return {
    id: target.id,
    sourcePageId: target.sourcePageId,
    targetUrl: target.targetUrl,
    state: target.state,
    attempts: target.attempts,
    lastAttemptAt: target.lastAttemptAt?.toISOString() ?? null,
    nextAttemptAt: target.nextAttemptAt?.toISOString() ?? null,
    endpoint: target.endpoint ?? null,
    statusCode: target.statusCode ?? null,
    statusUrl: target.statusUrl ?? null,
    lastReason: target.lastReason ?? null,
    lastError: target.lastError ?? null,
    createdAt: target.createdAt.toISOString(),
    updatedAt: target.updatedAt.toISOString(),
    reasonText: describeTargetReason(target),
    resendable,
    resendLabel: resendable ? (target.state === 'sent' ? 'Re-send anyway' : 'Resend') : null,
  };
}

/** Serialize the embedded read-only source page resource, or null when none exists. */
export function sourcePageResource(
  page: SourcePageRecord | undefined,
  publicUrl: string | undefined,
): AdminSourcePageResource | null {
  if (page === undefined) return null;
  return {
    id: page.id,
    interactionId: page.interactionId,
    opaqueId: page.opaqueId,
    state: page.state,
    tombstoneCause: page.tombstoneCause ?? null,
    localPath: `/i/${encodeURIComponent(page.opaqueId)}`,
    publicUrl: publicUrl ?? null,
    createdAt: page.createdAt.toISOString(),
    updatedAt: page.updatedAt.toISOString(),
  };
}

/** Serialize one interaction as the summary row the Interactions list reads. */
export function interactionSummaryResource(
  view: AdminInteractionView,
): AdminInteractionSummaryResource {
  const interaction = view.interaction;
  return {
    id: interaction.id,
    type: interaction.type,
    authorIdentity: interaction.authorIdentity,
    siloItemId: interaction.siloItemId,
    body: interaction.body,
    excerpt: excerpt(interaction.body),
    siloPermalink: interaction.siloPermalink ?? null,
    publishedAt: interaction.publishedAt.toISOString(),
    gone: interaction.goneAt !== undefined,
    goneAt: interaction.goneAt?.toISOString() ?? null,
    account: accountResource(view.extensionId, view.extensionName, view.accountIdentity),
    targets: view.targets.map((target) => ({
      id: target.id,
      state: target.state,
      lastReason: target.lastReason ?? null,
    })),
  };
}

/** Serialize one interaction's full detail resource. */
export function interactionDetailResource(
  view: AdminInteractionView,
): AdminInteractionDetailResource {
  const interaction = view.interaction;
  const { targets: _targetSummaries, ...summary } = interactionSummaryResource(view);
  void _targetSummaries;
  return {
    ...summary,
    links: interaction.links.map((link) => ({ url: link.url, role: link.role })),
    sourcePage: sourcePageResource(view.sourcePage, view.sourceUrl),
    targets: view.targets.map(targetResource),
    createdAt: interaction.createdAt.toISOString(),
    updatedAt: interaction.updatedAt.toISOString(),
  };
}

/** Serialize one examined-without-a-Webmention item. */
export function examinedInteractionResource(
  view: AdminExaminedView,
): AdminExaminedInteractionResource {
  const item = view.item;
  return {
    siloAccountId: item.siloAccountId,
    siloItemId: item.siloItemId,
    type: item.type,
    authorIdentity: item.authorIdentity ?? null,
    channelScope: item.channelScope ?? null,
    body: item.body ?? null,
    excerpt: item.body === undefined || item.body === '' ? null : excerpt(item.body),
    reason: item.reason,
    examinedAt: item.examinedAt.toISOString(),
    account: accountResource(view.extensionId, view.extensionName, view.accountIdentity),
  };
}
