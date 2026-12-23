import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { AVATAR_MAX_BYTES, inspectAvatarImage } from '../../src/core/avatar.ts';
import { gifBytes, jpegBytes, pngBytes, pngOfLength, webpBytes } from '../support/fixtures/avatar-images.ts';

test('a valid JPEG, PNG, WebP, and GIF is accepted by its magic bytes and content addressed', () => {
  for (const [bytes, mediaType, extension] of [
    [jpegBytes(), 'image/jpeg', 'jpg'],
    [pngBytes(), 'image/png', 'png'],
    [webpBytes(), 'image/webp', 'webp'],
    [gifBytes(1), 'image/gif', 'gif'],
    [gifBytes(2), 'image/gif', 'gif'],
  ] as const) {
    const result = inspectAvatarImage(bytes);
    assert.equal(result.ok, true, `${mediaType} was accepted`);
    if (!result.ok) continue;
    const hash = createHash('sha256').update(bytes).digest('hex');
    assert.equal(result.avatar.mediaType, mediaType);
    assert.equal(result.avatar.extension, extension);
    assert.equal(result.avatar.contentHash, hash);
    assert.equal(result.avatar.key, `${hash}.${extension}`);
    assert.equal(result.avatar.byteLength, bytes.byteLength);
  }
});

test('the declared media type never changes the validated type or the object key', () => {
  const result = inspectAvatarImage(pngBytes(3), 'image/jpeg');
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.avatar.mediaType, 'image/png');
  assert.equal(result.avatar.extension, 'png');
  assert.ok(result.avatar.key.endsWith('.png'));
});

test('HTML, SVG, and mislabeled text are rejected even when declared as an image', () => {
  const samples: readonly (readonly [string | Uint8Array, string])[] = [
    ['<html><body>not an image</body></html>', 'image/jpeg'],
    ['<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'image/png'],
    ['plain text', 'image/gif'],
    [new Uint8Array([0xff, 0xd8]), 'image/jpeg'],
  ];
  for (const [text, declared] of samples) {
    const input = typeof text === 'string' ? Buffer.from(text, 'utf8') : text;
    const result = inspectAvatarImage(input, declared);
    assert.equal(result.ok, false, `${JSON.stringify(text)} was rejected`);
    if (result.ok) continue;
    assert.equal(result.reason, 'unsupported-format');
    assert.ok(result.detail.length > 0);
  }
});

test('zero bytes are empty, one byte over 1 MiB is too large, and exactly 1 MiB is accepted', () => {
  assert.equal(AVATAR_MAX_BYTES, 1_048_576);
  const empty = inspectAvatarImage(new Uint8Array(0));
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.equal(empty.reason, 'empty');

  const over = inspectAvatarImage(pngOfLength(AVATAR_MAX_BYTES + 1));
  assert.equal(over.ok, false);
  if (!over.ok) assert.equal(over.reason, 'too-large');

  const exact = inspectAvatarImage(pngOfLength(AVATAR_MAX_BYTES));
  assert.equal(exact.ok, true);
  if (exact.ok) assert.equal(exact.avatar.byteLength, AVATAR_MAX_BYTES);
});
