/**
 * The user's own sites.
 *
 * Acceptance is at the domain level (ADR-0010): a URL is on an own site when
 * its hostname is exactly a configured domain. Subdomains are not inherited,
 * because subdomains are frequently hosted by third parties, and treating them
 * as the user's own would widen the target set to URLs the user does not
 * control.
 *
 * Target computation refuses anything else, so a misconfiguration cannot make
 * `luigi` send unsolicited mentions to a stranger.
 */

/**
 * A set of configured domains, every member a canonical bare hostname.
 *
 * Target computation compares hostnames exactly, so the canonicalization has to
 * happen once when the set is built rather than on every comparison.
 */
export type OwnSiteDomains = ReadonlySet<string>;

/** Lowercased hostname of an http(s) URL, or null when it is not one. */
export function domainOf(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  // `new URL` lowercases the host but keeps a trailing dot on a fully qualified
  // form; both spellings name the same domain.
  return parsed.hostname.replace(/\.$/, '');
}

/** A domain as a person would write it — `own.example`, or a URL on it. */
export function canonicalDomain(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === '') {
    return null;
  }

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return domainOf(withScheme);
}

/** The configured domains, canonicalized. Anything unusable is dropped. */
export function ownSiteDomainsFrom(domains: Iterable<string>): OwnSiteDomains {
  const canonical = new Set<string>();
  for (const domain of domains) {
    const hostname = canonicalDomain(domain);
    if (hostname !== null) {
      canonical.add(hostname);
    }
  }
  return canonical;
}

/** Whether `url` sits on one of the user's configured own sites. */
export function isOwnSiteUrl(url: string, ownSiteDomains: OwnSiteDomains): boolean {
  const domain = domainOf(url);
  return domain !== null && ownSiteDomains.has(domain);
}
