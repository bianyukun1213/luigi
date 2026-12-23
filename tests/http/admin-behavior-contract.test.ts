import { test } from 'node:test';
import assert from 'node:assert/strict';

import { stubAdminSurface } from '../support/doubles/admin-surface-double.ts';
import { buildHttpApp } from '../../src/http/app.ts';
import type { SourcePageRenderer } from '../../src/http/app.ts';

/**
 * Issue #80 behavior-rule proof tests for Admin JSON API rules that the
 * generated reference and the existing family contract tests do not pin.
 */

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

const AUTHORIZATION = { authorization: 'Bearer management-secret' };

test('mapping imports create no persistent import resource', async (t) => {
  let imports = 0;
  const admin = stubAdminSurface({
    async importSyndicationMappings() {
      imports += 1;
      return [];
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());

  const imported = await app.inject({
    method: 'POST',
    url: '/admin/api/syndication-mappings/imports',
    headers: { ...AUTHORIZATION, 'content-type': 'application/json' },
    payload: JSON.stringify({ mappings: [] }),
  });
  assert.equal(imported.statusCode, 200, imported.body);
  assert.equal(imported.headers.location, undefined, 'an import creates no addressable resource');
  assert.deepEqual(imported.json(), { imported: 0, items: [] });
  assert.equal(imports, 1);

  for (const request of [
    { method: 'GET' as const, url: '/admin/api/syndication-mappings/imports' },
    { method: 'GET' as const, url: '/admin/api/syndication-mappings/imports/import-1' },
    { method: 'DELETE' as const, url: '/admin/api/syndication-mappings/imports/import-1' },
  ]) {
    const response = await app.inject({ ...request, headers: AUTHORIZATION });
    assert.equal(response.statusCode, 404, `${request.method} ${request.url}`);
  }
});
