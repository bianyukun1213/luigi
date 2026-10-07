import type { InteractionType } from './interaction-types.ts';
import { MF2_MENTION_PROPERTY, MF2_PROPERTY } from './interaction-types.ts';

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

export interface SourcePageView {
  /** The permanent URL this page is served at. */
  readonly sourceUrl: string;
  /** A source page exists only for a propagatable interaction, never for an own post. */
  readonly kind: InteractionType;
  /** Plain text. Escaped, never parsed. */
  readonly body: string;
  readonly authorIdentity: string;
  /** Where the interaction happened on the silo, when the silo has such a URL. */
  readonly siloUrl?: string;
  readonly publishedAt: Date;
  /** The currently linked targets, most significant first. Never rewritten. */
  readonly targetUrls: readonly string[];
  readonly state: 'live' | 'tombstone';
}

const ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function renderSourcePage(view: SourcePageView): string {
  const title =
    view.state === 'tombstone'
      ? `Interaction from ${view.authorIdentity} (deleted)`
      : `Interaction from ${view.authorIdentity}`;

  const head = [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    `<link rel="canonical" href="${escapeHtml(view.sourceUrl)}">`,
    '<meta name="robots" content="noindex">',
    '</head>',
    '<body>',
    '<article class="h-entry">',
  ];

  const foot = ['</article>', '</body>', '</html>', ''];

  return [...head, ...bodyLines(view), ...foot].join('\n');
}

function bodyLines(view: SourcePageView): string[] {
  const lines: string[] = [
    `<time class="dt-published" datetime="${view.publishedAt.toISOString()}">${view.publishedAt.toISOString()}</time>`,
    `<p class="p-author h-card"><span class="p-name">${escapeHtml(view.authorIdentity)}</span></p>`,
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
