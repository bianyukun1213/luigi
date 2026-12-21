import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  attributeOf,
  attributesOfTag,
  descendantElements,
  elementsOf,
  elementsOfTag,
  textOf,
  titleOf,
  visibleBodyTextOf,
} from '../fixtures/html-dom.ts';
import type { HtmlElement } from '../fixtures/html-dom.ts';
import { renderTasksShell } from './admin/views/tasks-shell.ts';

/**
 * Ticket 48: the Tasks page is an Eta HTML shell that carries navigation and
 * an empty mount for the native Tasks client module. The server renders no
 * task data and no trigger controls; the client fetches and controls the
 * RESTful task resources.
 */

function navLinks(html: string): Array<{ label: string; href: string; current: boolean }> {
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
    }));
}

test('the Tasks shell renders the shared navigation with Tasks active, an empty mount and the native module entry', () => {
  const html = renderTasksShell('/admin');
  assert.equal(titleOf(html), 'luigi admin — Scheduled tasks');
  assert.equal(attributesOfTag(html, 'html')[0]?.lang, 'en');

  const heading = elementsOfTag(html, 'h1');
  assert.equal(heading.length, 1);
  assert.equal(textOf(heading[0] as HtmlElement), 'Scheduled tasks');
  assert.match(visibleBodyTextOf(html), /background passes/);
  assert.match(visibleBodyTextOf(html), /remembers/i);

  const main = elementsOfTag(html, 'main')[0] as HtmlElement;
  assert.equal(attributeOf(main, 'data-admin-root'), '/admin');

  const links = navLinks(html);
  assert.deepEqual(
    links.map((link) => link.label),
    ['Accounts', 'Interactions', 'Authors', 'Blocklist', 'Mappings', 'Tasks', 'Own sites'],
  );
  assert.deepEqual(
    links.map((link) => link.href),
    [
      '/admin',
      '/admin/interactions',
      '/admin/authors',
      '/admin/blocklist',
      '/admin/mappings',
      '/admin/tasks',
      '/admin/own-sites',
    ],
  );
  assert.deepEqual(
    links.filter((link) => link.current).map((link) => link.label),
    ['Tasks'],
  );

  const mounts = elementsOf(html).filter(
    (element) => attributeOf(element, 'data-tasks-root') !== undefined,
  );
  assert.equal(mounts.length, 1, 'one client mount is present');
  const mount = mounts[0] as HtmlElement;
  assert.equal(textOf(mount), '', 'the server renders no task data into the mount');
  assert.equal(descendantElements(mount).length, 0, 'the mount starts empty');
  assert.equal(elementsOfTag(html, 'table').length, 0, 'no server-rendered task table');
  assert.equal(elementsOfTag(html, 'tr').length, 0, 'no server-rendered task rows');
  for (const tag of ['form', 'input', 'button', 'textarea', 'select']) {
    assert.equal(elementsOfTag(html, tag).length, 0, `the shell carries no ${tag} control`);
  }
  assert.equal(html.includes('Account poll'), false, 'no task label is baked into the shell');
  assert.equal(html.includes('Avatar storage'), false, 'no disabled reason is baked into the shell');
  assert.equal(html.includes('http-equiv="refresh"'), false, 'the shell does not declare a meta refresh');

  const scripts = elementsOfTag(html, 'script');
  const inline = scripts.filter((element) => attributeOf(element, 'src') === undefined);
  const modules = scripts.filter((element) => attributeOf(element, 'src') !== undefined);
  assert.equal(inline.length, 1, 'the shared inline script stays rendered');
  assert.match(textOf(inline[0] as HtmlElement), /Intl\.DateTimeFormat/);
  assert.equal(modules.length, 1, 'the page names one native ES module entry');
  assert.equal(attributeOf(modules[0] as HtmlElement, 'type'), 'module');
  assert.equal(attributeOf(modules[0] as HtmlElement, 'src'), '/admin/client/tasks.js');
  assert.equal(textOf(modules[0] as HtmlElement), '', 'the module is loaded by src');
});

test('the Tasks shell builds its navigation and module entry from the configured admin root', () => {
  const html = renderTasksShell('/luigi/admin');
  assert.equal(attributeOf(elementsOfTag(html, 'main')[0] as HtmlElement, 'data-admin-root'), '/luigi/admin');
  for (const link of navLinks(html)) {
    assert.ok(link.href.startsWith('/luigi/admin'), `nav link keeps the prefix: ${link.href}`);
  }
  const moduleScript = elementsOfTag(html, 'script').find(
    (element) => attributeOf(element, 'src') !== undefined,
  );
  assert.ok(moduleScript !== undefined);
  assert.equal(attributeOf(moduleScript, 'src'), '/luigi/admin/client/tasks.js');
  assert.equal(html.includes('src="/admin/'), false, 'no unprefixed module entry is rendered');
});
