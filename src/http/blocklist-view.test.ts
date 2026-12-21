import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { AccountBlocklistEntryRecord } from '../repository/interface.ts';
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
import {
  BLOCKLIST_NOTICE_TEXT,
  renderBlocklistPage,
} from './admin/views/blocklist.ts';
import type { BlocklistNotice } from './admin/views/blocklist.ts';

/**
 * Ticket 40: the Blocklist page is a pure wrapper over the shared Eta admin
 * shell. Assertions read the parsed document, its attributes, roles and text;
 * no test freezes whitespace, attribute order or tag adjacency.
 */

function entry(
  extensionId: string,
  channelKey: string,
  authorIdentity: string,
  createdAt = '2026-01-01T00:00:00.000Z',
): AccountBlocklistEntryRecord {
  return {
    scope: { extensionId, channelKey },
    authorIdentity,
    createdAt: new Date(createdAt),
  };
}

function bodyRows(html: string): HtmlElement[] {
  return elementsOf(html).filter(
    (element) => element.tagName === 'tr' && hasClass(element, 'blocklist-entry'),
  );
}

function codeText(row: HtmlElement, className: string): string | undefined {
  const code = descendantElements(row).find(
    (element) => element.tagName === 'code' && hasClass(element, className),
  );
  return code === undefined ? undefined : textOf(code);
}

interface RowView {
  readonly scope: string | undefined;
  readonly authorIdentity: string | undefined;
  readonly createdAt: string | undefined;
  readonly createdAtText: string | undefined;
  readonly formAction: string | undefined;
  readonly formMethod: string | undefined;
  readonly hidden: Readonly<Record<string, string>>;
  readonly button: string | undefined;
}

function rowView(row: HtmlElement): RowView {
  const time = descendantElements(row).find((element) => element.tagName === 'time');
  const form = descendantElements(row).find((element) => element.tagName === 'form');
  const descendants = form === undefined ? [] : descendantElements(form);
  const hidden = Object.fromEntries(
    descendants
      .filter((element) => element.tagName === 'input')
      .map((element) => [attributeOf(element, 'name') ?? '', attributeOf(element, 'value') ?? '']),
  );
  const button = descendants.find((element) => element.tagName === 'button');
  return {
    scope: codeText(row, 'blocklist-scope'),
    authorIdentity: codeText(row, 'blocklist-author'),
    createdAt: time === undefined ? undefined : attributeOf(time, 'datetime'),
    createdAtText: time === undefined ? undefined : textOf(time),
    formAction: form === undefined ? undefined : attributeOf(form, 'action'),
    formMethod: form === undefined ? undefined : attributeOf(form, 'method'),
    hidden,
    button: button === undefined ? undefined : textOf(button),
  };
}

interface FilterLink {
  readonly label: string;
  readonly href: string;
  readonly active: boolean;
}

function filterLinks(html: string): FilterLink[] {
  const nav = elementsOf(html).find(
    (element) =>
      element.tagName === 'nav' &&
      attributeOf(element, 'aria-label') === 'Blocklist scope filters',
  );
  assert.ok(nav !== undefined, 'the scope filter navigation is rendered');
  return descendantElements(nav)
    .filter((element) => element.tagName === 'a')
    .map((element) => ({
      label: textOf(element).trim(),
      href: attributeOf(element, 'href') ?? '',
      active:
        hasClass(element, 'active') && attributeOf(element, 'aria-current') === 'page',
    }));
}

function addForm(html: string): HtmlElement {
  const form = elementsOfTag(html, 'form').find((element) => hasClass(element, 'add-entry'));
  assert.ok(form !== undefined, 'the add form is rendered');
  return form;
}

function field(form: HtmlElement, name: string): HtmlElement {
  const input = descendantElements(form).find(
    (element) => element.tagName === 'input' && attributeOf(element, 'name') === name,
  );
  assert.ok(input !== undefined, `an input named ${name} is rendered`);
  return input;
}

function optionalField(form: HtmlElement, name: string): HtmlElement | undefined {
  return descendantElements(form).find(
    (element) => element.tagName === 'input' && attributeOf(element, 'name') === name,
  );
}

function fieldValue(form: HtmlElement, name: string): string {
  return attributeOf(field(form, name), 'value') ?? '';
}

function alertTexts(html: string): string[] {
  return elementsOf(html)
    .filter((element) => attributeOf(element, 'role') === 'alert')
    .map((element) => textOf(element));
}

function statusElements(html: string): HtmlElement[] {
  return elementsOf(html).filter((element) => attributeOf(element, 'role') === 'status');
}

function labelText(form: HtmlElement, htmlFor: string): string | undefined {
  const label = descendantElements(form).find(
    (element) => element.tagName === 'label' && attributeOf(element, 'for') === htmlFor,
  );
  return label === undefined ? undefined : textOf(label).trim();
}

test('the Blocklist page renders through the shared shell with its default allow-all explanation and empty state', () => {
  const html = renderBlocklistPage([], [], {}, '/luigi/admin');

  assert.equal(titleOf(html), 'luigi admin — Blocklist');
  const main = elementsOfTag(html, 'main')[0];
  assert.ok(main !== undefined);
  const navigation = elementsOf(html).find(
    (element) =>
      element.tagName === 'nav' && attributeOf(element, 'aria-label') === 'Admin views',
  );
  assert.ok(navigation !== undefined);
  const active = descendantElements(navigation).filter(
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
  const interactionsLink = descendantElements(main).find(
    (element) =>
      element.tagName === 'a' &&
      attributeOf(element, 'href') === '/luigi/admin/interactions' &&
      textOf(element) === 'Interactions',
  );
  assert.ok(interactionsLink !== undefined, 'the prose links to the Interactions tab');

  const empty = elementsWithClass(html, 'blocklist-empty');
  assert.equal(empty.length, 1, 'with no active filter the global empty state is rendered');
  assert.equal(
    textOf(empty[0] as HtmlElement),
    'The blocklist is empty. Every public interaction is allowed by default.',
  );
  assert.equal(elementsWithClass(html, 'blocklist-filtered-empty').length, 0);
  assert.equal(bodyRows(html).length, 0);
  assert.equal(alertTexts(html).length, 0);
  assert.equal(statusElements(html).length, 0);

  const form = addForm(html);
  assert.equal(attributeOf(form, 'method'), 'post');
  assert.equal(attributeOf(form, 'action'), '/luigi/admin/blocklist');
  assert.equal(labelText(form, 'blocklist-scope'), 'Channel scope');
  assert.equal(labelText(form, 'blocklist-author'), 'Author identity');
  const scopeInput = field(form, 'scope');
  assert.equal(attributeOf(scopeInput, 'type'), 'text');
  assert.equal(attributeOf(scopeInput, 'list'), 'blocklist-scopes');
  assert.equal(attributeOf(scopeInput, 'placeholder'), BLOCKLIST_SCOPE_EXAMPLE);
  assert.equal(attributeOf(scopeInput, 'value'), '');
  const authorInput = field(form, 'authorIdentity');
  assert.equal(attributeOf(authorInput, 'type'), 'text');
  assert.equal(attributeOf(authorInput, 'placeholder'), BLOCKLIST_AUTHOR_EXAMPLE);
  assert.equal(attributeOf(authorInput, 'value'), '');
  assert.equal(optionalField(form, 'filter'), undefined, 'an unfiltered form keeps no hidden state');
  const button = descendantElements(form).find((element) => element.tagName === 'button');
  assert.equal(textOf(button as HtmlElement), 'Add entry');
  assert.equal(attributeOf(button as HtmlElement, 'type'), 'submit');

  const datalist = descendantElements(form).find((element) => element.tagName === 'datalist');
  assert.equal(attributeOf(datalist as HtmlElement, 'id'), 'blocklist-scopes');
  assert.deepEqual(
    descendantElements(datalist as HtmlElement)
      .filter((element) => element.tagName === 'option')
      .map((element) => attributeOf(element, 'value')),
    [],
  );

  assert.match(styleTextOf(html), /\.tabs/);
  const scripts = elementsOfTag(html, 'script');
  assert.equal(scripts.length, 1, 'the shell carries one shared inline script');
  assert.match(textOf(scripts[0] as HtmlElement), /Intl\.DateTimeFormat/);
});

test('the populated Blocklist page lists canonical entries, creation times, remove forms, filters and datalist suggestions', () => {
  const entries = [
    entry('chat', 'channel:-1001111', 'chat:520334623', '2026-01-01T00:03:00.000Z'),
    entry('chat', '*', 'chat:520334623', '2026-01-01T00:04:00.000Z'),
    entry('social', '@alice@instance', '@bob@example.social', '2026-01-01T00:00:00.000Z'),
  ];
  const scopes = ['chat:channel:-1001111', 'chat:*', 'social:@alice@instance'];
  const html = renderBlocklistPage(entries, scopes, {}, '/admin');

  assert.equal(elementsWithClass(html, 'blocklist-empty').length, 0);
  assert.equal(elementsWithClass(html, 'blocklist-filtered-empty').length, 0);
  const rows = bodyRows(html);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(rowView), [
    {
      scope: 'chat:channel:-1001111',
      authorIdentity: 'chat:520334623',
      createdAt: '2026-01-01T00:03:00.000Z',
      createdAtText: '2026-01-01T00:03:00.000Z',
      formAction: '/admin/blocklist/remove',
      formMethod: 'post',
      hidden: { scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' },
      button: 'Remove',
    },
    {
      scope: 'chat:*',
      authorIdentity: 'chat:520334623',
      createdAt: '2026-01-01T00:04:00.000Z',
      createdAtText: '2026-01-01T00:04:00.000Z',
      formAction: '/admin/blocklist/remove',
      formMethod: 'post',
      hidden: { scope: 'chat:*', authorIdentity: 'chat:520334623' },
      button: 'Remove',
    },
    {
      scope: 'social:@alice@instance',
      authorIdentity: '@bob@example.social',
      createdAt: '2026-01-01T00:00:00.000Z',
      createdAtText: '2026-01-01T00:00:00.000Z',
      formAction: '/admin/blocklist/remove',
      formMethod: 'post',
      hidden: { scope: 'social:@alice@instance', authorIdentity: '@bob@example.social' },
      button: 'Remove',
    },
  ]);

  assert.deepEqual(filterLinks(html), [
    { label: 'All', href: '/admin/blocklist', active: true },
    {
      label: 'chat:channel:-1001111',
      href: `/admin/blocklist?scope=${encodeURIComponent('chat:channel:-1001111')}`,
      active: false,
    },
    {
      label: 'chat:*',
      href: `/admin/blocklist?scope=${encodeURIComponent('chat:*')}`,
      active: false,
    },
    {
      label: 'social:@alice@instance',
      href: `/admin/blocklist?scope=${encodeURIComponent('social:@alice@instance')}`,
      active: false,
    },
  ]);
  const activeFilter = elementsWithClass(html, 'active-filter')[0];
  assert.equal(textOf(activeFilter as HtmlElement), 'Showing all blocklist entries.');

  const form = addForm(html);
  const datalist = descendantElements(form).find((element) => element.tagName === 'datalist');
  assert.deepEqual(
    descendantElements(datalist as HtmlElement)
      .filter((element) => element.tagName === 'option')
      .map((element) => attributeOf(element, 'value')),
    scopes,
    'datalist suggestions are the distinct stored scopes in repository order',
  );
  assert.equal(optionalField(form, 'filter'), undefined);
});

test('a filtered Blocklist page marks the active scope, describes it and keeps the add form recovery state', () => {
  const scope = 'chat:channel:-1001111';
  const html = renderBlocklistPage(
    [entry('chat', 'channel:-1001111', 'chat:520334623')],
    [scope, 'social:@alice@instance'],
    {
      filter: scope,
      submittedScope: 'chat',
      submittedAuthorIdentity: 'chat:520334623',
    },
    '/luigi/admin',
  );

  assert.deepEqual(
    filterLinks(html)
      .filter((link) => link.active)
      .map((link) => link.label),
    [scope],
  );
  const activeFilter = elementsWithClass(html, 'active-filter')[0];
  assert.ok(activeFilter !== undefined);
  assert.equal(textOf(activeFilter), `Showing entries for channel scope ${scope}.`);
  const code = descendantElements(activeFilter).find((element) => element.tagName === 'code');
  assert.equal(textOf(code as HtmlElement), scope);

  const form = addForm(html);
  assert.equal(attributeOf(field(form, 'filter'), 'value'), scope);
  assert.equal(attributeOf(field(form, 'filter'), 'type'), 'hidden');
  assert.equal(fieldValue(form, 'scope'), 'chat');
  assert.equal(fieldValue(form, 'authorIdentity'), 'chat:520334623');
  assert.equal(bodyRows(html).length, 1);
  assert.equal(rowView(bodyRows(html)[0] as HtmlElement).formAction, '/luigi/admin/blocklist/remove');
});

test('a valid scope filter with no matching rows renders the filtered-empty row without claiming the whole blocklist is empty', () => {
  const scope = 'chat:channel:-9999999';
  const html = renderBlocklistPage([], [scope], { filter: scope }, '/admin');
  assert.equal(elementsWithClass(html, 'blocklist-empty').length, 0);
  const filteredEmpty = elementsWithClass(html, 'blocklist-filtered-empty');
  assert.equal(filteredEmpty.length, 1);
  const text = textOf(filteredEmpty[0] as HtmlElement);
  assert.match(text, /No blocklist entries match channel scope/);
  assert.ok(text.includes(scope));
  assert.ok(text.includes('Choose All to see every stored entry.'));
  assert.deepEqual(
    filterLinks(html)
      .filter((link) => link.active)
      .map((link) => link.label),
    [scope],
  );
});

test('every Blocklist notice renders its fixed confirmation with status feedback and no alert', () => {
  const notices: readonly BlocklistNotice[] = ['added', 'exists', 'removed', 'absent'];
  for (const notice of notices) {
    const html = renderBlocklistPage([], [], { notice }, '/admin');
    const statuses = statusElements(html);
    assert.equal(statuses.length, 1, notice);
    const element = statuses[0] as HtmlElement;
    assert.equal(hasClass(element, 'notice'), true);
    assert.equal(hasClass(element, `notice-${notice}`), true);
    assert.equal(textOf(element), BLOCKLIST_NOTICE_TEXT[notice]);
    assert.equal(alertTexts(html).length, 0);
  }
  assert.equal(new Set(notices.map((notice) => BLOCKLIST_NOTICE_TEXT[notice])).size, 4);
});

test('a Blocklist validation error renders an alert with the reason and no status notice', () => {
  const html = renderBlocklistPage([], [], { error: 'scope is malformed: the channel key is missing' });
  assert.deepEqual(alertTexts(html), ['scope is malformed: the channel key is missing']);
  assert.equal(statusElements(html).length, 0);
});

test('hostile scope names, identities and messages stay escaped in Blocklist content and attributes', () => {
  const attack = `"><script>alert("x")</script><img src=x onerror=alert(1)>&'`;
  const hostileFilter = `scope-${attack}`;
  const hostile = entry(`ext-${attack}`, `channel-${attack}`, `author-${attack}`);
  const html = renderBlocklistPage([hostile], [hostileFilter], {
    filter: hostileFilter,
    error: `bad ${attack}`,
    submittedScope: attack,
    submittedAuthorIdentity: attack,
  });

  assert.equal(elementsOfTag(html, 'script').length, 1, 'only the shared script element exists');
  assert.equal(elementsOfTag(html, 'img').length, 0, 'hostile markup creates no image element');
  for (const element of elementsOf(html)) {
    for (const attribute of element.attrs) {
      assert.equal(
        attribute.name.startsWith('on'),
        false,
        `no event-handler attribute ${attribute.name}`,
      );
    }
  }
  assert.equal(textOf(elementsOfTag(html, 'style')[0] as HtmlElement).includes(attack), false);

  const row = bodyRows(html)[0];
  assert.ok(row !== undefined);
  const hostileScope = `ext-${attack}:channel-${attack}`;
  assert.equal(codeText(row, 'blocklist-scope'), hostileScope);
  assert.equal(codeText(row, 'blocklist-author'), `author-${attack}`);
  assert.deepEqual(rowView(row).hidden, {
    scope: hostileScope,
    authorIdentity: `author-${attack}`,
  });

  const activeFilter = elementsWithClass(html, 'active-filter')[0];
  assert.equal(textOf(activeFilter as HtmlElement), `Showing entries for channel scope ${hostileFilter}.`);

  const link = filterLinks(html).find((candidate) => candidate.label === hostileFilter);
  assert.ok(link !== undefined, 'the hostile scope is offered as a filter with its literal label');
  assert.equal(link.href, `/admin/blocklist?scope=${encodeURIComponent(hostileFilter)}`);
  assert.equal(link.active, true);

  const form = addForm(html);
  assert.equal(attributeOf(field(form, 'filter'), 'value'), hostileFilter);
  assert.equal(attributeOf(field(form, 'scope'), 'value'), attack);
  assert.equal(attributeOf(field(form, 'authorIdentity'), 'value'), attack);
  const datalist = descendantElements(form).find((element) => element.tagName === 'datalist');
  assert.equal(
    attributeOf(
      descendantElements(datalist as HtmlElement).find((element) => element.tagName === 'option') as HtmlElement,
      'value',
    ),
    hostileFilter,
  );
  assert.deepEqual(alertTexts(html), [`bad ${attack}`]);
  assert.equal(
    textOf(elementsOfTag(html, 'script')[0] as HtmlElement).includes(attack),
    false,
    'hostile text never reaches the shared script',
  );
});
