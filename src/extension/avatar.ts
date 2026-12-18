import { createHash } from 'node:crypto';

/**
 * The pure avatar contract shared by the core and extensions.
 *
 * Avatar bytes are validated here, once, at the core boundary. Extensions may
 * run the same inspection to choose among candidates, but nothing they declare
 * is trusted for storage: the media type that names the object's extension and
 * Content-Type comes from the magic bytes themselves, and the content hash is
 * the SHA-256 of those exact bytes. The public URL is therefore content
 * addressed and immutable.
 *
 * This module has no delivery, storage or application knowledge, so the
 * extension seam can re-export it without widening what an extension can reach.
 */

export const AVATAR_MAX_BYTES = 1_048_576;

/**
 * Response header the safe-fetch adapter sets when the response body hit its
 * byte ceiling and was truncated. A downloader treats a marked response as
 * oversized rather than trusting a valid-looking prefix.
 */
export const RESPONSE_TRUNCATED_HEADER = 'x-luigi-response-truncated';

export type AvatarMediaType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';

export type AvatarExtension = 'jpg' | 'png' | 'webp' | 'gif';

export interface InspectedAvatar {
  readonly mediaType: AvatarMediaType;
  readonly extension: AvatarExtension;
  /** SHA-256 hex digest of the validated bytes. */
  readonly contentHash: string;
  /** `${contentHash}.${extension}` — the object key without its configured prefix. */
  readonly key: string;
  readonly byteLength: number;
}

export type AvatarInspection =
  | { readonly ok: true; readonly avatar: InspectedAvatar }
  | {
      readonly ok: false;
      readonly reason: 'too-large' | 'unsupported-format' | 'empty';
      readonly detail: string;
    };

interface SniffedImage {
  readonly mediaType: AvatarMediaType;
  readonly extension: AvatarExtension;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function bytesStartWith(bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean {
  if (bytes.byteLength < offset + prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[offset + index] !== prefix[index]) return false;
  }
  return true;
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
  return bytesStartWith(
    bytes,
    Array.from(text, (character) => character.charCodeAt(0)),
    offset,
  );
}

function sniffImage(bytes: Uint8Array): SniffedImage | undefined {
  if (bytesStartWith(bytes, [0xff, 0xd8, 0xff])) {
    return { mediaType: 'image/jpeg', extension: 'jpg' };
  }
  if (bytesStartWith(bytes, PNG_SIGNATURE)) {
    return { mediaType: 'image/png', extension: 'png' };
  }
  if (asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a')) {
    return { mediaType: 'image/gif', extension: 'gif' };
  }
  if (asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WEBP')) {
    return { mediaType: 'image/webp', extension: 'webp' };
  }
  return undefined;
}

export function avatarExtensionFor(mediaType: AvatarMediaType): AvatarExtension {
  switch (mediaType) {
    case 'image/jpeg':
      return 'jpg';
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
  }
}

/**
 * Decide whether `bytes` is an avatar this service will publish.
 *
 * `declaredMediaType` is accepted only so a caller can pass what a silo or an
 * HTTP header claimed; it never decides acceptance, extension, or Content-Type.
 * Exactly `AVATAR_MAX_BYTES` is accepted; anything larger is rejected.
 */
export function inspectAvatarImage(
  bytes: Uint8Array,
  declaredMediaType?: string,
): AvatarInspection {
  if (bytes.byteLength === 0) {
    return {
      ok: false,
      reason: 'empty',
      detail: 'the avatar response was empty',
    };
  }
  if (bytes.byteLength > AVATAR_MAX_BYTES) {
    return {
      ok: false,
      reason: 'too-large',
      detail: `the avatar is ${bytes.byteLength} bytes, above the ${AVATAR_MAX_BYTES} byte limit`,
    };
  }
  const sniffed = sniffImage(bytes);
  if (sniffed === undefined) {
    const declared =
      typeof declaredMediaType === 'string' && declaredMediaType.trim() !== ''
        ? ` (declared as ${JSON.stringify(declaredMediaType)})`
        : '';
    return {
      ok: false,
      reason: 'unsupported-format',
      detail: `the bytes are not a JPEG, PNG, WebP, or GIF image${declared}`,
    };
  }
  const contentHash = createHash('sha256').update(bytes).digest('hex');
  return {
    ok: true,
    avatar: {
      mediaType: sniffed.mediaType,
      extension: sniffed.extension,
      contentHash,
      key: `${contentHash}.${sniffed.extension}`,
      byteLength: bytes.byteLength,
    },
  };
}
