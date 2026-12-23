import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The source tree holds production code. Tests, test support and fixture
 * generators live under tests/.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');
const SCRIPTS = join(ROOT, 'scripts');
const TESTS = join(ROOT, 'tests');
const SUPPORT = join(TESTS, 'support');
const SUPPORT_CATEGORIES = ['assertions', 'doubles', 'fixtures', 'generators', 'harness'];

function filesUnder(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...filesUnder(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

function display(file: string): string {
  return relative(ROOT, file).split(sep).join('/');
}

test('production code holds no tests and every test mirrors a production directory', () => {
  const productionTests = [...filesUnder(SRC), ...filesUnder(SCRIPTS)]
    .filter((file) => file.endsWith('.test.ts'))
    .map(display);
  assert.deepEqual(productionTests, [], 'test files live under tests/');

  const misplaced = filesUnder(TESTS)
    .filter((file) => file.endsWith('.test.ts') && !file.startsWith(`${SUPPORT}${sep}`))
    .filter((file) => !existsSync(join(SRC, dirname(relative(TESTS, file)))))
    .map(display);
  assert.deepEqual(misplaced, [], 'every test outside tests/support mirrors an existing src/ directory');
});

test('shared test code lives under tests/support in one of the five role categories', () => {
  const topLevel = readdirSync(SUPPORT, { withFileTypes: true });
  assert.deepEqual(
    topLevel.filter((entry) => entry.isFile()).map((entry) => entry.name),
    [],
    'tests/support has no files outside the role categories',
  );
  const unexpectedDirectories = topLevel
    .filter((entry) => entry.isDirectory() && !SUPPORT_CATEGORIES.includes(entry.name))
    .map((entry) => entry.name);
  assert.deepEqual(unexpectedDirectories, [], 'tests/support directories are the five role categories');
  for (const category of SUPPORT_CATEGORIES) {
    assert.equal(existsSync(join(SUPPORT, category)), true, `tests/support/${category} exists`);
  }

  const looseFiles = filesUnder(TESTS)
    .filter((file) => !file.endsWith('.test.ts') && !file.endsWith('README.md'))
    .filter((file) => !file.startsWith(`${SUPPORT}${sep}`))
    .map(display);
  assert.deepEqual(looseFiles, [], 'shared test code lives under tests/support');
});

test('production code imports nothing from tests', () => {
  const offenders: string[] = [];
  for (const file of [...filesUnder(SRC), ...filesUnder(SCRIPTS)]) {
    if (!/\.(?:ts|js|mjs)$/.test(file)) continue;
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      const specifier = match[1] ?? '';
      if (!specifier.startsWith('.')) continue;
      const target = resolve(dirname(file), specifier);
      if (target === TESTS || target.startsWith(`${TESTS}${sep}`)) {
        offenders.push(`${display(file)}: ${specifier}`);
      }
    }
  }
  assert.deepEqual(offenders, [], 'production code keeps its dependency direction toward src/');
});
