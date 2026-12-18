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

  return htmlDocument(title, view.sourceUrl, [
    '<article class="h-entry">',
    ...bodyLines(view),
    '</article>',
  ]);
}

function trimmed(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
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

function htmlDocument(title: string, sourceUrl: string, body: readonly string[]): string {
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    `<link rel="canonical" href="${escapeHtml(sourceUrl)}">`,
    '<meta name="robots" content="noindex">',
    '</head>',
    '<body>',
    ...body,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

function bodyLines(view: SourcePageView): string[] {
  const lines: string[] = [
    `<time class="dt-published" datetime="${view.publishedAt.toISOString()}">${view.publishedAt.toISOString()}</time>`,
    authorCardLine(view),
    `<a class="u-url" href="${escapeHtml(view.sourceUrl)}">${escapeHtml(hostOf(view.sourceUrl))}</a>`,
  ];

  if (view.state === 'tombstone') {
    lines.push(
      '<p class="e-content">This interaction was deleted on the application it came from.</p>',
    );
    return lines;
  }

  lines.push(`<div class="e-content">${escapeHtml(view.body)}</div>`);

  if (view.siloUrl !== undefined) {
    // A visible link back to where the interaction happened, deliberately
    // without an mf2 property: this page is the copy, the silo URL is the
    // original, and no microformats2 class says that without inverting it.
    lines.push(
      `<p>Happened on <a href="${escapeHtml(view.siloUrl)}" rel="nofollow">` +
        `${escapeHtml(hostOf(view.siloUrl))}</a>.</p>`,
    );
  }

  lines.push(...targetLines(view));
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
    '<p>This interaction is temporarily unavailable on the application it came from. Try again later.</p>',
  ]);
}
