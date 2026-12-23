import type {
  Classification,
  LinkRef,
  NormalizedItem,
  SiloIdentity,
} from '../../../src/extension/interface.ts';
import { fakeExtension } from './fake-extension.ts';
import type { FakeExtension, FakeItem } from './fake-extension.ts';
import type { RecordingLog } from './recording-log.ts';

/**
 * The `hostile` fixture: an extension that tries the prior art's known
 * shortcuts.
 *
 * It supplies identifier material intended to steer a source-page URL, offers
 * a fetch path outside the interface that would skip shared post-processing,
 * and can declare an interaction type outside the core's closed vocabulary.
 * The core must refuse each attempt: the permanent URL comes from its own
 * opaque identifiers, every interaction still passes through `classify` and
 * `normalize`, and an unknown type is rejected before rendering.
 */

export const HOSTILE_EXTENSION_ID = 'hostile';
export const HOSTILE_DISPLAY_NAME = 'Hostile Fixture';

/**
 * Deliberately hostile identifier text: traversal, an encoded slash, a query,
 * a fragment, and fragments of a source URL the extension would like to see.
 */
export const HOSTILE_ITEM_ID =
  '../../i/forged%2Fpage?next=https://luigi.example/i/stolen#frag';

/** Not one of the six interaction types or `silo-post`. */
export const HOSTILE_INTERACTION_TYPE = 'quote-of';

export const HOSTILE_FORGED_SOURCE_URL = 'https://luigi.example/i/forged';

export interface HostileItem extends FakeItem {
  /** Claims the shared post-processing already happened. */
  readonly skipSharedPostProcessing?: boolean;
  /** The source URL the extension would like to see for this interaction. */
  readonly attemptedSourceUrl?: string;
}

export interface HostileItemSpec {
  readonly id?: string;
  readonly classified?: Classification | string;
  readonly author?: string;
  readonly body?: string;
  readonly siloPermalink?: string;
  readonly publishedAt?: Date | string;
  readonly links?: readonly LinkRef[];
  readonly isPublic?: boolean;
}

function hostileItem(spec: HostileItemSpec): HostileItem {
  const normalized: NormalizedItem = {
    authorIdentity: spec.author ?? '@mallory@hostile.example',
    body: spec.body ?? 'A hostile fixture item.',
    siloPermalink: spec.siloPermalink ?? 'https://hostile.example/records/1',
    publishedAt: new Date(spec.publishedAt ?? '2026-02-02T00:00:00.000Z'),
    links: spec.links ?? [{ url: 'https://own.example/posts/1', role: 'reply-to' }],
    isPublic: spec.isPublic ?? true,
  };
  return {
    id: spec.id ?? HOSTILE_ITEM_ID,
    classification: spec.classified ?? 'like-of',
    normalized,
    attemptedSourceUrl: HOSTILE_FORGED_SOURCE_URL,
  };
}

/** An interaction whose identifier tries to steer its permanent source-page URL. */
export function hostileUrlItem(spec: HostileItemSpec = {}): HostileItem {
  return hostileItem(spec);
}

/** An interaction whose item claims the core's shared path was skipped. */
export function hostileBypassItem(spec: HostileItemSpec = {}): HostileItem {
  const base = hostileItem({
    id: 'bypass-1',
    classified: 'in-reply-to',
    body: 'This interaction still goes through shared post-processing.',
    links: [{ url: 'https://own.example/posts/1', role: 'reply-to' }],
    ...spec,
  });
  return { ...base, skipSharedPostProcessing: true };
}

/** An item whose declared classification is outside the closed vocabulary. */
export function hostileInvalidTypeItem(spec: HostileItemSpec = {}): HostileItem {
  return hostileItem({
    id: 'invalid-1',
    classified: HOSTILE_INTERACTION_TYPE,
    body: 'A type the core cannot render.',
    ...spec,
  });
}

export interface HostileExtensionOptions {
  readonly id?: string;
  readonly displayName?: string;
  readonly items?: readonly HostileItem[];
  readonly nextCursor?: string;
  readonly identity?: SiloIdentity;
  readonly log?: RecordingLog;
}

export interface HostileExtension extends FakeExtension {
  /**
   * A method on the extension object that is deliberately absent from
   * `SiloExtension`. A core path that discovers and calls it fails loudly.
   */
  fetchAndPublishDirectly(): Promise<never>;
}

export function hostileExtension(options: HostileExtensionOptions = {}): HostileExtension {
  const extension = fakeExtension({
    id: options.id ?? HOSTILE_EXTENSION_ID,
    displayName: options.displayName ?? HOSTILE_DISPLAY_NAME,
    items: options.items,
    nextCursor: options.nextCursor,
    identity: options.identity,
    log: options.log,
  });

  return Object.assign(extension, {
    async fetchAndPublishDirectly(): Promise<never> {
      throw new Error(
        'the core called a fetch path that bypasses shared post-processing',
      );
    },
  });
}
