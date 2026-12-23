import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  checkBehaviorDocument,
  extractBehaviorRules,
  extractMarkdownLinks,
  extractTestTitles,
  type DocCheckEnvironment,
} from '../support/assertions/admin-doc-link-check.ts';
import { ADMIN_HTTP_API_TEST_FILES } from '../support/fixtures/admin-http-api-test-files.ts';

/**
 * Issue #80: the Admin JSON API behavior document links every behavior rule to
 * an existing exact test title. These checks read only the committed Markdown
 * artifacts and the referenced test sources; they import no app module.
 */

const CONTRACT_DIRECTORY = fileURLToPath(new URL('../../contracts/admin-json-api/', import.meta.url));
const BEHAVIOR_DOC = resolve(CONTRACT_DIRECTORY, 'behavior.md');
const REFERENCE_DOC = resolve(CONTRACT_DIRECTORY, 'generated/reference.md');
const API_TESTS_OUTSIDE_HTTP = new Set(
  ADMIN_HTTP_API_TEST_FILES.map((path) => `../../${path}`),
);

function fileEnvironment(baseDirectory: string): DocCheckEnvironment {
  const at = (href: string): string => resolve(baseDirectory, href.split('#')[0] ?? href);
  return {
    readText(href) {
      const path = at(href);
      return existsSync(path) && statSync(path).isFile() ? readFileSync(path, 'utf8') : undefined;
    },
    exists(href) {
      const path = at(href);
      return existsSync(path) && statSync(path).isFile();
    },
  };
}

function memoryEnvironment(files: Readonly<Record<string, string>>): DocCheckEnvironment {
  return {
    readText(href) {
      return Object.hasOwn(files, href) ? files[href] : undefined;
    },
    exists(href) {
      return Object.hasOwn(files, href);
    },
  };
}

function ruleDocument(testLink: string): string {
  return ['# Behavior', '', '- A rule that schemas cannot express.', `  Tests: ${testLink}`, ''].join(
    '\n',
  );
}

test('the Admin JSON API behavior document links every rule to a unique exact test title and an existing file', () => {
  const markdown = readFileSync(BEHAVIOR_DOC, 'utf8');
  const errors = checkBehaviorDocument(markdown, fileEnvironment(CONTRACT_DIRECTORY));
  assert.deepEqual(errors, [], errors.join('\n'));

  const rules = extractBehaviorRules(markdown);
  assert.ok(rules.length > 0, 'the behavior document contains behavior rules');
  assert.ok(
    extractMarkdownLinks(markdown).some((link) => link.href === 'generated/reference.md'),
    'the behavior document points readers to the generated reference with a relative link',
  );
  assert.equal(
    existsSync(REFERENCE_DOC),
    true,
    'the generated reference artifact exists at the linked path',
  );
});

test('Admin JSON API behavior rules cite only tests of the Admin HTTP API', () => {
  const markdown = readFileSync(BEHAVIOR_DOC, 'utf8');
  for (const rule of extractBehaviorRules(markdown)) {
    for (const link of rule.tests) {
      const file = link.href.split('#')[0] ?? link.href;
      const isHttpApiTest =
        file.startsWith('../../tests/http/') && !file.startsWith('../../tests/http/client/');
      assert.ok(
        isHttpApiTest || API_TESTS_OUTSIDE_HTTP.has(file),
        `line ${rule.line} cites a test outside the Admin HTTP API: ${link.href}`,
      );
    }
  }
});

test('every relative file link in the generated reference resolves from its directory', () => {
  const markdown = readFileSync(REFERENCE_DOC, 'utf8');
  const referenceDirectory = dirname(REFERENCE_DOC);
  for (const link of extractMarkdownLinks(markdown)) {
    if (/^(?:https?:|mailto:|#)/i.test(link.href)) continue;
    const file = link.href.split('#')[0] ?? link.href;
    if (file === '') continue;
    assert.equal(
      existsSync(resolve(referenceDirectory, file)),
      true,
      `line ${link.line}: ${link.href} resolves to an existing file`,
    );
  }
});

test('the behavior-rule checker accepts a valid exact single-quoted or double-quoted title', () => {
  const single = memoryEnvironment({
    '../tests/fake.test.ts': "test('alpha rule', async () => {});\n",
  });
  assert.deepEqual(
    checkBehaviorDocument(ruleDocument('[`alpha rule`](../tests/fake.test.ts)'), single),
    [],
  );

  const double = memoryEnvironment({
    '../tests/fake.test.ts': 'test("beta rule", async () => {});\n',
  });
  assert.deepEqual(
    checkBehaviorDocument(ruleDocument('[`beta rule`](../tests/fake.test.ts)'), double),
    [],
  );
});

test('the behavior-rule checker reports a missing test title', () => {
  const environment = memoryEnvironment({
    '../tests/fake.test.ts': "test('some other title', async () => {});\n",
  });
  const errors = checkBehaviorDocument(
    ruleDocument('[`absent title`](../tests/fake.test.ts)'),
    environment,
  );
  assert.equal(errors.length, 1, errors.join('\n'));
  assert.match(errors[0] ?? '', /test title is missing/);
  assert.match(errors[0] ?? '', /absent title/);
});

test('the behavior-rule checker reports an ambiguous test title declared twice in one test file', () => {
  const environment = memoryEnvironment({
    '../tests/fake.test.ts':
      "test('same title', async () => {});\n" + 'test("same title", async () => {});\n',
  });
  const errors = checkBehaviorDocument(
    ruleDocument('[`same title`](../tests/fake.test.ts)'),
    environment,
  );
  assert.equal(errors.length, 1, errors.join('\n'));
  assert.match(errors[0] ?? '', /test title is ambiguous/);
  assert.match(errors[0] ?? '', /2 declarations/);
});

test('the behavior-rule checker reports a rule with no test link and a broken relative file link', () => {
  const noTests = checkBehaviorDocument(
    ['# Behavior', '', '- A rule with no proof.', '', '[Reference](reference/does-not-exist.md)', ''].join(
      '\n',
    ),
    memoryEnvironment({}),
  );
  assert.ok(noTests.some((error) => /has no test link/.test(error)), noTests.join('\n'));
  assert.ok(
    noTests.some((error) => /markdown link target does not exist/.test(error)),
    noTests.join('\n'),
  );
});

test('test title extraction reads single, double and static template literals and skips interpolated templates', () => {
  const source = [
    "test('single quoted', () => {});",
    'test("double quoted", () => {});',
    'test(`static template`, () => {});',
    'test(`interpolated ${name}`, () => {});',
    "it('it title', () => {});",
  ].join('\n');
  assert.deepEqual(extractTestTitles(source), [
    'single quoted',
    'double quoted',
    'static template',
    'it title',
  ]);
});

test('Markdown link extraction reads code-span labels and ignores code-span examples', () => {
  const links = extractMarkdownLinks(
    [
      'Tests: [`accepts [] and still links`](../tests/fake.test.ts)',
      'Example: `[not a link](missing.md)`',
      'Reference: [guide](<docs/guide.md#setup> "Guide")',
    ].join('\n'),
  );
  assert.deepEqual(
    links.map(({ text, href, line }) => ({ text, href, line })),
    [
      { text: 'accepts [] and still links', href: '../tests/fake.test.ts', line: 1 },
      { text: 'guide', href: 'docs/guide.md#setup', line: 3 },
    ],
  );
});
