import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { APPLICATION_NAMES } from '../support/fixtures/application-names.ts';

/**
 * The architecture's load-bearing boundary: application knowledge belongs in
 * the extensions area, and an extension reaches the core only through the
 * declared interface.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, '../../src');
const TESTS = resolve(HERE, '..');
const EXTENSIONS_AREA = 'extensions';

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

test('core production source carries no history-import names, helpers, schemas or extension imports', () => {
  const found: string[] = [];
  const historyImportName = /history[-_ ]?import/i;
  const extensionArea = join(SRC, EXTENSIONS_AREA);
  for (const file of sourceFiles(SRC)) {
    const path = relativeToSrc(file);
    if (path === EXTENSIONS_AREA || path.startsWith(`${EXTENSIONS_AREA}/`)) continue;
    const text = readFileSync(file, 'utf8');
    text.split(/\r?\n/).forEach((line, index) => {
      if (historyImportName.test(line)) found.push(`${path}:${index + 1}: ${line.trim()}`);
    });
    for (const match of text.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const specifier = match[1] ?? '';
      if (!specifier.startsWith('.')) continue;
      const target = resolve(dirname(file), specifier);
      if (
        target === join(extensionArea, 'telegram') ||
        target.startsWith(`${join(extensionArea, 'telegram')}${sep}`) ||
        target.startsWith(join(extensionArea, 'telegram-'))
      ) {
        found.push(`${path}: imports the Telegram extension: ${specifier}`);
      }
    }
  }
  assert.deepEqual(
    found,
    [],
    'history-import routes, schemas, account selection and runtime helpers belong to the extension admin contribution',
  );
});

test('shipped extensions reach the core only through the declared extension interface', () => {
  const offenders: string[] = [];
  for (const file of sourceFiles(join(SRC, EXTENSIONS_AREA))) {
    const path = relativeToSrc(file);
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const specifier = match[1] ?? '';
      if (!specifier.startsWith('..')) continue;
      const target = resolve(dirname(file), specifier);
      const insideExtensionsArea =
        target === join(SRC, EXTENSIONS_AREA) ||
        target.startsWith(`${join(SRC, EXTENSIONS_AREA)}${sep}`);
      const allowed =
        target === join(SRC, 'extension', 'interface.ts') ||
        target === join(SRC, 'extension', 'admin.ts') ||
        target === join(SRC, 'extension', 'cli.ts') ||
        insideExtensionsArea ||
        (path === 'extensions/index.ts' && target === join(SRC, 'extension', 'registry.ts'));
      if (!allowed) offenders.push(`${path}: ${specifier}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    'an extension imports only through the extension interface, its admin and CLI host contracts, and its own helpers',
  );
});

test('no extension module imports the CLI framework', () => {
  const offenders: string[] = [];
  for (const file of sourceFiles(join(SRC, EXTENSIONS_AREA))) {
    const path = relativeToSrc(file);
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) {
      const specifier = match[1] ?? '';
      if (specifier === 'commander' || specifier.startsWith('commander/')) {
        offenders.push(`${path}: ${specifier}`);
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    'extensions describe CLI commands as library-neutral data; core adapts them to Commander',
  );
});

test('the fixtures depend only on the extension seam, and no production module imports a fixture', () => {
  const extensionInterface = join(SRC, 'extension', 'interface.ts');
  for (const fixture of [
    'support/doubles/reference-extension.ts',
    'support/doubles/hostile-extension.ts',
  ]) {
    const file = join(TESTS, fixture);
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const specifier = match[1] ?? '';
      if (!specifier.startsWith('.')) continue;
      const target = resolve(dirname(file), specifier);
      if (target === SRC || target.startsWith(`${SRC}${sep}`)) {
        assert.equal(
          target,
          extensionInterface,
          `${fixture} reaches production code only through the extension interface: ${specifier}`,
        );
      }
    }
  }

  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const specifier = match[1] ?? '';
      if (!specifier.startsWith('.')) continue;
      const target = resolve(dirname(file), specifier);
      assert.equal(
        target === TESTS || target.startsWith(`${TESTS}${sep}`),
        false,
        `${relativeToSrc(file)} depends on a fixture: ${specifier}`,
      );
    }
  }
});
