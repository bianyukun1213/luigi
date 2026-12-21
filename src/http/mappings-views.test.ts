import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { HtmlElement } from '../fixtures/html-dom.ts';
import {
  attributeOf,
  attributesOfTag,
  descendantElements,
  elementsOf,
  elementsOfTag,
  elementsWithClass,
  hasClass,
  styleTextOf,
  textOf,
  titleOf,
} from '../fixtures/html-dom.ts';
import { renderMappingsShell } from './admin/views/mappings-shell.ts';
import { renderOwnSitesShell } from './admin/views/own-sites-shell.ts';

/**
 * The Syndication mappings page is an Eta shell that loads the native browser
 * client module; the server bakes no mapping data, discovery state or import
 * form into the document. Assertions read the parsed document, its attributes,
 * roles and text; no test freezes whitespace, attribute order or tag adjacency.
 */

interface NavLink {
  readonly label: string;
  readonly href: string;
  readonly current: boolean;
  readonly active: boolean;
}

function navigation(html: string): NavLink[] {
  const nav = elementsOf(html).find(
    (element) => element.tagName === 'nav' && attributeOf(element, 'aria-label') === 'Admin views',
  );
  assert.ok(nav !== undefined, 'the shared administration navigation is present');
  return descendantElements(nav)
    .filter((element) => element.tagName === 'a')
    .map((element) => ({
      label: textOf(element).replace(/\s+/g, ' ').trim(),
      href: attributeOf(element, 'href') ?? '',
      current: attributeOf(element, 'aria-current') === 'page',
      active: hasClass(element, 'active'),
    }));
}

function assertNavigation(html: string, root: string): void {
  const links = navigation(html);
  assert.deepEqual(
    links.map((link) => link.label),
    ['Accounts', 'Interactions', 'Authors', 'Blocklist', 'Mappings', 'Tasks', 'Own sites'],
  );
  assert.deepEqual(
    links.map((link) => link.href),
    [
      root,
      `${root}/interactions`,
      `${root}/authors`,
      `${root}/blocklist`,
      `${root}/mappings`,
      `${root}/tasks`,
      `${root}/own-sites`,
    ],
  );
  for (const link of links) {
    const current = link.label === 'Mappings';
    assert.equal(link.current, current, `${link.label}: aria-current marks the current view`);
    assert.equal(link.active, current, `${link.label}: only the current view is visually active`);
  }
}

function inlineScriptText(html: string): string {
  const scripts = elementsOfTag(html, 'script').filter(
    (element) => attributeOf(element, 'src') === undefined,
  );
  assert.equal(scripts.length, 1, 'the shell carries one shared inline script');
  return textOf(scripts[0] as HtmlElement);
}

test('the mappings page renders through the shared admin shell with the Mappings tab current under root and prefixed roots', () => {
  const rootPage = renderMappingsShell('/admin');
  const prefixedPage = renderMappingsShell('/luigi/admin');

  for (const [html, root] of [
    [rootPage, '/admin'],
    [prefixedPage, '/luigi/admin'],
  ] as const) {
    assert.equal(titleOf(html), 'luigi admin — Syndication mappings');
    assert.equal(attributesOfTag(html, 'html')[0]?.lang, 'en');
    const headings = elementsOfTag(html, 'h1');
    assert.equal(headings.length, 1);
    assert.equal(textOf(headings[0] as HtmlElement), 'Syndication mappings');
    assert.equal(elementsOfTag(html, 'main').length, 1);
    assert.equal(attributeOf(elementsOfTag(html, 'main')[0] as HtmlElement, 'data-admin-root'), root);
    assert.equal(elementsOfTag(html, 'header').length, 1);
    assertNavigation(html, root);

    const styles = elementsOfTag(html, 'style');
    assert.equal(styles.length, 1, 'styles stay inline');
    const scripts = elementsOfTag(html, 'script');
    const inline = scripts.filter((element) => attributeOf(element, 'src') === undefined);
    const modules = scripts.filter((element) => attributeOf(element, 'src') !== undefined);
    assert.equal(inline.length, 1, 'the page carries one shared inline script');
    assert.match(textOf(inline[0] as HtmlElement), /Intl\.DateTimeFormat/);
    assert.equal(modules.length, 1, 'the page names one native ES module entry');
    assert.equal(attributeOf(modules[0] as HtmlElement, 'type'), 'module');
    assert.equal(attributeOf(modules[0] as HtmlElement, 'src'), `${root}/client/mappings.js`);
    assert.equal(textOf(modules[0] as HtmlElement).trim(), '', 'the module loads by src');

    const mounts = elementsOf(html).filter(
      (element) => attributeOf(element, 'data-mappings-root') !== undefined,
    );
    assert.equal(mounts.length, 1, 'one client mount is present');
    const mount = mounts[0] as HtmlElement;
    assert.equal(attributeOf(mount, 'id'), 'mappings-root');
    assert.equal(textOf(mount), '', 'the server renders no mapping data into the mount');
    assert.equal(descendantElements(mount).length, 0, 'the mount starts empty');

    assert.equal(elementsWithClass(html, 'mappings').length, 0, 'no server-rendered mapping table');
    assert.equal(elementsWithClass(html, 'mappings-summary').length, 0, 'no server-rendered summary');
    assert.equal(elementsWithClass(html, 'mapping').length, 0, 'no server-rendered mapping rows');
    assert.equal(html.includes('data-mapping-id'), false);
    assert.equal(html.includes('data-active'), false);
    for (const tag of ['form', 'input', 'button', 'textarea', 'select']) {
      assert.equal(elementsOfTag(html, tag).length, 0, `the shell carries no ${tag}`);
    }
    assert.deepEqual(
      elementsOfTag(html, 'link').map((element) => attributeOf(element, 'rel')),
      [],
      'no external stylesheet link is emitted',
    );
    for (const element of elementsOf(html)) {
      for (const name of ['src', 'href']) {
        const value = attributeOf(element, name);
        if (value === undefined) continue;
        assert.equal(value.startsWith(root), true, `${name} stays on the admin root: ${value}`);
      }
      for (const attribute of element.attrs) {
        assert.equal(attribute.name.startsWith('on'), false, `no inline handler ${attribute.name}`);
      }
    }
  }

  const ownSites = renderOwnSitesShell('/admin');
  assert.equal(styleTextOf(rootPage), styleTextOf(ownSites), 'one shared stylesheet');
  assert.equal(inlineScriptText(rootPage), inlineScriptText(ownSites), 'one shared script');
});

test('hostile text is never part of the static mappings shell', () => {
  const html = renderMappingsShell('/admin');
  assert.equal(elementsOfTag(html, 'img').length, 0);
  assert.equal(html.includes('<script>alert'), false);
  for (const element of elementsOf(html)) {
    for (const attribute of element.attrs) {
      assert.equal(attribute.name.startsWith('on'), false, `no event-handler attribute ${attribute.name}`);
    }
  }
});

test('production template caching renders the mappings shell from another working directory', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'luigi-mappings-eta-cwd-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const moduleUrl = (path: string): string => new URL(path, import.meta.url).href;
  const script = [
    `import { renderMappingsShell } from ${JSON.stringify(moduleUrl('./admin/views/mappings-shell.ts'))};`,
    "const first = renderMappingsShell('/admin');",
    "const second = renderMappingsShell('/luigi/admin');",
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
  assert.equal(titleOf(output.first), 'luigi admin — Syndication mappings');
  assert.equal(titleOf(output.second), 'luigi admin — Syndication mappings');
  assert.ok(output.first.includes('/admin/client/mappings.js'));
  assert.ok(output.second.includes('/luigi/admin/client/mappings.js'));
  assert.equal(styleTextOf(output.first), styleTextOf(output.second));
});
