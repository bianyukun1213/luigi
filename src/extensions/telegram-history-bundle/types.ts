/**
 * TypeScript mirrors of the language-neutral `telegram-history-bundle/v1`
 * contract documents. They exist for the fixture renderer, the reference
 * validator and future importer tests; production code does not import them.
 */

export type PeerKind = 'user' | 'channel' | 'chat';
/** Bot API dialog-id shape for a raw `chat` peer: basic group or supergroup. */
export type ChatType = 'basic' | 'supergroup';
export type AvatarState = 'available' | 'none' | 'unavailable';
export type AvatarMediaType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';

export interface ManifestEntity {
  readonly type: string;
  readonly offset: number;
  readonly length: number;
  readonly url?: string;
}

export interface ManifestMedia {
  readonly type: string;
}

export interface ManifestPost {
  readonly id: number;
  readonly date: number;
  readonly text?: string;
  readonly caption?: string;
  readonly entities?: readonly ManifestEntity[];
  readonly captionEntities?: readonly ManifestEntity[];
  readonly media?: ManifestMedia;
  readonly editedAt?: number;
}

export interface ThreadMessage {
  readonly id: number;
  readonly senderRef: string;
  readonly replyToMessageId: number | null;
  readonly threadRootMessageId: number;
  readonly date: number;
  readonly editedAt?: number;
  readonly text?: string;
  readonly caption?: string;
  readonly entities?: readonly ManifestEntity[];
  readonly captionEntities?: readonly ManifestEntity[];
  readonly media?: ManifestMedia;
}

export interface ManifestThread {
  readonly postId: number;
  readonly rootMessageId: number;
  readonly messages: readonly ThreadMessage[];
}

export interface Peer {
  readonly kind: PeerKind;
  readonly id: number;
  readonly chatType?: ChatType;
  readonly title?: string;
  readonly username?: string;
}

export interface ExporterFacts {
  readonly name: string;
  readonly version: string;
}

export interface AvailableAvatar {
  readonly state: 'available';
  readonly mediaType: AvatarMediaType;
  readonly sha256: string;
  readonly size: number;
  readonly path: string;
}

export interface AbsentAvatar {
  readonly state: 'none' | 'unavailable';
}

export type ManifestAvatar = AvailableAvatar | AbsentAvatar;

export interface AuthorFacts {
  /** Required display name, channel/chat title. */
  readonly title: string;
  readonly username?: string;
  readonly isBot?: boolean;
  readonly avatar: ManifestAvatar;
}

export interface RequestedRange {
  readonly since: number | null;
  readonly until: number | null;
  readonly minPostId: number | null;
  readonly maxPostId: number | null;
}

export interface Coverage {
  readonly complete: boolean;
  readonly oldestPostId: number | null;
  readonly newestPostId: number | null;
  readonly oldestPostAt: number | null;
  readonly newestPostAt: number | null;
}

export interface BundleRange {
  readonly requested: RequestedRange;
  readonly coverage: Coverage;
}

export interface BundleManifest {
  readonly format: 'telegram-history-bundle';
  readonly version: 1;
  readonly exportedAt: number;
  readonly exporter: ExporterFacts;
  readonly exporterAccount: Peer & { readonly kind: 'user' };
  readonly channel: Peer & { readonly kind: 'channel' };
  readonly discussion: (Peer & { readonly kind: 'chat'; readonly chatType: 'supergroup' }) | null;
  readonly range: BundleRange;
  readonly authors: Readonly<Record<string, AuthorFacts>>;
  readonly posts: readonly ManifestPost[];
  readonly threads: readonly ManifestThread[];
}

export interface ValidFixtureRef {
  readonly name: string;
  readonly bundle: string;
  readonly manifest: string;
  readonly expected: string;
}

export interface InvalidCaseRef {
  readonly name: string;
  readonly bundle: string;
  readonly base: string;
  readonly category: 'version' | 'completeness' | 'references' | 'hashes' | 'archive';
  readonly violation: string;
  readonly expectedStatus: 400;
  readonly description: string;
}

export interface ContractCorpus {
  readonly contract: 'telegram-history-bundle/v1';
  readonly schema: string;
  readonly valid: readonly ValidFixtureRef[];
  readonly invalid: readonly InvalidCaseRef[];
}
