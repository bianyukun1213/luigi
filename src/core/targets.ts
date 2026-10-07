import type { LinkRef, LinkRole } from '../extension/interface.ts';
import type { OwnDomains } from './own-sites.ts';
import { isOwnSiteUrl } from './own-sites.ts';

/**
 * How a silo's attribution ranks when one link must stand for the interaction.
 *
 * A reply-to is the interaction's subject; a mentioned URL the user also
 * happens to own is a secondary target.
 *
 * The `Record<LinkRole, number>` is deliberate: a role added to the contract
 * does not compile until it has been ranked here.
 */
const ROLE_PRIORITY: Readonly<Record<LinkRole, number>> = {
  'reply-to': 0,
  'quoted-post': 1,
  card: 2,
  'in-body': 3,
  mentioned: 4,
};

export interface ComputedTarget {
  readonly url: string;
  readonly role: LinkRole;
}

/**
 * The URLs a Webmention will be sent to: every link that lands on one of the
 * user's own sites, one entry per distinct URL, ordered so the interaction's
 * subject comes first.
 *
 * A URL is never rewritten here. It is stored and rendered exactly as the silo
 * gave it, so what a receiver is asked to verify is byte-identical to what the
 * silo published.
 */
export function computeTargets(
  links: readonly LinkRef[],
  ownDomains: OwnDomains,
): ComputedTarget[] {
  const byUrl = new Map<string, ComputedTarget>();

  for (const link of links) {
    if (!isOwnSiteUrl(link.url, ownDomains)) {
      continue;
    }
    const existing = byUrl.get(link.url);
    if (existing === undefined || ROLE_PRIORITY[link.role] < ROLE_PRIORITY[existing.role]) {
      byUrl.set(link.url, { url: link.url, role: link.role });
    }
  }

  return [...byUrl.values()].sort((a, b) => {
    const byRole = ROLE_PRIORITY[a.role] - ROLE_PRIORITY[b.role];
    if (byRole !== 0) {
      return byRole;
    }
    // Codepoint order rather than locale order: the primary target must be the
    // same on every machine.
    return a.url < b.url ? -1 : a.url > b.url ? 1 : 0;
  });
}

