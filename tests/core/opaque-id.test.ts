import { test } from 'node:test';
import assert from 'node:assert/strict';

import { adminRootPath, sourcePagePath, sourceUrlFor } from '../../src/core/opaque-id.ts';

test('source URLs keep the public base path, with or without a trailing slash', () => {
  assert.equal(sourcePagePath('opaque-1'), '/i/opaque-1');
  assert.equal(sourceUrlFor('https://example.com', 'opaque-1'), 'https://example.com/i/opaque-1');
  assert.equal(
    sourceUrlFor('https://example.com/luigi', 'opaque-1'),
    'https://example.com/luigi/i/opaque-1',
  );
  assert.equal(
    sourceUrlFor('https://example.com/luigi/', 'opaque-1'),
    'https://example.com/luigi/i/opaque-1',
  );
  assert.equal(
    sourceUrlFor('https://example.com/apps/luigi/', 'opaque-1'),
    'https://example.com/apps/luigi/i/opaque-1',
  );
});

test('the admin root sits under the same normalized public base path', () => {
  assert.equal(adminRootPath(undefined), '/admin');
  assert.equal(adminRootPath(''), '/admin');
  assert.equal(adminRootPath('/'), '/admin');
  assert.equal(adminRootPath('/luigi'), '/luigi/admin');
  assert.equal(adminRootPath('/luigi/'), '/luigi/admin');
  assert.equal(adminRootPath('/apps/luigi/'), '/apps/luigi/admin');
});
