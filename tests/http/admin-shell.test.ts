import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { renderAccountsShell } from '../../src/http/admin/views/accounts-shell.ts';
import { renderAuthorsShell } from '../../src/http/admin/views/authors-shell.ts';
import { renderBlocklistShell } from '../../src/http/admin/views/blocklist.ts';
import { renderMappingsShell } from '../../src/http/admin/views/mappings-shell.ts';
import { renderOAuthResultPage } from '../../src/http/admin/views/oauth-result.ts';
import { renderOwnSitesShell } from '../../src/http/admin/views/own-sites-shell.ts';
import { adminPageShell } from '../../src/http/admin/shell.ts';
import { renderTemplate } from '../../src/http/template-engine.ts';
import { PACKAGE_VERSION } from '../support/fixtures/package-version.ts';
import type { HtmlElement } from '../support/assertions/html-dom.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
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
  visibleBodyTextOf,
} from '../support/assertions/html-dom.ts';

/**
 * Ticket 34 and ticket 44: the shared Eta administration shell renders the
 * Accounts, Own sites and OAuth result documents. The Accounts page is now a
 * data-free shell with a native client module, so account rows and states are
 * covered by the client-module tests instead of server-rendered Eta views.
 */

interface NavLink {
  readonly label: string;
  readonly href: string;
  readonly current: boolean;
  readonly active: boolean;
}

function navigation(html: string): { readonly element: HtmlElement; readonly links: NavLink[] } {
  const nav = elementsOf(html).find(
    (element) => element.tagName === 'nav' && attributeOf(element, 'aria-label') === 'Admin views',
  );
  assert.ok(nav !== undefined, 'the shared administration navigation is present');
  const links = descendantElements(nav)
    .filter((element) => element.tagName === 'a')
    .map((element) => ({
      label: textOf(element).replace(/\s+/g, ' ').trim(),
      href: attributeOf(element, 'href') ?? '',
      current: attributeOf(element, 'aria-current') === 'page',
      active: hasClass(element, 'active'),
    }));
  return { element: nav, links };
}

function assertNavigation(html: string, activeLabel: string, root = '/admin'): void {
  const { links } = navigation(html);
  assert.deepEqual(
    links.map((link) => link.label),
    ['Accounts', 'Interactions', 'Authors', 'Blocklist', 'Mappings', 'Tasks', 'Own sites'],
    'the Authors tab sits after Interactions and before the rest of the shared tabs',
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
    const active = link.label === activeLabel;
    assert.equal(link.current, active, `${link.label}: aria-current marks the current view`);
    assert.equal(link.active, active, `${link.label}: only the current view is visually active`);
  }
}

test('the shared shell renders its document, navigation and inline style for every admin page', () => {
  const pages: readonly {
    readonly html: string;
    readonly title: string;
    readonly tab: string;
    readonly module?: string;
  }[] = [
    {
      html: renderAccountsShell('/luigi/admin'),
      title: 'Accounts',
      tab: 'Accounts',
      module: '/luigi/admin/client/accounts.js',
    },
    {
      html: renderBlocklistShell('/luigi/admin'),
      title: 'Blocklist',
      tab: 'Blocklist',
      module: '/luigi/admin/client/blocklist.js',
    },
    {
      html: renderAuthorsShell('/luigi/admin'),
      title: 'Authors',
      tab: 'Authors',
      module: '/luigi/admin/client/authors.js',
    },
    {
      html: renderOwnSitesShell('/luigi/admin'),
      title: 'Own sites',
      tab: 'Own sites',
      module: '/luigi/admin/client/own-sites.js',
    },
    {
      html: renderMappingsShell('/luigi/admin'),
      title: 'Syndication mappings',
      tab: 'Mappings',
      module: '/luigi/admin/client/mappings.js',
    },
  ];

  for (const page of pages) {
    assert.equal(titleOf(page.html), `luigi admin — ${page.title}`);
    assert.equal(attributesOfTag(page.html, 'html')[0]?.lang, 'en');
    assert.equal(
      attributesOfTag(page.html, 'meta').find((meta) => meta['name'] === 'viewport')?.['content'],
      'width=device-width, initial-scale=1',
    );
    assert.equal(elementsOfTag(page.html, 'main').length, 1);
    assert.equal(elementsOfTag(page.html, 'header').length, 1);
    assertNavigation(page.html, page.tab, '/luigi/admin');
    assert.equal(
      elementsWithClass(page.html, 'admin-version').map((element) => textOf(element)).join(''),
      `luigi ${PACKAGE_VERSION}`,
    );

    const styles = elementsOfTag(page.html, 'style');
    assert.equal(styles.length, 1, 'styles are inline');
    assert.match(textOf(styles[0] as HtmlElement), /\.tabs/);

    const scripts = elementsOfTag(page.html, 'script');
    const inlineScripts = scripts.filter((element) => attributeOf(element, 'src') === undefined);
    assert.equal(inlineScripts.length, 0, 'timestamp formatting lives in the client modules');
    const moduleScripts = scripts.filter((element) => attributeOf(element, 'src') !== undefined);
    if (page.module === undefined) {
      assert.equal(moduleScripts.length, 0, 'unmigrated pages load no client module');
    } else {
      assert.equal(moduleScripts.length, 1, 'the migrated page names one client module entry');
      assert.equal(attributeOf(moduleScripts[0] as HtmlElement, 'type'), 'module');
      assert.equal(attributeOf(moduleScripts[0] as HtmlElement, 'src'), page.module);
    }

    assert.deepEqual(
      elementsOfTag(page.html, 'link').map((element) => attributeOf(element, 'rel')),
      [],
      'no external stylesheet link is emitted',
    );
    for (const element of elementsOf(page.html)) {
      for (const name of ['src', 'href']) {
        const value = attributeOf(element, name);
        if (value === undefined) continue;
        assert.equal(value.startsWith('/'), true, `page-local ${name} stays on the configured root: ${value}`);
        assert.equal(value.startsWith('/luigi/admin'), true, `prefixed links keep the admin root: ${value}`);
      }
      for (const attribute of element.attrs) {
        assert.equal(attribute.name.startsWith('on'), false, `no inline handler ${attribute.name}`);
      }
    }
  }

  assert.equal(styleTextOf(pages[0]!.html), styleTextOf(pages[1]!.html), 'one shared stylesheet');
  assert.equal(styleTextOf(pages[0]!.html), styleTextOf(pages[2]!.html), 'one shared stylesheet');
});

test('the version label sits after the shared navigation and is omitted when the manifest has no version', () => {
  const html = renderAccountsShell('/admin');
  const header = elementsOfTag(html, 'header')[0] as HtmlElement;
  assert.equal(hasClass(header, 'admin-header'), true, 'the shared header owns the row layout');
  const version = elementsWithClass(html, 'admin-version');
  assert.equal(version.length, 1);
  assert.equal(textOf(version[0] as HtmlElement), `luigi ${PACKAGE_VERSION}`);
  assert.equal(
    descendantElements(navigation(html).element).some((element) =>
      hasClass(element, 'admin-version'),
    ),
    false,
    'the version label is outside the navigation landmark',
  );
  const headerHtml = textOf(header);
  assert.ok(
    headerHtml.indexOf('Accounts') < headerHtml.indexOf(`luigi ${PACKAGE_VERSION}`),
    'the server-rendered version follows the navigation in document order',
  );

  const unavailable = renderTemplate(
    'admin/accounts-shell',
    adminPageShell({
      title: 'Accounts',
      adminRoot: '/admin',
      activeTab: 'accounts',
      version: null,
    }),
  );
  assert.equal(elementsWithClass(unavailable, 'admin-version').length, 0);
  assert.equal(elementsOfTag(unavailable, 'header').length, 1);
});

test('the Accounts page is an Eta shell with navigation, an empty mount and a native module entry and carries no data', () => {
  const html = renderAccountsShell('/luigi/admin');
  assertNavigation(html, 'Accounts', '/luigi/admin');

  const heading = elementsOfTag(html, 'h1');
  assert.equal(heading.length, 1);
  assert.equal(textOf(heading[0] as HtmlElement), 'Silo accounts');
  const text = visibleBodyTextOf(html);
  assert.match(text, /silo accounts/);
  assert.match(text, /luigi CLI/);

  const main = elementsOfTag(html, 'main')[0] as HtmlElement;
  assert.equal(attributeOf(main, 'data-admin-root'), '/luigi/admin');
  const mounts = elementsOf(html).filter(
    (element) => attributeOf(element, 'data-accounts-root') !== undefined,
  );
  assert.equal(mounts.length, 1, 'one client mount is present');
  const mount = mounts[0] as HtmlElement;
  assert.equal(textOf(mount), '', 'the server renders no account data into the mount');
  assert.equal(descendantElements(mount).length, 0, 'the mount starts empty');
  for (const tag of ['form', 'input', 'button', 'table', 'textarea', 'select']) {
    assert.equal(elementsOfTag(html, tag).length, 0, `the shell carries no server ${tag}`);
  }
  assert.equal(html.includes('/api/accounts'), false, 'no legacy form action is rendered');
  assert.equal(html.includes('@alice@fake.example'), false, 'the shell carries no account identity');

  const scripts = elementsOfTag(html, 'script');
  const inline = scripts.filter((element) => attributeOf(element, 'src') === undefined);
  const modules = scripts.filter((element) => attributeOf(element, 'src') !== undefined);
  assert.equal(inline.length, 0, 'the shell carries no inline script');
  assert.equal(modules.length, 1, 'the page names one native ES module entry');
  assert.equal(attributeOf(modules[0] as HtmlElement, 'type'), 'module');
  assert.equal(attributeOf(modules[0] as HtmlElement, 'src'), '/luigi/admin/client/accounts.js');
  assert.equal(elementsOfTag(html, 'img').length, 0);
});

test('the shared admin stylesheet themes controls with colored rounded buttons and accessible states', () => {
  const css = styleTextOf(renderMappingsShell('/admin'));
  const ruleFor = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css);
    assert.ok(match !== null, `the stylesheet has a ${selector} rule`);
    return match[1] ?? '';
  };
  const declaration = (rule: string, property: string): string | undefined =>
    new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(rule)?.[1]?.trim();
  const expectDeclaration = (
    selector: string,
    property: string,
    pattern: RegExp,
    message: string,
  ): void => {
    const value = declaration(ruleFor(selector), property);
    assert.ok(value !== undefined, `${message}: ${selector} declares ${property}`);
    assert.match(value, pattern, `${message}: ${selector} ${property}`);
  };

  const tokens = ruleFor(':root');
  for (const token of [
    '--accent',
    '--secondary-border',
    '--danger',
    '--success',
    '--warning',
    '--border',
    '--radius',
  ]) {
    assert.ok(declaration(tokens, token) !== undefined, `the theme defines ${token}`);
  }

  expectDeclaration('button', 'border', /^1px solid var\(--button-border\)$/, 'buttons have colored borders');
  expectDeclaration('button', 'border-radius', /^var\(--radius\)$/, 'buttons have rounded corners');
  expectDeclaration('button', 'margin-block', /^\.25rem$/, 'buttons carry vertical spacing');
  expectDeclaration(
    'button',
    'margin-inline-end',
    /^\.5rem$/,
    'buttons carry spacing on their inline end',
  );
  assert.equal(
    declaration(ruleFor('button'), 'margin'),
    undefined,
    'button spacing uses logical rather than physical axes',
  );
  expectDeclaration(
    '.button-secondary',
    '--button-border',
    /^var\(--secondary-border\)$/,
    'secondary button uses the neutral border',
  );
  expectDeclaration(
    '.button-danger',
    '--button-border',
    /^var\(--danger\)$/,
    'danger button uses the red border',
  );
  expectDeclaration('button:focus-visible', 'outline', /^2px solid var\(--accent\)$/, 'buttons show a focus ring');
  expectDeclaration('button:disabled', 'cursor', /^not-allowed$/, 'disabled buttons keep a clear disabled state');
  expectDeclaration('button:disabled', 'opacity', /^\.55$/, 'disabled buttons keep their color hierarchy');

  expectDeclaration('label', 'display', /^block$/, 'labels sit above their controls');
  expectDeclaration('.task-force', 'display', /^inline-flex$/, 'inline checkbox labels stay beside their controls');
  expectDeclaration(
    'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]),select,textarea',
    'border-radius',
    /^var\(--radius\)$/,
    'form controls share the rounded border treatment',
  );
  expectDeclaration(
    'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]),select,textarea',
    'box-sizing',
    /^border-box$/,
    'form controls keep their padding inside the available width',
  );
  expectDeclaration(
    'input:focus-visible,select:focus-visible,textarea:focus-visible',
    'outline',
    /^2px solid var\(--accent\)$/,
    'controls show a focus ring',
  );
  expectDeclaration('input[type="file"]', 'display', /^block$/, 'file inputs occupy their own row');
  expectDeclaration('input[type="file"]', 'padding', /^\.4rem \.55rem$/, 'file inputs share the control padding');
  expectDeclaration(
    'input[type="file"]::file-selector-button',
    'margin-inline-end',
    /^\.6rem$/,
    'the file selector button keeps its gap on the inline end',
  );
  expectDeclaration(
    'th,td',
    'text-align',
    /^start$/,
    'table cell text follows the document direction',
  );
  expectDeclaration(
    '.tasks .state,.tasks .pending-force',
    'margin-inline-end',
    /^\.4rem$/,
    'task state labels keep their spacing on the inline end',
  );
  expectDeclaration(
    '.task-force',
    'margin-inline-start',
    /^\.25rem$/,
    'the force label keeps its spacing on the inline start',
  );
  expectDeclaration(
    'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]):disabled,select:disabled,textarea:disabled',
    'cursor',
    /^not-allowed$/,
    'disabled form controls stay visibly disabled',
  );
  expectDeclaration(
    'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]):disabled,select:disabled,textarea:disabled',
    'background',
    /^var\(--disabled-bg\)$/,
    'disabled form controls override the enabled control surface',
  );
  assert.match(declaration(ruleFor('input[type="file"]'), 'margin') ?? '', /[1-9]/, 'file inputs carry spacing');
  expectDeclaration('textarea', 'display', /^block$/, 'textareas occupy their own row');
  expectDeclaration('textarea', 'width', /^100%$/, 'textareas fill the available width');
});

test('the shared header and every spacing rule use logical direction properties', () => {
  const css = styleTextOf(renderAccountsShell('/admin'));
  const ruleFor = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css);
    assert.ok(match !== null, `the stylesheet has a ${selector} rule`);
    return match[1] ?? '';
  };
  const declaration = (rule: string, property: string): string | undefined =>
    new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(rule)?.[1]?.trim();

  assert.match(ruleFor('.admin-header'), /display\s*:\s*flex/);
  assert.match(ruleFor('.admin-header'), /flex-wrap\s*:\s*wrap/);
  assert.match(ruleFor('.admin-header'), /align-items\s*:\s*center/);
  assert.equal(declaration(ruleFor('.admin-version'), 'margin-inline-start'), 'auto');
  assert.equal(
    /(?:^|[;{])\s*(?:margin|padding|border)-(?:left|right)\s*:/.test(css),
    false,
    'the stylesheet uses no physical horizontal longhands',
  );
  assert.equal(
    /text-align\s*:\s*(?:left|right)\b/.test(css),
    false,
    'text alignment follows the element direction',
  );
  assert.equal(
    /float\s*:\s*(?:left|right)\b/.test(css),
    false,
    'the stylesheet does not float content to a physical side',
  );
});

test('the own-sites page is an Eta shell with navigation and a module entry and carries no data', () => {
  const html = renderOwnSitesShell('/admin');
  assertNavigation(html, 'Own sites');

  const heading = elementsOfTag(html, 'h1');
  assert.equal(textOf(heading[0] as HtmlElement), 'Own sites');
  assert.match(visibleBodyTextOf(html), /configuration file/);
  assert.match(visibleBodyTextOf(html), /read-only/);
  const main = elementsOfTag(html, 'main')[0] as HtmlElement;
  assert.equal(attributeOf(main, 'data-admin-root'), '/admin');

  const mounts = elementsOf(html).filter(
    (element) => attributeOf(element, 'data-own-sites-root') !== undefined,
  );
  assert.equal(mounts.length, 1, 'one client mount is present');
  const mount = mounts[0] as HtmlElement;
  assert.equal(textOf(mount), '', 'the server renders no domain data into the mount');
  assert.equal(descendantElements(mount).length, 0, 'the mount starts empty');
  assert.equal(elementsWithClass(html, 'own-sites').length, 0, 'no server-rendered data list');

  const scripts = elementsOfTag(html, 'script');
  const inline = scripts.filter((element) => attributeOf(element, 'src') === undefined);
  const modules = scripts.filter((element) => attributeOf(element, 'src') !== undefined);
  assert.equal(inline.length, 0, 'the shell carries no inline script');
  assert.equal(modules.length, 1, 'the page names one native ES module entry');
  assert.equal(attributeOf(modules[0] as HtmlElement, 'type'), 'module');
  assert.equal(attributeOf(modules[0] as HtmlElement, 'src'), '/admin/client/own-sites.js');
  assert.equal(
    modules.some((element) => textOf(element).trim() !== ''),
    false,
    'the module is loaded by src and carries no inline source',
  );
  assert.equal(elementsOfTag(html, 'img').length, 0);
  for (const tag of ['form', 'input', 'button', 'textarea', 'select']) {
    assert.equal(elementsOfTag(html, tag).length, 0, `the read-only shell carries no ${tag}`);
  }
});

test('the authors page is an Eta shell after Interactions with navigation, a module entry and an empty client mount', () => {
  const html = renderAuthorsShell('/admin');
  assertNavigation(html, 'Authors');

  const heading = elementsOfTag(html, 'h1');
  assert.equal(textOf(heading[0] as HtmlElement), 'Authors');
  const intro = visibleBodyTextOf(html);
  assert.match(intro, /Recorded/i);
  assert.match(intro, /refresh/i);
  const main = elementsOfTag(html, 'main')[0] as HtmlElement;
  assert.equal(attributeOf(main, 'data-admin-root'), '/admin');

  const mounts = elementsOf(html).filter(
    (element) => attributeOf(element, 'data-authors-root') !== undefined,
  );
  assert.equal(mounts.length, 1, 'one client mount is present');
  const mount = mounts[0] as HtmlElement;
  assert.equal(textOf(mount), '', 'the server renders no author data into the mount');
  assert.equal(descendantElements(mount).length, 0, 'the mount starts empty');
  assert.equal(elementsWithClass(html, 'author').length, 0, 'no server-rendered author rows');

  const scripts = elementsOfTag(html, 'script');
  const inline = scripts.filter((element) => attributeOf(element, 'src') === undefined);
  const modules = scripts.filter((element) => attributeOf(element, 'src') !== undefined);
  assert.equal(inline.length, 0, 'the shell carries no inline script');
  assert.equal(modules.length, 1, 'the page names one native ES module entry');
  assert.equal(attributeOf(modules[0] as HtmlElement, 'type'), 'module');
  assert.equal(attributeOf(modules[0] as HtmlElement, 'src'), '/admin/client/authors.js');
  assert.equal(
    modules.some((element) => textOf(element).trim() !== ''),
    false,
    'the module is loaded by src and carries no inline source',
  );
  assert.equal(elementsOfTag(html, 'img').length, 0);
  for (const tag of ['form', 'input', 'button', 'textarea', 'select', 'table']) {
    assert.equal(elementsOfTag(html, tag).length, 0, `the shell carries no server-rendered ${tag}`);
  }
});

test('the OAuth result page renders through the shared Eta layout and escapes its title and detail', () => {
  const attack = `"><script>alert("result")</script><img src=x onerror=alert(1)>&'`;
  const html = renderOAuthResultPage(`title-${attack}`, `detail-${attack}`);

  assert.equal(elementsOfTag(html, 'script').length, 0, 'the result page carries no script element');
  assert.equal(elementsOfTag(html, 'img').length, 0, 'hostile result text creates no image element');
  assert.equal(html.includes('<script>alert'), false);
  for (const element of elementsOf(html)) {
    for (const attribute of element.attrs) {
      assert.equal(attribute.name.startsWith('on'), false, `no event handler ${attribute.name}`);
    }
  }
  const heading = elementsOfTag(html, 'h1')[0];
  assert.ok(heading !== undefined);
  assert.equal(textOf(heading), `title-${attack}`);
  assert.ok(titleOf(html).includes(`title-${attack}`));
  const detail = elementsWithClass(html, 'oauth-detail')[0];
  assert.ok(detail !== undefined);
  assert.equal(textOf(detail), `detail-${attack}`);
  assert.equal(elementsOfTag(html, 'style').length, 1, 'the shared inline style is rendered');
  assert.equal(html.includes('<script'), false);
});

test('production template caching still renders current admin data from another working directory', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'luigi-admin-eta-cwd-'));
  t.after(() => removeScratchDirectory(cwd));

  const moduleUrl = (path: string): string => new URL(path, import.meta.url).href;
  const script = [
    `import { renderOAuthResultPage } from ${JSON.stringify(moduleUrl('../../src/http/admin/views/oauth-result.ts'))};`,
    "const first = renderOAuthResultPage('Title', '@first@fake.example');",
    "const second = renderOAuthResultPage('Title', '@second@fake.example');",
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
  assert.equal(titleOf(output.first), 'luigi admin — Title');
  assert.ok(visibleBodyTextOf(output.first).includes('@first@fake.example'));
  assert.ok(visibleBodyTextOf(output.second).includes('@second@fake.example'));
  assert.equal(visibleBodyTextOf(output.second).includes('@first@fake.example'), false);
  assert.equal(styleTextOf(output.first), styleTextOf(output.second));
});
