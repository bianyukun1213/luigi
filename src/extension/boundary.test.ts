import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { APPLICATION_NAMES } from '../extensions/application-names.ts';

/**
 * The architecture's load-bearing boundary: application knowledge belongs in
 * the extensions area, and an extension reaches the core only through the
 * declared interface.
 */

const SRC = fileURLToPath(new URL('..', import.meta.url));
const EXTENSIONS_AREA = 'extensions';
const ACCEPTANCE_MODULE = `extensions/${APPLICATION_NAMES.find((name) => name.startsWith('tele'))}-acceptance.ts`;

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...sourceFiles(full));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function relativeToSrc(file: string): string {
  return relative(SRC, file).split(sep).join('/');
}

test('no application name appears in the source tree outside the extensions area', () => {
  const applicationName = new RegExp(`\\b(?:${APPLICATION_NAMES.join('|')})\\b`, 'i');
  const found: string[] = [];

  for (const file of sourceFiles(SRC)) {
    const path = relativeToSrc(file);
    if (path === EXTENSIONS_AREA || path.startsWith(`${EXTENSIONS_AREA}/`)) continue;
    const nameMatch = applicationName.exec(path);
    if (nameMatch !== null) found.push(`${path}: path contains ${nameMatch[0]}`);
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      const match = applicationName.exec(line);
      if (match !== null) found.push(`${path}:${index + 1}: ${match[0]}`);
    });
  }

  assert.deepEqual(
    found,
    [],
    'application-specific knowledge belongs under src/extensions/; the core learns a silo only through SiloExtension',
  );
});

test('shipped extensions reach the core only through the declared extension interface', () => {
  const offenders: string[] = [];
  for (const file of sourceFiles(join(SRC, EXTENSIONS_AREA))) {
    const path = relativeToSrc(file);
    if (path.endsWith('.test.ts')) continue;
    // The acceptance module is test-only support: it composes the
    // shipped extension with the real core, fixtures and running service.
    if (path === ACCEPTANCE_MODULE) continue;
    // The test-only Bot API fixture may use the pure Fetch port guard; every
    // other core import of a production extension still has to cross the seam.
    const testBotApiFixture = /^extensions\/fake-.*-bot-api\.ts$/.test(path);
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const specifier = match[1] ?? '';
      if (!specifier.startsWith('..')) continue;
      const allowed =
        specifier === '../extension/interface.ts' ||
        (path === 'extensions/index.ts' && specifier === '../extension/registry.ts') ||
        (testBotApiFixture && specifier === '../http/fetch-port.ts');
      if (!allowed) offenders.push(`${path}: ${specifier}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    'an extension imports its contract and pure helpers only through src/extension/interface.ts',
  );
});

test('the fixtures depend only on the extension seam, and no production module imports a fixture', () => {
  const forbiddenFixtureImport =
    /from\s+['"](?:\.\.\/)+(?:core|repository|delivery|scheduling|http|service|config|extensions)\//;
  for (const path of ['fixtures/reference-extension.ts', 'fixtures/hostile-extension.ts']) {
    const text = readFileSync(join(SRC, path), 'utf8');
    assert.doesNotMatch(
      text,
      forbiddenFixtureImport,
      `${path} must be implementable with the extension interface alone`,
    );
  }

  const importsFixture = (specifier: string): boolean =>
    specifier.includes('fixtures/') || /-?fixtures\.ts$/.test(specifier);
  for (const file of sourceFiles(SRC)) {
    const path = relativeToSrc(file);
    if (
      path.startsWith('fixtures/') ||
      path.endsWith('.test.ts') ||
      path === ACCEPTANCE_MODULE
    ) {
      continue;
    }
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const specifier = match[1] ?? '';
      assert.equal(
        importsFixture(specifier),
        false,
        `${path} depends on a fixture: ${specifier}`,
      );
    }
  }
});
