/**
 * Self-contained reference validator for the `telegram-history-bundle/v2`
 * corpus. It is a readable executable statement of the language-neutral
 * contract in CONTRACT.md, used to accept every valid fixture and to reject
 * every invalid one with a stable, language-neutral violation code.
 *
 * `validateBundle` is the fixture-tooling entry point that decodes a ZIP
 * itself. Production code reads the archive through its bounded ZIP reader
 * first and then calls `validateBundleEntries` with the already-bounded
 * entries, so the two paths share one definition of the manifest rules.
 */

import { decodeZip } from './archive.ts';
import type { ZipEntry } from './archive.ts';
import {
  AVATAR_EXTENSION_BY_MEDIA_TYPE,
  crc32,
  sha256Hex,
  sniffImageMediaType,
} from './integrity.ts';
import {
  TELEGRAM_CHANNEL_RAW_ID_MAX,
  TELEGRAM_JSON_MAX_INTEGER,
} from './types.ts';
import type {
  AvailableAvatar,
  BundleManifest,
  ChannelType,
  ManifestEntity,
  ManifestPost,
  PeerKind,
  ThreadMessage,
} from './types.ts';

export interface ContractIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

const AVATAR_FILE_PATTERN = /^avatars\/[0-9a-f]{64}\.(jpg|png|webp|gif)$/;
const TYPED_ID_PATTERN = /^(?:(user|chat):([1-9][0-9]*)|channel:(megagroup|broadcast):([1-9][0-9]*))$/;
const USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const ENTITY_TYPE_PATTERN = /^[a-z][a-z0-9_]*$/;
const MAX_SAFE_INTEGER = TELEGRAM_JSON_MAX_INTEGER;
const MAX_AVATAR_BYTES = 1_048_576;

function issue(code: string, path: string, message: string): ContractIssue {
  return { code, path, message };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// -- structural validation (the JSON Schema, in code) -------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIntegerBetween(value: unknown, minimum: number, maximum = MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function isPositiveId(value: unknown): value is number {
  return isIntegerBetween(value, 1);
}

function isUnixTime(value: unknown): value is number {
  return isIntegerBetween(value, 0);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isTrimmedText(value: unknown): value is string {
  return isNonEmptyString(value) && value === value.trim();
}

function isUsername(value: unknown): value is string {
  return typeof value === 'string' && USERNAME_PATTERN.test(value);
}

interface ParsedTypedId {
  readonly kind: PeerKind;
  readonly channelType?: ChannelType;
  readonly id: number;
}

/**
 * Parse one typed peer id once. This is the single place that knows both the
 * four-form grammar and the raw-id bound: a channel raw id must leave its Bot
 * API dialog id (`-(1000000000000 + raw id)`) a JSON-safe integer.
 */
function typedIdInfo(value: unknown): ParsedTypedId | undefined {
  if (typeof value !== 'string') return undefined;
  const match = TYPED_ID_PATTERN.exec(value);
  if (match === null) return undefined;
  const rawId = match[1] !== undefined ? match[2] : match[4];
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id < 1 || id > MAX_SAFE_INTEGER) return undefined;
  if (match[1] !== undefined) {
    return { kind: match[1] as 'user' | 'chat', id };
  }
  if (id > TELEGRAM_CHANNEL_RAW_ID_MAX) return undefined;
  return { kind: 'channel', channelType: match[3] as ChannelType, id };
}

function isTypedId(value: unknown): value is string {
  return typedIdInfo(value) !== undefined;
}

function isTypedPeer(value: unknown, kind: PeerKind, channelType?: ChannelType): boolean {
  const parsed = typedIdInfo(value);
  return parsed !== undefined && parsed.kind === kind && parsed.channelType === channelType;
}

function parseTypedId(typedId: string): ParsedTypedId {
  const parsed = typedIdInfo(typedId);
  if (parsed === undefined) throw new Error(`not a typed id: ${typedId}`);
  return parsed;
}

function closed(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  errors: string[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) errors.push(`${path}.${key}: unexpected property`);
  }
}

function validateOptionalPeerFacts(
  record: Record<string, unknown>,
  path: string,
  errors: string[],
): void {
  if ('title' in record && !isTrimmedText(record['title'])) {
    errors.push(`${path}.title: expected non-empty trimmed text`);
  }
  if ('username' in record && !isUsername(record['username'])) {
    errors.push(`${path}.username: expected a Telegram username without @`);
  }
}

function validateEntityShape(raw: unknown, path: string, errors: string[]): void {
  if (!isPlainObject(raw)) {
    errors.push(`${path}: expected an object`);
    return;
  }
  closed(raw, ['type', 'offset', 'length', 'url'], path, errors);
  const type = raw['type'];
  if (typeof type !== 'string' || !ENTITY_TYPE_PATTERN.test(type)) {
    errors.push(`${path}.type: expected a lowercase entity type`);
  }
  if (!isIntegerBetween(raw['offset'], 0)) errors.push(`${path}.offset: expected a non-negative integer`);
  if (!isPositiveId(raw['length'])) errors.push(`${path}.length: expected a positive integer`);
  if ('url' in raw && !isNonEmptyString(raw['url'])) errors.push(`${path}.url: expected non-empty text`);
  if (type === 'text_link' && !isNonEmptyString(raw['url'])) {
    errors.push(`${path}.url: text_link requires a url`);
  }
  if (type !== 'text_link' && 'url' in raw) {
    errors.push(`${path}.url: only text_link carries a url`);
  }
}

function validateMediaShape(raw: unknown, path: string, errors: string[]): void {
  if (!isPlainObject(raw)) {
    errors.push(`${path}: expected an object`);
    return;
  }
  closed(raw, ['type'], path, errors);
  if (typeof raw['type'] !== 'string' || !ENTITY_TYPE_PATTERN.test(raw['type'])) {
    errors.push(`${path}.type: expected a lowercase media marker`);
  }
}

function validateContentShape(
  raw: Record<string, unknown>,
  path: string,
  errors: string[],
): void {
  if ('text' in raw && !isNonEmptyString(raw['text'])) {
    errors.push(`${path}.text: expected non-empty text when present`);
  }
  if ('caption' in raw && !isNonEmptyString(raw['caption'])) {
    errors.push(`${path}.caption: expected non-empty text when present`);
  }
  if ('text' in raw && 'caption' in raw) {
    errors.push(`${path}: text and caption are mutually exclusive`);
  }
  if ('editedAt' in raw && !isUnixTime(raw['editedAt'])) {
    errors.push(`${path}.editedAt: expected Unix seconds`);
  }
  for (const [key, owner] of [
    ['entities', 'text'],
    ['captionEntities', 'caption'],
  ] as const) {
    if (!(key in raw)) continue;
    const value = raw[key];
    if (!Array.isArray(value) || value.length === 0) {
      errors.push(`${path}.${key}: expected a non-empty array when present`);
      continue;
    }
    value.forEach((entity, index) => validateEntityShape(entity, `${path}.${key}[${index}]`, errors));
    if (!(owner in raw)) errors.push(`${path}.${key}: requires ${owner}`);
  }
  if ('media' in raw) validateMediaShape(raw['media'], `${path}.media`, errors);
}

function validatePostShape(raw: unknown, path: string, errors: string[]): void {
  if (!isPlainObject(raw)) {
    errors.push(`${path}: expected an object`);
    return;
  }
  closed(raw, ['id', 'date', 'editedAt', 'text', 'caption', 'entities', 'captionEntities', 'media'], path, errors);
  if (!isPositiveId(raw['id'])) errors.push(`${path}.id: expected a positive integer`);
  if (!isUnixTime(raw['date'])) errors.push(`${path}.date: expected Unix seconds`);
  validateContentShape(raw, path, errors);
}

function validateThreadMessageShape(raw: unknown, path: string, errors: string[]): void {
  if (!isPlainObject(raw)) {
    errors.push(`${path}: expected an object`);
    return;
  }
  closed(
    raw,
    [
      'id',
      'senderRef',
      'replyToMessageId',
      'threadRootMessageId',
      'date',
      'editedAt',
      'text',
      'caption',
      'entities',
      'captionEntities',
      'media',
    ],
    path,
    errors,
  );
  if (!isPositiveId(raw['id'])) errors.push(`${path}.id: expected a positive integer`);
  if (!isTypedId(raw['senderRef'])) errors.push(`${path}.senderRef: expected a typed peer id`);
  if (raw['replyToMessageId'] !== null && !isPositiveId(raw['replyToMessageId'])) {
    errors.push(`${path}.replyToMessageId: expected a positive integer or null`);
  }
  if (!isPositiveId(raw['threadRootMessageId'])) {
    errors.push(`${path}.threadRootMessageId: expected a positive integer`);
  }
  if (!isUnixTime(raw['date'])) errors.push(`${path}.date: expected Unix seconds`);
  validateContentShape(raw, path, errors);
}

function validateAvatarShape(raw: unknown, path: string, errors: string[]): void {
  if (!isPlainObject(raw)) {
    errors.push(`${path}: expected an object`);
    return;
  }
  const state = raw['state'];
  if (state === 'available') {
    closed(raw, ['state', 'mediaType', 'sha256', 'size', 'path'], path, errors);
    if (
      typeof raw['mediaType'] !== 'string' ||
      AVATAR_EXTENSION_BY_MEDIA_TYPE[raw['mediaType'] as keyof typeof AVATAR_EXTENSION_BY_MEDIA_TYPE] ===
        undefined
    ) {
      errors.push(`${path}.mediaType: expected image/jpeg, image/png, image/webp or image/gif`);
    }
    if (typeof raw['sha256'] !== 'string' || !/^[0-9a-f]{64}$/.test(raw['sha256'])) {
      errors.push(`${path}.sha256: expected 64 lowercase hex characters`);
    }
    if (!isIntegerBetween(raw['size'], 1, MAX_AVATAR_BYTES)) {
      errors.push(`${path}.size: expected 1..${MAX_AVATAR_BYTES}`);
    }
    if (typeof raw['path'] !== 'string' || !AVATAR_FILE_PATTERN.test(raw['path'])) {
      errors.push(`${path}.path: expected avatars/<sha256>.<ext>`);
    }
  } else if (state === 'none' || state === 'unavailable') {
    closed(raw, ['state'], path, errors);
  } else {
    errors.push(`${path}.state: expected available, none or unavailable`);
  }
}

function validateAuthorShape(
  raw: unknown,
  path: string,
  errors: string[],
  kind: PeerKind,
): void {
  if (!isPlainObject(raw)) {
    errors.push(`${path}: expected an object`);
    return;
  }
  closed(raw, ['title', 'username', 'isBot', 'avatar'], path, errors);
  if (!isTrimmedText(raw['title'])) {
    errors.push(`${path}.title: expected required non-empty trimmed text`);
  }
  if ('username' in raw && !isUsername(raw['username'])) {
    errors.push(`${path}.username: expected a Telegram username without @`);
  }
  if (kind !== 'user' && 'isBot' in raw) {
    errors.push(`${path}.isBot: only user authors carry isBot`);
  }
  if ('isBot' in raw && typeof raw['isBot'] !== 'boolean') {
    errors.push(`${path}.isBot: expected a boolean`);
  }
  validateAvatarShape(raw['avatar'], `${path}.avatar`, errors);
}

function validateManifestShape(raw: Record<string, unknown>): string[] {
  const errors: string[] = [];
  closed(
    raw,
    ['format', 'version', 'exportedAt', 'exporter', 'exporterAccount', 'channel', 'discussion', 'range', 'authors', 'posts', 'threads'],
    '$',
    errors,
  );
  if (typeof raw['format'] !== 'string') errors.push('$.format: expected a string');
  if (typeof raw['version'] !== 'number' || !Number.isInteger(raw['version'])) {
    errors.push('$.version: expected an integer');
  }
  if (!isUnixTime(raw['exportedAt'])) errors.push('$.exportedAt: expected Unix seconds');

  const exporter = raw['exporter'];
  if (!isPlainObject(exporter)) {
    errors.push('$.exporter: expected an object');
  } else {
    closed(exporter, ['name', 'version'], '$.exporter', errors);
    if (!isTrimmedText(exporter['name'])) errors.push('$.exporter.name: expected trimmed text');
    if (!isTrimmedText(exporter['version'])) errors.push('$.exporter.version: expected trimmed text');
  }

  const exporterAccount = raw['exporterAccount'];
  if (!isPlainObject(exporterAccount)) {
    errors.push('$.exporterAccount: expected an object');
  } else {
    closed(exporterAccount, ['peer', 'title', 'username'], '$.exporterAccount', errors);
    if (!isTypedPeer(exporterAccount['peer'], 'user')) {
      errors.push('$.exporterAccount.peer: expected a user:<raw id> typed peer id');
    }
    validateOptionalPeerFacts(exporterAccount, '$.exporterAccount', errors);
  }

  const channel = raw['channel'];
  if (!isPlainObject(channel)) {
    errors.push('$.channel: expected an object');
  } else {
    closed(channel, ['peer', 'title', 'username'], '$.channel', errors);
    if (!isTypedPeer(channel['peer'], 'channel', 'broadcast')) {
      errors.push('$.channel.peer: expected a channel:broadcast:<raw id> typed peer id');
    }
    validateOptionalPeerFacts(channel, '$.channel', errors);
  }

  const discussion = raw['discussion'];
  if (discussion !== null) {
    if (!isPlainObject(discussion)) {
      errors.push('$.discussion: expected an object or null');
    } else {
      closed(discussion, ['peer', 'title', 'username'], '$.discussion', errors);
      if (!isTypedPeer(discussion['peer'], 'channel', 'megagroup')) {
        errors.push('$.discussion.peer: expected a channel:megagroup:<raw id> typed peer id');
      }
      validateOptionalPeerFacts(discussion, '$.discussion', errors);
    }
  }

  const range = raw['range'];
  if (!isPlainObject(range)) {
    errors.push('$.range: expected an object');
  } else {
    closed(range, ['requested', 'coverage'], '$.range', errors);
    const requested = range['requested'];
    if (!isPlainObject(requested)) {
      errors.push('$.range.requested: expected an object');
    } else {
      closed(requested, ['since', 'until', 'minPostId', 'maxPostId'], '$.range.requested', errors);
      if (requested['since'] !== null && !isUnixTime(requested['since'])) {
        errors.push('$.range.requested.since: expected Unix seconds or null');
      }
      if (requested['until'] !== null && !isUnixTime(requested['until'])) {
        errors.push('$.range.requested.until: expected Unix seconds or null');
      }
      if (requested['minPostId'] !== null && !isPositiveId(requested['minPostId'])) {
        errors.push('$.range.requested.minPostId: expected a positive integer or null');
      }
      if (requested['maxPostId'] !== null && !isPositiveId(requested['maxPostId'])) {
        errors.push('$.range.requested.maxPostId: expected a positive integer or null');
      }
    }
    const coverage = range['coverage'];
    if (!isPlainObject(coverage)) {
      errors.push('$.range.coverage: expected an object');
    } else {
      closed(
        coverage,
        ['complete', 'oldestPostId', 'newestPostId', 'oldestPostAt', 'newestPostAt'],
        '$.range.coverage',
        errors,
      );
      if (typeof coverage['complete'] !== 'boolean') {
        errors.push('$.range.coverage.complete: expected a boolean');
      }
      for (const key of ['oldestPostId', 'newestPostId'] as const) {
        if (coverage[key] !== null && !isPositiveId(coverage[key])) {
          errors.push(`$.range.coverage.${key}: expected a positive integer or null`);
        }
      }
      for (const key of ['oldestPostAt', 'newestPostAt'] as const) {
        if (coverage[key] !== null && !isUnixTime(coverage[key])) {
          errors.push(`$.range.coverage.${key}: expected Unix seconds or null`);
        }
      }
    }
  }

  const authors = raw['authors'];
  if (!isPlainObject(authors)) {
    errors.push('$.authors: expected an object keyed by typed id');
  } else {
    for (const [typedId, author] of Object.entries(authors)) {
      if (!isTypedId(typedId)) {
        errors.push(`$.authors: invalid typed id key ${typedId}`);
        validateAuthorShape(author, `$.authors[${typedId}]`, errors, 'channel');
      } else {
        validateAuthorShape(author, `$.authors[${typedId}]`, errors, parseTypedId(typedId).kind);
      }
    }
  }

  const posts = raw['posts'];
  if (!Array.isArray(posts)) {
    errors.push('$.posts: expected an array');
  } else {
    posts.forEach((post, index) => validatePostShape(post, `$.posts[${index}]`, errors));
  }

  const threads = raw['threads'];
  if (!Array.isArray(threads)) {
    errors.push('$.threads: expected an array');
  } else {
    threads.forEach((thread, index) => {
      const path = `$.threads[${index}]`;
      if (!isPlainObject(thread)) {
        errors.push(`${path}: expected an object`);
        return;
      }
      closed(thread, ['postId', 'rootMessageId', 'messages'], path, errors);
      if (!isPositiveId(thread['postId'])) errors.push(`${path}.postId: expected a positive integer`);
      if (!isPositiveId(thread['rootMessageId'])) {
        errors.push(`${path}.rootMessageId: expected a positive integer`);
      }
      const messages = thread['messages'];
      if (!Array.isArray(messages) || messages.length < 2) {
        errors.push(`${path}.messages: expected the root plus at least one comment`);
      } else {
        messages.forEach((message, messageIndex) =>
          validateThreadMessageShape(message, `${path}.messages[${messageIndex}]`, errors),
        );
      }
    });
  }
  return errors;
}

// -- archive and semantic validation -----------------------------------------

function unsafeEntryName(name: string): boolean {
  if (name.length === 0 || name.includes('\0') || name.includes('\\')) return true;
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return true;
  return name.split('/').some((segment) => segment === '' || segment === '..');
}

function checkEntityRanges(
  text: string | undefined,
  entities: readonly ManifestEntity[] | undefined,
  path: string,
  issues: ContractIssue[],
): void {
  if (text === undefined || entities === undefined) return;
  entities.forEach((entity, index) => {
    if (entity.offset + entity.length > text.length) {
      issues.push(
        issue(
          'entity-out-of-range',
          `${path}[${index}]`,
          `entity [${entity.offset}, ${entity.offset + entity.length}) exceeds the ${text.length}-unit text`,
        ),
      );
    }
  });
}

function checkContentSemantics(
  content: {
    readonly text?: string;
    readonly caption?: string;
    readonly entities?: readonly ManifestEntity[];
    readonly captionEntities?: readonly ManifestEntity[];
    readonly date: number;
    readonly editedAt?: number;
  },
  path: string,
  issues: ContractIssue[],
): void {
  checkEntityRanges(content.text, content.entities, `${path}.entities`, issues);
  checkEntityRanges(content.caption, content.captionEntities, `${path}.captionEntities`, issues);
  if (content.editedAt !== undefined && content.editedAt < content.date) {
    issues.push(issue('edited-at-before-date', `${path}.editedAt`, 'editedAt precedes date'));
  }
}

function validateArchiveAndSemantics(
  entries: readonly ZipEntry[],
  bundle: BundleManifest,
  issues: ContractIssue[],
): void {
  // Range bounds.
  const requested = bundle.range.requested;
  if (requested.since !== null && requested.until !== null && requested.since > requested.until) {
    issues.push(issue('requested-range-inverted', '$.range.requested', 'since is after until'));
  }
  if (
    requested.minPostId !== null &&
    requested.maxPostId !== null &&
    requested.minPostId > requested.maxPostId
  ) {
    issues.push(issue('requested-range-inverted', '$.range.requested', 'minPostId is after maxPostId'));
  }
  for (const post of bundle.posts) {
    const outside =
      (requested.since !== null && post.date < requested.since) ||
      (requested.until !== null && post.date > requested.until) ||
      (requested.minPostId !== null && post.id < requested.minPostId) ||
      (requested.maxPostId !== null && post.id > requested.maxPostId);
    if (outside) {
      issues.push(
        issue('post-outside-requested-range', `$.posts[id=${post.id}]`, 'post lies outside the requested range'),
      );
    }
  }
  const coverage = bundle.range.coverage;
  if (coverage.complete !== true) {
    issues.push(issue('incomplete-coverage', '$.range.coverage.complete', 'complete must be true'));
  }
  const postIds = bundle.posts.map((post) => post.id);
  const postDates = bundle.posts.map((post) => post.date);
  const expectedCoverage =
    bundle.posts.length === 0
      ? { oldestPostId: null, newestPostId: null, oldestPostAt: null, newestPostAt: null }
      : {
          oldestPostId: Math.min(...postIds),
          newestPostId: Math.max(...postIds),
          oldestPostAt: Math.min(...postDates),
          newestPostAt: Math.max(...postDates),
        };
  for (const key of ['oldestPostId', 'newestPostId', 'oldestPostAt', 'newestPostAt'] as const) {
    if (coverage[key] !== expectedCoverage[key]) {
      issues.push(
        issue(
          'coverage-bounds-mismatch',
          `$.range.coverage.${key}`,
          `declared ${String(coverage[key])} but the exported posts give ${String(expectedCoverage[key])}`,
        ),
      );
    }
  }

  // Post ordering and uniqueness.
  bundle.posts.forEach((post, index) => {
    checkContentSemantics(post, `$.posts[${index}]`, issues);
    const previous = bundle.posts[index - 1];
    if (previous !== undefined) {
      if (post.id === previous.id) {
        issues.push(issue('duplicate-post-id', `$.posts[${index}].id`, `post id ${post.id} repeats`));
      } else if (post.id < previous.id) {
        issues.push(issue('posts-not-sorted', `$.posts[${index}].id`, 'posts must ascend by id'));
      }
    }
  });

  // Thread-to-post mapping.
  const postById = new Map<number, ManifestPost>();
  for (const post of bundle.posts) postById.set(post.id, post);
  const threadPostIds = new Set<number>();
  bundle.threads.forEach((thread, index) => {
    const previous = bundle.threads[index - 1];
    if (previous !== undefined && thread.postId <= previous.postId) {
      issues.push(
        issue(
          thread.postId === previous.postId ? 'duplicate-thread-for-post' : 'threads-not-sorted',
          `$.threads[${index}].postId`,
          'threads must ascend by distinct postId',
        ),
      );
    }
    threadPostIds.add(thread.postId);
    if (!postById.has(thread.postId)) {
      issues.push(
        issue('dangling-post-reference', `$.threads[${index}].postId`, `post ${thread.postId} is absent from posts`),
      );
    }
  });
  for (const post of bundle.posts) {
    const matching = bundle.threads.filter((thread) => thread.postId === post.id);
    if (matching.length === 0) {
      issues.push(issue('post-without-thread', `$.posts[id=${post.id}]`, 'post has no thread'));
    }
  }

  // Thread messages, reply links, roots and effective senders.
  const authors = bundle.authors;
  const referencedSenders = new Set<string>();
  const allDiscussionIds = new Set<number>();
  const channelRef = bundle.channel.peer;
  for (const [threadIndex, thread] of bundle.threads.entries()) {
    const threadPath = `$.threads[${threadIndex}]`;
    const messageById = new Map<number, ThreadMessage>();
    thread.messages.forEach((message, messageIndex) => {
      const path = `${threadPath}.messages[${messageIndex}]`;
      if (messageById.has(message.id)) {
        issues.push(issue('duplicate-message-id', `${path}.id`, `discussion message id ${message.id} repeats`));
      }
      messageById.set(message.id, message);
      if (allDiscussionIds.has(message.id)) {
        issues.push(issue('duplicate-message-id', `${path}.id`, `discussion message id ${message.id} repeats in another thread`));
      }
      allDiscussionIds.add(message.id);
      const previous = thread.messages[messageIndex - 1];
      if (previous !== undefined && message.id <= previous.id) {
        issues.push(issue('messages-not-sorted', `${path}.id`, 'thread messages must ascend by id'));
      }
      checkContentSemantics(message, path, issues);
      referencedSenders.add(message.senderRef);
      if (!(message.senderRef in authors)) {
        issues.push(
          issue('dangling-author-reference', `${path}.senderRef`, `sender ${message.senderRef} is absent from authors`),
        );
      }
      if (message.threadRootMessageId !== thread.rootMessageId) {
        issues.push(
          issue(
            'thread-root-mismatch',
            `${path}.threadRootMessageId`,
            `expected the thread root ${thread.rootMessageId}`,
          ),
        );
      }
    });

    const root = messageById.get(thread.rootMessageId);
    if (root === undefined) {
      issues.push(
        issue(
          'missing-automatic-forward-root',
          `${threadPath}.rootMessageId`,
          `no thread message has id ${thread.rootMessageId}`,
        ),
      );
    } else {
      const rootIndex = thread.messages.findIndex((message) => message.id === thread.rootMessageId);
      const rootPath = `${threadPath}.messages[${rootIndex}]`;
      if (rootIndex !== 0) {
        issues.push(issue('root-not-first', rootPath, 'the automatic-forward root must be the first message'));
      }
      if (root.replyToMessageId !== null) {
        issues.push(issue('root-has-reply-target', `${rootPath}.replyToMessageId`, 'the automatic-forward root replies to nothing'));
      }
      if (root.senderRef !== channelRef) {
        issues.push(
          issue(
            'root-sender-not-channel',
            `${rootPath}.senderRef`,
            `the automatic-forward root must be sent by ${channelRef}`,
          ),
        );
      }
    }
    thread.messages.forEach((message, messageIndex) => {
      if (message.id === thread.rootMessageId) return;
      const path = `${threadPath}.messages[${messageIndex}]`;
      if (message.replyToMessageId === null) {
        issues.push(issue('missing-reply-target', `${path}.replyToMessageId`, 'a comment must name its immediate parent'));
        return;
      }
      const parent = messageById.get(message.replyToMessageId);
      if (parent === undefined) {
        issues.push(
          issue(
            'dangling-reply-reference',
            `${path}.replyToMessageId`,
            `parent message ${message.replyToMessageId} is absent from the same thread`,
          ),
        );
      } else if (parent.id >= message.id) {
        issues.push(
          issue(
            'reply-target-not-earlier',
            `${path}.replyToMessageId`,
            `parent ${parent.id} does not precede message ${message.id}`,
          ),
        );
      }
    });
  }
  for (const typedId of Object.keys(authors)) {
    if (!referencedSenders.has(typedId)) {
      issues.push(issue('unreferenced-author', `$.authors[${typedId}]`, 'no thread message uses this sender'));
    }
  }

  // Archive entry set and content-addressed avatar files.
  const availableByPath = new Map<string, { readonly typedId: string; readonly avatar: AvailableAvatar }>();
  for (const [typedId, author] of Object.entries(authors)) {
    if (author.avatar.state !== 'available') continue;
    const avatar = author.avatar;
    const extension = AVATAR_EXTENSION_BY_MEDIA_TYPE[avatar.mediaType];
    if (extension === undefined) continue;
    const expectedPath = `avatars/${avatar.sha256}.${extension}`;
    if (avatar.path !== expectedPath) {
      issues.push(
        issue(
          'avatar-path-mismatch',
          `$.authors[${typedId}].avatar.path`,
          `expected ${expectedPath} for ${avatar.mediaType} and sha256 ${avatar.sha256}`,
        ),
      );
    }
    if (!availableByPath.has(avatar.path)) availableByPath.set(avatar.path, { typedId, avatar });
  }
  const entriesByName = new Map<string, ZipEntry>();
  for (const entry of entries) {
    if (!entriesByName.has(entry.name)) entriesByName.set(entry.name, entry);
    if (entry.name === 'manifest.json') continue;
    if (availableByPath.has(entry.name)) continue;
    if (AVATAR_FILE_PATTERN.test(entry.name)) {
      issues.push(
        issue('archive-unreferenced-avatar', `zip:${entry.name}`, 'avatar file is not referenced by any author'),
      );
    } else {
      issues.push(
        issue('archive-unexpected-entry', `zip:${entry.name}`, 'entry is not manifest.json or a referenced avatar'),
      );
    }
  }
  for (const [path, { typedId, avatar }] of availableByPath) {
    const entry = entriesByName.get(path);
    if (entry === undefined) {
      issues.push(issue('archive-missing-avatar', `zip:${path}`, `missing avatar file for ${typedId}`));
      continue;
    }
    if (entry.data.length !== avatar.size) {
      issues.push(
        issue(
          'avatar-size-mismatch',
          `$.authors[${typedId}].avatar.size`,
          `declared ${avatar.size} bytes but the archive holds ${entry.data.length}`,
        ),
      );
    }
    if (sha256Hex(entry.data) !== avatar.sha256) {
      issues.push(
        issue(
          'avatar-content-hash-mismatch',
          `$.authors[${typedId}].avatar.sha256`,
          'SHA-256 of the stored bytes differs from the declared hash',
        ),
      );
    }
    const sniffed = sniffImageMediaType(entry.data);
    if (sniffed === undefined) {
      issues.push(
        issue(
          'avatar-unsupported-bytes',
          `zip:${path}`,
          'avatar bytes are not a JPEG, PNG, WebP or GIF image',
        ),
      );
    } else if (sniffed !== avatar.mediaType) {
      issues.push(
        issue(
          'avatar-media-type-mismatch',
          `$.authors[${typedId}].avatar.mediaType`,
          `declared ${avatar.mediaType} but the bytes are ${sniffed}`,
        ),
      );
    }
  }
}

/**
 * Validate already-decoded ZIP entries against the complete v2 contract.
 * An empty issue list means the bundle is accepted. Budget and unsafe-entry
 * enforcement belongs to the caller's bounded archive reader.
 */
export function validateBundleEntries(entries: readonly ZipEntry[]): ContractIssue[] {
  const issues: ContractIssue[] = [];
  const nameCounts = new Map<string, number>();
  for (const entry of entries) nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
  for (const [name, count] of nameCounts) {
    if (count > 1) {
      issues.push(issue('archive-duplicate-entry', `zip:${name}`, `entry appears ${count} times`));
    }
  }
  for (const entry of entries) {
    if (unsafeEntryName(entry.name)) {
      issues.push(issue('archive-unsafe-path', `zip:${entry.name}`, 'entry path is absolute, traversing or non-canonical'));
    }
    if (crc32(entry.data) !== entry.crc32) {
      issues.push(
        issue(
          'archive-crc-mismatch',
          `zip:${entry.name}`,
          `declared CRC-32 ${entry.crc32} differs from the uncompressed bytes`,
        ),
      );
    }
    if (entry.isSymlink) {
      issues.push(issue('archive-symlink-entry', `zip:${entry.name}`, 'symbolic links are not allowed'));
    } else if (entry.isDirectory) {
      issues.push(issue('archive-unexpected-entry', `zip:${entry.name}`, 'directory entries are not allowed'));
    } else if (entry.unixMode !== null && (entry.unixMode & 0o170000) !== 0o100000) {
      issues.push(
        issue('archive-unexpected-entry', `zip:${entry.name}`, 'only regular files are allowed'),
      );
    }
  }

  const manifestEntries = entries.filter((entry) => entry.name === 'manifest.json');
  if (manifestEntries.length === 0) {
    if (entries.some((entry) => entry.name.endsWith('/manifest.json'))) {
      issues.push(
        issue('archive-missing-root-manifest', 'zip:', 'manifest.json must be at the archive root'),
      );
    } else {
      issues.push(issue('archive-missing-manifest', 'zip:', 'manifest.json is missing'));
    }
    return issues;
  }
  const manifestEntry = manifestEntries[0];
  if (manifestEntry === undefined) return issues;

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(manifestEntry.data);
  } catch (error) {
    issues.push(issue('manifest-malformed-json', 'manifest.json', `manifest is not UTF-8: ${errorText(error)}`));
    return issues;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    issues.push(issue('manifest-malformed-json', 'manifest.json', `manifest is not JSON: ${errorText(error)}`));
    return issues;
  }
  if (!isPlainObject(parsed)) {
    issues.push(issue('manifest-schema-invalid', 'manifest.json', 'the manifest must be a JSON object'));
    return issues;
  }

  if (parsed['format'] !== 'telegram-history-bundle') {
    issues.push(
      issue(
        typeof parsed['format'] === 'string' ? 'unsupported-format' : 'manifest-schema-invalid',
        '$.format',
        'only the telegram-history-bundle format is supported',
      ),
    );
  }
  if (parsed['version'] !== 2) {
    issues.push(
      issue(
        typeof parsed['version'] === 'number' && Number.isInteger(parsed['version'])
          ? 'unsupported-version'
          : 'manifest-schema-invalid',
        '$.version',
        'v2 readers accept only integer version 2',
      ),
    );
  }
  const shapeErrors = validateManifestShape(parsed);
  if (shapeErrors.length > 0) {
    issues.push(issue('manifest-schema-invalid', '', shapeErrors.slice(0, 6).join('; ')));
    return issues;
  }

  const bundle = parsed as unknown as BundleManifest;
  validateArchiveAndSemantics(entries, bundle, issues);
  return issues;
}

/**
 * Validate one candidate bundle ZIP against the complete v2 contract.
 * An empty issue list means the bundle is accepted.
 */
export function validateBundle(bytes: Uint8Array): ContractIssue[] {
  let entries: ZipEntry[];
  try {
    entries = decodeZip(bytes);
  } catch (error) {
    return [issue('archive-malformed', '', errorText(error))];
  }
  return validateBundleEntries(entries);
}
