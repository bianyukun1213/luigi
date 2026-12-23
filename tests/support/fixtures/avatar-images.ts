/**
 * Tiny magic-byte image fixtures for avatar validation and upload tests.
 *
 * The core validates only the format signature and the byte ceiling, so these
 * do not need to be decodable pictures. Each has the right signature followed
 * by a few distinct bytes so hashes and wire bodies differ between fixtures.
 */

export function jpegBytes(tag = 1): Uint8Array {
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, tag, (tag * 7) & 0xff]);
}

export function pngBytes(tag = 1): Uint8Array {
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, tag, (tag * 11) & 0xff,
  ]);
}

export function gifBytes(tag = 1): Uint8Array {
  const header = tag % 2 === 0 ? 'GIF87a' : 'GIF89a';
  return Uint8Array.from([...header].map((character) => character.charCodeAt(0)).concat([tag, 0x3b]));
}

export function webpBytes(tag = 1): Uint8Array {
  const riff = 'RIFF';
  const webp = 'WEBP';
  return Uint8Array.from([
    ...[...riff].map((character) => character.charCodeAt(0)),
    0x10, 0x00, 0x00, 0x00,
    ...[...webp].map((character) => character.charCodeAt(0)),
    0x56, 0x50, 0x38, 0x20, tag,
  ]);
}

/** A valid PNG signature padded to `length` bytes with zeros. */
export function pngOfLength(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  return bytes;
}
