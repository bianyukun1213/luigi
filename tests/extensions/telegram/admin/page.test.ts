import { test } from 'node:test';
import assert from 'node:assert/strict';

import { telegramAdmin } from '../../../../src/extensions/telegram/admin/index.ts';
import {
  HISTORY_IMPORT_COLLECTION,
  HISTORY_IMPORT_COMMAND,
  HISTORY_IMPORT_EXTENSION_ID,
  HISTORY_IMPORT_LABEL,
} from '../../../../src/extensions/telegram/admin/names.ts';
import { telegramExtension } from '../../../../src/extensions/telegram.ts';
import { ExtensionRegistry } from '../../../../src/extension/registry.ts';
import {
  composeExtensionAdmin,
  extensionAdminDeclarationSources,
} from '../../../../src/http/admin/contributions.ts';
import { renderExtensionPageShell } from '../../../../src/http/admin/views/extension-page.ts';
import {
  renderInteractionDetailShell,
  renderInteractionsShell,
} from '../../../../src/http/admin/views/interactions-shell.ts';
import { REQUIRED_COMMAND_MESSAGES } from '../../../support/fixtures/command-message-fixtures.ts';
import {
  attributeOf,
  descendantElements,
  elementsOf,
  elementsOfTag,
  styleTextOf,
  textOf,
  titleOf,
  visibleBodyTextOf,
} from '../../../support/assertions/html-dom.ts';
import type { HtmlElement } from '../../../support/assertions/html-dom.ts';

/**
 * ADR-0042: Telegram contributes History import as a standalone extension admin
 * page after Interactions. The Interactions page no longer carries its mount
 * or client import, and the extension page keeps the shared layout and full
 * multi-page navigation.
 */

test('Telegram declares History import after Interactions with an empty body mount', () => {
  const admin = telegramAdmin();
  assert.equal(admin.declaration.pages.length, 1);
  const page = admin.declaration.pages[0];
  assert.ok(page !== undefined);
  assert.equal(page.id, 'history-import');
  assert.equal(page.label, 'History import');
  assert.equal(page.after, 'interactions');

  const document = page.render();
  assert.equal(document.title, 'History import');
  assert.equal(document.client, 'history-import.js');
  assert.match(document.body, /<h1>History import<\/h1>/);
  assert.equal(document.body.includes('id="history-import-root"'), false);

  const parsed = `<!DOCTYPE html><html lang="en"><head><title>x</title></head><body><main>${document.body}</main></body></html>`;
  const mounts = elementsOf(parsed).filter(
    (element) => attributeOf(element, 'data-history-import-root') !== undefined,
  );
  assert.equal(mounts.length, 1, 'one history import mount is present');
  const mount = mounts[0] as HtmlElement;
  assert.equal(textOf(mount), '', 'the server renders no business data in the mount');
  assert.equal(descendantElements(mount).length, 0, 'the mount starts empty');
  assert.equal(attributeOf(mount, 'data-import-collection'), HISTORY_IMPORT_COLLECTION);
  assert.equal(attributeOf(mount, 'data-import-extension-id'), HISTORY_IMPORT_EXTENSION_ID);
  assert.equal(attributeOf(mount, 'data-import-label'), HISTORY_IMPORT_LABEL);
  assert.equal(attributeOf(mount, 'data-import-command'), HISTORY_IMPORT_COMMAND);
  for (const tag of ['form', 'input', 'button', 'select', 'textarea', 'table', 'dl', 'img']) {
    assert.equal(elementsOfTag(parsed, tag).length, 0, `the fragment carries no ${tag}`);
  }
});

test('the core wraps the Telegram page in the shared layout with its own tab current', () => {
  const registry = new ExtensionRegistry();
  registry.register(telegramExtension({ commandMessages: REQUIRED_COMMAND_MESSAGES }));
  const { navigation } = composeExtensionAdmin(extensionAdminDeclarationSources(registry));
  const page = navigation.pages.find(
    (entry) => entry.extensionId === 'telegram' && entry.pageId === 'history-import',
  );
  assert.ok(page !== undefined);
  const html = renderExtensionPageShell('/luigi/admin', navigation.tabs, page);

  assert.equal(titleOf(html), 'luigi admin — History import');
  assert.equal(elementsOfTag(html, 'main').length, 1);
  assert.equal(
    attributeOf(elementsOfTag(html, 'main')[0] as HtmlElement, 'data-admin-root'),
    '/luigi/admin',
  );
  const nav = elementsOf(html).find(
    (element) => element.tagName === 'nav' && attributeOf(element, 'aria-label') === 'Admin views',
  );
  assert.ok(nav !== undefined);
  const links = descendantElements(nav)
    .filter((element) => element.tagName === 'a')
    .map((element) => ({
      label: textOf(element).replace(/\s+/g, ' ').trim(),
      href: attributeOf(element, 'href'),
      current: attributeOf(element, 'aria-current') === 'page',
    }));
  assert.deepEqual(
    links.map((link) => link.label),
    ['Accounts', 'Interactions', 'History import', 'Authors', 'Blocklist', 'Mappings', 'Tasks', 'Own sites'],
  );
  assert.deepEqual(links.find((link) => link.label === 'History import'), {
    label: 'History import',
    href: '/luigi/admin/telegram/history-import',
    current: true,
  });
  assert.equal(links.filter((link) => link.current).length, 1);
  const modules = elementsOfTag(html, 'script').filter(
    (element) => attributeOf(element, 'src') !== undefined,
  );
  assert.equal(modules.length, 1);
  assert.equal(attributeOf(modules[0] as HtmlElement, 'type'), 'module');
  assert.equal(attributeOf(modules[0] as HtmlElement, 'src'), '/luigi/admin/telegram/client/history-import.js');
  assert.equal(elementsOfTag(html, 'style').length, 1);
  assert.equal(
    styleTextOf(html),
    styleTextOf(renderInteractionsShell('/luigi/admin')),
    'extension pages receive the same shared admin stylesheet as core pages',
  );
  const visible = visibleBodyTextOf(html);
  assert.match(visible, /History import/);
  assert.equal(visible.includes(HISTORY_IMPORT_COLLECTION), false, 'the collection stays in attributes');
  assert.equal(html.includes('id="history-import-root"'), false);
});

test('the Interactions page no longer mounts the history import area or imports its client', () => {
  const html = renderInteractionsShell('/luigi/admin');
  assert.equal(
    elementsOf(html).filter(
      (element) => attributeOf(element, 'data-history-import-root') !== undefined,
    ).length,
    0,
    'the Interactions list carries no history import mount',
  );
  assert.equal(html.includes('history-import'), false);
  const modules = elementsOfTag(html, 'script').filter(
    (element) => attributeOf(element, 'src') !== undefined,
  );
  assert.equal(modules.length, 1);
  assert.equal(attributeOf(modules[0] as HtmlElement, 'src'), '/luigi/admin/client/interactions.js');

  const detail = renderInteractionDetailShell('/admin');
  assert.equal(detail.includes('history-import'), false);
  assert.equal(
    elementsOf(detail).filter(
      (element) => attributeOf(element, 'data-history-import-root') !== undefined,
    ).length,
    0,
  );
});
