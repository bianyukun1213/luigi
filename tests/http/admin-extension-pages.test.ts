import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { FastifyInstance } from 'fastify';

import type { ExtensionAdminPage } from '../../src/extension/interface.ts';
import { AdminSurface } from '../../src/http/admin.ts';
import { buildHttpApp } from '../../src/http/app.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { REQUIRED_COMMAND_MESSAGES } from '../support/fixtures/command-message-fixtures.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import { walkthrough } from '../support/harness/harness.ts';
import type { Walkthrough } from '../support/harness/harness.ts';
import {
  attributeOf,
  attributesOfTag,
  descendantElements,
  elementsOf,
  elementsOfTag,
  hasClass,
  textOf,
  titleOf,
} from '../support/assertions/html-dom.ts';
import type { HtmlElement } from '../support/assertions/html-dom.ts';

/**
 * ADR-0042: extension admin pages are separate full documents at
 * `<adminRoot>/<extensionId>/<pageId>`, wrapped by the core layout and
 * navigation. Their declared browser modules are served under
 * `<adminRoot>/<extensionId>/client/...` behind admin authentication.
 */

const TOKEN = 'management-secret';

interface ExtensionPageFixture {
  readonly app: FastifyInstance;
  readonly w: Walkthrough;
  readonly directory: string;
  readonly authorization: { readonly authorization: string };
}

interface FixtureOptions {
  readonly extensionId?: string;
  readonly pages?: (directory: string) => readonly ExtensionAdminPage[];
  readonly clientFiles?: Readonly<Record<string, string>>;
  readonly registerTelegram?: boolean;
  /** Extra extension ids contributing the same admin pages (alias fixture). */
  readonly aliases?: readonly string[];
  readonly basePath?: string;
}

async function extensionPageFixture(
  t: TestContext,
  options: FixtureOptions = {},
): Promise<ExtensionPageFixture> {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-admin-extension-page-'));
  const clientDirectory = join(directory, 'client');
  mkdirSync(clientDirectory, { recursive: true });
  const clientFiles = options.clientFiles ?? { 'widgets.js': 'export const widgets = true;\n' };
  for (const [name, source] of Object.entries(clientFiles)) {
    writeFileSync(join(clientDirectory, name), source);
  }
  const pages = options.pages?.(directory) ?? [
    {
      id: 'widgets',
      label: 'Widgets',
      after: 'interactions',
      render: () => ({
        title: 'Widgets page',
        body: '<h1>Widgets</h1><section data-widgets-root></section>',
        client: 'widgets.js',
      }),
    },
  ];
  const adminContribution = { declaration: { directory, pages, routes: [], schemas: [] } };
  const extension = fakeExtension({
    id: options.extensionId ?? 'fake',
    displayName: 'Fake Application',
    admin: adminContribution,
  });
  const w = await walkthrough({ extension });
  for (const alias of options.aliases ?? []) {
    w.registry.register(
      fakeExtension({
        id: alias,
        displayName: `Fake Application (${alias})`,
        admin: adminContribution,
      }),
    );
  }
  if (options.registerTelegram === true) {
    const { telegramExtension } = await import('../../src/extensions/telegram.ts');
    w.registry.register(telegramExtension({ commandMessages: REQUIRED_COMMAND_MESSAGES }));
  }
  const admin = new AdminSurface({
    pipeline: w.pipeline,
    repository: w.repo,
    registry: w.registry,
    token: TOKEN,
    localBaseUrl: () => 'http://127.0.0.1:8731',
    ownSites: ['own.example'],
    ...(options.basePath === undefined ? {} : { basePath: options.basePath }),
  });
  const app = buildHttpApp({ pipeline: w.pipeline, admin });
  t.after(() => app.close());
  t.after(() => removeScratchDirectory(directory));
  return { app, w, directory, authorization: { authorization: `Bearer ${TOKEN}` } };
}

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

test('a registered extension page is a full admin document at its fixed address with shared layout, navigation and client entry', async (t) => {
  const { app, authorization } = await extensionPageFixture(t);

  const response = await app.inject({
    method: 'GET',
    url: '/admin/fake/widgets',
    headers: authorization,
  });
  assert.equal(response.statusCode, 200);
  assert.match(response.headers['content-type'] ?? '', /^text\/html; charset=utf-8$/);
  const html = response.body;
  assert.equal(titleOf(html), 'luigi admin — Widgets page');
  assert.equal(attributesOfTag(html, 'html')[0]?.lang, 'en');
  assert.equal(elementsOfTag(html, 'main').length, 1);
  const main = elementsOfTag(html, 'main')[0] as HtmlElement;
  assert.equal(attributeOf(main, 'data-admin-root'), '/admin');
  assert.match(textOf(main), /Widgets/);
  const mount = elementsOf(html).find(
    (element) => attributeOf(element, 'data-widgets-root') !== undefined,
  );
  assert.ok(mount !== undefined);
  assert.equal(textOf(mount), '', 'the extension body renders an empty mount');
  assert.equal(descendantElements(mount).length, 0);
  assert.equal(elementsOfTag(html, 'style').length, 1, 'the shared inline style is present');
  const scripts = elementsOfTag(html, 'script');
  assert.deepEqual(
    scripts
      .filter((element) => attributeOf(element, 'src') === undefined)
      .map((element) => attributeOf(element, 'type')),
    ['importmap'],
    'the layout adds no executable inline script; the import map only publishes module addresses',
  );
  const modules = scripts.filter((element) => attributeOf(element, 'src') !== undefined);
  assert.equal(modules.length, 1);
  assert.equal(attributeOf(modules[0] as HtmlElement, 'type'), 'module');
  assert.equal(attributeOf(modules[0] as HtmlElement, 'src'), '/admin/fake/client/widgets.js');
  assert.equal(html.includes(TOKEN), false, 'the document never carries the management token');

  const links = navigation(html);
  assert.deepEqual(
    links.map((link) => [link.label, link.href]),
    [
      ['Accounts', '/admin'],
      ['Interactions', '/admin/interactions'],
      ['Widgets', '/admin/fake/widgets'],
      ['Authors', '/admin/authors'],
      ['Blocklist', '/admin/blocklist'],
      ['Mappings', '/admin/mappings'],
      ['Tasks', '/admin/tasks'],
      ['Own sites', '/admin/own-sites'],
    ],
  );
  for (const link of links) {
    const active = link.label === 'Widgets';
    assert.equal(link.current, active, `${link.label}: aria-current marks the current extension tab`);
    assert.equal(link.active, active, `${link.label}: only the current extension tab is active`);
  }

  const corePage = await app.inject({
    method: 'GET',
    url: '/admin/interactions',
    headers: authorization,
  });
  assert.equal(corePage.statusCode, 200);
  const coreLinks = navigation(corePage.body);
  assert.deepEqual(
    coreLinks.map((link) => link.label),
    ['Accounts', 'Interactions', 'Widgets', 'Authors', 'Blocklist', 'Mappings', 'Tasks', 'Own sites'],
  );
  assert.equal(coreLinks.find((link) => link.label === 'Widgets')?.href, '/admin/fake/widgets');
  assert.equal(coreLinks.find((link) => link.label === 'Interactions')?.current, true);
  assert.equal(coreLinks.find((link) => link.label === 'Widgets')?.current, false);

  assert.equal(
    (await app.inject({ method: 'GET', url: '/admin/fake/widgets' })).statusCode,
    401,
    'the extension page needs admin authentication',
  );
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: '/admin/fake/widgets',
        headers: { authorization: 'Bearer wrong' },
      })
    ).statusCode,
    401,
  );
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: '/admin/fake/missing',
        headers: authorization,
      })
    ).statusCode,
    404,
    'an undeclared page id answers 404',
  );
});

test('an extension page publishes the core admin browser toolkit through an import map before its client module', async (t) => {
  const { app, authorization } = await extensionPageFixture(t, { basePath: '/luigi' });

  const page = await app.inject({
    method: 'GET',
    url: '/luigi/admin/fake/widgets',
    headers: authorization,
  });
  assert.equal(page.statusCode, 200);
  const scripts = elementsOfTag(page.body, 'script');
  const importMap = scripts.find((element) => attributeOf(element, 'type') === 'importmap');
  assert.ok(importMap !== undefined, 'the extension page publishes an import map');
  const moduleIndex = scripts.findIndex((element) => attributeOf(element, 'type') === 'module');
  assert.ok(
    scripts.indexOf(importMap) < moduleIndex,
    'the import map appears before the module that resolves through it',
  );
  assert.deepEqual(JSON.parse(textOf(importMap)), {
    imports: { 'luigi-admin-toolkit': '/luigi/admin/client/shared.js' },
  });

  const toolkit = await app.inject({
    method: 'GET',
    url: '/luigi/admin/client/shared.js',
    headers: authorization,
  });
  assert.equal(toolkit.statusCode, 200);
  assert.equal(toolkit.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal(
    (await app.inject({ method: 'GET', url: '/luigi/admin/client/shared.js' })).statusCode,
    401,
    'the mapped toolkit keeps the admin credential requirement',
  );
});

test('only declared extension browser modules of registered pages are served behind admin authentication', async (t) => {
  const { app, authorization } = await extensionPageFixture(t, {
    clientFiles: {
      'widgets.js': 'export const widgets = "declared";\n',
      'undeclared.js': 'export const widgets = "undeclared";\n',
    },
  });

  const anonymous = await app.inject({
    method: 'GET',
    url: '/admin/fake/client/widgets.js',
  });
  assert.equal(anonymous.statusCode, 401, 'the module needs a credential');
  assert.deepEqual(anonymous.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: '/admin/fake/client/widgets.js',
        headers: { authorization: 'Bearer wrong' },
      })
    ).statusCode,
    401,
  );

  const declared = await app.inject({
    method: 'GET',
    url: '/admin/fake/client/widgets.js',
    headers: authorization,
  });
  assert.equal(declared.statusCode, 200);
  assert.equal(declared.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal(declared.headers['cache-control'], 'no-cache');
  assert.match(declared.body, /declared/);
  assert.equal(declared.body.includes(TOKEN), false);

  for (const path of [
    '/admin/fake/client/undeclared.js',
    '/admin/fake/client/missing.js',
    '/admin/fake/client/widgets.css',
    '/admin/fake/client/%2e%2e%2fwidgets.js',
    '/admin/fake/client/sub%2f..%2fwidgets.js',
    '/admin/fake/client/..%2fwidgets.js',
    '/admin/fake/client/%2e%2e%2f%2e%2e%2fclient%2finteractions.js',
    '/admin/telegram/client/history-import.js',
  ]) {
    const missing = await app.inject({ method: 'GET', url: path, headers: authorization });
    assert.equal(missing.statusCode, 404, `${path} is not a declared module of a registered page`);
  }
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: '/admin/telegram/history-import',
        headers: authorization,
      })
    ).statusCode,
    404,
    'an unregistered extension has no admin page',
  );
  const corePage = await app.inject({
    method: 'GET',
    url: '/admin/authors',
    headers: authorization,
  });
  assert.equal(corePage.statusCode, 200, 'core admin pages keep rendering');
  assert.equal(
    navigation(corePage.body).some((link) => link.label === 'History import'),
    false,
    'a registry without Telegram renders no History import tab',
  );
});

test('Telegram contributes a standalone History import page after Interactions and leaves the Interactions page clean', async (t) => {
  const { app, authorization } = await extensionPageFixture(t, {
    pages: () => [],
    registerTelegram: true,
  });

  const page = await app.inject({
    method: 'GET',
    url: '/admin/telegram/history-import',
    headers: authorization,
  });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-type'] ?? '', /^text\/html; charset=utf-8$/);
  const html = page.body;
  assert.match(html, /^<!DOCTYPE html>/);
  assert.equal(titleOf(html), 'luigi admin — History import');
  assert.equal(elementsOfTag(html, 'h1').length, 1);
  assert.equal(textOf(elementsOfTag(html, 'h1')[0] as HtmlElement), 'History import');
  const links = navigation(html);
  assert.deepEqual(
    links.map((link) => [link.label, link.href]),
    [
      ['Accounts', '/admin'],
      ['Interactions', '/admin/interactions'],
      ['History import', '/admin/telegram/history-import'],
      ['Authors', '/admin/authors'],
      ['Blocklist', '/admin/blocklist'],
      ['Mappings', '/admin/mappings'],
      ['Tasks', '/admin/tasks'],
      ['Own sites', '/admin/own-sites'],
    ],
  );
  assert.equal(links.find((link) => link.label === 'History import')?.current, true);
  assert.equal(links.filter((link) => link.current).length, 1);

  const mounts = elementsOf(html).filter(
    (element) => attributeOf(element, 'data-history-import-root') !== undefined,
  );
  assert.equal(mounts.length, 1);
  const mount = mounts[0] as HtmlElement;
  assert.equal(textOf(mount), '', 'the extension page body holds an empty mount');
  assert.equal(descendantElements(mount).length, 0);
  assert.equal(attributeOf(mount, 'id'), undefined, 'the mount carries no document id');
  assert.equal(attributeOf(mount, 'data-import-collection'), 'telegram/imports');
  assert.equal(attributeOf(mount, 'data-import-extension-id'), 'telegram');
  assert.equal(attributeOf(mount, 'data-import-label'), 'Telegram');
  assert.equal(attributeOf(mount, 'data-import-command'), 'telegram');
  const modules = elementsOfTag(html, 'script').filter(
    (element) => attributeOf(element, 'src') !== undefined,
  );
  assert.equal(modules.length, 1);
  assert.equal(attributeOf(modules[0] as HtmlElement, 'type'), 'module');
  assert.equal(attributeOf(modules[0] as HtmlElement, 'src'), '/admin/telegram/client/history-import.js');
  assert.equal(html.includes('data-interactions-root'), false);
  assert.equal(html.includes(TOKEN), false);

  const interactions = await app.inject({
    method: 'GET',
    url: '/admin/interactions',
    headers: authorization,
  });
  assert.equal(interactions.statusCode, 200);
  assert.equal(interactions.body.includes('data-history-import-root'), false);
  assert.equal(interactions.body.includes('id="history-import-root"'), false);
  assert.equal(interactions.body.includes('history-import-account'), false);
  assert.deepEqual(
    navigation(interactions.body)
      .filter((link) => link.current)
      .map((link) => link.label),
    ['Interactions'],
  );
  const interactionsModule = await app.inject({
    method: 'GET',
    url: '/admin/client/interactions.js',
    headers: authorization,
  });
  assert.equal(interactionsModule.statusCode, 200);
  assert.equal(interactionsModule.body.includes('history-import'), false);

  assert.equal(
    (await app.inject({ method: 'GET', url: '/admin/telegram/history-import' })).statusCode,
    401,
    'the extension page keeps admin authentication',
  );
  const module = await app.inject({
    method: 'GET',
    url: '/admin/telegram/client/history-import.js',
    headers: authorization,
  });
  assert.equal(module.statusCode, 200);
  assert.equal(module.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.match(module.body, /export async function mountHistoryImport/);
  assert.match(module.body, /from 'luigi-admin-toolkit'/);
  assert.equal(
    module.body.includes('class AdminApiError'),
    false,
    'the extension browser module imports the core request/notice toolkit instead of copying it',
  );
  assert.match(module.body, /data-history-import-root/);
  assert.equal(module.body.includes(TOKEN), false);
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: '/admin/telegram/client/history-import.js',
      })
    ).statusCode,
    401,
    'the extension client module keeps admin authentication',
  );
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: '/admin/client/history-import.js',
        headers: authorization,
      })
    ).statusCode,
    404,
    'the old core client path no longer serves the moved module',
  );
});

test('two aliases contributing the same page render two separate full documents and tabs without id conflict', async (t) => {
  const { app, authorization } = await extensionPageFixture(t, {
    aliases: ['fake-two'],
    pages: () => [
      {
        id: 'widgets',
        label: 'Widgets',
        after: 'interactions',
        render: () => ({
          title: 'Widgets page',
          body: '<h1>Widgets</h1><section id="shared-widget" data-widgets-root></section>',
          client: 'widgets.js',
        }),
      },
    ],
  });

  const first = await app.inject({
    method: 'GET',
    url: '/admin/fake/widgets',
    headers: authorization,
  });
  const second = await app.inject({
    method: 'GET',
    url: '/admin/fake-two/widgets',
    headers: authorization,
  });
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  for (const [response, own, other] of [
    [first, '/admin/fake/widgets', '/admin/fake-two/widgets'],
    [second, '/admin/fake-two/widgets', '/admin/fake/widgets'],
  ] as const) {
    const html = response.body;
    assert.match(html, /^<!DOCTYPE html>/);
    assert.equal(elementsOfTag(html, 'html').length, 1);
    assert.equal(elementsOfTag(html, 'body').length, 1);
    assert.equal(elementsOf(html).filter((element) => attributeOf(element, 'id') === 'shared-widget').length, 1);
    const links = navigation(html);
    assert.deepEqual(
      links
        .filter((link) => link.label === 'Widgets')
        .map((link) => [link.href, link.current]),
      [
        ['/admin/fake/widgets', own === '/admin/fake/widgets'],
        ['/admin/fake-two/widgets', own === '/admin/fake-two/widgets'],
      ],
    );
    assert.equal(links.some((link) => link.href === other && link.current), false);
    const modules = elementsOfTag(html, 'script').filter(
      (element) => attributeOf(element, 'src') !== undefined,
    );
    assert.equal(attributeOf(modules[0] as HtmlElement, 'src'), `${own.slice(0, own.lastIndexOf('/'))}/client/widgets.js`);
  }
  assert.notEqual(first.body, second.body, 'each alias has its own document and active tab');
});

test('an extension admin page keeps the configured admin root prefix for links and its client entry', async (t) => {
  const { app, authorization } = await extensionPageFixture(t, { basePath: '/luigi' });

  const page = await app.inject({
    method: 'GET',
    url: '/luigi/admin/fake/widgets',
    headers: authorization,
  });
  assert.equal(page.statusCode, 200);
  const main = elementsOfTag(page.body, 'main')[0] as HtmlElement;
  assert.equal(attributeOf(main, 'data-admin-root'), '/luigi/admin');
  const links = navigation(page.body);
  assert.equal(
    links.find((link) => link.label === 'Widgets')?.href,
    '/luigi/admin/fake/widgets',
  );
  assert.equal(
    links.find((link) => link.label === 'Interactions')?.href,
    '/luigi/admin/interactions',
  );
  const modules = elementsOfTag(page.body, 'script').filter(
    (element) => attributeOf(element, 'src') !== undefined,
  );
  assert.equal(
    attributeOf(modules[0] as HtmlElement, 'src'),
    '/luigi/admin/fake/client/widgets.js',
  );
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: '/luigi/admin/fake/client/widgets.js',
        headers: authorization,
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: '/admin/fake/widgets',
        headers: authorization,
      })
    ).statusCode,
    404,
    'the page exists only under the configured admin root',
  );
});
