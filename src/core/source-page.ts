import { createHash } from 'node:crypto';

import type { InteractionType } from './interaction-types.ts';
import { MF2_MENTION_PROPERTY, MF2_PROPERTY } from './interaction-types.ts';
import { escapeHtml } from './html.ts';
import type { AuthorProfileText } from './author-profile.ts';
import { SOURCE_PAGE_STYLE } from './source-page-style.ts';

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

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function renderSourcePage(view: SourcePageView): string {
  const visibleName = visibleAuthorName(view);
  const title =
    view.state === 'tombstone'
      ? `Interaction from ${visibleName} (deleted)`
      : `Interaction from ${visibleName}`;
  const destination = resolveDestination(view);

  return htmlDocument(title, destination, [
    '<article class="h-entry card">',
    ...bodyLines(view, destination),
    '</article>',
  ]);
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

function authorCardLine(view: SourcePageView): string {
  const visibleName = visibleAuthorName(view);
  const handle = trimmed(view.authorHandle);
  const profileUrl = trimmed(view.authorProfileUrl);
  const url = profileUrl === '' ? undefined : absoluteHttpUrl(profileUrl);
  const avatar = trimmed(view.authorAvatarUrl);
  const avatarUrl = avatar === '' ? undefined : absoluteHttpUrl(avatar);
  const photo =
    avatarUrl === undefined
      ? ''
      : `<img class="u-photo" src="${escapeHtml(avatarUrl)}" alt=""> `;
  // With a valid profile URL both the avatar and the name are inside the
  // u-url anchor, so a reader can follow either and the h-card still parses
  // its p-name, u-url and u-photo values. Without one, the plain-name span
  // sits beside the unlinked image.
  const name =
    url === undefined
      ? `${photo}<span class="p-name">${escapeHtml(visibleName)}</span>`
      : `<a class="u-url p-name" href="${escapeHtml(url)}">${photo}${escapeHtml(visibleName)}</a>`;
  const nickname =
    handle !== '' && handle !== visibleName
      ? ` <span class="p-nickname">${escapeHtml(handle)}</span>`
      : '';
  return `<p class="p-author h-card">${name}${nickname}</p>`;
}

function htmlDocument(
  title: string,
  destination: SourcePageDestination,
  body: readonly string[],
): string {
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<link rel="canonical" href="${escapeHtml(destination.url)}">`,
    ...(destination.refresh
      ? [`<meta http-equiv="refresh" content="0;url=${escapeHtml(destination.url)}">`]
      : []),
    '<meta name="robots" content="noindex">',
    `<style>\n${SOURCE_PAGE_STYLE}\n</style>`,
    '</head>',
    '<body>',
    '<main class="page">',
    ...body,
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

function bodyLines(view: SourcePageView, destination: SourcePageDestination): string[] {
  const lines: string[] = [
    '<header class="entry-header">',
    `<time class="dt-published" datetime="${view.publishedAt.toISOString()}">${view.publishedAt.toISOString()}</time>`,
    authorCardLine(view),
  ];
  if (!destination.refresh) {
    lines.push(
      `<a class="u-url" href="${escapeHtml(destination.url)}">${escapeHtml(hostOf(destination.url))}</a>`,
    );
  }
  lines.push('</header>');

  if (view.state === 'tombstone') {
    lines.push(
      '<p class="e-content">This interaction was deleted on the application it came from.</p>',
    );
    return lines;
  }

  lines.push(`<div class="e-content">${escapeHtml(view.body)}</div>`);

  lines.push('<footer class="entry-footer">');
  if (destination.refresh) {
    // The native post on the silo is the entry's one visible u-url and the
    // destination of the head's zero-delay refresh.
    lines.push(
      `<p>Happened on <a class="u-url" href="${escapeHtml(destination.url)}" rel="nofollow">` +
        `${escapeHtml(hostOf(destination.url))}</a>.</p>`,
    );
  }
  lines.push(...targetLines(view));
  lines.push('</footer>');
  return lines;
}

/**
 * One link per target, the interaction's subject carrying the interaction type's
 * property and the rest carrying a mention property. Every target is linked, so
 * every target can be verified.
 */
function targetLines(view: SourcePageView): string[] {
  if (view.targetUrls.length === 0) {
    return ['<p>This interaction names no page on your own sites.</p>'];
  }

  const property = MF2_PROPERTY[view.type];

  return view.targetUrls.map((url, index) => {
    const className = index === 0 ? property : MF2_MENTION_PROPERTY;
    return `<p><a class="${className}" href="${escapeHtml(url)}">${escapeHtml(hostOf(url))}</a></p>`;
  });
}

/**
 * A strong validator over the exact bytes of the served page. The page has no
 * render-time input, so the same stored interaction always produces the same
 * entity tag, including across a restart.
 */
export function sourcePageEtag(html: string): string {
  const digest = createHash('sha256').update(html, 'utf8').digest('base64url');
  return `"${digest}"`;
}

/**
 * The page served while the silo reports the subject temporarily unavailable.
 *
 * It is an error page, not a tombstone: it deliberately carries no h-entry and
 * no target links, and the source page stays live so a later fetch can serve
 * the interaction again.
 */
export function renderUnavailableSourcePage(sourceUrl: string): string {
  return htmlDocument('Source temporarily unavailable', { url: sourceUrl, refresh: false }, [
    '<article class="card">',
    '<p class="notice">This interaction is temporarily unavailable on the application it came from. Try again later.</p>',
    '</article>',
  ]);
}
