import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { Ajv2020 } from 'ajv/dist/2020.js';

import { telegramAuthorProfile, telegramClassify, telegramNormalize } from '../../../src/extensions/telegram.ts';
import type {
  TelegramChat,
  TelegramItem,
  TelegramMessage,
  TelegramPostSnapshot,
  TelegramUser,
} from '../../../src/extensions/telegram.ts';
import { siloItemId } from '../../../src/extension/interface.ts';
import type {
  AuthorAvatar,
  NormalizedItem,
  SiloIdentity,
} from '../../../src/extension/interface.ts';
import { decodeZip, encodeStoredZip } from '../../../src/extensions/telegram-history-bundle/archive.ts';
import {
  AVATAR_EXTENSION_BY_MEDIA_TYPE,
  crc32,
  sha256Hex,
  sniffImageMediaType,
} from '../../../src/extensions/telegram-history-bundle/integrity.ts';
import { renderCorpus } from '../../support/generators/render-corpus.ts';
import { validateBundle } from '../../../src/extensions/telegram-history-bundle/reference-validator.ts';
import type {
  AuthorFacts,
  BundleManifest,
  ChannelType,
  ContractCorpus,
  ManifestPost,
  PeerKind,
  ThreadMessage,
} from '../../../src/extensions/telegram-history-bundle/types.ts';

/**
 * Ticket #65: the shared, language-neutral `telegram-history-bundle/v2`
 * contract fixtures.
 *
 * This test is the checked-in self-validation of the corpus. It proves that
 * the artifacts are deterministic, that the valid ZIPs satisfy every
 * structural and semantic rule, that `expected.json` agrees with the existing
 * pure Telegram classification, normalization and author-presentation rules,
 * and that every documented invalid case violates its named contract rule.
 * No production import code participates.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT_DIR = join(HERE, '../../../contracts/telegram-history-bundle/v2');

const IDENTITY: SiloIdentity = {
  accountId: 'telegram:private:900000000',
  displayName: 'Synthetic Luigi',
  profileUrl: 'https://example.test/luigi',
};
const DIALOG_ID_BASE = 1_000_000_000_000;
const VALID_CATEGORIES = ['version', 'completeness', 'references', 'hashes', 'archive'] as const;

interface ExpectedCounts {
  readonly channelPosts: number;
  readonly threads: number;
  readonly threadMessages: number;
  readonly automaticForwardRoots: number;
  readonly directComments: number;
  readonly nestedReplies: number;
  readonly ignoredMessages: number;
  readonly authors: number;
  readonly avatarStates: {
    readonly available: number;
    readonly none: number;
    readonly unavailable: number;
  };
  readonly avatarFiles: number;
}

interface ExpectedAvatarMetadata {
  readonly state: 'available';
  readonly mediaType: string;
  readonly sha256: string;
  readonly size: number;
  readonly path: string;
}

interface ExpectedProfile {
  readonly displayName?: string;
  readonly handle?: string;
  readonly profileUrl?: string;
  readonly avatar?: ExpectedAvatarMetadata;
}

interface ExpectedNormalized {
  readonly authorIdentity: string;
  readonly authorNativeId?: string;
  readonly authorProfile?: ExpectedProfile;
  readonly channelKey?: string;
  readonly body: string;
  readonly siloPermalink: string;
  readonly publishedAt: number;
  readonly links: ReadonlyArray<{ readonly url: string; readonly role: string }>;
  readonly isPublic: boolean;
}

interface ExpectedObservation {
  readonly source: 'channel-post' | 'thread-message';
  readonly postId: number;
  readonly messageId?: number;
  readonly senderRef?: string;
  readonly authorIdentity?: string;
  readonly classification: 'silo-post' | 'in-reply-to' | null;
  readonly ignoredReason?: 'automatic-forward-root' | 'nested-reply';
  readonly siloItemId?: string;
  readonly normalized?: ExpectedNormalized;
}

interface ExpectedAvatar {
  readonly state: 'available' | 'none' | 'unavailable';
  readonly action: 'set-from-bundle' | 'preserve-existing';
  readonly mediaType?: string;
  readonly sha256?: string;
  readonly size?: number;
  readonly path?: string;
}

interface ExpectedAuthor {
  readonly typedId: string;
  readonly authorIdentity: string;
  readonly authorNativeId: string;
  readonly profile: {
    readonly displayName?: string;
    readonly handle?: string;
    readonly profileUrl?: string;
  };
  readonly avatar: ExpectedAvatar;
}

interface ExpectedFixture {
  readonly fixture: string;
  readonly counts: ExpectedCounts;
  readonly observations: readonly ExpectedObservation[];
  readonly authors: readonly ExpectedAuthor[];
}

function readJson<T>(relativePath: string): T {
  return JSON.parse(readFileSync(join(CONTRACT_DIR, relativePath), 'utf8')) as T;
}

function readBytes(relativePath: string): Uint8Array {
  return new Uint8Array(readFileSync(join(CONTRACT_DIR, relativePath)));
}

/**
 * Build a ZIP the way Go's archive/zip Writer streams non-raw entries: method
 * 8 (raw deflate), general-purpose bit 3 set, zero CRC and sizes in the local
 * header, a 16-byte data descriptor after the compressed data, and the true
 * CRC/sizes in the central directory.
 */
function encodeGoStyleDeflatedZip(
  entries: readonly { readonly name: string; readonly data: Uint8Array }[],
): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.data);
    const compressed = deflateRawSync(data);
    const checksum = crc32(data);
    const flags = 0x0008;
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x0021, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(0, 18);
    local.writeUInt32LE(0, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(checksum, 4);
    descriptor.writeUInt32LE(compressed.length, 8);
    descriptor.writeUInt32LE(data.length, 12);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    localParts.push(local, compressed, descriptor);
    centralParts.push(central);
    offset += local.length + compressed.length + descriptor.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return new Uint8Array(Buffer.concat([...localParts, centralDirectory, end]));
}

function parseTypedId(
  typedId: string,
): { readonly kind: PeerKind; readonly channelType?: ChannelType; readonly id: number } {
  const match = /^(?:(user|chat):([1-9][0-9]*)|channel:(megagroup|broadcast):([1-9][0-9]*))$/.exec(
    typedId,
  );
  assert.ok(match, `not a typed id: ${typedId}`);
  if (match[1] !== undefined) {
    return { kind: match[1] as 'user' | 'chat', id: Number(match[2]) };
  }
  return { kind: 'channel', channelType: match[3] as ChannelType, id: Number(match[4]) };
}

function dialogId(kind: PeerKind, rawId: number): number {
  if (kind === 'user') return rawId;
  if (kind === 'chat') return -rawId;
  return -(DIALOG_ID_BASE + rawId);
}

function dialogIdForPeer(typedId: string): number {
  const parsed = parseTypedId(typedId);
  return dialogId(parsed.kind, parsed.id);
}

function authorIdentityFor(
  kind: PeerKind,
  rawId: number,
  channelType?: ChannelType,
): string {
  return `telegram:${authorNativeIdFor(kind, rawId, channelType)}`;
}

function authorNativeIdFor(
  kind: PeerKind,
  rawId: number,
  channelType?: ChannelType,
): string {
  const dialog = dialogId(kind, rawId);
  if (kind === 'user') return `private:${dialog}`;
  if (kind === 'chat') return `group:${dialog}`;
  return channelType === 'megagroup' ? `supergroup:${dialog}` : `channel:${dialog}`;
}

function userObject(id: number, author: AuthorFacts): TelegramUser {
  return {
    id,
    ...(author.isBot === undefined ? {} : { is_bot: author.isBot }),
    ...(author.title === undefined ? {} : { first_name: author.title }),
    ...(author.username === undefined ? {} : { username: author.username }),
  };
}

function senderChatObject(
  kind: 'channel' | 'chat',
  id: number,
  author: AuthorFacts,
  channelType?: ChannelType,
): TelegramChat {
  return {
    id: dialogId(kind, id),
    type:
      kind === 'chat' ? 'group' : channelType === 'megagroup' ? 'supergroup' : 'channel',
    ...(author.title === undefined ? {} : { title: author.title }),
    ...(author.username === undefined ? {} : { username: author.username }),
  };
}

function postSnapshot(manifest: BundleManifest, post: ManifestPost): TelegramPostSnapshot {
  return {
    channelChatId: dialogIdForPeer(manifest.channel.peer),
    channelMessageId: post.id,
    ...(manifest.channel.username === undefined
      ? {}
      : { channelUsername: manifest.channel.username }),
    date: post.date,
    ...(post.text === undefined ? {} : { text: post.text }),
    ...(post.caption === undefined ? {} : { caption: post.caption }),
    ...(post.entities === undefined ? {} : { entities: post.entities }),
    ...(post.captionEntities === undefined ? {} : { captionEntities: post.captionEntities }),
  };
}

function discussionChat(manifest: BundleManifest): TelegramChat {
  assert.ok(manifest.discussion !== null, 'fixture needs a linked discussion');
  return {
    id: dialogIdForPeer(manifest.discussion.peer),
    type: 'supergroup',
    ...(manifest.discussion.title === undefined ? {} : { title: manifest.discussion.title }),
    ...(manifest.discussion.username === undefined
      ? {}
      : { username: manifest.discussion.username }),
  };
}

function messageFromThreadMessage(
  manifest: BundleManifest,
  message: ThreadMessage,
): TelegramMessage {
  const author = manifest.authors[message.senderRef];
  assert.ok(author, `missing sender ${message.senderRef}`);
  const sender = parseTypedId(message.senderRef);
  const from = sender.kind === 'user' ? userObject(sender.id, author) : undefined;
  const senderChat =
    sender.kind === 'user'
      ? undefined
      : senderChatObject(sender.kind, sender.id, author, sender.channelType);
  return {
    message_id: message.id,
    date: message.date,
    chat: discussionChat(manifest),
    ...(from === undefined ? {} : { from }),
    ...(senderChat === undefined ? {} : { sender_chat: senderChat }),
    ...(message.text === undefined ? {} : { text: message.text }),
    ...(message.caption === undefined ? {} : { caption: message.caption }),
    ...(message.entities === undefined ? {} : { entities: message.entities }),
    ...(message.captionEntities === undefined
      ? {}
      : { caption_entities: message.captionEntities }),
  };
}

function representativeMessageForAuthor(
  manifest: BundleManifest,
  senderRef: string,
): TelegramMessage {
  const author = manifest.authors[senderRef];
  assert.ok(author, `missing sender ${senderRef}`);
  const sender = parseTypedId(senderRef);
  return {
    message_id: 1,
    date: 0,
    chat: { id: manifest.discussion === null ? -1 : dialogIdForPeer(manifest.discussion.peer), type: 'supergroup' },
    ...(sender.kind === 'user'
      ? { from: userObject(sender.id, author) }
      : { sender_chat: senderChatObject(sender.kind, sender.id, author, sender.channelType) }),
    text: 'profile representative',
  };
}

function expectedNormalizedFrom(
  actual: NormalizedItem,
  manifestAuthor: AuthorFacts | undefined,
): ExpectedNormalized {
  const profile = actual.authorProfile;
  let expectedProfile: ExpectedProfile | undefined;
  if (profile !== undefined) {
    const avatarMetadata: ExpectedAvatarMetadata | undefined =
      manifestAuthor?.avatar.state === 'available'
        ? {
            state: 'available',
            mediaType: manifestAuthor.avatar.mediaType,
            sha256: manifestAuthor.avatar.sha256,
            size: manifestAuthor.avatar.size,
            path: manifestAuthor.avatar.path,
          }
        : undefined;
    expectedProfile = {
      ...(profile.displayName === undefined ? {} : { displayName: profile.displayName }),
      ...(profile.handle === undefined ? {} : { handle: profile.handle }),
      ...(profile.profileUrl === undefined ? {} : { profileUrl: profile.profileUrl }),
      ...(avatarMetadata === undefined ? {} : { avatar: avatarMetadata }),
    };
  }
  return {
    authorIdentity: actual.authorIdentity,
    ...(actual.authorNativeId === undefined ? {} : { authorNativeId: actual.authorNativeId }),
    ...(expectedProfile === undefined ? {} : { authorProfile: expectedProfile }),
    ...(actual.channelKey === undefined ? {} : { channelKey: actual.channelKey }),
    body: actual.body,
    siloPermalink: actual.siloPermalink ?? '',
    publishedAt: Math.floor(actual.publishedAt.getTime() / 1_000),
    links: actual.links.map((link) => ({ url: link.url, role: link.role })),
    isPublic: actual.isPublic,
  };
}

function expectedCountsFor(manifest: BundleManifest): ExpectedCounts {
  let automaticForwardRoots = 0;
  let directComments = 0;
  let nestedReplies = 0;
  let threadMessages = 0;
  for (const thread of manifest.threads) {
    for (const message of thread.messages) {
      threadMessages += 1;
      if (message.id === thread.rootMessageId) {
        automaticForwardRoots += 1;
      } else if (message.replyToMessageId === thread.rootMessageId) {
        directComments += 1;
      } else {
        nestedReplies += 1;
      }
    }
  }
  const authors = Object.values(manifest.authors);
  const availablePaths = new Set<string>();
  for (const author of authors) {
    if (author.avatar.state === 'available') availablePaths.add(author.avatar.path);
  }
  return {
    channelPosts: manifest.posts.length,
    threads: manifest.threads.length,
    threadMessages,
    automaticForwardRoots,
    directComments,
    nestedReplies,
    ignoredMessages: automaticForwardRoots + nestedReplies,
    authors: authors.length,
    avatarStates: {
      available: authors.filter((author) => author.avatar.state === 'available').length,
      none: authors.filter((author) => author.avatar.state === 'none').length,
      unavailable: authors.filter((author) => author.avatar.state === 'unavailable').length,
    },
    avatarFiles: availablePaths.size,
  };
}

function loadCorpus(): ContractCorpus {
  return readJson<ContractCorpus>('corpus.json');
}

test('corpus index covers valid fixtures and all five invalid categories', () => {
  const corpus = loadCorpus();
  assert.equal(corpus.contract, 'telegram-history-bundle/v2');
  assert.equal(corpus.schema, 'manifest.schema.json');
  assert.ok(existsSync(join(CONTRACT_DIR, corpus.schema)));
  assert.deepEqual(
    corpus.valid.map((fixture) => fixture.name),
    ['complete-public-channel', 'bounded-private-channel', 'empty-complete-snapshot'],
  );
  for (const fixture of corpus.valid) {
    for (const relative of [fixture.bundle, fixture.manifest, fixture.expected]) {
      assert.ok(existsSync(join(CONTRACT_DIR, relative)), `missing ${relative}`);
    }
  }
  const names = new Set<string>();
  for (const invalid of corpus.invalid) {
    assert.ok(!names.has(invalid.name), `duplicate invalid case ${invalid.name}`);
    names.add(invalid.name);
    assert.equal(invalid.expectedStatus, 400, `${invalid.name} must expect the malformed/incomplete status`);
    assert.ok(invalid.description.trim().length > 0, `${invalid.name} needs a description`);
    assert.ok(existsSync(join(CONTRACT_DIR, invalid.bundle)), `missing ${invalid.bundle}`);
    assert.ok(
      corpus.valid.some((fixture) => fixture.name === invalid.base),
      `${invalid.name} names an unknown base fixture`,
    );
  }
  const categories = new Set(corpus.invalid.map((invalid) => invalid.category));
  for (const category of VALID_CATEGORIES) {
    assert.ok(categories.has(category), `no invalid case covers ${category}`);
  }
});

test('checked-in ZIP artifacts are byte-for-byte deterministic', () => {
  const corpus = loadCorpus();
  const rendered = renderCorpus(CONTRACT_DIR);
  const listed = [
    ...corpus.valid.map((fixture) => fixture.bundle),
    ...corpus.invalid.map((invalid) => invalid.bundle),
  ];
  assert.equal(rendered.size, listed.length);
  for (const relative of listed) {
    const expected = rendered.get(relative);
    assert.ok(expected, `renderer did not produce ${relative}`);
    assert.ok(existsSync(join(CONTRACT_DIR, relative)), `missing ${relative}`);
    assert.deepEqual(
      Buffer.from(readBytes(relative)),
      Buffer.from(expected),
      `${relative} differs from the deterministic renderer`,
    );
  }
  for (const fixture of corpus.valid) {
    const directory = join(CONTRACT_DIR, 'valid', fixture.name);
    assert.deepEqual(readdirSync(directory).sort(), ['bundle.zip', 'expected.json', 'manifest.json']);
  }
  const invalidDirectory = join(CONTRACT_DIR, 'invalid');
  assert.deepEqual(
    readdirSync(invalidDirectory).sort(),
    corpus.invalid.map((invalid) => `${invalid.name}.zip`).sort(),
  );
});

test('every valid fixture passes self-contained contract validation', () => {
  const corpus = loadCorpus();
  for (const fixture of corpus.valid) {
    const bytes = readBytes(fixture.bundle);
    assert.deepEqual(validateBundle(bytes), [], `${fixture.name} must be valid`);
    const manifestBytes = decodeZip(bytes).find((entry) => entry.name === 'manifest.json')?.data;
    assert.ok(manifestBytes, `${fixture.name} must have a root manifest`);
    assert.deepEqual(
      Buffer.from(manifestBytes),
      Buffer.from(readBytes(fixture.manifest)),
      `${fixture.name} ZIP manifest must match the readable manifest`,
    );
    const manifest = readJson<BundleManifest>(fixture.manifest);
    assert.equal(manifest.format, 'telegram-history-bundle');
    assert.equal(manifest.version, 2);
    assert.equal(manifest.range.coverage.complete, true);
    assert.equal(manifest.posts.length, manifest.threads.length);
  }
});

test('valid archives hold only the root manifest and referenced content-addressed avatars', () => {
  const corpus = loadCorpus();
  for (const fixture of corpus.valid) {
    const manifest = readJson<BundleManifest>(fixture.manifest);
    const expected = readJson<ExpectedFixture>(fixture.expected);
    const entries = decodeZip(readBytes(fixture.bundle));
    const names = entries.map((entry) => entry.name);
    assert.deepEqual(names, [...names].sort(), `${fixture.name} entries must be sorted`);
    assert.equal(new Set(names).size, names.length);
    const referenced = new Set<string>(['manifest.json']);
    for (const author of Object.values(manifest.authors)) {
      if (author.avatar.state !== 'available') continue;
      const { mediaType, sha256, size, path } = author.avatar;
      assert.match(sha256, /^[0-9a-f]{64}$/);
      const extension = AVATAR_EXTENSION_BY_MEDIA_TYPE[mediaType];
      assert.ok(extension, `unexpected media type ${mediaType}`);
      assert.equal(path, `avatars/${sha256}.${extension}`);
      referenced.add(path);
      const entry = entries.find((candidate) => candidate.name === path);
      assert.ok(entry, `${fixture.name} is missing ${path}`);
      assert.equal(entry.method, 0);
      assert.equal(entry.data.length, size);
      assert.equal(sha256Hex(entry.data), sha256);
      assert.equal(sniffImageMediaType(entry.data), mediaType);
    }
    assert.deepEqual([...referenced].sort(), [...names].sort());
    assert.equal(new Set([...referenced].filter((name) => name !== 'manifest.json')).size, expected.counts.avatarFiles);
    const sharedPaths = Object.values(manifest.authors)
      .flatMap((author) => (author.avatar.state === 'available' ? [author.avatar.path] : []))
      .filter((path, index, all) => all.indexOf(path) !== index);
    if (fixture.name === 'complete-public-channel') {
      assert.ok(sharedPaths.length > 0, 'the main fixture must share avatar bytes across authors');
    }
  }
});

test('a deflated ZIP with data descriptors in Go archive/zip layout is accepted', () => {
  const corpus = loadCorpus();
  const fixture = corpus.valid.find((candidate) => candidate.name === 'complete-public-channel');
  assert.ok(fixture);
  const entries = decodeZip(readBytes(fixture.bundle)).map((entry) => ({
    name: entry.name,
    data: entry.data,
  }));
  const goStyleZip = encodeGoStyleDeflatedZip(entries);
  const decoded = decodeZip(goStyleZip);
  assert.deepEqual(
    decoded.map((entry) => entry.name),
    entries.map((entry) => entry.name),
  );
  decoded.forEach((entry, index) => {
    assert.equal(entry.method, 8, 'the Go-style fixture must really be deflated');
    assert.deepEqual(
      Buffer.from(entry.data),
      Buffer.from(entries[index]?.data ?? new Uint8Array()),
    );
  });
  assert.deepEqual(validateBundle(goStyleZip), []);
});

test('expected outcomes agree with the manifest and the existing Telegram rules', () => {
  const corpus = loadCorpus();
  for (const fixture of corpus.valid) {
    const manifest = readJson<BundleManifest>(fixture.manifest);
    const expected = readJson<ExpectedFixture>(fixture.expected);
    assert.equal(expected.fixture, fixture.name);
    assert.deepEqual(expected.counts, expectedCountsFor(manifest));
    const entries = new Map(
      decodeZip(readBytes(fixture.bundle)).map((entry) => [entry.name, entry.data] as const),
    );
    const observations = new Map<string, ExpectedObservation>();
    for (const observation of expected.observations) {
      const key =
        observation.source === 'channel-post'
          ? `post:${observation.postId}`
          : `message:${observation.postId}:${observation.messageId}`;
      assert.ok(!observations.has(key), `${fixture.name} repeats observation ${key}`);
      observations.set(key, observation);
    }
    let consumed = 0;
    for (const thread of manifest.threads) {
      const post = manifest.posts.find((candidate) => candidate.id === thread.postId);
      assert.ok(post, `${fixture.name} thread ${thread.postId} has no post`);
      const snapshot = postSnapshot(manifest, post);
      const postObservation = observations.get(`post:${post.id}`);
      assert.ok(postObservation, `${fixture.name} lacks expected post ${post.id}`);
      consumed += 1;
      assert.equal(postObservation.source, 'channel-post');
      assert.equal(postObservation.classification, 'silo-post');
      const postItem: TelegramItem = { kind: 'channel-post', post: snapshot };
      assert.equal(telegramClassify(postItem, IDENTITY), 'silo-post');
      assert.equal(
        postObservation.siloItemId,
        siloItemId(`channel-post:${dialogId('channel', parseTypedId(manifest.channel.peer).id)}:${post.id}`),
      );
      assert.deepEqual(
        expectedNormalizedFrom(telegramNormalize(postItem, IDENTITY), undefined),
        postObservation.normalized,
      );

      for (const threadMessage of thread.messages) {
        const observation = observations.get(`message:${thread.postId}:${threadMessage.id}`);
        assert.ok(observation, `${fixture.name} lacks expected message ${threadMessage.id}`);
        consumed += 1;
        const sender = parseTypedId(threadMessage.senderRef);
        assert.equal(observation.source, 'thread-message');
        assert.equal(observation.postId, thread.postId);
        assert.equal(observation.messageId, threadMessage.id);
        assert.equal(observation.senderRef, threadMessage.senderRef);
        assert.equal(
          observation.authorIdentity,
          authorIdentityFor(sender.kind, sender.id, sender.channelType),
        );
        if (threadMessage.id === thread.rootMessageId) {
          assert.equal(observation.classification, null);
          assert.equal(observation.ignoredReason, 'automatic-forward-root');
          assert.equal(observation.siloItemId, undefined);
          assert.equal(observation.normalized, undefined);
          continue;
        }
        const author = manifest.authors[threadMessage.senderRef];
        assert.ok(author, `${fixture.name} has a message sender outside authors`);
        const message = messageFromThreadMessage(manifest, threadMessage);
        const avatar: AuthorAvatar | undefined =
          author.avatar.state === 'available'
            ? {
                kind: 'bytes',
                bytes: entries.get(author.avatar.path) as Uint8Array,
                mediaType: author.avatar.mediaType,
              }
            : undefined;
        const direct = threadMessage.replyToMessageId === thread.rootMessageId;
        const item: TelegramItem = {
          kind: 'comment',
          message,
          subject: snapshot,
          direct,
          ...(avatar === undefined ? {} : { avatar }),
        };
        const classification = telegramClassify(item, IDENTITY);
        assert.equal(observation.classification, classification);
        if (!direct) {
          assert.equal(classification, null);
          assert.equal(observation.ignoredReason, 'nested-reply');
          assert.equal(observation.siloItemId, undefined);
          assert.equal(observation.normalized, undefined);
          continue;
        }
        assert.equal(classification, 'in-reply-to');
        assert.equal(observation.ignoredReason, undefined);
        assert.equal(
          observation.siloItemId,
          siloItemId(
            `comment:${dialogId(
              'channel',
              manifest.discussion === null ? 0 : parseTypedId(manifest.discussion.peer).id,
            )}:${threadMessage.id}`,
          ),
        );
        const normalized = telegramNormalize(item, IDENTITY);
        if (author.avatar.state === 'available') {
          assert.equal(normalized.authorProfile?.avatar?.kind, 'bytes');
          if (normalized.authorProfile?.avatar?.kind === 'bytes') {
            assert.equal(sha256Hex(normalized.authorProfile.avatar.bytes), author.avatar.sha256);
            assert.equal(normalized.authorProfile.avatar.bytes.length, author.avatar.size);
            assert.equal(normalized.authorProfile.avatar.mediaType, author.avatar.mediaType);
          }
        } else {
          assert.equal(normalized.authorProfile?.avatar, undefined);
        }
        assert.deepEqual(expectedNormalizedFrom(normalized, author), observation.normalized);
      }
    }
    assert.equal(consumed, expected.observations.length);

    const expectedAuthors = new Map(expected.authors.map((author) => [author.typedId, author] as const));
    assert.equal(expectedAuthors.size, Object.keys(manifest.authors).length);
    for (const [typedId, author] of Object.entries(manifest.authors)) {
      const expectedAuthor = expectedAuthors.get(typedId);
      assert.ok(expectedAuthor, `${fixture.name} lacks expected author ${typedId}`);
      const parsed = parseTypedId(typedId);
      assert.equal(
        expectedAuthor.authorIdentity,
        authorIdentityFor(parsed.kind, parsed.id, parsed.channelType),
      );
      assert.equal(
        expectedAuthor.authorNativeId,
        authorNativeIdFor(parsed.kind, parsed.id, parsed.channelType),
      );
      const profile = telegramAuthorProfile(representativeMessageForAuthor(manifest, typedId));
      assert.deepEqual(profile, expectedAuthor.profile);
      assert.equal('avatar' in profile, false);
      if (author.avatar.state === 'available') {
        assert.deepEqual(expectedAuthor.avatar, {
          state: 'available',
          action: 'set-from-bundle',
          mediaType: author.avatar.mediaType,
          sha256: author.avatar.sha256,
          size: author.avatar.size,
          path: author.avatar.path,
        });
      } else {
        assert.deepEqual(expectedAuthor.avatar, {
          state: author.avatar.state,
          action: 'preserve-existing',
        });
      }
    }
  }
});

test('the caption comment keeps its caption-derived in-body link', () => {
  const expected = readJson<ExpectedFixture>('valid/complete-public-channel/expected.json');
  const observation = expected.observations.find(
    (candidate) => candidate.source === 'thread-message' && candidate.messageId === 74,
  );
  assert.ok(observation?.normalized);
  assert.deepEqual(observation.normalized.links, [
    { url: 'https://t.me/synthetic_channel/401', role: 'reply-to' },
    { url: 'https://example.test/notes/401', role: 'in-body' },
    { url: 'https://example.test/launch?from=post', role: 'in-body' },
    { url: 'https://example.test/caption/74', role: 'in-body' },
  ]);
});

test('the valid corpus exercises every accepted classification, sender, content and avatar fact', () => {
  const corpus = loadCorpus();
  const classifications = new Set<string>();
  const ignoredReasons = new Set<string>();
  const senderKinds = new Set<string>();
  const channelTypes = new Set<string>();
  const entityTypes = new Set<string>();
  const avatarStates = new Set<string>();
  const avatarUsersByPath = new Map<string, number>();
  let captionFacts = 0;
  let editedFacts = 0;
  let mediaOnlyDirectComments = 0;
  let publicPermalinks = 0;
  let privatePermalinks = 0;
  let replyToLinks = 0;
  let boundedCoverage = 0;
  let unboundedCoverage = 0;
  let differingPostAndRootIds = 0;
  for (const fixture of corpus.valid) {
    const manifest = readJson<BundleManifest>(fixture.manifest);
    const expected = readJson<ExpectedFixture>(fixture.expected);
    assert.equal(manifest.range.coverage.complete, true);
    if (manifest.discussion !== null) {
      assert.equal(parseTypedId(manifest.discussion.peer).channelType, 'megagroup');
    }
    if (manifest.range.requested.since === null && manifest.range.requested.minPostId === null) {
      unboundedCoverage += 1;
    } else {
      boundedCoverage += 1;
    }
    for (const thread of manifest.threads) {
      assert.ok(
        thread.messages.some((message) => message.replyToMessageId === thread.rootMessageId),
      );
      if (thread.postId !== thread.rootMessageId) differingPostAndRootIds += 1;
      for (const message of thread.messages) {
        const sender = parseTypedId(message.senderRef);
        senderKinds.add(sender.kind);
        if (sender.channelType !== undefined) channelTypes.add(sender.channelType);
        for (const entity of [...(message.entities ?? []), ...(message.captionEntities ?? [])]) {
          entityTypes.add(entity.type);
        }
        if (message.caption !== undefined) captionFacts += 1;
        if (message.editedAt !== undefined) editedFacts += 1;
      }
    }
    for (const post of manifest.posts) {
      for (const entity of [...(post.entities ?? []), ...(post.captionEntities ?? [])]) {
        entityTypes.add(entity.type);
      }
      if (post.caption !== undefined) captionFacts += 1;
    }
    for (const [typedId, author] of Object.entries(manifest.authors)) {
      const parsedAuthor = parseTypedId(typedId);
      senderKinds.add(parsedAuthor.kind);
      if (parsedAuthor.channelType !== undefined) channelTypes.add(parsedAuthor.channelType);
      avatarStates.add(author.avatar.state);
      if (author.avatar.state === 'available') {
        avatarUsersByPath.set(
          author.avatar.path,
          (avatarUsersByPath.get(author.avatar.path) ?? 0) + 1,
        );
      }
    }
    for (const observation of expected.observations) {
      classifications.add(String(observation.classification));
      if (observation.ignoredReason !== undefined) ignoredReasons.add(observation.ignoredReason);
      const normalized = observation.normalized;
      if (normalized === undefined) continue;
      if (normalized.siloPermalink.startsWith('https://t.me/c/')) privatePermalinks += 1;
      else if (normalized.siloPermalink.startsWith('https://t.me/')) publicPermalinks += 1;
      for (const link of normalized.links) {
        if (link.role === 'reply-to') replyToLinks += 1;
      }
      if (observation.classification === 'in-reply-to' && normalized.body === '') {
        mediaOnlyDirectComments += 1;
      }
    }
  }
  assert.deepEqual([...classifications].sort(), ['in-reply-to', 'null', 'silo-post']);
  assert.deepEqual([...ignoredReasons].sort(), ['automatic-forward-root', 'nested-reply']);
  assert.deepEqual([...senderKinds].sort(), ['channel', 'chat', 'user']);
  assert.deepEqual([...channelTypes].sort(), ['broadcast', 'megagroup']);
  for (const entityType of ['bold', 'url', 'text_link']) {
    assert.ok(entityTypes.has(entityType), `no fixture uses a ${entityType} entity`);
  }
  assert.deepEqual([...avatarStates].sort(), ['available', 'none', 'unavailable']);
  assert.ok([...avatarUsersByPath.values()].some((count) => count > 1), 'no shared avatar bytes');
  assert.ok(captionFacts > 0);
  assert.ok(editedFacts > 0);
  assert.ok(mediaOnlyDirectComments > 0);
  assert.ok(publicPermalinks > 0);
  assert.ok(privatePermalinks > 0);
  assert.ok(replyToLinks > 0);
  assert.ok(boundedCoverage > 0);
  assert.ok(unboundedCoverage > 0);
  assert.ok(differingPostAndRootIds > 0);
});

test('every invalid fixture is rejected with its documented language-neutral violation', () => {
  const corpus = loadCorpus();
  for (const invalid of corpus.invalid) {
    const issues = validateBundle(readBytes(invalid.bundle));
    assert.ok(issues.length > 0, `${invalid.name} was accepted`);
    assert.ok(
      issues.some((issue) => issue.code === invalid.violation),
      `${invalid.name} should report ${invalid.violation}; got ${issues
        .map((issue) => issue.code)
        .join(', ')}`,
    );
  }
});

test('the JSON Schema and reference validator agree on structural acceptance and rejection', () => {
  const schema = readJson<Record<string, unknown>>('manifest.schema.json');
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const validate = ajv.compile(schema);
  const corpus = loadCorpus();
  for (const fixture of corpus.valid) {
    assert.equal(
      validate(readJson<BundleManifest>(fixture.manifest)),
      true,
      `${fixture.name} must satisfy the JSON Schema: ${JSON.stringify(validate.errors)}`,
    );
  }
  const referenceSchemaCodes = new Set([
    'manifest-schema-invalid',
    'unsupported-version',
    'unsupported-format',
    'incomplete-coverage',
  ]);
  let checked = 0;
  for (const invalid of corpus.invalid) {
    let parsedManifest: unknown;
    try {
      const manifestEntry = decodeZip(readBytes(invalid.bundle)).find(
        (entry) => entry.name === 'manifest.json',
      );
      if (manifestEntry === undefined) continue;
      parsedManifest = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(manifestEntry.data),
      ) as unknown;
    } catch {
      continue;
    }
    const schemaAccepts = Boolean(validate(parsedManifest));
    const issues = validateBundle(readBytes(invalid.bundle));
    const referenceRejectsStructurally = issues.some((issue) =>
      referenceSchemaCodes.has(issue.code),
    );
    assert.equal(
      schemaAccepts,
      !referenceRejectsStructurally,
      `${invalid.name}: schemaAccepts=${String(schemaAccepts)}; reference codes=${issues
        .map((issue) => issue.code)
        .join(', ')}`,
    );
    checked += 1;
  }
  assert.ok(checked >= 20, 'the schema agreement check must see the manifest-bearing invalid cases');
  for (const name of [
    'version-1',
    'version-future',
    'format-unknown',
    'version-string',
    'bare-channel-peer',
    'malformed-peer-id',
    'misplaced-subtype-token',
    'channel-broadcast-raw-id-overflow',
    'channel-megagroup-raw-id-overflow',
    'exporter-account-not-user',
    'channel-peer-not-broadcast',
    'discussion-peer-not-megagroup',
    'incomplete-coverage',
    'manifest-invalid-shape',
    'author-missing-title',
    'isbot-on-channel-author',
  ]) {
    const invalid = corpus.invalid.find((candidate) => candidate.name === name);
    assert.ok(invalid, `missing invalid case ${name}`);
    const manifestEntry = decodeZip(readBytes(invalid.bundle)).find(
      (entry) => entry.name === 'manifest.json',
    );
    assert.ok(manifestEntry);
    const parsedManifest = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(manifestEntry.data),
    ) as unknown;
    assert.equal(validate(parsedManifest), false, `schema-only consumers must reject ${name}`);
  }
});

test('channel raw ids at the JSON-safe dialog-id boundary validate and one above is rejected', () => {
  const schema = readJson<Record<string, unknown>>('manifest.schema.json');
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const validate = ajv.compile(schema);
  const corpus = loadCorpus();
  const fixture = corpus.valid.find((candidate) => candidate.name === 'complete-public-channel');
  assert.ok(fixture);
  const manifest = readJson<BundleManifest>(fixture.manifest);
  const bytes = readBytes(fixture.bundle);
  const entries = decodeZip(bytes);
  const maxRawId = '9006199254740991';
  const overflowRawId = '9006199254740992';
  const replacePeer = (from: string, to: string): BundleManifest =>
    JSON.parse(JSON.stringify(manifest).replaceAll(from, to)) as BundleManifest;
  const archiveFor = (rewritten: BundleManifest): Uint8Array =>
    encodeStoredZip(
      entries.map((entry) =>
        entry.name === 'manifest.json'
          ? { name: entry.name, data: new TextEncoder().encode(JSON.stringify(rewritten)) }
          : { name: entry.name, data: entry.data },
      ),
    );

  for (const [from, prefix] of [
    ['channel:broadcast:2000000001', 'channel:broadcast:'],
    ['channel:megagroup:2000000002', 'channel:megagroup:'],
  ] as const) {
    const atBoundary = replacePeer(from, `${prefix}${maxRawId}`);
    assert.equal(
      validate(atBoundary),
      true,
      `the schema must accept ${prefix}${maxRawId}: ${JSON.stringify(validate.errors)}`,
    );
    assert.deepEqual(
      validateBundle(archiveFor(atBoundary)),
      [],
      `the reference validator must accept ${prefix}${maxRawId}`,
    );

    const overflow = replacePeer(from, `${prefix}${overflowRawId}`);
    assert.equal(validate(overflow), false, `the schema must reject ${prefix}${overflowRawId}`);
    const issues = validateBundle(archiveFor(overflow));
    assert.ok(
      issues.some((issue) => issue.code === 'manifest-schema-invalid'),
      `${prefix}${overflowRawId} must report manifest-schema-invalid; got ${issues
        .map((issue) => issue.code)
        .join(', ')}`,
    );
  }
});

test('the manifest JSON Schema is a closed draft 2020-12 contract', () => {
  const schema = readJson<Record<string, unknown>>('manifest.schema.json');
  assert.equal(schema['$schema'], 'https://json-schema.org/draft/2020-12/schema');
  const walk = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${path}/${index}`));
      return;
    }
    if (node === null || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (record['type'] === 'object') {
      assert.ok(
        record['additionalProperties'] !== undefined,
        `${path} must declare additionalProperties`,
      );
      if (record['properties'] !== undefined) {
        assert.equal(record['additionalProperties'], false, `${path} must be closed`);
      }
    }
    for (const [key, value] of Object.entries(record)) {
      walk(value, `${path}/${key}`);
    }
  };
  walk(schema, '#');
  assert.ok(existsSync(join(CONTRACT_DIR, 'README.md')));
});
