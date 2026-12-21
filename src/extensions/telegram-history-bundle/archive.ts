/**
 * A tiny deterministic ZIP writer and reader for the shared fixture corpus.
 *
 * This is test tooling, not a production archive reader. The writer stores
 * entries with method 0 (stored), a fixed 1980-01-01 00:00:00 DOS timestamp,
 * UTF-8 names and Unix regular-file attributes, so the same logical entries
 * always produce the same bytes on every OS and zlib version. The reader
 * accepts stored (method 0) and deflated (method 8) entries, including
 * streaming data-descriptor archives in Go archive/zip layout, and exposes the
 * central-directory facts the contract checks need, including symlink mode
 * bits, duplicate names and the declared CRC-32.
 */

import { inflateRawSync } from 'node:zlib';

import { crc32 } from './integrity.ts';

export interface ZipEntryInput {
  readonly name: string;
  readonly data: Uint8Array;
  /** Sets the Unix symlink mode bits and stores `data` as the link target. */
  readonly symlink?: boolean;
  /** Test-only override so an invalid fixture can carry a deliberately wrong CRC. */
  readonly crc32Override?: number;
}

export interface ZipEntry {
  readonly name: string;
  readonly data: Uint8Array;
  readonly method: number;
  /** The CRC-32 declared by the central directory; callers verify it against `data`. */
  readonly crc32: number;
  /** Unix permission/type bits from the central directory, when made on Unix. */
  readonly unixMode: number | null;
  readonly isSymlink: boolean;
  readonly isDirectory: boolean;
}

export class ZipFormatError extends Error {}

const LOCAL_FILE_HEADER = 0x04034b50;
const CENTRAL_DIRECTORY_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const VERSION_NEEDED = 20;
const VERSION_MADE_BY_UNIX = (3 << 8) | 20;
const UTF8_FLAG = 0x0800;
const FIXED_DOS_TIME = 0x0000;
const FIXED_DOS_DATE = 0x0021; // 1980-01-01
const MODE_REGULAR_FILE = 0o100644;
const MODE_SYMLINK = 0o120777;

/** Deterministically encode stored ZIP entries in the order supplied. */
export function encodeStoredZip(entries: readonly ZipEntryInput[]): Uint8Array {
  if (entries.length > 0xffff) throw new ZipFormatError('too many entries for a non-ZIP64 archive');
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.data);
    const checksum = (entry.crc32Override ?? crc32(entry.data)) >>> 0;
    const mode = entry.symlink === true ? MODE_SYMLINK : MODE_REGULAR_FILE;
    const externalAttributes = (mode << 16) >>> 0;

    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(LOCAL_FILE_HEADER, 0);
    local.writeUInt16LE(VERSION_NEEDED, 4);
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(FIXED_DOS_TIME, 10);
    local.writeUInt16LE(FIXED_DOS_DATE, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    localParts.push(local, data);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(CENTRAL_DIRECTORY_HEADER, 0);
    central.writeUInt16LE(VERSION_MADE_BY_UNIX, 4);
    central.writeUInt16LE(VERSION_NEEDED, 6);
    central.writeUInt16LE(UTF8_FLAG, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(FIXED_DOS_TIME, 12);
    central.writeUInt16LE(FIXED_DOS_DATE, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(externalAttributes, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centralParts.push(central);

    offset += local.length + data.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_OF_CENTRAL_DIRECTORY, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return new Uint8Array(Buffer.concat([...localParts, centralDirectory, end]));
}

function findEndOfCentralDirectory(view: DataView): number {
  const minimum = Math.max(0, view.byteLength - 22 - 0xffff);
  for (let offset = view.byteLength - 22; offset >= minimum; offset -= 1) {
    if (view.getUint32(offset, true) === END_OF_CENTRAL_DIRECTORY) return offset;
  }
  return -1;
}

/** Parse a stored or deflated ZIP and expose the central-directory facts verbatim. */
export function decodeZip(bytes: Uint8Array): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 22) throw new ZipFormatError('not a ZIP archive');
  const endOffset = findEndOfCentralDirectory(view);
  if (endOffset < 0) throw new ZipFormatError('missing end of central directory');
  const diskNumber = view.getUint16(endOffset + 4, true);
  const centralDisk = view.getUint16(endOffset + 6, true);
  const entriesOnDisk = view.getUint16(endOffset + 8, true);
  const totalEntries = view.getUint16(endOffset + 10, true);
  const centralSize = view.getUint32(endOffset + 12, true);
  const centralOffset = view.getUint32(endOffset + 16, true);
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new ZipFormatError('multi-disk archives are not supported');
  }
  if (centralOffset + centralSize > endOffset) {
    throw new ZipFormatError('central directory lies outside the archive');
  }
  const entries: ZipEntry[] = [];
  let offset = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== CENTRAL_DIRECTORY_HEADER) {
      throw new ZipFormatError('malformed central directory entry');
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
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > bytes.length) throw new ZipFormatError('truncated entry name');
    const name = Buffer.from(bytes.subarray(nameStart, nameEnd)).toString('utf8');
    offset = nameEnd + extraLength + commentLength;
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== LOCAL_FILE_HEADER) {
      throw new ZipFormatError(`missing local header for ${name}`);
    }
    const localMethod = view.getUint16(localOffset + 8, true);
    const localChecksum = view.getUint32(localOffset + 14, true);
    const localCompressedSize = view.getUint32(localOffset + 18, true);
    const localUncompressedSize = view.getUint32(localOffset + 22, true);
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.length) throw new ZipFormatError(`truncated data for ${name}`);
    if ((flags & 0x0001) !== 0) throw new ZipFormatError(`encrypted entry ${name}`);
    if (method !== 0 && method !== 8) {
      throw new ZipFormatError(`unsupported compression method ${method} for ${name}`);
    }
    if (method !== localMethod) throw new ZipFormatError(`local and central compression methods differ for ${name}`);
    const hasDataDescriptor = (flags & 0x0008) !== 0;
    if (hasDataDescriptor) {
      // A data-descriptor writer (such as Go's archive/zip) leaves the local
      // CRC and sizes zero and carries the true values after the data and in
      // the central directory. Some writers also fill both in; accept either.
      const localMatches =
        (localChecksum === 0 || localChecksum === checksum) &&
        (localCompressedSize === 0 || localCompressedSize === compressedSize) &&
        (localUncompressedSize === 0 || localUncompressedSize === uncompressedSize);
      if (!localMatches) throw new ZipFormatError(`inconsistent local header for ${name}`);
    } else if (
      localChecksum !== checksum ||
      localCompressedSize !== compressedSize ||
      localUncompressedSize !== uncompressedSize
    ) {
      throw new ZipFormatError(`inconsistent header sizes for ${name}`);
    }
    if (method === 0 && compressedSize !== uncompressedSize) {
      throw new ZipFormatError(`stored entry sizes differ for ${name}`);
    }
    const compressed = bytes.subarray(dataStart, dataEnd);
    let data: Uint8Array;
    if (method === 0) {
      data = bytes.slice(dataStart, dataEnd);
    } else {
      try {
        data = new Uint8Array(inflateRawSync(compressed));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new ZipFormatError(`deflate stream for ${name} is malformed: ${reason}`);
      }
      if (data.length !== uncompressedSize) {
        throw new ZipFormatError(`deflated entry size differs for ${name}`);
      }
    }
    const madeOnUnix = versionMadeBy >>> 8 === 3;
    const unixMode = madeOnUnix ? externalAttributes >>> 16 : null;
    const isSymlink = unixMode !== null && (unixMode & 0o170000) === 0o120000;
    const isDirectory =
      name.endsWith('/') || (unixMode !== null && (unixMode & 0o170000) === 0o040000);
    entries.push({
      name,
      data,
      method,
      crc32: checksum,
      unixMode,
      isSymlink,
      isDirectory,
    });
  }
  return entries;
}
