import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

import { telegramClassify, telegramNormalize } from '../../src/extensions/telegram.ts';
import type { TelegramItem } from '../../src/extensions/telegram.ts';
import { siloItemId } from '../../src/extension/interface.ts';
import type { NormalizedItem, SiloIdentity } from '../../src/extension/interface.ts';
import { decodeZip, encodeStoredZip } from '../../src/extensions/telegram-history-bundle/archive.ts';
import { crc32, sha256Hex } from '../../src/extensions/telegram-history-bundle/integrity.ts';
import type {
  AuthorFacts,
  BundleManifest,
  ContractCorpus,
  InvalidCaseRef,
} from '../../src/extensions/telegram-history-bundle/types.ts';
import {
  TelegramHistoryBundleError,
  parseTelegramHistoryBundle,
  previewTelegramHistoryImport,
  telegramHistoryAuthorIdentity,
  telegramHistoryAuthorNativeId,
  telegramHistoryDialogId,
  telegramHistoryObservations,
} from '../../src/extensions/telegram-history.ts';
import type { TelegramHistoryPlanContext } from '../../src/extensions/telegram-history.ts';

/**
 * Issue #56: the production Telegram history bundle adapter.
 *
 * These tests consume the shared `contracts/telegram-history-bundle/v2`
 * corpus from the consumer side: parse the ZIP, convert the manifest into
 * `Fetched<TelegramItem>` values, and let the existing pure Telegram rules
 * classify and normalize them exactly like the accepted fixtures.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT_DIR = join(HERE, '../../contracts/telegram-history-bundle/v2');
const IDENTITY: SiloIdentity = {
  accountId: 'telegram:private:900000000',
  displayName: 'Synthetic Luigi',
  profileUrl: 'https://example.test/luigi',
};
const MAX_COMPRESSED = 64 * 1024 * 1024;
const MAX_MANIFEST = 64 * 1024 * 1024;
const MAX_AVATAR = 1024 * 1024;
const MAX_ENTRIES = 10_000;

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

interface ExpectedFixture {
  readonly fixture: string;
  readonly counts: ExpectedCounts;
  readonly observations: readonly ExpectedObservation[];
}

function readJson<T>(relativePath: string): T {
  return JSON.parse(readFileSync(join(CONTRACT_DIR, relativePath), 'utf8')) as T;
}

function readBytes(relativePath: string): Uint8Array {
  return new Uint8Array(readFileSync(join(CONTRACT_DIR, relativePath)));
}

function dialogIdForPeer(typedId: string): number {
  if (typedId.startsWith('user:')) return Number(typedId.slice('user:'.length));
  if (typedId.startsWith('chat:')) return -Number(typedId.slice('chat:'.length));
  const rawId = Number(typedId.slice(typedId.lastIndexOf(':') + 1));
  return -(1_000_000_000_000 + rawId);
}

/** Build a Go archive/zip style streamed deflated archive with data descriptors. */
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

function effectiveAuthorIdentity(item: Extract<TelegramItem, { kind: 'comment' }>): string {
  const sender = item.message.sender_chat;
  if (sender !== undefined) {
    return `telegram:${sender.type}:${sender.id}`;
  }
  return `telegram:private:${item.message.from?.id}`;
}

function previewContext(
  overrides: Partial<TelegramHistoryPlanContext> = {},
): TelegramHistoryPlanContext {
  return {
    interactionExists: () => false,
    isBlocked: () => false,
    countTargets: () => 1,
    ...overrides,
  };
}

interface CentralPatch {
  readonly name: string;
  readonly uncompressedSize: number;
}

/** Patch only central-directory declared sizes so budget checks can be exercised cheaply. */
function patchCentralSizes(zip: Uint8Array, patches: readonly CentralPatch[]): Uint8Array {
  const bytes = Buffer.from(zip);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  const minimum = Math.max(0, bytes.length - 22 - 0xffff);
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      end = offset;
      break;
    }
  }
  assert.ok(end >= 0, 'zip has an EOCD');
  const total = view.getUint16(end + 10, true);
  let offset = view.getUint32(end + 16, true);
  const remaining = [...patches];
  for (let index = 0; index < total; index += 1) {
    assert.equal(view.getUint32(offset, true), 0x02014b50);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const match = remaining.findIndex((patch) => patch.name === name);
    if (match !== -1) {
      const patch = remaining.splice(match, 1)[0];
      assert.ok(patch !== undefined);
      view.setUint32(offset + 24, patch.uncompressedSize, true);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  assert.deepEqual(remaining, [], 'every central patch matched an entry');
  return new Uint8Array(bytes);
}

function expectBundleError(
  run: () => unknown,
  statusCode: 400 | 413,
  code: string,
): TelegramHistoryBundleError {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof TelegramHistoryBundleError, `expected a bundle error, got ${String(thrown)}`);
  assert.equal(thrown.statusCode, statusCode);
  assert.ok(
    thrown.issues.some((issue) => issue.code === code),
    `expected issue ${code}; got ${thrown.issues.map((issue) => issue.code).join(', ')}`,
  );
  assert.ok(thrown.message.includes(code), 'the public error message names the failing code');
  return thrown;
}

test('v2 typed ids convert to Bot API dialog ids and the shared typed author keys', () => {
  assert.equal(telegramHistoryDialogId('user:510000001'), 510_000_001);
  assert.equal(telegramHistoryDialogId('channel:broadcast:2000000001'), -1_002_000_000_001);
  assert.equal(telegramHistoryDialogId('channel:megagroup:2000000002'), -1_002_000_000_002);
  assert.equal(telegramHistoryDialogId('chat:2000000003'), -2_000_000_003);

  assert.equal(telegramHistoryAuthorIdentity('user:510000001'), 'telegram:private:510000001');
  assert.equal(
    telegramHistoryAuthorIdentity('channel:broadcast:2000000001'),
    'telegram:channel:-1002000000001',
  );
  assert.equal(
    telegramHistoryAuthorIdentity('channel:megagroup:2000000002'),
    'telegram:supergroup:-1002000000002',
  );
  assert.equal(
    telegramHistoryAuthorIdentity('chat:2000000003'),
    'telegram:group:-2000000003',
  );

  assert.equal(telegramHistoryAuthorNativeId('user:510000001'), 'private:510000001');
  assert.equal(
    telegramHistoryAuthorNativeId('channel:broadcast:2000000001'),
    'channel:-1002000000001',
  );
  assert.equal(
    telegramHistoryAuthorNativeId('channel:megagroup:2000000002'),
    'supergroup:-1002000000002',
  );
  assert.equal(telegramHistoryAuthorNativeId('chat:2000000003'), 'group:-2000000003');

  for (const malformed of [
    'channel:2000000001',
    'chat:supergroup:2000000002',
    'chat:basic:2000000003',
    'channel:megagroup:0',
    'channel:broadcast:abc',
    'channel:megagroup:2000000002:extra',
    'user:0',
    'user:-1',
    'channel:abc',
    '',
  ]) {
    assert.throws(() => telegramHistoryDialogId(malformed), /typed peer id/, malformed);
  }
});

test('channel raw ids at the JSON-safe dialog-id boundary import and one above is a 400 contract error', () => {
  const corpus = readJson<ContractCorpus>('corpus.json');
  const fixture = corpus.valid.find((candidate) => candidate.name === 'complete-public-channel');
  assert.ok(fixture !== undefined);
  const original = parseTelegramHistoryBundle(readBytes(fixture.bundle));
  const entries = decodeZip(readBytes(fixture.bundle));
  const boundaryRawId = 9006199254740991;
  const overflowRawId = 9006199254740992;
  assert.equal(telegramHistoryDialogId(`channel:broadcast:${boundaryRawId}`), -9007199254740991);
  assert.ok(Number.isSafeInteger(telegramHistoryDialogId(`channel:megagroup:${boundaryRawId}`)));
  assert.equal(
    telegramHistoryAuthorNativeId(`channel:broadcast:${boundaryRawId}`),
    'channel:-9007199254740991',
  );
  assert.equal(
    telegramHistoryAuthorNativeId(`channel:megagroup:${boundaryRawId}`),
    'supergroup:-9007199254740991',
  );
  for (const malformed of [
    `channel:broadcast:${overflowRawId}`,
    `channel:megagroup:${overflowRawId}`,
  ]) {
    assert.throws(() => telegramHistoryDialogId(malformed), /typed peer id/, malformed);
  }

  const rewrite = (from: string, to: string): Uint8Array =>
    encodeStoredZip(
      entries.map((entry) =>
        entry.name === 'manifest.json'
          ? {
              name: entry.name,
              data: new TextEncoder().encode(JSON.stringify(original.manifest).replaceAll(from, to)),
            }
          : { name: entry.name, data: entry.data },
      ),
    );
  for (const [from, prefix, expectedChannelDialogId, expectedDiscussionDialogId] of [
    [
      'channel:broadcast:2000000001',
      'channel:broadcast:',
      -9007199254740991,
      -1002000000002,
    ],
    [
      'channel:megagroup:2000000002',
      'channel:megagroup:',
      -1002000000001,
      -9007199254740991,
    ],
  ] as const) {
    const parsed = parseTelegramHistoryBundle(rewrite(from, `${prefix}${boundaryRawId}`));
    const observations = telegramHistoryObservations(parsed);
    const post = observations.find((entry) => entry.item.kind === 'channel-post');
    assert.ok(post !== undefined && post.item.kind === 'channel-post');
    assert.equal(post.item.post.channelChatId, expectedChannelDialogId);
    for (const entry of observations) {
      if (entry.item.kind !== 'comment') continue;
      assert.equal(
        entry.item.message.chat.id,
        expectedDiscussionDialogId,
        `the discussion dialog id for ${prefix}${boundaryRawId}`,
      );
      if (entry.item.message.sender_chat !== undefined) {
        assert.ok(Number.isSafeInteger(entry.item.message.sender_chat.id));
      }
    }
    expectBundleError(
      () => parseTelegramHistoryBundle(rewrite(from, `${prefix}${overflowRawId}`)),
      400,
      'manifest-schema-invalid',
    );
  }
});

test('parsing every valid shared fixture returns its manifest and content-addressed avatar bytes', () => {
  const corpus = readJson<ContractCorpus>('corpus.json');
  for (const fixture of corpus.valid) {
    const parsed = parseTelegramHistoryBundle(readBytes(fixture.bundle));
    const manifest = readJson<BundleManifest>(fixture.manifest);
    const expected = readJson<ExpectedFixture>(fixture.expected);
    assert.deepEqual(parsed.manifest, manifest, `${fixture.name} manifest`);

    const referenced = new Map<string, AuthorFacts['avatar']>();
    for (const author of Object.values(manifest.authors)) {
      if (author.avatar.state === 'available') referenced.set(author.avatar.path, author.avatar);
    }
    assert.equal(parsed.avatarFiles.size, expected.counts.avatarFiles, `${fixture.name} avatar files`);
    assert.equal(parsed.avatarFiles.size, referenced.size, `${fixture.name} referenced avatar count`);
    for (const [path, avatar] of referenced) {
      assert.equal(avatar.state, 'available');
      const file = parsed.avatarFiles.get(path);
      assert.ok(file !== undefined, `${fixture.name} exposes ${path}`);
      assert.equal(file.path, path);
      assert.equal(file.mediaType, avatar.mediaType);
      assert.equal(file.sha256, avatar.sha256);
      assert.equal(file.size, avatar.size);
      assert.equal(file.bytes.length, avatar.size);
      assert.equal(sha256Hex(file.bytes), avatar.sha256);
    }
  }
});

test('the production reader accepts a deflated Go archive/zip layout with data descriptors', () => {
  const corpus = readJson<ContractCorpus>('corpus.json');
  const fixture = corpus.valid.find((candidate) => candidate.name === 'complete-public-channel');
  assert.ok(fixture !== undefined);
  const entries = decodeZip(readBytes(fixture.bundle)).map((entry) => ({
    name: entry.name,
    data: entry.data,
  }));
  const goStyle = encodeGoStyleDeflatedZip(entries);
  const parsed = parseTelegramHistoryBundle(goStyle);
  assert.deepEqual(parsed.manifest, readJson<BundleManifest>(fixture.manifest));
  assert.equal(parsed.avatarFiles.size, 4);
  for (const entry of entries) {
    if (!entry.name.startsWith('avatars/')) continue;
    assert.deepEqual(parsed.avatarFiles.get(entry.name)?.bytes, entry.data);
  }
});

test('observations classify and normalize exactly like every accepted shared fixture', () => {
  const corpus = readJson<ContractCorpus>('corpus.json');
  for (const fixture of corpus.valid) {
    const manifest = readJson<BundleManifest>(fixture.manifest);
    const expected = readJson<ExpectedFixture>(fixture.expected);
    const parsed = parseTelegramHistoryBundle(readBytes(fixture.bundle));
    const fetched = telegramHistoryObservations(parsed, { includeAvailableAvatars: true });
    assert.equal(fetched.length, expected.observations.length, `${fixture.name} observation count`);
    const discussion = manifest.discussion;
    assert.ok(discussion !== null || expected.observations.length === 0);
    const discussionDialogId = discussion === null ? 0 : dialogIdForPeer(discussion.peer);
    const channelDialogId = dialogIdForPeer(manifest.channel.peer);

    for (const [index, observation] of expected.observations.entries()) {
      const entry = fetched[index];
      assert.ok(entry !== undefined, `${fixture.name} missing observation ${index}`);
      const item = entry.item;
      const classification = telegramClassify(item, IDENTITY);
      assert.equal(classification, observation.classification, `${fixture.name} #${index}`);

      if (observation.source === 'channel-post') {
        assert.equal(item.kind, 'channel-post');
        if (item.kind !== 'channel-post') continue;
        assert.equal(item.post.channelMessageId, observation.postId);
        assert.equal(
          String(entry.itemId),
          siloItemId(`channel-post:${channelDialogId}:${observation.postId}`),
        );
        assert.equal(observation.siloItemId, String(entry.itemId));
        assert.deepEqual(
          expectedNormalizedFrom(telegramNormalize(item, IDENTITY), undefined),
          observation.normalized,
        );
        continue;
      }

      assert.equal(item.kind, 'comment');
      if (item.kind !== 'comment') continue;
      assert.equal(item.message.message_id, observation.messageId);
      assert.equal(
        String(entry.itemId),
        siloItemId(`comment:${discussionDialogId}:${observation.messageId}`),
      );
      assert.equal(effectiveAuthorIdentity(item), observation.authorIdentity);
      if (observation.classification === null) {
        const thread = manifest.threads.find((candidate) => candidate.postId === observation.postId);
        assert.ok(thread !== undefined);
        assert.equal(
          observation.ignoredReason,
          observation.messageId === thread.rootMessageId
            ? 'automatic-forward-root'
            : 'nested-reply',
          `${fixture.name} #${index}`,
        );
        assert.equal(observation.siloItemId, undefined);
        assert.equal(observation.normalized, undefined);
        continue;
      }

      assert.equal(observation.classification, 'in-reply-to');
      assert.equal(observation.siloItemId, String(entry.itemId));
      const author = manifest.authors[observation.senderRef ?? ''];
      assert.ok(author !== undefined, `${fixture.name} has an author for ${observation.senderRef}`);
      assert.deepEqual(
        expectedNormalizedFrom(telegramNormalize(item, IDENTITY), author),
        observation.normalized,
        `${fixture.name} normalized message ${observation.messageId}`,
      );
    }
  }
});

test('observations attach validated available avatar bytes by default and omit none/unavailable', () => {
  const corpus = readJson<ContractCorpus>('corpus.json');
  for (const fixture of corpus.valid) {
    const manifest = readJson<BundleManifest>(fixture.manifest);
    const parsed = parseTelegramHistoryBundle(readBytes(fixture.bundle));
    const fetched = telegramHistoryObservations(parsed);
    assert.deepEqual(
      fetched,
      telegramHistoryObservations(parsed, { includeAvailableAvatars: true }),
      `${fixture.name}: the default observations include available avatars`,
    );
    const senderByMessageId = new Map<number, string>();
    for (const thread of manifest.threads) {
      for (const message of thread.messages) senderByMessageId.set(message.id, message.senderRef);
    }
    for (const entry of fetched) {
      if (entry.item.kind !== 'comment') continue;
      const senderRef = senderByMessageId.get(entry.item.message.message_id);
      assert.ok(senderRef !== undefined);
      const author = manifest.authors[senderRef];
      assert.ok(author !== undefined);
      if (author.avatar.state === 'available') {
        const file = parsed.avatarFiles.get(author.avatar.path);
        assert.ok(file !== undefined);
        assert.ok(entry.item.avatar !== undefined, `${fixture.name}: available avatar ${senderRef}`);
        assert.equal(entry.item.avatar.kind, 'bytes');
        assert.equal(entry.item.avatar.mediaType, author.avatar.mediaType);
        assert.deepEqual(entry.item.avatar.bytes, file.bytes);
        assert.equal(
          entry.item.avatar.bytes,
          file.bytes,
          `${fixture.name}: repeated avatar bytes are shared from one stored file`,
        );
      } else {
        assert.equal(
          entry.item.avatar,
          undefined,
          `${fixture.name}: ${author.avatar.state} carries no avatar candidate`,
        );
      }
    }
  }
});

test('the complete fixture keeps channel-post ids, automatic-forward roots, caption links and media-only bodies distinct', () => {
  const corpus = readJson<ContractCorpus>('corpus.json');
  const fixture = corpus.valid.find((candidate) => candidate.name === 'complete-public-channel');
  assert.ok(fixture !== undefined);
  const parsed = parseTelegramHistoryBundle(readBytes(fixture.bundle));
  const fetched = telegramHistoryObservations(parsed);
  const posts = fetched.filter((entry) => entry.item.kind === 'channel-post');
  assert.deepEqual(
    posts.map((entry) => String(entry.itemId)),
    ['channel-post:-1002000000001:401', 'channel-post:-1002000000001:402'],
  );
  const root = fetched.find(
    (entry) => entry.item.kind === 'comment' && entry.item.message.message_id === 70,
  );
  assert.ok(root !== undefined && root.item.kind === 'comment');
  assert.equal(String(root.itemId), 'comment:-1002000000002:70');
  assert.equal(root.item.direct, false);

  const mediaOnly = fetched.find(
    (entry) => entry.item.kind === 'comment' && entry.item.message.message_id === 73,
  );
  assert.ok(mediaOnly !== undefined && mediaOnly.item.kind === 'comment');
  assert.equal(mediaOnly.item.direct, true);
  const normalized = telegramNormalize(mediaOnly.item, IDENTITY);
  assert.equal(normalized.body, '');
  assert.equal(normalized.authorIdentity, 'telegram:private:510000003');
  assert.equal(normalized.authorNativeId, 'private:510000003');
  assert.deepEqual(normalized.authorProfile, { displayName: 'Cy Synthetic' });
  assert.equal(normalized.channelKey, 'channel:-1002000000001');
  assert.equal(normalized.links[0]?.role, 'reply-to');

  const caption = fetched.find(
    (entry) => entry.item.kind === 'comment' && entry.item.message.message_id === 74,
  );
  assert.ok(caption !== undefined && caption.item.kind === 'comment');
  assert.equal(caption.item.message.caption_entities?.[0]?.type, 'url');
  const captionNormalized = telegramNormalize(caption.item, IDENTITY);
  assert.equal(captionNormalized.authorIdentity, 'telegram:supergroup:-1002000000002');
  assert.equal(captionNormalized.authorNativeId, 'supergroup:-1002000000002');
  assert.ok(
    captionNormalized.links.some(
      (link) => link.url === 'https://example.test/caption/74' && link.role === 'in-body',
    ),
  );
});

test('every invalid shared fixture is rejected with its documented violation before any write', () => {
  const corpus = readJson<ContractCorpus>('corpus.json');
  for (const invalid of corpus.invalid as readonly InvalidCaseRef[]) {
    const error = expectBundleError(
      () => parseTelegramHistoryBundle(readBytes(invalid.bundle)),
      400,
      invalid.violation,
    );
    assert.ok(error.message.length > 0, invalid.name);
  }
});

test('a declared avatar above the core byte ceiling is a 400 contract error', () => {
  const corpus = readJson<ContractCorpus>('corpus.json');
  const fixture = corpus.valid.find((candidate) => candidate.name === 'complete-public-channel');
  assert.ok(fixture !== undefined);
  const manifest = readJson<BundleManifest>(fixture.manifest);
  const ada = manifest.authors['user:510000001'];
  assert.ok(ada !== undefined && ada.avatar.state === 'available');
  const oversized: BundleManifest = {
    ...manifest,
    authors: {
      ...manifest.authors,
      'user:510000001': {
        ...ada,
        avatar: { ...ada.avatar, size: MAX_AVATAR + 1 },
      },
    },
  };
  const entries = decodeZip(readBytes(fixture.bundle)).map((entry) => ({
    name: entry.name,
    data:
      entry.name === 'manifest.json'
        ? new TextEncoder().encode(JSON.stringify(oversized))
        : entry.data,
  }));
  expectBundleError(
    () => parseTelegramHistoryBundle(encodeStoredZip(entries)),
    400,
    'manifest-schema-invalid',
  );
});

test('archive budgets are enforced with 413 errors before inflation or manifest validation', () => {
  const corpus = readJson<ContractCorpus>('corpus.json');
  const fixture = corpus.valid.find((candidate) => candidate.name === 'complete-public-channel');
  assert.ok(fixture !== undefined);
  const validZip = readBytes(fixture.bundle);
  const manifest = readJson<BundleManifest>(fixture.manifest);

  expectBundleError(
    () => parseTelegramHistoryBundle(new Uint8Array(MAX_COMPRESSED + 1)),
    413,
    'archive-compressed-limit',
  );

  const manifestOver = patchCentralSizes(validZip, [
    { name: 'manifest.json', uncompressedSize: MAX_MANIFEST + 1 },
  ]);
  expectBundleError(
    () => parseTelegramHistoryBundle(manifestOver),
    413,
    'archive-manifest-limit',
  );

  const firstAvatar = Object.values(manifest.authors).find(
    (author) => author.avatar.state === 'available',
  );
  assert.ok(firstAvatar !== undefined && firstAvatar.avatar.state === 'available');
  const avatarOver = patchCentralSizes(validZip, [
    { name: firstAvatar.avatar.path, uncompressedSize: MAX_AVATAR + 1 },
  ]);
  expectBundleError(
    () => parseTelegramHistoryBundle(avatarOver),
    413,
    'archive-avatar-limit',
  );

  const avatarNames = Array.from(
    { length: 65 },
    (_value, index) =>
      `avatars/${'0'.repeat(60)}${index.toString(16).padStart(4, '0')}.${index % 2 === 0 ? 'png' : 'jpg'}`,
  );
  assert.equal(new Set(avatarNames).size, 65);
  for (const name of avatarNames) assert.match(name, /^avatars\/[0-9a-f]{64}\.(png|jpg)$/);
  const totalAvatarZip = encodeStoredZip([
    { name: 'manifest.json', data: new TextEncoder().encode('{}') },
    ...avatarNames.map((name) => ({ name, data: new Uint8Array([0]) })),
  ]);
  const paddedAvatarZip = patchCentralSizes(
    totalAvatarZip,
    avatarNames.map((name) => ({ name, uncompressedSize: MAX_AVATAR })),
  );
  expectBundleError(
    () => parseTelegramHistoryBundle(paddedAvatarZip),
    413,
    'archive-avatar-total-limit',
  );

  const manyEntries = encodeStoredZip(
    Array.from({ length: MAX_ENTRIES + 1 }, (_value, index) => ({
      name: `avatars/${'0'.repeat(60)}${index.toString(16).padStart(4, '0')}.png`,
      data: new Uint8Array(0),
    })),
  );
  expectBundleError(
    () => parseTelegramHistoryBundle(manyEntries),
    413,
    'archive-entry-limit',
  );
});

test('preview reports structural counters, range coverage, avatar availability and write estimates', async () => {
  const corpus = readJson<ContractCorpus>('corpus.json');
  const load = (name: string): { parsed: ReturnType<typeof parseTelegramHistoryBundle>; manifest: BundleManifest } => {
    const fixture = corpus.valid.find((candidate) => candidate.name === name);
    assert.ok(fixture !== undefined);
    return {
      parsed: parseTelegramHistoryBundle(readBytes(fixture.bundle)),
      manifest: readJson<BundleManifest>(fixture.manifest),
    };
  };

  const complete = load('complete-public-channel');
  const completePreview = await previewTelegramHistoryImport(
    complete.parsed,
    previewContext(),
    IDENTITY,
  );
  assert.equal(completePreview.messages, 14);
  assert.equal(completePreview.threads, 2);
  assert.equal(completePreview.recognizedPosts, 2);
  assert.equal(completePreview.directComments, 10);
  assert.equal(completePreview.automaticForwardRoots, 2);
  assert.equal(completePreview.nestedReplies, 2);
  assert.equal(completePreview.ignored, 4);
  assert.equal(completePreview.skippedExisting, 0);
  assert.equal(completePreview.blocked, 0);
  assert.equal(completePreview.sourcePagesToCreate, 10);
  assert.equal(completePreview.targetsToCreate, 10);
  assert.deepEqual(completePreview.rangeCoverage, {
    requested: complete.manifest.range.requested,
    coverage: complete.manifest.range.coverage,
  });
  assert.deepEqual(completePreview.avatarAvailability, {
    available: 5,
    none: 2,
    unavailable: 1,
    files: 4,
  });

  const bounded = load('bounded-private-channel');
  const boundedPreview = await previewTelegramHistoryImport(
    bounded.parsed,
    previewContext({ countTargets: () => 2 }),
    IDENTITY,
  );
  assert.equal(boundedPreview.messages, 2);
  assert.equal(boundedPreview.threads, 1);
  assert.equal(boundedPreview.recognizedPosts, 1);
  assert.equal(boundedPreview.directComments, 1);
  assert.equal(boundedPreview.automaticForwardRoots, 1);
  assert.equal(boundedPreview.nestedReplies, 0);
  assert.equal(boundedPreview.ignored, 1);
  assert.equal(boundedPreview.sourcePagesToCreate, 1);
  assert.equal(boundedPreview.targetsToCreate, 2);
  assert.deepEqual(boundedPreview.rangeCoverage, {
    requested: bounded.manifest.range.requested,
    coverage: bounded.manifest.range.coverage,
  });
  assert.deepEqual(boundedPreview.avatarAvailability, {
    available: 0,
    none: 1,
    unavailable: 1,
    files: 0,
  });

  const empty = load('empty-complete-snapshot');
  const emptyPreview = await previewTelegramHistoryImport(
    empty.parsed,
    previewContext(),
    IDENTITY,
  );
  assert.deepEqual(
    { ...emptyPreview, rangeCoverage: undefined, avatarAvailability: undefined },
    {
      messages: 0,
      threads: 0,
      recognizedPosts: 0,
      directComments: 0,
      automaticForwardRoots: 0,
      nestedReplies: 0,
      ignored: 0,
      skippedExisting: 0,
      blocked: 0,
      sourcePagesToCreate: 0,
      targetsToCreate: 0,
      rangeCoverage: undefined,
      avatarAvailability: undefined,
    },
  );
  assert.deepEqual(emptyPreview.rangeCoverage, {
    requested: empty.manifest.range.requested,
    coverage: empty.manifest.range.coverage,
  });
  assert.deepEqual(emptyPreview.avatarAvailability, {
    available: 0,
    none: 0,
    unavailable: 0,
    files: 0,
  });

  const seenExisting: string[] = [];
  const seenBlocked: string[] = [];
  const skippedPreview = await previewTelegramHistoryImport(
    complete.parsed,
    {
      interactionExists: (id) => {
        seenExisting.push(String(id));
        return String(id) === 'comment:-1002000000002:71';
      },
      isBlocked: (input) => {
        seenBlocked.push(input.authorIdentity);
        return input.authorIdentity === 'telegram:private:510000002';
      },
      countTargets: () => 4,
    },
    IDENTITY,
  );
  assert.equal(skippedPreview.directComments, 10);
  assert.equal(skippedPreview.skippedExisting, 1);
  assert.equal(skippedPreview.blocked, 2, 'both direct comments by user:510000002 are blocked');
  assert.equal(skippedPreview.sourcePagesToCreate, 7);
  assert.equal(skippedPreview.targetsToCreate, 28);
  assert.equal(skippedPreview.ignored, 4);
  assert.ok(seenExisting.includes('comment:-1002000000002:71'));
  assert.ok(seenBlocked.includes('telegram:private:510000002'));
});
