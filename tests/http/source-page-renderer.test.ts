import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mf2 } from 'microformats-parser';

import type { SourcePagePresentation } from '../../src/core/source-page.ts';
import { sourcePagePresentation } from '../../src/core/source-page.ts';
import { SOURCE_URL, sourcePageView as view } from '../support/fixtures/source-page.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  attributeOf,
  attributesOf,
  attributesOfTag,
  canonicalOf,
  descendantElements,
  elementsOf,
  elementsOfTag,
  elementsWithClass,
  entryUrlAnchors,
  hasClass,
  refreshDestinationOf,
  textOf,
  titleOf,
} from '../support/assertions/html-dom.ts';
import { renderSourcePageHtml } from '../../src/http/source-page-renderer.ts';

test('the shared web renderer lays out a core source-page presentation through Eta', () => {
  const html = renderSourcePageHtml(
    sourcePagePresentation(
      view({
        type: 'like-of',
        authorDisplayName: 'Bob',
        siloPermalink: 'https://fake.example/@bob/123',
        targetUrls: ['https://own.example/liked', 'https://own.example/also-mentioned'],
      }),
    ),
  );

  const parsed = mf2(html, { baseUrl: SOURCE_URL });
  const entry = parsed.items[0];
  assert.ok(entry !== undefined);
  assert.deepEqual(entry.type, ['h-entry']);
  assert.deepEqual(entry.properties['like-of'], ['https://own.example/liked']);
  assert.deepEqual(entry.properties['mention-of'], ['https://own.example/also-mentioned']);
  assert.deepEqual(entry.properties.url, ['https://fake.example/@bob/123']);
  assert.equal(titleOf(html), 'Interaction from Bob');
  assert.equal(canonicalOf(html), 'https://fake.example/@bob/123');
  assert.equal(refreshDestinationOf(html), 'https://fake.example/@bob/123');
});

test('an avatar is visually separated from the author name in profile-link and plain-name cards', () => {
  const avatarUrl = 'https://avatars.example/alice.jpg';
  for (const profileUrl of ['https://fake.example/@alice', undefined]) {
    const html = renderSourcePageHtml(
      sourcePagePresentation(
        view({
          authorDisplayName: 'Alice',
          authorHandle: '@alice',
          authorAvatarUrl: avatarUrl,
          ...(profileUrl === undefined ? {} : { authorProfileUrl: profileUrl }),
        }),
      ),
    );
    const card = elementsWithClass(html, 'h-card')[0];
    const avatar = elementsWithClass(html, 'u-photo')[0];
    const name = elementsWithClass(html, 'p-name')[0];
    assert.ok(card !== undefined, 'the author card is present');
    assert.ok(avatar !== undefined, 'the avatar is present');
    assert.ok(name !== undefined, 'the visible author name is present');
    assert.equal(attributeOf(avatar, 'src'), avatarUrl);
    if (profileUrl === undefined) {
      assert.equal(name.tagName, 'span');
    } else {
      assert.equal(name.tagName, 'a');
      assert.equal(attributeOf(name, 'href'), profileUrl);
      assert.ok(
        descendantElements(name).some(
          (element) =>
            hasClass(element, 'u-photo') && attributeOf(element, 'src') === avatarUrl,
        ),
        'the profile link wraps the avatar it precedes',
      );
    }
    assert.match(
      textOf(card),
      /^\s+Alice\s+@alice$/,
      'a whitespace separator sits between the alt-empty avatar and the visible name',
    );

    const parsedAuthor = mf2(html, { baseUrl: SOURCE_URL }).items[0]?.properties['author']?.[0];
    assert.ok(
      parsedAuthor !== undefined &&
        typeof parsedAuthor === 'object' &&
        'type' in parsedAuthor &&
        'properties' in parsedAuthor,
    );
    assert.deepEqual(parsedAuthor.type, ['h-card']);
    assert.deepEqual(parsedAuthor.properties['name'], ['Alice']);
    assert.deepEqual(parsedAuthor.properties['photo'], [avatarUrl]);
    assert.deepEqual(parsedAuthor.properties['nickname'], ['@alice']);
    if (profileUrl !== undefined) {
      assert.deepEqual(parsedAuthor.properties['url'], [profileUrl]);
    }
  }
});

test('the source page scopes dir=auto to the body and the author name', () => {
  for (const profileUrl of ['https://fake.example/@layla', undefined]) {
    const html = renderSourcePageHtml(
      sourcePagePresentation(
        view({
          authorDisplayName: 'ليلى',
          ...(profileUrl === undefined ? {} : { authorProfileUrl: profileUrl }),
        }),
      ),
    );

    const content = elementsWithClass(html, 'e-content')[0];
    const name = elementsWithClass(html, 'p-name')[0];
    assert.ok(content !== undefined, 'the rendered body is present');
    assert.ok(name !== undefined, 'the rendered author name is present');
    assert.equal(attributeOf(content, 'dir'), 'auto');
    assert.equal(attributeOf(name, 'dir'), 'auto');
    assert.equal(html.includes('dir="rtl"'), false, 'the surrounding English page stays in its own direction');
  }
});

test('hostile presentation text and attributes stay escaped and inject no markup', () => {
  const attack = `"><script>alert("x")</script><img src=x onerror=alert(1)>&'`;
  const presentation: SourcePagePresentation = {
    sourceUrl: `https://luigi.example/i/${attack}`,
    title: `Title ${attack}`,
    state: 'live',
    statusCode: 200,
    destinationUrl: `https://fake.example/@bob/1?q=${attack}`,
    destinationHost: `fake.example${attack}`,
    refresh: true,
    publishedAt: '2026-02-03T04:05:06.000Z',
    author: {
      name: `Name ${attack}`,
      nickname: `Nick ${attack}`,
      profileUrl: `https://fake.example/@bob?x=${attack}`,
      avatarUrl: `https://avatars.example.com/a.jpg?x=${attack}`,
    },
    body: `Body ${attack} </script></style><script>alert(2)</script>`,
    targets: [
      {
        url: `https://own.example/a?x=${attack}`,
        property: `u-in-reply-to${attack}`,
        host: `own.example${attack}`,
      },
      {
        url: `https://own.example/b?x=${attack}`,
        property: `u-mention-of${attack}`,
        host: `own.example${attack}`,
      },
    ],
  };

  const html = renderSourcePageHtml(presentation);
  assert.equal(html.includes('<script'), false, 'no hostile closing or opening script tag is emitted raw');
  assert.deepEqual(elementsOfTag(html, 'script'), []);
  assert.deepEqual(
    elementsOfTag(html, 'img').map(attributesOf),
    [{ class: 'u-photo', src: presentation.author.avatarUrl, alt: '' }],
    'the only image is the trusted avatar markup with the exact escaped source',
  );
  for (const element of elementsOf(html)) {
    for (const attribute of element.attrs) {
      assert.equal(attribute.name.startsWith('on'), false, `no event-handler attribute ${attribute.name}`);
    }
  }

  assert.equal(titleOf(html), presentation.title);
  assert.equal(canonicalOf(html), presentation.destinationUrl);
  assert.equal(refreshDestinationOf(html), presentation.destinationUrl);
  assert.equal(
    attributesOfTag(html, 'meta').find((meta) => meta['http-equiv'] === 'refresh')?.['content'],
    `0;url=${presentation.destinationUrl}`,
  );
  assert.deepEqual(
    elementsWithClass(html, 'e-content').map((element) => textOf(element)),
    [presentation.body],
  );

  assert.deepEqual(entryUrlAnchors(html), [
    { href: presentation.destinationUrl, rel: 'nofollow', text: presentation.destinationHost },
  ]);
  const anchors = elementsOfTag(html, 'a');
  const profile = anchors.find((anchor) => hasClass(anchor, 'p-name'));
  assert.ok(profile !== undefined);
  assert.equal(attributeOf(profile, 'href'), presentation.author.profileUrl);
  assert.equal(textOf(profile).trim(), presentation.author.name);
  assert.deepEqual(
    elementsWithClass(html, 'p-nickname').map((element) => textOf(element)),
    [presentation.author.nickname],
  );
  for (const target of presentation.targets) {
    const anchor = anchors.find((candidate) => attributeOf(candidate, 'href') === target.url);
    assert.ok(anchor !== undefined, 'the exact target URL parses back from the attribute');
    assert.equal(attributeOf(anchor, 'class'), target.property);
    assert.equal(textOf(anchor), target.host);
  }
  assert.equal(elementsWithClass(html, 'page').length, 1);
  assert.equal(elementsOfTag(html, 'style').length, 1);
});

test('raw template output is allowlisted to trusted Luigi-owned fragments', () => {
  const templatesDirectory = fileURLToPath(
    new URL('../../src/http/templates', import.meta.url),
  );
  const templateFiles = readdirSync(templatesDirectory, { recursive: true })
    .map(String)
    .map((name) => name.replaceAll('\\', '/'))
    .filter((name) => name.endsWith('.eta'));
  assert.ok(templateFiles.includes('source-page.eta'));
  assert.ok(templateFiles.includes('source-page-style.eta'));
  assert.ok(templateFiles.includes('admin/layout.eta'));
  assert.ok(templateFiles.includes('admin/accounts-shell.eta'));
  assert.equal(templateFiles.includes('admin/accounts.eta'), false, 'the old data template is removed');
  assert.ok(templateFiles.includes('admin/own-sites-shell.eta'));
  assert.equal(templateFiles.includes('admin/own-sites.eta'), false, 'the old data template is removed');
  assert.ok(templateFiles.includes('admin/tasks-shell.eta'));
  assert.equal(templateFiles.includes('admin/tasks.eta'), false, 'the old tasks data template is removed');
  assert.equal(
    templateFiles.includes('admin/partials/timestamp.eta'),
    false,
    'the old timestamp data template is removed',
  );

  const allowedRawFragments = new Set(["include('source-page-style')"]);
  // A raw include renders another Eta template (which escapes its data) and
  // the layout body is HTML Eta produced for this page. Those includes are
  // trusted Luigi-owned fragments. The import map JSON is serialized by
  // `serializeAdminImportMap`, which escapes the raw-text script hazards;
  // every other raw expression must be allowlisted.
  const trustedRaw = (expression: string): boolean =>
    allowedRawFragments.has(expression) ||
    expression === 'it.body' ||
    expression === 'it.importMapJson' ||
    /^include\('(?:admin\/)?(?:partials\/)?[a-z0-9-]+'(?:,\s*\{[\s\S]*\})?\)$/.test(expression);
  const rawExpressions: { readonly file: string; readonly expression: string }[] = [];
  for (const file of templateFiles) {
    const source = readFileSync(join(templatesDirectory, file), 'utf8');
    for (const match of source.matchAll(/<%~\s*([\s\S]*?)\s*%>/g)) {
      rawExpressions.push({ file, expression: match[1] ?? '' });
    }
  }
  assert.ok(rawExpressions.length > 0, 'the shared stylesheet is included as a trusted raw fragment');
  for (const { file, expression } of rawExpressions) {
    assert.ok(
      trustedRaw(expression),
      `${file} uses only allowlisted raw output, found: ${expression}`,
    );
  }
});

test('templates load from the module location in production and render fresh data from another working directory', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'luigi-eta-cwd-'));
  t.after(() => removeScratchDirectory(cwd));

  const moduleUrl = (path: string): string => new URL(path, import.meta.url).href;
  const script = [
    `import { sourcePagePresentation } from ${JSON.stringify(moduleUrl('../../src/core/source-page.ts'))};`,
    `import { sourcePageView } from ${JSON.stringify(moduleUrl('../support/fixtures/source-page.ts'))};`,
    `import { renderSourcePageHtml } from ${JSON.stringify(moduleUrl('../../src/http/source-page-renderer.ts'))};`,
    "const first = renderSourcePageHtml(sourcePagePresentation(sourcePageView({ authorDisplayName: 'First' })));",
    "const second = renderSourcePageHtml(sourcePagePresentation(sourcePageView({ authorDisplayName: 'Second' })));",
    'process.stdout.write(JSON.stringify({ first, second, cwd: process.cwd() }));',
  ].join('\n');

  const output = JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      cwd,
      env: { ...process.env, NODE_ENV: 'production' },
      encoding: 'utf8',
    }),
  ) as { first: string; second: string; cwd: string };

  assert.notEqual(output.cwd, process.cwd(), 'the child rendered from a different working directory');
  assert.equal(titleOf(output.first), 'Interaction from First');
  assert.equal(titleOf(output.second), 'Interaction from Second');
  assert.notEqual(output.first, output.second, 'production template caching still reads current view data');
  assert.deepEqual(mf2(output.first, { baseUrl: SOURCE_URL }).items[0]?.type, ['h-entry']);
});
