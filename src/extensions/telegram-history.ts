/**
 * The production `telegram-history-bundle/v2` adapter for Telegram.
 *
 * The adapter owns three responsibilities:
 * 1. parse and validate one untrusted bundle ZIP with bounded archive reading;
 * 2. convert the manifest's typed MTProto ids, authors, posts and threads into
 *    the same `Fetched<TelegramItem>` values live polling produces, leaving
 *    classification, normalization and presentation to the existing Telegram
 *    extension rules;
 * 3. preview the work a commit would do without writing anything.
 *
 * The core import seam (`Pipeline.importObservedItems`) consumes the fetched
 * items unchanged. This module never logs in to MTProto and never fetches a
 * bundle.
 */

import {
  decideObservationAdmission,
  inspectAvatarImage,
  siloItemId,
} from '../extension/interface.ts';
import type { Fetched, NormalizedItem, SiloIdentity, SiloItemId } from '../extension/interface.ts';
import { telegramAuthorKeys, telegramClassify, telegramNormalize } from './telegram.ts';
import type {
  TelegramAuthorKind,
  TelegramAuthorKeys,
  TelegramChat,
  TelegramItem,
  TelegramMessage,
  TelegramPostSnapshot,
  TelegramUser,
} from './telegram.ts';
import { TelegramHistoryBundleError } from './telegram-history-bundle/errors.ts';
import { validateBundleEntries } from './telegram-history-bundle/reference-validator.ts';
import type {
  AuthorFacts,
  AvatarMediaType,
  BundleManifest,
  ManifestPost,
  ThreadMessage,
} from './telegram-history-bundle/types.ts';
import {
  readTelegramHistoryZip,
  TELEGRAM_HISTORY_MAX_COMPRESSED_BYTES,
} from './telegram-history-bundle/zip-reader.ts';

export { TelegramHistoryBundleError } from './telegram-history-bundle/errors.ts';
export type { TelegramHistoryBundleIssue } from './telegram-history-bundle/errors.ts';

const DIALOG_ID_BASE = 1_000_000_000_000;
const TYPED_ID_PATTERN =
  /^(?:(user|chat):([1-9][0-9]*)|channel:(megagroup|broadcast):([1-9][0-9]*))$/;
const PREVIEW_IDENTITY: SiloIdentity = {
  accountId: 'telegram:history-preview',
  displayName: 'Telegram history preview',
};
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

/** One validated avatar file from the bundle archive, ready for the avatar seam. */
export interface TelegramHistoryAvatarFile {
  readonly path: string;
  readonly mediaType: AvatarMediaType;
  readonly sha256: string;
  readonly size: number;
  readonly bytes: Uint8Array;
}

/** A parsed, fully validated `telegram-history-bundle/v2` snapshot. */
export interface ParsedTelegramHistoryBundle {
  readonly manifest: BundleManifest;
  /** Distinct content-addressed avatar files, keyed by the manifest's avatar path. */
  readonly avatarFiles: ReadonlyMap<string, TelegramHistoryAvatarFile>;
}

interface ParsedTypedId {
  readonly kind: 'user' | 'channel' | 'chat';
  readonly channelType?: 'megagroup' | 'broadcast';
  readonly id: number;
}

/**
 * Validate a complete `telegram-history-bundle/v2` ZIP.
 *
 * Over-budget archives raise `TelegramHistoryBundleError` with status `413`;
 * malformed, unsafe, incomplete or inconsistent archives raise it with status
 * `400`. The error's `issues` carry the stable contract violation codes and
 * its message names the failing code. Nothing outside the returned snapshot
 * is written.
 */
export function parseTelegramHistoryBundle(zipBytes: Uint8Array): ParsedTelegramHistoryBundle {
  if (!(zipBytes instanceof Uint8Array)) {
    throw new TelegramHistoryBundleError(400, [
      { code: 'archive-malformed', path: 'zip:', message: 'the bundle must be supplied as bytes' },
    ]);
  }
  if (zipBytes.byteLength > TELEGRAM_HISTORY_MAX_COMPRESSED_BYTES) {
    throw new TelegramHistoryBundleError(413, [
      {
        code: 'archive-compressed-limit',
        path: 'zip:',
        message: `the archive is ${zipBytes.byteLength} bytes; the limit is ${TELEGRAM_HISTORY_MAX_COMPRESSED_BYTES}`,
      },
    ]);
  }
  const entries = readTelegramHistoryZip(zipBytes);
  const issues = validateBundleEntries(entries);
  if (issues.length > 0) {
    throw new TelegramHistoryBundleError(400, issues);
  }
  const manifestEntry = entries.find((entry) => entry.name === 'manifest.json');
  if (manifestEntry === undefined) {
    throw new TelegramHistoryBundleError(400, [
      { code: 'archive-missing-manifest', path: 'zip:', message: 'manifest.json is missing' },
    ]);
  }
  let manifest: BundleManifest;
  try {
    manifest = JSON.parse(UTF8_DECODER.decode(manifestEntry.data)) as BundleManifest;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new TelegramHistoryBundleError(400, [
      { code: 'manifest-malformed-json', path: 'manifest.json', message: `manifest is not JSON: ${reason}` },
    ]);
  }
  if (manifest.discussion === null && (manifest.posts.length > 0 || manifest.threads.length > 0)) {
    throw new TelegramHistoryBundleError(400, [
      {
        code: 'discussion-missing',
        path: '$.discussion',
        message: 'a bundle with channel posts or threads must name its linked discussion group',
      },
    ]);
  }
  const avatarFiles = new Map<string, TelegramHistoryAvatarFile>();
  for (const author of Object.values(manifest.authors)) {
    if (author.avatar.state !== 'available') continue;
    const path = author.avatar.path;
    if (avatarFiles.has(path)) continue;
    const entry = entries.find((candidate) => candidate.name === path);
    if (entry === undefined) {
      throw new TelegramHistoryBundleError(400, [
        { code: 'archive-missing-avatar', path: `zip:${path}`, message: `missing avatar file ${path}` },
      ]);
    }
    // The core avatar contract is the single authority on image bytes. Re-run
    // its inspection here so the snapshot only exposes bytes that would pass
    // the ordinary avatar pipeline, with the declared path, size, media type
    // and content hash all agreeing with those exact bytes.
    const inspection = inspectAvatarImage(entry.data, author.avatar.mediaType);
    if (!inspection.ok) {
      throw new TelegramHistoryBundleError(400, [
        {
          code:
            inspection.reason === 'too-large'
              ? 'avatar-size-limit'
              : 'avatar-unsupported-bytes',
          path: `zip:${path}`,
          message: inspection.detail,
        },
      ]);
    }
    if (inspection.avatar.mediaType !== author.avatar.mediaType) {
      throw new TelegramHistoryBundleError(400, [
        {
          code: 'avatar-media-type-mismatch',
          path: `$.authors[avatar.path=${path}].avatar.mediaType`,
          message: `declared ${author.avatar.mediaType} but the bytes are ${inspection.avatar.mediaType}`,
        },
      ]);
    }
    if (inspection.avatar.contentHash !== author.avatar.sha256) {
      throw new TelegramHistoryBundleError(400, [
        {
          code: 'avatar-content-hash-mismatch',
          path: `$.authors[avatar.path=${path}].avatar.sha256`,
          message: 'SHA-256 of the stored bytes differs from the declared hash',
        },
      ]);
    }
    if (inspection.avatar.byteLength !== author.avatar.size) {
      throw new TelegramHistoryBundleError(400, [
        {
          code: 'avatar-size-mismatch',
          path: `$.authors[avatar.path=${path}].avatar.size`,
          message: `declared ${author.avatar.size} bytes but the archive holds ${inspection.avatar.byteLength}`,
        },
      ]);
    }
    if (path !== `avatars/${inspection.avatar.key}`) {
      throw new TelegramHistoryBundleError(400, [
        {
          code: 'avatar-path-mismatch',
          path: `$.authors[avatar.path=${path}].avatar.path`,
          message: `expected avatars/${inspection.avatar.key} for ${inspection.avatar.mediaType} and sha256 ${inspection.avatar.contentHash}`,
        },
      ]);
    }
    avatarFiles.set(path, {
      path,
      mediaType: author.avatar.mediaType,
      sha256: author.avatar.sha256,
      size: author.avatar.size,
      bytes: entry.data,
    });
  }
  return { manifest, avatarFiles };
}

function parseTypedId(typedId: string): ParsedTypedId {
  const match = TYPED_ID_PATTERN.exec(typedId);
  if (match === null) throw new Error(`invalid Telegram typed peer id: ${typedId}`);
  if (match[1] !== undefined) {
    const id = Number(match[2]);
    if (!Number.isSafeInteger(id) || id < 1) throw new Error(`invalid Telegram typed peer id: ${typedId}`);
    return { kind: match[1] as 'user' | 'chat', id };
  }
  const id = Number(match[4]);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error(`invalid Telegram typed peer id: ${typedId}`);
  return { kind: 'channel', channelType: match[3] as 'megagroup' | 'broadcast', id };
}

function dialogIdFor(peer: ParsedTypedId): number {
  if (peer.kind === 'user') return peer.id;
  if (peer.kind === 'chat') return -peer.id;
  return -(DIALOG_ID_BASE + peer.id);
}

function authorKindFor(peer: ParsedTypedId): TelegramAuthorKind {
  if (peer.kind === 'user') return 'private';
  if (peer.kind === 'chat') return 'group';
  return peer.channelType === 'megagroup' ? 'supergroup' : 'channel';
}

function authorKeysFor(peer: ParsedTypedId): TelegramAuthorKeys {
  const keys = telegramAuthorKeys(authorKindFor(peer), dialogIdFor(peer));
  if (keys === undefined) throw new Error('invalid Telegram typed peer id for an author key');
  return keys;
}

/** The existing Bot API dialog id for one typed raw MTProto peer id. */
export function telegramHistoryDialogId(typedId: string): number {
  return dialogIdFor(parseTypedId(typedId));
}

/**
 * The luigi author identity for one typed raw MTProto peer id: `telegram:`
 * plus the shared typed author native id for that sender kind.
 */
export function telegramHistoryAuthorIdentity(typedId: string): string {
  return authorKeysFor(parseTypedId(typedId)).authorIdentity;
}

/** The stable native author id for one typed raw MTProto peer id. */
export function telegramHistoryAuthorNativeId(typedId: string): string {
  return authorKeysFor(parseTypedId(typedId)).authorNativeId;
}

function channelDialogId(manifest: BundleManifest): number {
  return dialogIdFor(parseTypedId(manifest.channel.peer));
}

function discussionChat(manifest: BundleManifest): TelegramChat {
  const discussion = manifest.discussion;
  if (discussion === null) throw new Error('telegram history bundle has no linked discussion');
  const peer = parseTypedId(discussion.peer);
  return {
    id: dialogIdFor(peer),
    type: 'supergroup',
    ...(discussion.title === undefined ? {} : { title: discussion.title }),
    ...(discussion.username === undefined ? {} : { username: discussion.username }),
  };
}

function postSnapshot(manifest: BundleManifest, post: ManifestPost): TelegramPostSnapshot {
  return {
    channelChatId: channelDialogId(manifest),
    channelMessageId: post.id,
    ...(manifest.channel.username === undefined ? {} : { channelUsername: manifest.channel.username }),
    date: post.date,
    ...(post.text === undefined ? {} : { text: post.text }),
    ...(post.caption === undefined ? {} : { caption: post.caption }),
    ...(post.entities === undefined ? {} : { entities: post.entities }),
    ...(post.captionEntities === undefined ? {} : { captionEntities: post.captionEntities }),
  };
}

function authorOf(manifest: BundleManifest, senderRef: string): AuthorFacts {
  const author = manifest.authors[senderRef];
  if (author === undefined) throw new Error(`telegram history bundle lacks author ${senderRef}`);
  return author;
}

function userObject(senderRef: string, author: AuthorFacts): TelegramUser {
  return {
    id: dialogIdFor(parseTypedId(senderRef)),
    ...(author.isBot === undefined ? {} : { is_bot: author.isBot }),
    first_name: author.title,
    ...(author.username === undefined ? {} : { username: author.username }),
  };
}

function senderChatObject(peer: ParsedTypedId, author: AuthorFacts): TelegramChat {
  return {
    id: dialogIdFor(peer),
    type:
      peer.kind === 'channel'
        ? peer.channelType === 'megagroup'
          ? 'supergroup'
          : 'channel'
        : 'group',
    title: author.title,
    ...(author.username === undefined ? {} : { username: author.username }),
  };
}

function messageFromThreadMessage(
  manifest: BundleManifest,
  threadMessage: ThreadMessage,
  chat: TelegramChat,
): TelegramMessage {
  const author = authorOf(manifest, threadMessage.senderRef);
  const sender = parseTypedId(threadMessage.senderRef);
  const from = sender.kind === 'user' ? userObject(threadMessage.senderRef, author) : undefined;
  const senderChat = sender.kind === 'user' ? undefined : senderChatObject(sender, author);
  return {
    message_id: threadMessage.id,
    date: threadMessage.date,
    chat,
    ...(from === undefined ? {} : { from }),
    ...(senderChat === undefined ? {} : { sender_chat: senderChat }),
    ...(threadMessage.text === undefined ? {} : { text: threadMessage.text }),
    ...(threadMessage.caption === undefined ? {} : { caption: threadMessage.caption }),
    ...(threadMessage.entities === undefined ? {} : { entities: threadMessage.entities }),
    ...(threadMessage.captionEntities === undefined
      ? {}
      : { caption_entities: threadMessage.captionEntities }),
  };
}

/**
 * Convert a validated bundle into the ordered observation list live polling
 * would hand the core: each original channel post followed by its thread's
 * messages in ascending discussion-group id order. Channel-post ids and
 * discussion ids stay in their separate namespaces.
 *
 * Available authors carry their validated `avatarFiles` bytes as the ordinary
 * `TelegramItem.avatar` candidate, so the core avatar pipeline owns dedup,
 * job enqueueing, upload and versioning. `none` and `unavailable` authors
 * carry no candidate; the import seam therefore leaves their stored avatar
 * and pending work untouched. Passing `includeAvailableAvatars: false`
 * suppresses candidates for callers that only need the text observation.
 */
export function telegramHistoryObservations(
  parsed: ParsedTelegramHistoryBundle,
  options: { readonly includeAvailableAvatars?: boolean } = {},
): readonly Fetched<TelegramItem>[] {
  const manifest = parsed.manifest;
  const includeAvailableAvatars = options.includeAvailableAvatars !== false;
  const chat = manifest.discussion === null ? undefined : discussionChat(manifest);
  const postById = new Map(manifest.posts.map((post) => [post.id, post] as const));
  const observations: Fetched<TelegramItem>[] = [];
  const channelId = channelDialogId(manifest);
  for (const thread of manifest.threads) {
    const post = postById.get(thread.postId);
    if (post === undefined) {
      throw new Error(`telegram history bundle thread names missing post ${thread.postId}`);
    }
    const subject = postSnapshot(manifest, post);
    observations.push({
      itemId: siloItemId(`channel-post:${channelId}:${post.id}`),
      item: { kind: 'channel-post', post: subject },
    });
    if (chat === undefined) {
      if (thread.messages.length > 0) {
        throw new Error('telegram history bundle has thread messages without a discussion');
      }
      continue;
    }
    for (const threadMessage of thread.messages) {
      const author = authorOf(manifest, threadMessage.senderRef);
      const avatar =
        includeAvailableAvatars && author.avatar.state === 'available'
          ? (() => {
              const file = parsed.avatarFiles.get(author.avatar.path);
              if (file === undefined) {
                throw new Error(`telegram history bundle lacks avatar ${author.avatar.path}`);
              }
              return { kind: 'bytes' as const, bytes: file.bytes, mediaType: author.avatar.mediaType };
            })()
          : undefined;
      const direct =
        threadMessage.id !== thread.rootMessageId &&
        threadMessage.replyToMessageId === thread.rootMessageId;
      const item: TelegramItem = {
        kind: 'comment',
        message: messageFromThreadMessage(manifest, threadMessage, chat),
        subject,
        direct,
        ...(avatar === undefined ? {} : { avatar }),
      };
      observations.push({
        itemId: siloItemId(`comment:${chat.id}:${threadMessage.id}`),
        item,
      });
    }
  }
  return observations;
}

/** The range facts a preview reports unchanged from the validated snapshot. */
export interface TelegramHistoryRangeCoverage {
  readonly requested: BundleManifest['range']['requested'];
  readonly coverage: BundleManifest['range']['coverage'];
}

/** Counts of the bundle authors' avatar states and distinct content-addressed files. */
export interface TelegramHistoryAvatarAvailability {
  readonly available: number;
  readonly none: number;
  readonly unavailable: number;
  readonly files: number;
}

/** Counters the preview/commit API can expose for one validated bundle. */
export interface TelegramHistoryImportPreview {
  /** Thread messages in the bundle, including automatic-forward roots and nested replies. */
  readonly messages: number;
  readonly threads: number;
  /** Channel posts recognised as silo-post context. */
  readonly recognizedPosts: number;
  readonly directComments: number;
  readonly automaticForwardRoots: number;
  readonly nestedReplies: number;
  /** Thread messages the Telegram rules classify as nothing. */
  readonly ignored: number;
  /** Direct comments whose interaction already exists for the bound silo account. */
  readonly skippedExisting: number;
  /** Missing direct comments refused by the core blocklist admission. */
  readonly blocked: number;
  readonly sourcePagesToCreate: number;
  readonly targetsToCreate: number;
  readonly rangeCoverage: TelegramHistoryRangeCoverage;
  readonly avatarAvailability: TelegramHistoryAvatarAvailability;
}

/**
 * Read-only state callbacks the preview needs from the generic core/service
 * layer. `src/extensions` cannot import core modules directly, so the caller
 * supplies these narrow lookups backed by its repository, blocklist and target
 * computation.
 */
export interface TelegramHistoryPlanContext {
  readonly interactionExists: (siloItemId: SiloItemId) => boolean | Promise<boolean>;
  readonly isBlocked: (input: {
    readonly channelKey: string | undefined;
    readonly authorIdentity: string;
  }) => boolean | Promise<boolean>;
  readonly countTargets: (normalized: NormalizedItem) => number | Promise<number>;
}

function avatarAvailability(parsed: ParsedTelegramHistoryBundle): TelegramHistoryAvatarAvailability {
  let available = 0;
  let none = 0;
  let unavailable = 0;
  for (const author of Object.values(parsed.manifest.authors)) {
    if (author.avatar.state === 'available') available += 1;
    else if (author.avatar.state === 'none') none += 1;
    else unavailable += 1;
  }
  return { available, none, unavailable, files: parsed.avatarFiles.size };
}

/**
 * Compute the preview counters for one validated bundle without writing any
 * state. The caller supplies repository/blocklist/target callbacks so this
 * module stays independent of core storage types.
 */
export async function previewTelegramHistoryImport(
  parsed: ParsedTelegramHistoryBundle,
  context: TelegramHistoryPlanContext,
): Promise<TelegramHistoryImportPreview> {
  const manifest = parsed.manifest;
  const observations = telegramHistoryObservations(parsed);
  const rootByPost = new Map(manifest.threads.map((thread) => [thread.postId, thread.rootMessageId] as const));
  let messages = 0;
  let recognizedPosts = 0;
  let directComments = 0;
  let automaticForwardRoots = 0;
  let nestedReplies = 0;
  let ignored = 0;
  let skippedExisting = 0;
  let blocked = 0;
  let sourcePagesToCreate = 0;
  let targetsToCreate = 0;

  for (const fetched of observations) {
    const classification = telegramClassify(fetched.item, PREVIEW_IDENTITY);
    if (classification === 'silo-post') {
      recognizedPosts += 1;
      continue;
    }
    if (fetched.item.kind !== 'comment') continue;
    messages += 1;
    if (classification === null) {
      ignored += 1;
      const rootId = rootByPost.get(fetched.item.subject.channelMessageId);
      if (fetched.item.message.message_id === rootId) automaticForwardRoots += 1;
      else nestedReplies += 1;
      continue;
    }
    directComments += 1;
    const normalized = telegramNormalize(fetched.item, PREVIEW_IDENTITY);
    const admission = await decideObservationAdmission({
      existing: () => context.interactionExists(fetched.itemId),
      normalized,
      isPublic: (item) => item.isPublic,
      isBlocked: (item) =>
        context.isBlocked({
          channelKey: item.channelKey,
          authorIdentity: item.authorIdentity,
        }),
    });
    if (admission.kind === 'existing') {
      skippedExisting += 1;
      continue;
    }
    if (admission.kind === 'refused') {
      blocked += 1;
      continue;
    }
    const targets = await context.countTargets(normalized);
    if (targets > 0) {
      sourcePagesToCreate += 1;
      targetsToCreate += targets;
    }
  }

  return {
    messages,
    threads: manifest.threads.length,
    recognizedPosts,
    directComments,
    automaticForwardRoots,
    nestedReplies,
    ignored,
    skippedExisting,
    blocked,
    sourcePagesToCreate,
    targetsToCreate,
    rangeCoverage: { requested: manifest.range.requested, coverage: manifest.range.coverage },
    avatarAvailability: avatarAvailability(parsed),
  };
}
