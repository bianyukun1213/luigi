import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { luigiVersion, readPackageVersion } from '../src/package-version.ts';
import { removeScratchDirectory } from './support/harness/scratch-directory.ts';

test('the startup version is the package.json version', () => {
  const manifest = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  assert.equal(luigiVersion, manifest.version);
});

test('a manifest without a usable version yields null', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-package-version-'));
  t.after(() => removeScratchDirectory(directory));

  const validPath = join(directory, 'valid.json');
  writeFileSync(validPath, JSON.stringify({ version: '2.3.4' }), 'utf8');
  assert.equal(readPackageVersion(pathToFileURL(validPath)), '2.3.4');

  const invalidContents: readonly (string | undefined)[] = [
    undefined,
    '{not json',
    JSON.stringify({ name: 'luigi' }),
    JSON.stringify({ version: 7 }),
    JSON.stringify({ version: null }),
    JSON.stringify({ version: '   ' }),
    JSON.stringify([]),
  ];
  for (const [index, contents] of invalidContents.entries()) {
    const path = join(directory, `invalid-${index}.json`);
    if (contents !== undefined) writeFileSync(path, contents, 'utf8');
    assert.equal(readPackageVersion(pathToFileURL(path)), null, `case ${index}`);
  }
});
