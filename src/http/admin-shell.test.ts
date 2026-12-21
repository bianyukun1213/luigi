import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AdminAccountView } from './admin-views.ts';
import type { AdminExtensionView } from './admin/surface.ts';
import {
  renderAccountsPage,
  renderAuthorsShell,
  renderBlocklistShell,
  renderMappingsShell,
  renderOAuthResultPage,
  renderOwnSitesShell,
} from './admin-views.ts';
import type { HtmlElement } from '../fixtures/html-dom.ts';
import {
  attributeOf,
  attributesOfTag,
  elementsOf,
  elementsOfTag,
  elementsWithClass,
  descendantElements,
  hasClass,
  styleTextOf,
  textOf,
  titleOf,
  visibleBodyTextOf,
} from '../fixtures/html-dom.ts';

/**
 * Ticket 34: the shared Eta administration shell renders the accounts page and
 * the own-sites page. Assertions read the parsed document, its attributes,
 * roles and text; no test freezes whitespace, attribute order or tag adjacency.
 */

const ACCOUNT: AdminAccountView = {
  id: 'rec-1',
  extensionId: 'fake',
  extensionName: 'Fake Application',
  identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
  lastPolledAt: new Date('2026-01-01T00:00:00.000Z'),
  lastDeliveryAt: new Date('2026-01-01T00:05:00.000Z'),
  lastDeliveryState: 'sent',
  pollIntervalMs: 300_000,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  connected: true,
};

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

function oneElements(html: string, tagName: string): HtmlElement[] {
  return elementsOfTag(html, tagName);
}

function inlineScriptText(html: string): string {
  const scripts = elementsOfTag(html, 'script').filter(
    (element) => attributeOf(element, 'src') === undefined,
  );
  assert.equal(scripts.length, 1, 'the shell carries one shared inline script');
  return textOf(scripts[0] as HtmlElement);
}

test('the shared shell renders its document, navigation, inline style and inline script for every admin page', () => {
  const pages: readonly {
    readonly html: string;
    readonly title: string;
    readonly tab: string;
    readonly module?: string;
  }[] = [
    { html: renderAccountsPage([ACCOUNT], '/luigi/admin'), title: 'Accounts', tab: 'Accounts' },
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
    assert.equal(oneElements(page.html, 'main').length, 1);
    assert.equal(oneElements(page.html, 'header').length, 1);
    assertNavigation(page.html, page.tab, '/luigi/admin');

    const styles = oneElements(page.html, 'style');
    assert.equal(styles.length, 1, 'styles are inline');
    assert.match(textOf(styles[0] as HtmlElement), /\.tabs/);

    const scripts = oneElements(page.html, 'script');
    const inlineScripts = scripts.filter((element) => attributeOf(element, 'src') === undefined);
    assert.equal(inlineScripts.length, 1, 'the shared script is inline');
    assert.match(textOf(inlineScripts[0] as HtmlElement), /Intl\.DateTimeFormat/);
    assert.match(textOf(inlineScripts[0] as HtmlElement), /time\[datetime\]/);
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
  assert.equal(inlineScriptText(pages[0]!.html), inlineScriptText(pages[1]!.html), 'one shared script');
  for (const page of pages) {
    assert.equal(inlineScriptText(pages[0]!.html), inlineScriptText(page.html), 'one shared script');
  }
});

test('the accounts page preserves its information, labels, timestamps and state feedback and offers disconnect controls', () => {
  const html = renderAccountsPage([ACCOUNT], '/admin');
  assertNavigation(html, 'Accounts');

  const heading = elementsOfTag(html, 'h1');
  assert.equal(heading.length, 1);
  assert.equal(textOf(heading[0] as HtmlElement), 'Silo accounts');
  const intro = visibleBodyTextOf(html);
  assert.match(intro, /silo accounts/);
  assert.match(intro, /luigi CLI/);

  const table = elementsWithClass(html, 'accounts')[0];
  assert.ok(table !== undefined, 'the accounts table is present');
  const headerCells = descendantElements(table)
    .filter((element) => element.tagName === 'th')
    .map((element) => textOf(element).trim());
  assert.deepEqual(headerCells, [
    'Extension',
    'Identity',
    'Last successful poll',
    'Last delivery',
    'Current interval',
    'State',
    'Actions',
  ]);

  const rows = elementsWithClass(html, 'account');
  assert.equal(rows.length, 1);
  const row = rows[0] as HtmlElement;
  assert.equal(attributeOf(row, 'data-account-id'), 'rec-1');
  const rowText = textOf(row);
  assert.match(rowText, /Fake Application/);
  assert.match(rowText, /fake/);
  assert.match(rowText, /Alice/);
  assert.match(rowText, /@alice@fake\.example/);
  assert.match(rowText, /Connected/);
  assert.match(rowText, /sent/);
  assert.match(rowText, /5 min \(300000 ms\)/);

  const times = descendantElements(row)
    .filter((element) => element.tagName === 'time')
    .map((element) => ({
      datetime: attributeOf(element, 'datetime'),
      text: textOf(element),
    }));
  assert.deepEqual(times, [
    { datetime: '2026-01-01T00:00:00.000Z', text: '2026-01-01T00:00:00.000Z' },
    { datetime: '2026-01-01T00:05:00.000Z', text: '2026-01-01T00:05:00.000Z' },
  ]);

  const disconnectForm = descendantElements(row).find((element) => element.tagName === 'form');
  assert.ok(disconnectForm !== undefined, 'each account carries a disconnect form');
  assert.equal(attributeOf(disconnectForm, 'method')?.toLowerCase(), 'post');
  assert.equal(attributeOf(disconnectForm, 'action'), '/admin/api/accounts/rec-1/disconnect');
  const disconnectButton = descendantElements(disconnectForm).find(
    (element) => element.tagName === 'button',
  );
  assert.ok(disconnectButton !== undefined);
  assert.equal(textOf(disconnectButton).trim(), 'Disconnect');
  assert.match(attributeOf(disconnectButton, 'aria-label') ?? '', /@alice@fake\.example/);
});

test('the accounts page renders accessible connect forms for paste-token, bot-token and redirect extensions', () => {
  const extensions: readonly AdminExtensionView[] = [
    {
      id: 'fake',
      displayName: 'Fake Application',
      credentialFlow: {
        kind: 'pasteToken',
        label: 'Paste the access token',
        hint: 'Find one under Settings > Access tokens.',
      },
    },
    {
      id: 'bot',
      displayName: 'Bot Application',
      credentialFlow: {
        kind: 'pasteBotToken',
        label: 'Bot token',
        hint: 'Make the bot an administrator of your channel.',
        registrationUrl: 'https://t.me/BotFather',
      },
    },
    {
      id: 'masto',
      displayName: 'Redirect Application',
      credentialFlow: {
        kind: 'redirect',
        startUrl: 'https://masto.example/oauth/authorize',
        scopes: ['read:accounts'],
      },
    },
  ];
  const html = renderAccountsPage([ACCOUNT], '/luigi/admin', { extensions });
  assertNavigation(html, 'Accounts', '/luigi/admin');

  const forms = elementsOfTag(html, 'form');
  for (const form of forms) {
    assert.equal(attributeOf(form, 'method')?.toLowerCase(), 'post');
    const action = attributeOf(form, 'action') ?? '';
    assert.equal(action.startsWith('/luigi/admin/api/'), true, `form action keeps the prefix: ${action}`);
  }

  const connectSection = elementsWithClass(html, 'connect')[0];
  assert.ok(connectSection !== undefined, 'the connect section is present');
  assert.match(textOf(connectSection), /Connect an account/);
  assert.match(textOf(connectSection), /Fake Application/);
  assert.match(textOf(connectSection), /Bot Application/);
  assert.match(textOf(connectSection), /Redirect Application/);

  const pasteForm = forms.find(
    (form) =>
      attributeOf(form, 'action') === '/luigi/admin/api/accounts' &&
      descendantElements(form).some(
        (element) =>
          element.tagName === 'input' &&
          attributeOf(element, 'name') === 'extensionId' &&
          attributeOf(element, 'value') === 'fake',
      ),
  );
  assert.ok(pasteForm !== undefined, 'the paste-token connect form posts to the accounts route');
  const pasteHidden = descendantElements(pasteForm).find(
    (element) => element.tagName === 'input' && attributeOf(element, 'name') === 'extensionId',
  );
  assert.equal(attributeOf(pasteHidden as HtmlElement, 'type'), 'hidden');
  const pasteInput = descendantElements(pasteForm).find(
    (element) => element.tagName === 'input' && attributeOf(element, 'name') === 'credential',
  );
  assert.ok(pasteInput !== undefined, 'the paste-token form has a credential field');
  assert.equal(attributeOf(pasteInput, 'type'), 'password');
  const pasteLabel = descendantElements(pasteForm).find(
    (element) => element.tagName === 'label',
  );
  assert.ok(pasteLabel !== undefined);
  assert.equal(attributeOf(pasteLabel, 'for'), attributeOf(pasteInput, 'id'));
  assert.match(textOf(pasteLabel), /Paste the access token/);
  assert.match(textOf(pasteForm), /Find one under Settings > Access tokens\./);
  const pasteButton = descendantElements(pasteForm).find((element) => element.tagName === 'button');
  assert.ok(pasteButton !== undefined);
  assert.equal(attributeOf(pasteButton, 'type'), 'submit');
  assert.equal(textOf(pasteButton).trim(), 'Connect');

  const botForm = forms.find(
    (form) =>
      attributeOf(form, 'action') === '/luigi/admin/api/accounts' &&
      descendantElements(form).some(
        (element) =>
          element.tagName === 'input' &&
          attributeOf(element, 'name') === 'extensionId' &&
          attributeOf(element, 'value') === 'bot',
      ),
  );
  assert.ok(botForm !== undefined, 'the bot-token connect form posts to the accounts route');
  assert.match(textOf(botForm), /Bot token/);
  assert.match(textOf(botForm), /Make the bot an administrator of your channel\./);
  const registration = descendantElements(botForm).find(
    (element) => element.tagName === 'a',
  );
  assert.ok(registration !== undefined);
  assert.equal(attributeOf(registration, 'href'), 'https://t.me/BotFather');
  assert.match(textOf(registration), /t\.me\/BotFather/);

  const redirectForm = forms.find(
    (form) => attributeOf(form, 'action') === '/luigi/admin/api/connect/redirect',
  );
  assert.ok(redirectForm !== undefined, 'the redirect connect form posts to the redirect route');
  const redirectHidden = descendantElements(redirectForm).find(
    (element) => element.tagName === 'input' && attributeOf(element, 'name') === 'extensionId',
  );
  assert.equal(attributeOf(redirectHidden as HtmlElement, 'value'), 'masto');
  assert.equal(
    descendantElements(redirectForm).some(
      (element) => element.tagName === 'input' && attributeOf(element, 'name') === 'credential',
    ),
    false,
    'a redirect extension asks for no credential in the browser form',
  );
});

test('an invalid accounts form keeps its error, marks the submitted extension and escapes extension text', () => {
  const attack = `"><script>alert("x")</script><img src=x onerror=alert(1)>&'`;
  const hostile: AdminExtensionView = {
    id: `ext-${attack}`,
    displayName: `name-${attack}`,
    credentialFlow: {
      kind: 'pasteToken',
      label: `label-${attack}`,
      hint: `hint-${attack}`,
    },
  };
  const html = renderAccountsPage([ACCOUNT], '/admin', {
    extensions: [hostile],
    error: `error-${attack}`,
    submittedExtensionId: hostile.id,
  });

  assert.equal(elementsOfTag(html, 'script').length, 1, 'only the shared script element exists');
  assert.equal(elementsOfTag(html, 'img').length, 0, 'hostile extension text creates no image element');
  for (const element of elementsOf(html)) {
    for (const attribute of element.attrs) {
      assert.equal(attribute.name.startsWith('on'), false, `no event-handler attribute ${attribute.name}`);
    }
  }
  const error = elementsWithClass(html, 'form-error')[0];
  assert.ok(error !== undefined, 'the validation error is rendered');
  assert.equal(attributeOf(error, 'role'), 'alert');
  assert.ok(textOf(error).includes(`error-${attack}`));

  const connectForm = elementsOfTag(html, 'form').find(
    (form) => attributeOf(form, 'action') === '/admin/api/accounts',
  );
  assert.ok(connectForm !== undefined);
  const hidden = descendantElements(connectForm).find(
    (element) => element.tagName === 'input' && attributeOf(element, 'name') === 'extensionId',
  );
  assert.ok(hidden !== undefined);
  assert.equal(attributeOf(hidden, 'value'), hostile.id, 'the submitted extension choice is preserved');
  const input = descendantElements(connectForm).find(
    (element) => element.tagName === 'input' && attributeOf(element, 'name') === 'credential',
  );
  assert.ok(input !== undefined);
  assert.equal(attributeOf(input, 'aria-invalid'), 'true');
  const label = descendantElements(connectForm).find((element) => element.tagName === 'label');
  assert.ok(label !== undefined);
  assert.ok(textOf(label).includes(`label-${attack}`));
  assert.ok(textOf(connectForm).includes(`hint-${attack}`));
  assert.equal(inlineScriptText(html).includes('alert(1)'), false);
});

test('the accounts page reports an empty list and every disabled, credential and loss-window state', () => {
  const empty = renderAccountsPage([], '/admin');
  const emptyText = visibleBodyTextOf(empty);
  assert.match(emptyText, /No silo accounts have been connected yet\./);
  assert.equal(elementsWithClass(empty, 'account').length, 0);

  const disabled = renderAccountsPage(
    [
      {
        ...ACCOUNT,
        id: 'rec-disabled',
        connected: false,
        disabledAt: new Date('2026-01-02T00:00:00.000Z'),
        disabledReason: 'disconnected from the CLI',
        credentialError: 'the token was revoked',
        lossWindows: [
          {
            from: new Date('2026-01-03T00:00:00.000Z'),
            to: new Date('2026-01-04T00:00:00.000Z'),
            reason: 'the silo was unreachable',
          },
        ],
      },
    ],
    '/admin',
  );
  const text = visibleBodyTextOf(disabled);
  assert.match(text, /Disabled/);
  assert.match(text, /disconnected from the CLI/);
  assert.match(text, /Needs its credential entered again/);
  assert.match(text, /the token was revoked/);
  assert.match(text, /Loss window/);
  assert.match(text, /the silo was unreachable/);
  assert.match(text, /2026-01-02T00:00:00\.000Z/);
  assert.match(text, /2026-01-03T00:00:00\.000Z/);
  assert.match(text, /2026-01-04T00:00:00\.000Z/);
  assert.equal(elementsWithClass(disabled, 'state-connected').length, 0);

  const unrecorded = renderAccountsPage(
    [
      {
        id: 'rec-unrecorded',
        extensionId: 'fake',
        identity: { accountId: '@alice@fake.example', displayName: '' },
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        connected: false,
      },
    ],
    '/admin',
  );
  assert.match(visibleBodyTextOf(unrecorded), /Disabled: no reason was recorded/);
  assert.match(visibleBodyTextOf(unrecorded), /never/);
  assert.match(visibleBodyTextOf(unrecorded), /not set yet/);
});

test('hostile account text and attributes stay escaped in the shared shell', () => {
  const attack = `"><script>alert("x")</script><img src=x onerror=alert(1)>&'`;
  const hostile: AdminAccountView = {
    ...ACCOUNT,
    id: `id-${attack}`,
    extensionId: `ext-${attack}`,
    extensionName: `name-${attack}`,
    identity: { accountId: `acct-${attack}`, displayName: `display-${attack}` },
    disabledAt: new Date('2026-01-02T00:00:00.000Z'),
    disabledReason: `reason-${attack}`,
    credentialError: `credential-${attack}`,
    lossWindows: [
      {
        from: new Date('2026-01-03T00:00:00.000Z'),
        to: new Date('2026-01-04T00:00:00.000Z'),
        reason: `window-${attack}`,
      },
    ],
  };
  const html = renderAccountsPage([hostile], '/admin');

  assert.equal(elementsOfTag(html, 'script').length, 1, 'only the shared script element exists');
  assert.equal(elementsOfTag(html, 'img').length, 0, 'hostile markup creates no image element');
  assert.equal(html.includes('<img'), false);
  for (const element of elementsOf(html)) {
    for (const attribute of element.attrs) {
      assert.equal(attribute.name.startsWith('on'), false, `no event-handler attribute ${attribute.name}`);
    }
  }
  const row = elementsWithClass(html, 'account')[0];
  assert.ok(row !== undefined);
  assert.equal(attributeOf(row, 'data-account-id'), hostile.id);
  const rowText = textOf(row);
  assert.ok(rowText.includes(hostile.extensionName ?? ''));
  assert.ok(rowText.includes(hostile.extensionId));
  assert.ok(rowText.includes(hostile.identity.accountId));
  assert.ok(rowText.includes(hostile.identity.displayName ?? ''));
  assert.ok(rowText.includes(hostile.disabledReason ?? ''));
  assert.ok(rowText.includes(hostile.credentialError ?? ''));
  assert.ok(rowText.includes(hostile.lossWindows?.[0]?.reason ?? ''));
  const codeTexts = descendantElements(row)
    .filter((element) => element.tagName === 'code')
    .map((element) => textOf(element));
  assert.ok(codeTexts.includes(hostile.extensionId));
  assert.ok(codeTexts.includes(hostile.identity.accountId));
  assert.equal(inlineScriptText(html).includes(attack), false, 'hostile text never reaches the shared script');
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
  assert.equal(inline.length, 1, 'the shared inline script stays rendered');
  assert.match(textOf(inline[0] as HtmlElement), /Intl\.DateTimeFormat/);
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
  assert.equal(inline.length, 1, 'the shared inline script stays rendered');
  assert.match(textOf(inline[0] as HtmlElement), /Intl\.DateTimeFormat/);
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

  assert.equal(elementsOfTag(html, 'script').length, 1, 'only the shared script element exists');
  assert.equal(elementsOfTag(html, 'img').length, 0, 'hostile result text creates no image element');
  assert.equal(html.includes('<script>alert'), false);
  for (const element of elementsOf(html)) {
    for (const attribute of element.attrs) {
      assert.equal(attribute.name.startsWith('on'), false, `no event-handler attribute ${attribute.name}`);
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
  assert.equal(inlineScriptText(html).includes('alert(1)'), false);
});

test('production template caching still renders current admin data from another working directory', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'luigi-admin-eta-cwd-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const moduleUrl = (path: string): string => new URL(path, import.meta.url).href;
  const script = [
    `import { renderAccountsPage } from ${JSON.stringify(moduleUrl('./admin-views.ts'))};`,
    "const account = (accountId) => ({ id: 'rec-1', extensionId: 'fake', identity: { accountId, displayName: '' }, createdAt: new Date('2026-01-01T00:00:00.000Z'), connected: true });",
    "const first = renderAccountsPage([account('@first@fake.example')], '/admin');",
    "const second = renderAccountsPage([account('@second@fake.example')], '/admin');",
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
  assert.equal(titleOf(output.first), 'luigi admin — Accounts');
  assert.ok(visibleBodyTextOf(output.first).includes('@first@fake.example'));
  assert.ok(visibleBodyTextOf(output.second).includes('@second@fake.example'));
  assert.equal(visibleBodyTextOf(output.second).includes('@first@fake.example'), false);
  assert.equal(styleTextOf(output.first), styleTextOf(output.second));
});
