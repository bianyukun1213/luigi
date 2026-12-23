/**
 * Deterministic renderer for the shared `telegram-history-bundle/v2` fixture
 * ZIPs. The readable manifest and expected JSON files are the checked-in
 * source of truth; this module only packs the valid manifests with their
 * synthetic avatar bytes and applies the documented mutations for invalid
 * cases. Run `build-fixtures.ts` after editing any fixture source.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { encodeStoredZip } from '../../../src/extensions/telegram-history-bundle/archive.ts';
import type { ZipEntryInput } from '../../../src/extensions/telegram-history-bundle/archive.ts';
import { AVATAR_EXTENSION_BY_MEDIA_TYPE, crc32, sha256Hex } from '../../../src/extensions/telegram-history-bundle/integrity.ts';
import { TELEGRAM_CHANNEL_RAW_ID_MAX } from '../../../src/extensions/telegram-history-bundle/types.ts';
import type {
  AvailableAvatar,
  BundleManifest,
  ContractCorpus,
  InvalidCaseRef,
  ManifestThread,
  ThreadMessage,
} from '../../../src/extensions/telegram-history-bundle/types.ts';

type Mutable<T> = T extends readonly (infer U)[]
  ? Mutable<U>[]
  : T extends object
    ? { -readonly [K in keyof T]: Mutable<T[K]> }
    : T;
type MutableManifest = Mutable<Omit<BundleManifest, 'format' | 'version'>> & {
  format: string;
  version: number;
};

/*
 * Minimal real-signature images, the same byte recipes as the shared avatar
 * fixtures in tests/support/fixtures/avatar-images.ts. Keeping them here lets
 * the generator render the shared contract fixtures independently.
 */
function jpegBytes(tag: number): Uint8Array {
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, tag, (tag * 7) & 0xff]);
}

function pngBytes(tag: number): Uint8Array {
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, tag, (tag * 11) & 0xff,
  ]);
}

function gifBytes(tag: number): Uint8Array {
  const header = tag % 2 === 0 ? 'GIF87a' : 'GIF89a';
  return Uint8Array.from(
    [...header].map((character) => character.charCodeAt(0)).concat([tag, 0x3b]),
  );
}

function webpBytes(tag: number): Uint8Array {
  return Uint8Array.from([
    ...[...'RIFF'].map((character) => character.charCodeAt(0)),
    0x10, 0x00, 0x00, 0x00,
    ...[...'WEBP'].map((character) => character.charCodeAt(0)),
    0x56, 0x50, 0x38, 0x20, tag,
  ]);
}

/** Synthetic avatar bytes keyed by fixture name and typed author id. */
const AVATAR_BYTES: Readonly<Record<string, Readonly<Record<string, Uint8Array>>>> = {
  'complete-public-channel': {
    'channel:broadcast:2000000001': jpegBytes(2),
    'channel:megagroup:2000000002': gifBytes(4),
    'user:510000001': pngBytes(1),
    'user:510000002': pngBytes(1),
    'user:510000005': webpBytes(3),
  },
  'bounded-private-channel': {},
  'empty-complete-snapshot': {},
};

function sortedEntries(entries: readonly ZipEntryInput[]): ZipEntryInput[] {
  return [...entries].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

function avatarBytesFor(
  fixture: string,
  typedId: string,
  avatar: AvailableAvatar,
): Uint8Array {
  const bytes = AVATAR_BYTES[fixture]?.[typedId];
  if (bytes === undefined) throw new Error(`${fixture}: no synthetic avatar bytes for ${typedId}`);
  if (sha256Hex(bytes) !== avatar.sha256) {
    throw new Error(`${fixture}: ${typedId} avatar hash does not match its bytes`);
  }
  if (bytes.length !== avatar.size) {
    throw new Error(`${fixture}: ${typedId} avatar size does not match its bytes`);
  }
  const extension = AVATAR_EXTENSION_BY_MEDIA_TYPE[avatar.mediaType];
  if (extension === undefined || avatar.path !== `avatars/${avatar.sha256}.${extension}`) {
    throw new Error(`${fixture}: ${typedId} avatar path/mediaType is inconsistent`);
  }
  return bytes;
}

function validEntries(fixture: string, manifest: BundleManifest, manifestText: string): ZipEntryInput[] {
  const avatars = new Map<string, Uint8Array>();
  for (const [typedId, author] of Object.entries(manifest.authors)) {
    if (author.avatar.state !== 'available') continue;
    const bytes = avatarBytesFor(fixture, typedId, author.avatar);
    const existing = avatars.get(author.avatar.path);
    if (existing !== undefined && sha256Hex(existing) !== sha256Hex(bytes)) {
      throw new Error(`${fixture}: ${author.avatar.path} is shared by different bytes`);
    }
    avatars.set(author.avatar.path, bytes);
  }
  return sortedEntries([
    { name: 'manifest.json', data: new TextEncoder().encode(manifestText) },
    ...[...avatars].map(([name, data]) => ({ name, data })),
  ]);
}

function cloneManifest(base: BundleManifest): MutableManifest {
  return structuredClone(base) as unknown as MutableManifest;
}

function serializeManifest(manifest: unknown): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);
}

function replaceEntry(
  entries: readonly ZipEntryInput[],
  name: string,
  data: Uint8Array,
): ZipEntryInput[] {
  let found = false;
  const replaced = entries.map((entry) => {
    if (entry.name !== name) return entry;
    found = true;
    return { name: entry.name, data };
  });
  if (!found) throw new Error(`entry ${name} not found`);
  return replaced;
}

function threadAt(manifest: MutableManifest, postId: number): Mutable<ManifestThread> {
  const thread = manifest.threads.find((candidate) => candidate.postId === postId);
  if (thread === undefined) throw new Error(`thread ${postId} not found`);
  return thread;
}

function messageAt(
  manifest: MutableManifest,
  postId: number,
  messageId: number,
): Mutable<ThreadMessage> {
  const message = threadAt(manifest, postId).messages.find(
    (candidate) => candidate.id === messageId,
  );
  if (message === undefined) throw new Error(`message ${messageId} not found`);
  return message;
}

function availableAvatarOf(manifest: MutableManifest, typedId: string): Mutable<AvailableAvatar> {
  const avatar = manifest.authors[typedId]?.avatar;
  if (avatar?.state !== 'available') throw new Error(`${typedId} has no available avatar`);
  return avatar;
}

function replaceTypedPeerId(manifest: MutableManifest, from: string, to: string): void {
  if (manifest.exporterAccount.peer === from) manifest.exporterAccount.peer = to;
  if (manifest.channel.peer === from) manifest.channel.peer = to;
  if (manifest.discussion !== null && manifest.discussion.peer === from) manifest.discussion.peer = to;
  const author = manifest.authors[from];
  if (author !== undefined) {
    delete manifest.authors[from];
    manifest.authors[to] = author;
  }
  for (const thread of manifest.threads) {
    for (const message of thread.messages) {
      if (message.senderRef === from) message.senderRef = to;
    }
  }
}

function invalidArtifact(
  invalid: InvalidCaseRef,
  baseName: string,
  baseManifest: BundleManifest,
  baseEntries: readonly ZipEntryInput[],
): Uint8Array {
  if (invalid.name === 'not-a-zip') return new TextEncoder().encode('this is not a ZIP archive\n');

  let manifest = cloneManifest(baseManifest);
  let entries: ZipEntryInput[] = baseEntries.map((entry) => ({
    name: entry.name,
    data: new Uint8Array(entry.data),
    ...(entry.symlink === true ? { symlink: true } : {}),
    ...(entry.crc32Override === undefined ? {} : { crc32Override: entry.crc32Override }),
  }));
  const setManifest = (): void => {
    entries = replaceEntry(entries, 'manifest.json', serializeManifest(manifest));
  };

  switch (invalid.name) {
    case 'version-1':
      manifest.version = 1;
      break;
    case 'version-future':
      manifest.version = 3;
      break;
    case 'format-unknown':
      manifest.format = 'telegram-history-bundle-legacy';
      break;
    case 'version-string':
      (manifest as unknown as { version: unknown }).version = '2';
      break;
    case 'bare-channel-peer':
      messageAt(manifest, 401, 72).senderRef = 'channel:2000000001';
      break;
    case 'malformed-peer-id':
      messageAt(manifest, 401, 71).senderRef = 'user:0';
      break;
    case 'misplaced-subtype-token':
      messageAt(manifest, 401, 74).senderRef = 'chat:megagroup:2000000002';
      break;
    case 'channel-broadcast-raw-id-overflow':
      replaceTypedPeerId(
        manifest,
        'channel:broadcast:2000000001',
        `channel:broadcast:${TELEGRAM_CHANNEL_RAW_ID_MAX + 1}`,
      );
      break;
    case 'channel-megagroup-raw-id-overflow':
      replaceTypedPeerId(
        manifest,
        'channel:megagroup:2000000002',
        `channel:megagroup:${TELEGRAM_CHANNEL_RAW_ID_MAX + 1}`,
      );
      break;
    case 'exporter-account-not-user':
      manifest.exporterAccount.peer = 'channel:broadcast:590000001';
      break;
    case 'channel-peer-not-broadcast':
      manifest.channel.peer = 'channel:megagroup:2000000001';
      break;
    case 'discussion-peer-not-megagroup':
      if (manifest.discussion === null) throw new Error('fixture has no discussion to mutate');
      manifest.discussion.peer = 'channel:broadcast:2000000002';
      break;
    case 'incomplete-coverage':
      manifest.range.coverage.complete = false;
      break;
    case 'coverage-bounds-mismatch':
      manifest.range.coverage.oldestPostAt = 1797899999;
      break;
    case 'post-outside-requested-range':
      manifest.range.requested.until = 1797900500;
      break;
    case 'post-without-thread':
      manifest.threads = manifest.threads.filter((thread) => thread.postId !== 402);
      break;
    case 'dangling-author-reference':
      messageAt(manifest, 401, 76).senderRef = 'user:599999999';
      break;
    case 'unreferenced-author':
      manifest.authors['user:510000099'] = {
        title: 'Ghost Synthetic',
        isBot: false,
        avatar: { state: 'none' },
      };
      break;
    case 'dangling-reply-reference':
      messageAt(manifest, 401, 75).replyToMessageId = 999;
      break;
    case 'reply-target-not-earlier':
      messageAt(manifest, 401, 71).replyToMessageId = 72;
      break;
    case 'thread-root-mismatch':
      messageAt(manifest, 401, 71).threadRootMessageId = 80;
      break;
    case 'dangling-post-reference':
      threadAt(manifest, 402).postId = 499;
      break;
    case 'missing-automatic-forward-root':
      threadAt(manifest, 401).messages = threadAt(manifest, 401).messages.filter(
        (message) => message.id !== 70,
      );
      break;
    case 'root-sender-not-channel':
      messageAt(manifest, 401, 70).senderRef = 'user:510000001';
      break;
    case 'avatar-content-hash-mismatch': {
      const path = availableAvatarOf(manifest, 'user:510000001').path;
      const entry = entries.find((candidate) => candidate.name === path);
      if (entry === undefined) throw new Error('shared PNG avatar entry not found');
      const altered = new Uint8Array(entry.data);
      altered[altered.length - 1] = (altered[altered.length - 1] ?? 0) ^ 0xff;
      entries = replaceEntry(entries, path, altered);
      break;
    }
    case 'avatar-path-mismatch': {
      const avatar = availableAvatarOf(manifest, 'user:510000001');
      avatar.path = avatar.path.replace(/\.png$/, '.jpg');
      break;
    }
    case 'avatar-size-mismatch':
      availableAvatarOf(manifest, 'user:510000001').size = 15;
      break;
    case 'avatar-media-type-mismatch': {
      const avatar = availableAvatarOf(manifest, 'user:510000001');
      const originalPath = avatar.path;
      const renamedPath = originalPath.replace(/\.png$/, '.jpg');
      const entry = entries.find((candidate) => candidate.name === originalPath);
      if (entry === undefined) throw new Error('shared PNG avatar entry not found');
      entries.push({ name: renamedPath, data: new Uint8Array(entry.data) });
      avatar.mediaType = 'image/jpeg';
      avatar.path = renamedPath;
      break;
    }
    case 'avatar-unsupported-bytes': {
      const bytes = new TextEncoder().encode('synthetic avatar placeholder: plain text\n');
      const hash = sha256Hex(bytes);
      const oldPath = availableAvatarOf(manifest, 'user:510000001').path;
      const newPath = `avatars/${hash}.png`;
      for (const typedId of ['user:510000001', 'user:510000002']) {
        const avatar = availableAvatarOf(manifest, typedId);
        avatar.sha256 = hash;
        avatar.size = bytes.length;
        avatar.path = newPath;
      }
      entries = entries.filter((entry) => entry.name !== oldPath);
      entries.push({ name: newPath, data: bytes });
      break;
    }
    case 'missing-manifest':
      entries = entries.filter((entry) => entry.name !== 'manifest.json');
      break;
    case 'manifest-not-at-root':
      entries = entries.map((entry) =>
        entry.name === 'manifest.json' ? { ...entry, name: 'bundle/manifest.json' } : entry,
      );
      break;
    case 'unexpected-entry':
      entries.push({ name: 'notes.txt', data: new TextEncoder().encode('synthetic notes\n') });
      break;
    case 'unreferenced-avatar': {
      const orphan = pngBytes(9);
      entries.push({
        name: `avatars/${sha256Hex(orphan)}.png`,
        data: orphan,
      });
      break;
    }
    case 'missing-avatar-file': {
      const path = availableAvatarOf(manifest, 'user:510000001').path;
      entries = entries.filter((entry) => entry.name !== path);
      break;
    }
    case 'duplicate-entry': {
      const manifestEntry = entries.find((entry) => entry.name === 'manifest.json');
      if (manifestEntry === undefined) throw new Error('manifest entry not found');
      entries.push({ name: 'manifest.json', data: new Uint8Array(manifestEntry.data) });
      break;
    }
    case 'absolute-entry-path':
      entries.push({ name: '/notes.txt', data: new TextEncoder().encode('absolute\n') });
      break;
    case 'path-traversal-entry':
      entries.push({ name: '../notes.txt', data: new TextEncoder().encode('traversal\n') });
      break;
    case 'symlink-entry':
      entries.push({
        name: 'avatars/synthetic-link.png',
        data: new TextEncoder().encode('../manifest.json'),
        symlink: true,
      });
      break;
    case 'malformed-manifest-json':
      entries = replaceEntry(
        entries,
        'manifest.json',
        new TextEncoder().encode('{ this is not JSON\n'),
      );
      break;
    case 'manifest-invalid-shape':
      entries = replaceEntry(entries, 'manifest.json', new TextEncoder().encode('{}\n'));
      break;
    case 'archive-crc-mismatch': {
      const path = availableAvatarOf(manifest, 'user:510000001').path;
      entries = entries.map((entry) =>
        entry.name === path
          ? { ...entry, crc32Override: (crc32(entry.data) ^ 0xffffffff) >>> 0 }
          : entry,
      );
      break;
    }
    case 'author-missing-title': {
      const author = manifest.authors['user:510000003'];
      if (author === undefined) throw new Error('author user:510000003 not found');
      delete (author as { title?: string }).title;
      break;
    }
    case 'isbot-on-channel-author':
      manifest.authors['channel:broadcast:2000000001']!.isBot = false;
      break;
    default:
      throw new Error(`${baseName}: no renderer mutation for invalid case ${invalid.name}`);
  }
  if (invalid.name !== 'malformed-manifest-json' && invalid.name !== 'manifest-invalid-shape') {
    const hasManifest = entries.some((entry) => entry.name === 'manifest.json');
    if (hasManifest && invalid.name !== 'duplicate-entry') setManifest();
    if (invalid.name === 'duplicate-entry') {
      const manifestBytes = serializeManifest(manifest);
      entries = entries.map((entry) =>
        entry.name === 'manifest.json' ? { name: entry.name, data: manifestBytes } : entry,
      );
    }
  }
  return encodeStoredZip(sortedEntries(entries));
}

/**
 * Render every bundle listed in corpus.json without writing to disk.
 * The returned keys are corpus-relative paths such as
 * `valid/complete-public-channel/bundle.zip`.
 */
export function renderCorpus(contractDir: string): Map<string, Uint8Array> {
  const corpus = JSON.parse(
    readFileSync(join(contractDir, 'corpus.json'), 'utf8'),
  ) as ContractCorpus;
  const rendered = new Map<string, Uint8Array>();
  const validSources = new Map<
    string,
    { readonly manifest: BundleManifest; readonly manifestText: string; readonly entries: ZipEntryInput[] }
  >();
  for (const fixture of corpus.valid) {
    const manifestText = readFileSync(join(contractDir, fixture.manifest), 'utf8');
    const manifest = JSON.parse(manifestText) as BundleManifest;
    const entries = validEntries(fixture.name, manifest, manifestText);
    validSources.set(fixture.name, { manifest, manifestText, entries });
    rendered.set(fixture.bundle, encodeStoredZip(entries));
  }
  for (const invalid of corpus.invalid) {
    const base = validSources.get(invalid.base);
    if (base === undefined) throw new Error(`${invalid.name}: unknown base fixture ${invalid.base}`);
    rendered.set(
      invalid.bundle,
      invalidArtifact(invalid, invalid.base, base.manifest, base.entries),
    );
  }
  return rendered;
}
