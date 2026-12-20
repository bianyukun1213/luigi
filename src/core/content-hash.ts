import { createHash } from 'node:crypto';

import type { LinkRef } from '../extension/interface.ts';
import type { Classification } from './interaction-types.ts';

/** The fields that matter for re-sending. A change in any of them is an edit. */
export interface HashedInteraction {
  readonly kind: Classification;
  readonly authorIdentity: string;
  readonly body: string;
  readonly siloPermalink?: string;
  readonly publishedAt: Date;
  readonly links: readonly LinkRef[];
}

/**
 * The interaction's content hash, used for edit detection.
 *
 * Link order is not part of the hash: the primary link is chosen by role
 * priority, so a silo that returns a mention list in a different order has not
 * edited anything.
 */
export function contentHash(input: HashedInteraction): string {
  const links = input.links
    .map((link) => JSON.stringify([link.url, link.role, link.authorIdentity ?? null]))
    .sort();

  const canonical = JSON.stringify([
    input.kind,
    input.authorIdentity,
    input.body,
    input.siloPermalink ?? null,
    input.publishedAt.toISOString(),
    links,
  ]);

  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
