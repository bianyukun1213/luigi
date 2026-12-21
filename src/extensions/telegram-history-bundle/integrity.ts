/**
 * Shared byte-level checks for the history bundle fixture tooling.
 *
 * Content hashes, archive CRCs and avatar image sniffing have one definition
 * so the deterministic renderer, the reference validator and the contract
 * tests cannot drift from each other.
 */

import { createHash } from 'node:crypto';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

/** The existing luigi avatar contract's media-type-to-file-extension mapping. */
export const AVATAR_EXTENSION_BY_MEDIA_TYPE = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
} as const;

/** CRC-32 as used by ZIP (ISO 3309 / IEEE 802.3, reflected, initial 0xffffffff). */
export function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index] ?? 0;
    value = (CRC_TABLE[(value ^ byte) & 0xff] ?? 0) ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Media type implied by the same magic bytes luigi's avatar contract accepts. */
export function sniffImageMediaType(bytes: Uint8Array): string | undefined {
  const starts = (prefix: readonly number[], offset = 0): boolean =>
    bytes.length >= offset + prefix.length &&
    prefix.every((value, index) => bytes[offset + index] === value);
  const ascii = (offset: number, text: string): boolean =>
    starts(
      Array.from(text, (character) => character.charCodeAt(0)),
      offset,
    );
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  return undefined;
}
