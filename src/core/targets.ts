import type { LinkRef, LinkRole } from '../extension/interface.ts';
import type { OwnSiteDomains } from './own-sites.ts';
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
 * One active syndication mapping, reduced to what target computation needs.
 * The mapping's own-site URL is filtered through the configured own-site
 * domains here as well as at import time, so a mapping that points elsewhere
 * can never become a target (ADR-0010).
 */
export interface TargetMapping {
  readonly siloCopyUrl: string;
  readonly ownSiteUrl: string;
}

export interface TargetOptions {
  /**
   * Where the interaction happened on the silo. For a like or a boost this is
   * the silo copy, so a mapping from it adds the own-site post it syndicates.
   */
  readonly siloPermalink?: string;
  /** The active syndication mappings to consult. */
  readonly mappings?: readonly TargetMapping[];
  /**
   * The extension's canonicalizer for a silo URL. Two URLs that name the same
   * silo item through different spellings compare equal; URLs this silo does
   * not recognize compare byte for byte instead.
   */
  readonly canonicalizeSiloUrl?: (url: string) => string | null;
  /**
   * The extension's link wrapper expansion for a silo-published URL. It returns
   * the link destination (ADR-0033), or `null` when the URL is no wrapper. A
   * missing resolver and a `null` or `undefined` return fall back to the
   * published URL. Any returned string is the candidate, trimmed, so an empty
   * or whitespace-only result yields no own-site target. Mapping triggers keep
   * comparing the published URL itself.
   */
  readonly expandLinkUrl?: (url: string) => string | null;
}

/**
 * The URLs a Webmention will be sent to: every link that lands on one of the
 * user's own sites and every own-site post an active syndication mapping
 * reaches from the interaction's silo permalink or from a subject link (a reply-to
 * or quoted-post). One entry per distinct URL, ordered so the interaction's
 * subject comes first.
 *
 * A direct candidate is the link destination the extension expands a link
 * wrapper to (ADR-0033), otherwise the URL as the silo published it. The
 * destination is stripped of surrounding whitespace and otherwise kept byte for
 * byte: it is stored and rendered exactly as computed, so what a receiver is
 * asked to verify matches the target the source page links to. Stored links
 * keep the published URL; expansion happens only here. Only an absent resolver
 * or a `null`/`undefined` return falls back to the published URL; a returned
 * string that trims empty is the candidate and therefore matches no own site.
 */
export function computeTargets(
  links: readonly LinkRef[],
  ownSiteDomains: OwnSiteDomains,
  options: TargetOptions = {},
): ComputedTarget[] {
  const directByUrl = new Map<string, ComputedTarget>();
  for (const link of links) {
    const expanded = options.expandLinkUrl?.(link.url);
    const candidate =
      expanded === null || expanded === undefined ? link.url : expanded.trim();
    if (!isOwnSiteUrl(candidate, ownSiteDomains)) {
      continue;
    }
    const existing = directByUrl.get(candidate);
    if (existing === undefined || ROLE_PRIORITY[link.role] < ROLE_PRIORITY[existing.role]) {
      directByUrl.set(candidate, { url: candidate, role: link.role });
    }
  }

  // What this interaction is about on the silo: where it happened (for a like
  // or boost, the silo copy) plus a link it replies to or quotes (another
  // silo's spelling of the same relationship). A mention, card, or in-body
  // citation points at the post without being about it, so it does not consult
  // the mapping table; its own-site links still count as direct targets.
  const mappings = options.mappings ?? [];
  const mappedByUrl = new Map<string, ComputedTarget>();
  if (mappings.length > 0) {
    const triggerRoleByKey = new Map<string, LinkRole>();
    const noteTrigger = (url: string, role: LinkRole): void => {
      if (role !== 'reply-to' && role !== 'quoted-post') return;
      const key = siloLinkComparisonKey(url, options.canonicalizeSiloUrl);
      const existing = triggerRoleByKey.get(key);
      if (existing === undefined || ROLE_PRIORITY[role] < ROLE_PRIORITY[existing]) {
        triggerRoleByKey.set(key, role);
      }
    };
    if (options.siloPermalink !== undefined) {
      noteTrigger(options.siloPermalink, 'reply-to');
    }
    for (const link of links) {
      noteTrigger(link.url, link.role);
    }

    for (const mapping of mappings) {
      if (!isOwnSiteUrl(mapping.ownSiteUrl, ownSiteDomains)) {
        continue;
      }
      const triggerRole = triggerRoleByKey.get(
        siloLinkComparisonKey(mapping.siloCopyUrl, options.canonicalizeSiloUrl),
      );
      if (triggerRole === undefined) {
        continue;
      }
      const direct = directByUrl.get(mapping.ownSiteUrl);
      const role =
        direct !== undefined && ROLE_PRIORITY[direct.role] < ROLE_PRIORITY[triggerRole]
          ? direct.role
          : triggerRole;
      const existing = mappedByUrl.get(mapping.ownSiteUrl);
      if (existing === undefined || ROLE_PRIORITY[role] < ROLE_PRIORITY[existing.role]) {
        mappedByUrl.set(mapping.ownSiteUrl, { url: mapping.ownSiteUrl, role });
      }
    }
  }

  const targets = new Map<string, ComputedTarget>();
  for (const target of [...mappedByUrl.values(), ...directByUrl.values()]) {
    const existing = targets.get(target.url);
    if (existing === undefined || ROLE_PRIORITY[target.role] < ROLE_PRIORITY[existing.role]) {
      targets.set(target.url, target);
    }
  }
  return [...targets.values()].sort((a, b) => {
    const byRole = ROLE_PRIORITY[a.role] - ROLE_PRIORITY[b.role];
    if (byRole !== 0) {
      return byRole;
    }
    // Codepoint order rather than locale order: the primary target must be the
    // same on every machine.
    return a.url < b.url ? -1 : a.url > b.url ? 1 : 0;
  });
}

/**
 * The key under which any silo-side link being compared is matched against a
 * mapping's silo copy URL: the interaction's silo permalink, a reply or quoted
 * link, or the mapping's silo copy URL itself. A canonical silo item id is
 * preferred when the extension recognizes the URL; the raw URL is its own key,
 * so an extension with no canonicalizer (or a URL on another instance) still
 * matches an exactly equal mapping.
 */
function siloLinkComparisonKey(url: string, canonicalize?: (url: string) => string | null): string {
  if (canonicalize !== undefined) {
    const canonical = canonicalize(url);
    if (canonical !== null && canonical !== '') {
      return `silo:${canonical}`;
    }
  }
  return `url:${url}`;
}
