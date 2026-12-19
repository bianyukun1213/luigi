import { createHash } from 'node:crypto';

import type { InteractionType } from './interaction-types.ts';
import { MF2_MENTION_PROPERTY, MF2_PROPERTY } from './interaction-types.ts';
import { escapeHtml } from './html.ts';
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
 */

export interface SourcePageView extends AuthorProfileText {
  /** The permanent URL this page is served at. */
  readonly sourceUrl: string;
  /** A source page exists only for a propagatable interaction, never for an own post. */
  readonly kind: InteractionType;
  /** Plain text. Escaped, never parsed. */
  readonly body: string;
  readonly authorIdentity: string;
  /** The public URL of the uploaded avatar, when one has been stored. */
  readonly authorAvatarUrl?: string;
  /** Where the interaction happened on the silo, when the silo has such a URL. */
  readonly siloUrl?: string;
  readonly publishedAt: Date;
  /** The currently linked targets, most significant first. Never rewritten. */
  readonly targetUrls: readonly string[];
  readonly state: 'live' | 'tombstone';
}

/** The one self-contained stylesheet shared by every public source page state. */
const SOURCE_PAGE_STYLE = [
  ':root {',
  '  --page: #f4efe4;',
  '  --paper: #fffdf8;',
  '  --ink: #28241f;',
  '  --muted: #6b6257;',
  '  --link: #1e5fb0;',
  '  --link-hover: #123f7a;',
  '  --border: #e3d9c8;',
  '  --shadow: 0 1px 2px rgba(60, 45, 25, 0.05), 0 12px 32px rgba(60, 45, 25, 0.07);',
  '  --focus: #1e5fb0;',
  '  color-scheme: light dark;',
  '}',
  '@media (prefers-color-scheme: dark) {',
  '  :root {',
  '    --page: #14130f;',
  '    --paper: #211f1a;',
  '    --ink: #f1ece1;',
  '    --muted: #b6aa98;',
  '    --link: #9cc2ff;',
  '    --link-hover: #c7deff;',
  '    --border: #3b352b;',
  '    --shadow: 0 1px 2px rgba(0, 0, 0, 0.3), 0 16px 40px rgba(0, 0, 0, 0.28);',
  '    --focus: #9cc2ff;',
  '  }',
  '}',
  '* { box-sizing: border-box; }',
  'body {',
  '  margin: 0;',
  '  min-height: 100vh;',
  '  display: flex;',
  '  align-items: center;',
  '  justify-content: center;',
  '  padding: clamp(0.875rem, 4vw, 3rem) clamp(0.75rem, 4vw, 2rem);',
  '  background: var(--page);',
  '  color: var(--ink);',
  '  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;',
  '  font-size: 1rem;',
  '  line-height: 1.5;',
  '}',
  'main { width: 100%; max-width: 40rem; margin: 0 auto; }',
  '.card {',
  '  margin: 0;',
  '  padding: clamp(1.25rem, 4.5vw, 2.75rem);',
  '  background: var(--paper);',
  '  border: 1px solid var(--border);',
  '  border-radius: 10px;',
  '  box-shadow: var(--shadow);',
  '  overflow-wrap: anywhere;',
  '}',
  '.entry-header {',
  '  display: flex;',
  '  flex-wrap: wrap;',
  '  align-items: center;',
  '  gap: 0.35rem 0.9rem;',
  '  margin-bottom: 1.5rem;',
  '  font-size: 0.875rem;',
  '  line-height: 1.45;',
  '  color: var(--muted);',
  '}',
  '.dt-published { font-variant-numeric: tabular-nums; letter-spacing: 0.01em; }',
  '.p-author { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 0.1rem 0.4rem; margin: 0; }',
  '.p-author a { font-weight: 600; }',
  '.p-nickname { color: var(--muted); }',
  '.u-photo {',
  '  width: 1.75rem;',
  '  height: 1.75rem;',
  '  border-radius: 50%;',
  '  object-fit: cover;',
  '  vertical-align: middle;',
  '  box-shadow: 0 0 0 1px var(--border);',
  '}',
  '.e-content {',
  '  margin: 0;',
  '  font-size: clamp(1.125rem, 1.02rem + 0.35vw, 1.3rem);',
  '  line-height: 1.68;',
  '  letter-spacing: 0.002em;',
  '  white-space: pre-wrap;',
  '  overflow-wrap: anywhere;',
  '}',
  '.notice {',
  '  margin: 0;',
  '  font-size: clamp(1.125rem, 1.05rem + 0.3vw, 1.25rem);',
  '  line-height: 1.65;',
  '}',
  '.entry-footer {',
  '  margin-top: 2rem;',
  '  padding-top: 1.125rem;',
  '  border-top: 1px solid var(--border);',
  '  font-size: 0.95rem;',
  '  line-height: 1.6;',
  '  color: var(--muted);',
  '}',
  '.entry-footer p { margin: 0.4rem 0; }',
  '.entry-footer p:first-child { margin-top: 0; }',
  '.entry-footer p:last-child { margin-bottom: 0; }',
  'a {',
  '  color: var(--link);',
  '  text-decoration: underline;',
  '  text-decoration-thickness: 0.06em;',
  '  text-underline-offset: 0.16em;',
  '}',
  'a:hover { color: var(--link-hover); text-decoration-thickness: 0.12em; }',
  'a:focus-visible { outline: 3px solid var(--focus); outline-offset: 3px; border-radius: 3px; }',
].join('\n');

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
  const siloPermalink = usableSiloPermalink(view);
  const effectiveUrl = siloPermalink ?? view.sourceUrl;

  return htmlDocument(title, effectiveUrl, [
    '<article class="h-entry card">',
    ...bodyLines(view, siloPermalink),
    '</article>',
  ], siloPermalink);
}

function trimmed(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * The stored address as a destination for a live page, or undefined when the
 * page keeps its self-identifying fallback. This is a shape check on the saved
 * value: no request is made, and the trimmed value is returned verbatim so its
 * path, query, and fragment survive.
 */
function usableSiloPermalink(view: SourcePageView): string | undefined {
  if (view.state !== 'live') return undefined;
  const stored = trimmed(view.siloUrl);
  if (stored === '') return undefined;
  let destination: URL;
  try {
    destination = new URL(stored);
  } catch {
    return undefined;
  }
  if (destination.protocol !== 'http:' && destination.protocol !== 'https:') return undefined;
  if (destination.username !== '' || destination.password !== '') return undefined;
  try {
    const source = new URL(view.sourceUrl);
    if (destination.origin === source.origin && destination.pathname === source.pathname) {
      return undefined;
    }
  } catch {
    // An unparseable source URL cannot equal a parsed destination.
  }
  return stored;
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
  canonicalUrl: string,
  body: readonly string[],
  refreshUrl?: string,
): string {
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<link rel="canonical" href="${escapeHtml(canonicalUrl)}">`,
    ...(refreshUrl === undefined
      ? []
      : [`<meta http-equiv="refresh" content="0;url=${escapeHtml(refreshUrl)}">`]),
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

function bodyLines(view: SourcePageView, siloPermalink: string | undefined): string[] {
  const lines: string[] = [
    '<header class="entry-header">',
    `<time class="dt-published" datetime="${view.publishedAt.toISOString()}">${view.publishedAt.toISOString()}</time>`,
    authorCardLine(view),
  ];
  if (siloPermalink === undefined) {
    lines.push(
      `<a class="u-url" href="${escapeHtml(view.sourceUrl)}">${escapeHtml(hostOf(view.sourceUrl))}</a>`,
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
  if (siloPermalink !== undefined) {
    // The native post on the silo is the entry's one visible u-url and the
    // destination of the head's zero-delay refresh.
    lines.push(
      `<p>Happened on <a class="u-url" href="${escapeHtml(siloPermalink)}" rel="nofollow">` +
        `${escapeHtml(hostOf(siloPermalink))}</a>.</p>`,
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

  const property = MF2_PROPERTY[view.kind];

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
  return htmlDocument('Source temporarily unavailable', sourceUrl, [
    '<article class="card">',
    '<p class="notice">This interaction is temporarily unavailable on the application it came from. Try again later.</p>',
    '</article>',
  ]);
}
