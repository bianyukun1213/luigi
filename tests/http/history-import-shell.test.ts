import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  HISTORY_IMPORT_COLLECTION,
  HISTORY_IMPORT_COMMAND,
  HISTORY_IMPORT_EXTENSION_ID,
  HISTORY_IMPORT_LABEL,
} from '../../src/extensions/history-import-names.ts';
import {
  attributeOf,
  descendantElements,
  elementsOf,
  elementsOfTag,
  textOf,
  visibleBodyTextOf,
} from '../support/assertions/html-dom.ts';
import {
  renderInteractionDetailShell,
  renderInteractionsShell,
} from '../../src/http/admin/views/interactions-shell.ts';

/**
 * Ticket 59: the Interactions list shell carries the empty history import
 * mount at the top with generic metadata derived from the extension name
 * constants. Every business fact stays in the JSON API and the native client.
 */

test('the Interactions list shell mounts an empty, data-free history import area above the interactions mount', () => {
  const html = renderInteractionsShell('/luigi/admin');
  const mounts = elementsOf(html).filter(
    (element) => attributeOf(element, 'data-history-import-root') !== undefined,
  );
  assert.equal(mounts.length, 1, 'one history import mount is present');
  const mount = mounts[0];
  assert.ok(mount !== undefined);
  assert.equal(mount.tagName, 'section');
  assert.equal(textOf(mount), '', 'the server renders no business data in the mount');
  assert.equal(descendantElements(mount).length, 0, 'the mount starts empty');
  assert.equal(attributeOf(mount, 'data-import-collection'), HISTORY_IMPORT_COLLECTION);
  assert.equal(attributeOf(mount, 'data-import-extension-id'), HISTORY_IMPORT_EXTENSION_ID);
  assert.equal(attributeOf(mount, 'data-import-label'), HISTORY_IMPORT_LABEL);
  assert.equal(attributeOf(mount, 'data-import-command'), HISTORY_IMPORT_COMMAND);

  const importIndex = html.indexOf('data-history-import-root');
  const listIndex = html.indexOf('data-interactions-root');
  assert.ok(importIndex !== -1, 'the history import mount is rendered');
  assert.ok(listIndex !== -1, 'the interactions mount is rendered');
  assert.ok(importIndex < listIndex, 'the import area sits at the top of the Interactions page');

  for (const tag of ['form', 'input', 'button', 'select', 'textarea', 'table', 'dl', 'img']) {
    assert.equal(elementsOfTag(html, tag).length, 0, `the shell carries no server-rendered ${tag}`);
  }
  const modules = elementsOfTag(html, 'script').filter(
    (element) => attributeOf(element, 'src') !== undefined,
  );
  assert.equal(modules.length, 1, 'the page loads one native client module entry');
  assert.equal(attributeOf(modules[0]!, 'src'), '/luigi/admin/client/interactions.js');
  assert.equal(html.includes('data-history-import-preview'), false, 'no preview markup is server-rendered');
  assert.equal(html.includes('history-import-account'), false, 'no account selector is server-rendered');
  assert.equal(html.includes('history-import-summary'), false, 'no summary markup is server-rendered');

  const visibleText = visibleBodyTextOf(html);
  assert.equal(visibleText.includes(HISTORY_IMPORT_LABEL), false, 'the label stays generic metadata');
  assert.equal(visibleText.includes(HISTORY_IMPORT_EXTENSION_ID), false, 'the id stays generic metadata');
  assert.equal(visibleText.includes(HISTORY_IMPORT_COLLECTION), false, 'the collection stays generic metadata');
});

test('the Interactions detail shell stays data-free and carries no history import mount', () => {
  const html = renderInteractionDetailShell('/admin');
  assert.equal(
    elementsOf(html).filter(
      (element) => attributeOf(element, 'data-history-import-root') !== undefined,
    ).length,
    0,
    'the detail page does not offer the history import area',
  );
  const detailMounts = elementsOf(html).filter(
    (element) => attributeOf(element, 'data-interaction-detail-root') !== undefined,
  );
  assert.equal(detailMounts.length, 1);
  assert.equal(textOf(detailMounts[0]!), '');
  for (const tag of ['form', 'input', 'button', 'select', 'textarea', 'table']) {
    assert.equal(elementsOfTag(html, tag).length, 0, `the detail shell carries no ${tag}`);
  }
});

test('the history import metadata reflects the configured admin root', () => {
  for (const root of ['/admin', '/luigi/admin']) {
    const html = renderInteractionsShell(root);
    const main = elementsOfTag(html, 'main')[0];
    assert.ok(main !== undefined);
    assert.equal(attributeOf(main, 'data-admin-root'), root);
    const mount = elementsOf(html).find(
      (element) => attributeOf(element, 'data-history-import-root') !== undefined,
    );
    assert.ok(mount !== undefined);
    assert.equal(attributeOf(mount, 'data-import-collection'), HISTORY_IMPORT_COLLECTION);
    assert.equal(attributeOf(mount, 'data-import-label'), HISTORY_IMPORT_LABEL);
  }
});
