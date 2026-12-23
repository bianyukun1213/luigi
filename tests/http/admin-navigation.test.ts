import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import type {
  ExtensionAdminCoreTab,
  ExtensionAdminDeclaration,
  ExtensionAdminPage,
} from '../../src/extension/interface.ts';
import { composeExtensionAdmin } from '../../src/http/admin/contributions.ts';

/**
 * ADR-0042: core derives the admin navigation from its fixed tabs plus the
 * admin pages of registered extensions. An extension never claims a top-level
 * admin path; its page lives at `<adminRoot>/<extensionId>/<pageId>`.
 */

const ADMIN_DIRECTORY = join(tmpdir(), 'luigi-admin-navigation-fixture');

function page(
  id: string,
  label: string,
  after?: ExtensionAdminCoreTab,
): ExtensionAdminPage {
  return {
    id,
    label,
    ...(after === undefined ? {} : { after }),
    render() {
      return { title: label, body: `<div data-${id}-root></div>`, client: `${id}.js` };
    },
  };
}

function declarationWithPages(pages: readonly ExtensionAdminPage[]): ExtensionAdminDeclaration {
  return { directory: ADMIN_DIRECTORY, pages, routes: [], schemas: [] };
}

test('core orders extension admin tabs after their anchor, in registry order, with the default at the end', () => {
  const { navigation } = composeExtensionAdmin([
    {
      extensionId: 'first',
      declaration: declarationWithPages([
        page('accounts-next', 'Accounts next', 'accounts'),
        page('zeta', 'Zeta', 'interactions'),
        page('own-next', 'Own sites next', 'own-sites'),
        page('first-end', 'First end'),
      ]),
    },
    { extensionId: 'plain', declaration: declarationWithPages([]) },
    {
      extensionId: 'second',
      declaration: declarationWithPages([
        page('alpha', 'Alpha', 'interactions'),
        page('authors-next', 'Authors next', 'authors'),
        page('second-end', 'Second end'),
      ]),
    },
  ]);

  assert.deepEqual(
    navigation.tabs.map((tab) => tab.label),
    [
      'Accounts',
      'Accounts next',
      'Interactions',
      'Zeta',
      'Alpha',
      'Authors',
      'Authors next',
      'Blocklist',
      'Mappings',
      'Tasks',
      'Own sites',
      'Own sites next',
      'First end',
      'Second end',
    ],
  );
  assert.deepEqual(
    navigation.tabs.slice(1).map((tab) => tab.key),
    [
      'first/accounts-next',
      'interactions',
      'first/zeta',
      'second/alpha',
      'authors',
      'second/authors-next',
      'blocklist',
      'mappings',
      'tasks',
      'own-sites',
      'first/own-next',
      'first/first-end',
      'second/second-end',
    ],
  );
  assert.deepEqual(
    navigation.pages.map((entry) => [entry.extensionId, entry.pageId, entry.path]),
    [
      ['first', 'accounts-next', 'first/accounts-next'],
      ['first', 'zeta', 'first/zeta'],
      ['first', 'own-next', 'first/own-next'],
      ['first', 'first-end', 'first/first-end'],
      ['second', 'alpha', 'second/alpha'],
      ['second', 'authors-next', 'second/authors-next'],
      ['second', 'second-end', 'second/second-end'],
    ],
  );
  assert.equal(
    navigation.pages.find((entry) => entry.extensionId === 'first' && entry.pageId === 'zeta')
      ?.title,
    'Zeta',
  );
  assert.equal(
    navigation.pages.some((entry) => entry.extensionId === 'first' && entry.pageId === 'missing'),
    false,
  );
  assert.equal(
    navigation.pages.some((entry) => entry.extensionId === 'plain' && entry.pageId === 'zeta'),
    false,
  );
});

test('duplicate extension admin page ids or paths fail startup', () => {
  assert.throws(
    () =>
      composeExtensionAdmin([
        {
          extensionId: 'dup',
          declaration: declarationWithPages([page('same', 'One'), page('same', 'Two')]),
        },
      ]),
    /duplicate extension admin page id: dup\/same/,
  );
});

test('an extension admin page cannot follow an unknown core tab or declare an escaping client entry', () => {
  assert.throws(
    () =>
      composeExtensionAdmin([
        {
          extensionId: 'bad-anchor',
          declaration: declarationWithPages([
            page('page', 'Page', 'not-a-core-tab' as ExtensionAdminCoreTab),
          ]),
        },
      ]),
    /extension admin page bad-anchor\/page follows an unknown core tab/,
  );

  assert.throws(
    () =>
      composeExtensionAdmin([
        {
          extensionId: 'bad-client',
          declaration: declarationWithPages([
            {
              id: 'page',
              label: 'Page',
              render: () => ({ title: 'Page', body: '', client: '../escape.js' }),
            },
          ]),
        },
      ]),
    /extension admin page bad-client\/page declares an invalid client entry/,
  );
});
