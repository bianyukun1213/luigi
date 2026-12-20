/**
 * The interaction-type table.
 *
 * This vocabulary is closed and owned by the core. An extension maps its silo's
 * vocabulary into it; nothing outside this file decides what a type means or how
 * it renders. See GLOSSARY.md — "interaction type".
 */

export const INTERACTION_TYPES = [
  'in-reply-to',
  'like-of',
  'repost-of',
  'bookmark-of',
  'mention-of',
  'rsvp',
] as const;

export type InteractionType = (typeof INTERACTION_TYPES)[number];

/**
 * Kept as a narrower alias until ticket #14 deletes it: the core's interaction
 * records now hold only the six interaction types.
 */
export const INTERACTION_KINDS = INTERACTION_TYPES;

export type InteractionKind = (typeof INTERACTION_KINDS)[number];

/**
 * `null` for non-propagatable, `'silo-post'` for one of the user's silo posts,
 * otherwise the interaction type.
 */
export type Classification = InteractionType | 'silo-post' | null;

export function isInteractionType(value: unknown): value is InteractionType {
  return typeof value === 'string' && (INTERACTION_TYPES as readonly string[]).includes(value);
}

export function isClassification(value: unknown): value is Classification {
  return value === null || value === 'silo-post' || isInteractionType(value);
}

/**
 * The microformats2 property each interaction type renders as.
 *
 * All six are URL-valued (`u-`) because a source page exists to carry a link
 * that exactly matches the Webmention target: the property is how the receiver
 * learns *what kind* of thing was done at that URL. `rsvp` is URL-valued here
 * for the same reason — it points at the event on the user's own site.
 */
export const MF2_PROPERTY: Readonly<Record<InteractionType, string>> = {
  'in-reply-to': 'u-in-reply-to',
  'like-of': 'u-like-of',
  'repost-of': 'u-repost-of',
  'bookmark-of': 'u-bookmark-of',
  'mention-of': 'u-mention-of',
  rsvp: 'u-rsvp',
};

/** The property for a link that is a target but not the interaction's subject. */
export const MF2_MENTION_PROPERTY = 'u-mention-of';
