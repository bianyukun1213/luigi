/**
 * Production ZIP reader for `telegram-history-bundle/v2`.
 *
 * The archive is untrusted input. Central-directory metadata is scanned first
 * so entry counts and every declared uncompressed budget are enforced before a
 * single byte is inflated. Only the root manifest and content-addressed avatar
 * names are ever inflated; unexpected entries stay opaque metadata for the
 * contract validator to reject, so a malformed archive can never make the
 * importer expand arbitrary entries. Stored and deflated entries (including
 * Go archive/zip data-descriptor layout) are supported.
 */

import { inflateRawSync } from 'node:zlib';

import type { ZipEntry } from './archive.ts';
import { bundleIssue, TelegramHistoryBundleError } from './errors.ts';

export const TELEGRAM_HISTORY_MAX_COMPRESSED_BYTES = 64 * 1024 * 1024;
export const TELEGRAM_HISTORY_MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
export const TELEGRAM_HISTORY_MAX_TOTAL_AVATAR_BYTES = 64 * 1024 * 1024;
export const TELEGRAM_HISTORY_MAX_AVATAR_BYTES = 1024 * 1024;
export const TELEGRAM_HISTORY_MAX_ENTRIES = 10_000;

const LOCAL_FILE_HEADER = 0x04034b50;
const CENTRAL_DIRECTORY_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const AVATAR_FILE_PATTERN = /^avatars\/[0-9a-f]{64}\.(jpg|png|webp|gif)$/;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

interface CentralEntry {
  readonly name: string;
  readonly flags: number;
  readonly method: number;
  readonly checksum: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly externalAttributes: number;
  readonly versionMadeBy: number;
  readonly localOffset: number;
  readonly inflate: boolean;
}

function fail(statusCode: 400 | 413, code: string, path: string, message: string): never {
  throw new TelegramHistoryBundleError(statusCode, [bundleIssue(code, path, message)]);
}

function malformed(path: string, message: string): never {
  return fail(400, 'archive-malformed', path, message);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function findEndOfCentralDirectory(view: DataView): number {
  const minimum = Math.max(0, view.byteLength - 22 - 0xffff);
  for (let offset = view.byteLength - 22; offset >= minimum; offset -= 1) {
    if (view.getUint32(offset, true) === END_OF_CENTRAL_DIRECTORY) return offset;
  }
  return -1;
}

/**
 * Read one untrusted bundle ZIP into bounded entry data.
 *
 * Throws `TelegramHistoryBundleError` with `413` for every budget violation
 * and `400` for structurally malformed archives. Manifest semantics and the
 * closed entry set are validated separately over the returned entries.
 */
export function readTelegramHistoryZip(bytes: Uint8Array): ZipEntry[] {
  if (bytes.byteLength > TELEGRAM_HISTORY_MAX_COMPRESSED_BYTES) {
    fail(
      413,
      'archive-compressed-limit',
      'zip:',
      `the archive is ${bytes.byteLength} bytes; the limit is ${TELEGRAM_HISTORY_MAX_COMPRESSED_BYTES}`,
    );
  }
  if (bytes.byteLength < 22) malformed('zip:', 'not a ZIP archive');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const endOffset = findEndOfCentralDirectory(view);
  if (endOffset < 0) malformed('zip:', 'missing end of central directory');
  const diskNumber = view.getUint16(endOffset + 4, true);
  const centralDisk = view.getUint16(endOffset + 6, true);
  const entriesOnDisk = view.getUint16(endOffset + 8, true);
  const totalEntries = view.getUint16(endOffset + 10, true);
  const centralSize = view.getUint32(endOffset + 12, true);
  const centralOffset = view.getUint32(endOffset + 16, true);
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) {
    malformed('zip:', 'multi-disk archives are not supported');
  }
  if (totalEntries > TELEGRAM_HISTORY_MAX_ENTRIES) {
    fail(
      413,
      'archive-entry-limit',
      'zip:',
      `the archive declares ${totalEntries} entries; the limit is ${TELEGRAM_HISTORY_MAX_ENTRIES}`,
    );
  }
  if (
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff ||
    centralOffset + centralSize > endOffset
  ) {
    malformed('zip:', 'central directory lies outside the archive');
  }

  const central: CentralEntry[] = [];
  let manifestBytes = 0;
  let totalAvatarBytes = 0;
  let offset = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== CENTRAL_DIRECTORY_HEADER) {
      malformed('zip:', 'malformed central directory entry');
    }
    const versionMadeBy = view.getUint16(offset + 4, true);
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const checksum = view.getUint32(offset + 16, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const externalAttributes = view.getUint32(offset + 38, true);
    const localOffset = view.getUint32(offset + 42, true);
    const nameEnd = offset + 46 + nameLength;
    if (nameEnd > bytes.length) malformed('zip:', 'truncated entry name');
    let name: string;
    try {
      name = UTF8_DECODER.decode(bytes.subarray(offset + 46, nameEnd));
    } catch (error) {
      malformed('zip:', `entry name is not UTF-8: ${errorText(error)}`);
    }
    offset = nameEnd + extraLength + commentLength;
    if (offset > bytes.length) malformed('zip:', 'truncated central directory entry');
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      malformed(`zip:${name}`, 'ZIP64 entries are not supported by this contract');
    }

    const isManifest = name === 'manifest.json';
    const isAvatar = AVATAR_FILE_PATTERN.test(name);
    const inflate = isManifest || isAvatar;
    if (isManifest) {
      if (uncompressedSize > TELEGRAM_HISTORY_MAX_MANIFEST_BYTES) {
        fail(
          413,
          'archive-manifest-limit',
          'manifest.json',
          `the manifest declares ${uncompressedSize} uncompressed bytes; the limit is ${TELEGRAM_HISTORY_MAX_MANIFEST_BYTES}`,
        );
      }
      manifestBytes += uncompressedSize;
      if (manifestBytes > TELEGRAM_HISTORY_MAX_MANIFEST_BYTES) {
        fail(
          413,
          'archive-manifest-limit',
          'manifest.json',
          `the manifest entries declare more than ${TELEGRAM_HISTORY_MAX_MANIFEST_BYTES} uncompressed bytes`,
        );
      }
    } else if (isAvatar) {
      if (uncompressedSize > TELEGRAM_HISTORY_MAX_AVATAR_BYTES) {
        fail(
          413,
          'archive-avatar-limit',
          `zip:${name}`,
          `an avatar declares ${uncompressedSize} uncompressed bytes; the limit is ${TELEGRAM_HISTORY_MAX_AVATAR_BYTES}`,
        );
      }
      totalAvatarBytes += uncompressedSize;
      if (totalAvatarBytes > TELEGRAM_HISTORY_MAX_TOTAL_AVATAR_BYTES) {
        fail(
          413,
          'archive-avatar-total-limit',
          'zip:',
          `avatar entries declare more than ${TELEGRAM_HISTORY_MAX_TOTAL_AVATAR_BYTES} uncompressed bytes`,
        );
      }
    }
    central.push({
      name,
      flags,
      method,
      checksum,
      compressedSize,
      uncompressedSize,
      externalAttributes,
      versionMadeBy,
      localOffset,
      inflate,
    });
  }

  const entries: ZipEntry[] = [];
  for (const entry of central) {
    const { name } = entry;
    if (entry.localOffset + 30 > bytes.length || view.getUint32(entry.localOffset, true) !== LOCAL_FILE_HEADER) {
      malformed(`zip:${name}`, 'missing local header');
    }
    const localMethod = view.getUint16(entry.localOffset + 8, true);
    const localChecksum = view.getUint32(entry.localOffset + 14, true);
    const localCompressedSize = view.getUint32(entry.localOffset + 18, true);
    const localUncompressedSize = view.getUint32(entry.localOffset + 22, true);
    const localNameLength = view.getUint16(entry.localOffset + 26, true);
    const localExtraLength = view.getUint16(entry.localOffset + 28, true);
    const dataStart = entry.localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > bytes.length) malformed(`zip:${name}`, 'truncated entry data');
    if ((entry.flags & 0x0001) !== 0) malformed(`zip:${name}`, 'encrypted entries are not allowed');
    if (entry.method !== 0 && entry.method !== 8) {
      malformed(`zip:${name}`, `unsupported compression method ${entry.method}`);
    }
    if (entry.method !== localMethod) {
      malformed(`zip:${name}`, 'local and central compression methods differ');
    }
    if ((entry.flags & 0x0008) !== 0) {
      const localMatches =
        (localChecksum === 0 || localChecksum === entry.checksum) &&
        (localCompressedSize === 0 || localCompressedSize === entry.compressedSize) &&
        (localUncompressedSize === 0 || localUncompressedSize === entry.uncompressedSize);
      if (!localMatches) malformed(`zip:${name}`, 'inconsistent local header');
    } else if (
      localChecksum !== entry.checksum ||
      localCompressedSize !== entry.compressedSize ||
      localUncompressedSize !== entry.uncompressedSize
    ) {
      malformed(`zip:${name}`, 'inconsistent header sizes');
    }
    if (entry.method === 0 && entry.compressedSize !== entry.uncompressedSize) {
      malformed(`zip:${name}`, 'stored entry sizes differ');
    }

    let data: Uint8Array = new Uint8Array(0);
    let declaredCrc = 0;
    if (entry.inflate) {
      if (entry.method === 0) {
        data = bytes.slice(dataStart, dataEnd);
      } else {
        try {
          data = new Uint8Array(
            inflateRawSync(bytes.subarray(dataStart, dataEnd), {
              maxOutputLength: Math.max(1, entry.uncompressedSize),
            }),
          );
        } catch (error) {
          malformed(`zip:${name}`, `deflate stream is malformed: ${errorText(error)}`);
        }
      }
      if (data.length !== entry.uncompressedSize) {
        malformed(`zip:${name}`, 'declared uncompressed size differs from the actual size');
      }
      declaredCrc = entry.checksum;
    }

    const madeOnUnix = entry.versionMadeBy >>> 8 === 3;
    const unixMode = madeOnUnix ? entry.externalAttributes >>> 16 : null;
    entries.push({
      name,
      data,
      method: entry.method,
      crc32: declaredCrc,
      unixMode,
      isSymlink: unixMode !== null && (unixMode & 0o170000) === 0o120000,
      isDirectory: name.endsWith('/') || (unixMode !== null && (unixMode & 0o170000) === 0o040000),
    });
  }
  return entries;
}
