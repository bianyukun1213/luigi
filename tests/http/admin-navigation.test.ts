import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import type {
  ExtensionAdminCoreTab,
  ExtensionAdminPage,
  SiloExtension,
} from '../../src/extension/interface.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { buildAdminNavigation } from '../../src/http/admin/navigation.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';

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

function extensionWithPages(
  id: string,
  pages: readonly ExtensionAdminPage[],
): SiloExtension<never> {
  const base = fakeExtension({ id, displayName: id });
  return Object.assign(base, {
    admin: { directory: ADMIN_DIRECTORY, pages },
  }) as unknown as SiloExtension<never>;
}

test('core orders extension admin tabs after their anchor, in registry order, with the default at the end', () => {
  const registry = new ExtensionRegistry();
  registry.register(
    extensionWithPages('first', [
      page('accounts-next', 'Accounts next', 'accounts'),
      page('zeta', 'Zeta', 'interactions'),
      page('own-next', 'Own sites next', 'own-sites'),
      page('first-end', 'First end'),
    ]),
  );
  registry.register(fakeExtension({ id: 'plain', displayName: 'Plain' }));
  registry.register(
    extensionWithPages('second', [
      page('alpha', 'Alpha', 'interactions'),
      page('authors-next', 'Authors next', 'authors'),
      page('second-end', 'Second end'),
    ]),
  );

  const navigation = buildAdminNavigation(registry);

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
  const registry = new ExtensionRegistry();
  registry.register(
    extensionWithPages('dup', [page('same', 'One'), page('same', 'Two')]),
  );

  assert.throws(
    () => buildAdminNavigation(registry),
    /duplicate extension admin page id: dup\/same/,
  );
});

test('an extension admin page cannot follow an unknown core tab or declare an escaping client entry', () => {
  const unknownAnchor = new ExtensionRegistry();
  unknownAnchor.register(
    extensionWithPages('bad-anchor', [
      page('page', 'Page', 'not-a-core-tab' as ExtensionAdminCoreTab),
    ]),
  );
  assert.throws(
    () => buildAdminNavigation(unknownAnchor),
    /extension admin page bad-anchor\/page follows an unknown core tab/,
  );

  const escapingClient = new ExtensionRegistry();
  escapingClient.register(
    extensionWithPages('bad-client', [
      {
        id: 'page',
        label: 'Page',
        render: () => ({ title: 'Page', body: '', client: '../escape.js' }),
      },
    ]),
  );
  assert.throws(
    () => buildAdminNavigation(escapingClient),
    /extension admin page bad-client\/page declares an invalid client entry/,
  );
});
