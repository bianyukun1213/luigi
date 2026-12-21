import { createHash } from 'node:crypto';

import type { InteractionType } from './interaction-types.ts';
import { MF2_MENTION_PROPERTY, MF2_PROPERTY } from './interaction-types.ts';
import type { AuthorProfileText } from './author-profile.ts';

/**
 * The document served at a Webmention `source` URL.
 *
 * A receiver GETs this and looks for a link that exactly matches the `target`.
 * Two rules follow from that, and both are load-bearing here:
 *
 * 1. A target URL is written into the page exactly as it was computed. It is
 *    HTML-escaped, because `&` in an attribute must be — every parser decodes
 *    that back to the same URL — but it is never percent-encoded, re-parsed, or
 *    otherwise normalized on the way in.
 * 2. The interaction's body is text, not markup. Nothing a silo sends can
 *    inject an element into a page `luigi` serves.
 *
 * Core owns every protocol and presentation decision for the page and hands
 * the complete model to the injected renderer. The renderer owns the document
 * structure and escaping; this module has no template or HTML-building
 * knowledge.
 */

export interface SourcePageView extends AuthorProfileText {
  /** The permanent URL this page is served at. */
  readonly sourceUrl: string;
  /** A source page exists only for a propagatable interaction, never for a silo post. */
  readonly type: InteractionType;
  /** Plain text. Escaped, never parsed. */
  readonly body: string;
  readonly authorIdentity: string;
  /** The public URL of the uploaded avatar, when one has been stored. */
  readonly authorAvatarUrl?: string;
  /** Where the interaction happened on the silo, when the silo has such a URL. */
  readonly siloPermalink?: string;
  readonly publishedAt: Date;
  /** The currently linked targets, most significant first. Never rewritten. */
  readonly targetUrls: readonly string[];
  readonly state: 'live' | 'tombstone';
}

/** The visible author card, with only usable profile and avatar addresses. */
export interface SourcePageAuthorPresentation {
  readonly name: string;
  readonly nickname?: string;
  readonly profileUrl?: string;
  readonly avatarUrl?: string;
}

/** One linked target: its exact URL, microformats2 property and visible host. */
export interface SourcePageTargetPresentation {
  readonly url: string;
  readonly property: string;
  readonly host: string;
}

/**
 * Everything the document needs, decided by core before rendering. The
 * template lays out and escapes these values; it makes no protocol choices.
 */
export interface SourcePagePresentation {
  /** The permanent internal URL this page is served at. */
  readonly sourceUrl: string;
  readonly title: string;
  readonly state: 'live' | 'tombstone';
  /** The HTTP status this page state answers with. */
  readonly statusCode: 200 | 410;
  /** The canonical address, entry-level u-url and refresh destination. */
  readonly destinationUrl: string;
  /** The visible host label for the destination. */
  readonly destinationHost: string;
  /** Whether the document immediately refreshes to the destination. */
  readonly refresh: boolean;
  /** ISO 8601 publication time. */
  readonly publishedAt: string;
  readonly author: SourcePageAuthorPresentation;
  /** Plain text. The renderer escapes it, never parses it. */
  readonly body: string;
  /** Every linked target, most significant first. */
  readonly targets: readonly SourcePageTargetPresentation[];
}

/** The web layer's pure synchronous rendering seam for a source page. */
export type SourcePageHtmlRenderer = (page: SourcePagePresentation) => string;

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Decide the complete presentation model for a stored source-page view.
 * Everything the template renders — title, destination, author card, body,
 * timestamps and ordered typed targets — is settled here.
 */
export function sourcePagePresentation(view: SourcePageView): SourcePagePresentation {
  const visibleName = visibleAuthorName(view);
  const title =
    view.state === 'tombstone'
      ? `Interaction from ${visibleName} (deleted)`
      : `Interaction from ${visibleName}`;
  const destination = resolveDestination(view);
  const handle = trimmed(view.authorHandle);
  const profile = trimmed(view.authorProfileUrl);
  const avatar = trimmed(view.authorAvatarUrl);
  const profileUrl = profile === '' ? undefined : absoluteHttpUrl(profile);
  const avatarUrl = avatar === '' ? undefined : absoluteHttpUrl(avatar);
  const property = MF2_PROPERTY[view.type];
  const live = view.state === 'live';

  return {
    sourceUrl: view.sourceUrl,
    title,
    state: view.state,
    statusCode: live ? 200 : 410,
    destinationUrl: destination.url,
    destinationHost: hostOf(destination.url),
    refresh: destination.refresh,
    publishedAt: view.publishedAt.toISOString(),
    author: {
      name: visibleName,
      ...(handle !== '' && handle !== visibleName ? { nickname: handle } : {}),
      ...(profileUrl === undefined ? {} : { profileUrl }),
      ...(avatarUrl === undefined ? {} : { avatarUrl }),
    },
    body: live ? view.body : '',
    targets: live
      ? view.targetUrls.map((url, index) => ({
          url,
          property: index === 0 ? property : MF2_MENTION_PROPERTY,
          host: hostOf(url),
        }))
      : [],
  };
}

function trimmed(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Where a rendered source page points. The canonical link, the entry-level
 * visible `u-url`, and (when refreshing) the `meta refresh` destination all
 * render from this one value, so those three addresses cannot disagree.
 */
interface SourcePageDestination {
  /** The exact address emitted, already trimmed by the destination resolver. */
  readonly url: string;
  /** Whether the document immediately refreshes to `url`. */
  readonly refresh: boolean;
}

function resolveDestination(view: SourcePageView): SourcePageDestination {
  if (view.state === 'live') {
    const siloPermalink = usableSiloPermalink(view);
    if (siloPermalink !== undefined) return { url: siloPermalink, refresh: true };
  }
  return { url: view.sourceUrl, refresh: false };
}

/** A parsed destination that is an http(s) URL without user credentials. */
function usableDestination(url: URL): boolean {
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.username === '' &&
    url.password === ''
  );
}

/**
 * The stored address as a destination for a live page, or undefined when the
 * page keeps its self-identifying fallback. This is a shape check on the saved
 * value: no request is made, and the trimmed value is returned verbatim so its
 * path, query, and fragment survive.
 *
 * Browsers resolve both the visible `href` and the `meta refresh` destination
 * against the source URL, so the value must name the same address when parsed
 * on its own and when resolved against the source page. Anything ambiguous is
 * rejected. The resolved destination must also not route back to this source
 * page through its public base-prefixed route or the internal `/i/` route,
 * including percent-encoded spellings of the same opaque id.
 */
function usableSiloPermalink(view: SourcePageView): string | undefined {
  if (view.state !== 'live') return undefined;
  const stored = trimmed(view.siloPermalink);
  if (stored === '') return undefined;

  let standalone: URL;
  let browserResolved: URL;
  try {
    standalone = new URL(stored);
    browserResolved = new URL(stored, view.sourceUrl);
  } catch {
    return undefined;
  }
  if (!usableDestination(standalone) || !usableDestination(browserResolved)) return undefined;
  if (standalone.href !== browserResolved.href) return undefined;
  if (routesToSourcePage(browserResolved, view.sourceUrl)) return undefined;
  return stored;
}

/** The opaque id a listener configured with `basePath` serves for this pathname. */
function routedOpaqueId(pathname: string, basePath: string): string | undefined {
  const routed =
    basePath !== '' && pathname.startsWith(`${basePath}/`)
      ? pathname.slice(basePath.length)
      : pathname;
  const match = /^\/i\/([^/]+)$/.exec(routed);
  if (match === null) return undefined;
  return decodedOpaqueId(match[1] ?? '');
}

/** The page id a single source path segment names, matching the listener's decode. */
function decodedOpaqueId(segment: string): string | undefined {
  if (segment === '' || segment.includes('/')) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return undefined;
  }
  if (decoded === '' || decoded.includes('/')) return undefined;
  return decoded;
}

/**
 * A normalized origin: scheme, lower-cased hostname without trailing dots, and
 * the effective port (URL parsing already removes a scheme's default port).
 */
function normalizedOrigin(url: URL): string {
  const hostname = url.hostname.toLowerCase().replace(/\.+$/, '');
  return `${url.protocol}//${hostname}${url.port === '' ? '' : `:${url.port}`}`;
}

function sameOrigin(first: URL, second: URL): boolean {
  return normalizedOrigin(first) === normalizedOrigin(second);
}

/**
 * Whether a destination reaches this source page. The source URL carries both
 * the configured base path (or none at root) and the page's opaque id, so a
 * base-prefixed route, the internal `/i/` route, and encoded spellings of the
 * same id all count as the page itself when the destination has the same
 * normalized origin. Another port or scheme is a separate destination.
 */
function routesToSourcePage(destination: URL, sourceUrl: string): boolean {
  let source: URL;
  try {
    source = new URL(sourceUrl);
  } catch {
    // Without a base there is no way to prove the destination is distinct.
    return true;
  }
  const marker = source.pathname.lastIndexOf('/i/');
  const opaqueId =
    marker < 0 ? undefined : decodedOpaqueId(source.pathname.slice(marker + 3));
  if (opaqueId === undefined) {
    return sameOrigin(source, destination) && source.pathname === destination.pathname;
  }
  const destinationId = routedOpaqueId(destination.pathname, source.pathname.slice(0, marker));
  return destinationId === opaqueId && sameOrigin(source, destination);
}

/**
 * The name a reader sees: the silo's display name, then its handle, then the
 * internal author identity the page has always shown when no profile exists.
 */
function visibleAuthorName(view: SourcePageView): string {
  const displayName = trimmed(view.authorDisplayName);
  if (displayName !== '') return displayName;
  const handle = trimmed(view.authorHandle);
  if (handle !== '') return handle;
  return view.authorIdentity;
}

/** A silo-supplied profile URL is used only when it is an absolute http(s) URL. */
function absoluteHttpUrl(value: string): string | undefined {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A strong validator over the exact bytes of the served page. The pipeline
 * applies it to the renderer's UTF-8 output; the same stored interaction and
 * renderer always produce the same entity tag, including across a restart.
 */
export function sourcePageEtag(html: string): string {
  const digest = createHash('sha256').update(html, 'utf8').digest('base64url');
  return `"${digest}"`;
}
