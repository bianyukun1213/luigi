import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

import {
  BLOCKLIST_AUTHOR_EXAMPLE,
  BLOCKLIST_EXTENSION_WIDE_SCOPE_EXAMPLE,
  BLOCKLIST_SCOPE_EXAMPLE,
} from '../extensions/blocklist-examples.ts';
import type { HtmlElement } from '../fixtures/html-dom.ts';
import {
  attributeOf,
  descendantElements,
  elementsOf,
  elementsOfTag,
  elementsWithClass,
  hasClass,
  styleTextOf,
  textOf,
  titleOf,
  visibleBodyTextOf,
} from '../fixtures/html-dom.ts';
import { renderBlocklistShell } from './admin/views/blocklist.ts';
import { renderBlocklistShell as renderFromFacade } from './admin/views/blocklist.ts';

/**
 * The Blocklist page is an Eta document shell with navigation, the static
 * explanation and an empty client mount. Entry data, forms and feedback are
 * owned by the native browser module.
 */

function navigation(html: string): HtmlElement {
  const nav = elementsOf(html).find(
    (element) =>
      element.tagName === 'nav' && attributeOf(element, 'aria-label') === 'Admin views',
  );
  assert.ok(nav !== undefined, 'the shared admin tab header is present');
  return nav;
}

test('the Blocklist page renders an Eta shell with navigation and an empty client mount', () => {
  const html = renderBlocklistShell('/luigi/admin');
  assert.equal(titleOf(html), 'luigi admin — Blocklist');
  assert.equal(renderFromFacade('/luigi/admin'), html, 'the facade exports the shell renderer');

  const main = elementsOfTag(html, 'main')[0];
  assert.ok(main !== undefined);
  assert.equal(attributeOf(main, 'data-admin-root'), '/luigi/admin');

  const active = descendantElements(navigation(html)).filter(
    (element) => attributeOf(element, 'aria-current') === 'page',
  );
  assert.equal(active.length, 1);
  assert.equal(textOf(active[0] as HtmlElement).trim(), 'Blocklist');
  assert.equal(attributeOf(active[0] as HtmlElement, 'href'), '/luigi/admin/blocklist');

  assert.equal(textOf(elementsOfTag(html, 'h1')[0] as HtmlElement), 'Account blocklist');
  const text = visibleBodyTextOf(html);
  assert.match(text, /empty by default/i);
  assert.match(text, /default allow-all/i);
  assert.match(text, /every public interaction is allowed unless its author is listed/i);
  assert.match(text, /Matching is exact and case-sensitive against the canonical author identity/i);
  assert.match(text, /apply only to newly observed interactions/i);
  assert.match(text, /existing interactions, source pages, targets, and deliveries stay untouched/i);
  assert.match(text, /examined-without-a-Webmention window/i);
  assert.ok(text.includes(BLOCKLIST_EXTENSION_WIDE_SCOPE_EXAMPLE));
  assert.match(
    text,
    /The connected account's own author identity is an ordinary entry: add it or remove it with the same forms/,
  );
  assert.ok(
    elementsOfTag(html, 'a').some(
      (element) =>
        attributeOf(element, 'href') === '/luigi/admin/interactions' &&
        textOf(element) === 'Interactions',
    ),
    'the prose links to the Interactions tab',
  );

  const mounts = elementsOf(html).filter(
    (element) => attributeOf(element, 'data-blocklist-root') !== undefined,
  );
  assert.equal(mounts.length, 1, 'one client mount is present');
  const mount = mounts[0] as HtmlElement;
  assert.equal(textOf(mount), '', 'the server renders no blocklist data into the mount');
  assert.equal(descendantElements(mount).length, 0, 'the mount starts empty');
  assert.equal(attributeOf(mount, 'data-scope-example'), BLOCKLIST_SCOPE_EXAMPLE);
  assert.equal(attributeOf(mount, 'data-author-example'), BLOCKLIST_AUTHOR_EXAMPLE);
  assert.equal(
    attributeOf(mount, 'data-extension-wide-example'),
    BLOCKLIST_EXTENSION_WIDE_SCOPE_EXAMPLE,
  );
  assert.equal(attributeOf(mount, 'data-admin-root'), undefined, 'the root stays on main');

  const scripts = elementsOfTag(html, 'script');
  const inline = scripts.filter((element) => attributeOf(element, 'src') === undefined);
  const modules = scripts.filter((element) => attributeOf(element, 'src') !== undefined);
  assert.equal(inline.length, 1, 'the shared inline script stays rendered');
  assert.match(textOf(inline[0] as HtmlElement), /Intl\.DateTimeFormat/);
  assert.equal(modules.length, 1, 'the page names one native ES module entry');
  assert.equal(attributeOf(modules[0] as HtmlElement, 'type'), 'module');
  assert.equal(attributeOf(modules[0] as HtmlElement, 'src'), '/luigi/admin/client/blocklist.js');
  assert.equal(textOf(modules[0] as HtmlElement).trim(), '', 'the module carries no inline source');

  for (const tag of ['form', 'input', 'button', 'textarea', 'select', 'table', 'datalist', 'option']) {
    assert.equal(elementsOfTag(html, tag).length, 0, `the shell carries no server-rendered ${tag}`);
  }
  assert.equal(elementsWithClass(html, 'blocklist-entry').length, 0);
  assert.equal(elementsWithClass(html, 'notice').length, 0);
  assert.equal(html.includes('data/admin/api/blocklist'), false);
  assert.equal(html.includes('/api/blocklist'), false, 'no data API path is baked into the shell');
  assert.equal(html.includes('blocklist/remove'), false);
  assert.match(styleTextOf(html), /\.tabs/);
  assert.equal(elementsOf(html).some((element) => element.attrs.some((attr) => attr.name.startsWith('on'))), false);
});

test('the removed server-rendered Blocklist data template no longer exists', () => {
  assert.equal(
    existsSync(new URL('./templates/admin/blocklist.eta', import.meta.url)),
    false,
    'the old data template with server-rendered forms is deleted',
  );
  assert.equal(
    existsSync(new URL('./templates/admin/blocklist-shell.eta', import.meta.url)),
    true,
    'the new shell template exists',
  );
});

test('the Blocklist shell links and module entry follow the configured admin root', () => {
  const html = renderBlocklistShell('/admin');
  assert.ok(html.includes('src="/admin/client/blocklist.js"'));
  assert.ok(html.includes('href="/admin/interactions"'));
  assert.ok(html.includes('href="/admin/blocklist"'));
  assert.equal(html.includes('/luigi/admin'), false);
  assert.equal(elementsOf(html).some((element) => hasClass(element, 'tabs')), true);
});
