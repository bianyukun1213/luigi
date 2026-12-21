import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import {
  BLOCKLIST_AUTHOR_EXAMPLE,
  BLOCKLIST_EXTENSION_WIDE_SCOPE_EXAMPLE,
  BLOCKLIST_SCOPE_EXAMPLE,
} from '../extensions/blocklist-examples.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { item, link } from '../fixtures/harness.ts';
import type { HtmlElement } from '../fixtures/html-dom.ts';
import {
  attributeOf,
  descendantElements,
  elementsOf,
  elementsOfTag,
  elementsWithClass,
  hasClass,
  textOf,
  visibleBodyTextOf,
} from '../fixtures/html-dom.ts';
import { ADMIN_TOKEN, authHeaders, runningService } from '../fixtures/running-service.ts';
import {
  CollectingLogger,
  fields,
  one,
} from '../fixtures/test-doubles.ts';
import { ADMIN_COOKIE_NAME } from './admin.ts';

/**
 * The browser Blocklist tab (ticket 09): server-rendered listing, scope filters,
 * add form, per-row remove form, all through the shared core blocklist service.
 */

const BOB = '@bob@fake.example';
const ALICE = '@alice@fake.example';

function runningBlocklistUiService(
  t: TestContext,
  options: { readonly publicUrl?: string } = {},
) {
  return runningService(t, {
    prefix: 'luigi-blocklist-ui-',
    ...(options.publicUrl === undefined ? {} : { publicUrl: options.publicUrl }),
    service: { deliveryIntervalMs: 60_000 },
    extensions: ({ items }) => ({
      extension: fakeExtension({ id: 'fake', items }),
      chat: fakeExtension({ id: 'chat', supportsExtensionWideBlocklist: true }),
      social: fakeExtension({ id: 'social' }),
      'social-work': fakeExtension({ id: 'social-work' }),
    }),
  });
}

type Started = Awaited<ReturnType<ReturnType<typeof runningBlocklistUiService>['start']>>;

async function page(
  started: Started,
  path: string,
  headers: Record<string, string> = { cookie: started.cookie },
): Promise<{ status: number; contentType: string; html: string; location: string | null }> {
  const response = await fetch(`${started.base}${path}`, { headers, redirect: 'manual' });
  return {
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    html: await response.text(),
    location: response.headers.get('location'),
  };
}

async function postForm(
  started: Started,
  path: string,
  fields: Record<string, string> | URLSearchParams,
  headers: Record<string, string> = { cookie: started.cookie },
): Promise<{ status: number; contentType: string; body: string; location: string | null }> {
  const body =
    fields instanceof URLSearchParams ? fields : new URLSearchParams(fields);
  const response = await fetch(`${started.base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: body.toString(),
    redirect: 'manual',
  });
  return {
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    body: await response.text(),
    location: response.headers.get('location'),
  };
}

interface ParsedRow {
  readonly element: HtmlElement;
  readonly scope: string;
  readonly authorIdentity: string;
  readonly createdAt: string;
  readonly hidden: Readonly<Record<string, string>>;
  readonly formAction: string | undefined;
  readonly formMethod: string | undefined;
  readonly button: string | undefined;
}

function listRows(html: string): ParsedRow[] {
  return elementsOf(html)
    .filter((element) => element.tagName === 'tr' && hasClass(element, 'blocklist-entry'))
    .map((element) => {
      const descendants = descendantElements(element);
      const codeText = (className: string): string => {
        const code = descendants.find(
          (candidate) => candidate.tagName === 'code' && hasClass(candidate, className),
        );
        return code === undefined ? '' : textOf(code);
      };
      const time = descendants.find((candidate) => candidate.tagName === 'time');
      const form = descendants.find((candidate) => candidate.tagName === 'form');
      const formParts = form === undefined ? [] : descendantElements(form);
      const button = formParts.find((candidate) => candidate.tagName === 'button');
      return {
        element,
        scope: codeText('blocklist-scope'),
        authorIdentity: codeText('blocklist-author'),
        createdAt: time === undefined ? '' : attributeOf(time, 'datetime') ?? '',
        hidden: Object.fromEntries(
          formParts
            .filter(
              (candidate) =>
                candidate.tagName === 'input' && attributeOf(candidate, 'type') === 'hidden',
            )
            .map((candidate) => [
              attributeOf(candidate, 'name') ?? '',
              attributeOf(candidate, 'value') ?? '',
            ]),
        ),
        formAction: form === undefined ? undefined : attributeOf(form, 'action'),
        formMethod: form === undefined ? undefined : attributeOf(form, 'method'),
        button: button === undefined ? undefined : textOf(button),
      };
    });
}

interface ParsedFilterLink {
  readonly label: string;
  readonly href: string;
  readonly active: boolean;
}

function filterLinks(html: string): ParsedFilterLink[] {
  const nav = elementsOf(html).find(
    (element) =>
      element.tagName === 'nav' &&
      attributeOf(element, 'aria-label') === 'Blocklist scope filters',
  );
  assert.ok(nav !== undefined, 'the scope filter links are rendered');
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

function optionalInput(form: HtmlElement, name: string): HtmlElement | undefined {
  return descendantElements(form).find(
    (element) => element.tagName === 'input' && attributeOf(element, 'name') === name,
  );
}

function fieldInput(form: HtmlElement, name: string): HtmlElement {
  const input = optionalInput(form, name);
  assert.ok(input !== undefined, `no input named ${name} is rendered`);
  return input;
}

function inputValue(form: HtmlElement, name: string): string {
  return attributeOf(fieldInput(form, name), 'value') ?? '';
}

function labelText(form: HtmlElement, htmlFor: string): string | undefined {
  const label = descendantElements(form).find(
    (element) => element.tagName === 'label' && attributeOf(element, 'for') === htmlFor,
  );
  return label === undefined ? undefined : textOf(label).trim();
}

function alertTexts(html: string): string[] {
  return elementsOf(html)
    .filter((element) => attributeOf(element, 'role') === 'alert')
    .map((element) => textOf(element));
}

function errorText(html: string): string {
  return alertTexts(html)[0] ?? '';
}

function assertNotice(html: string, kind: string, text: string): void {
  const statuses = elementsOf(html).filter(
    (element) => attributeOf(element, 'role') === 'status',
  );
  assert.equal(statuses.length, 1, `exactly one ${kind} status is rendered`);
  const notice = statuses[0] as HtmlElement;
  assert.equal(hasClass(notice, 'notice'), true);
  assert.equal(hasClass(notice, `notice-${kind}`), true);
  assert.equal(textOf(notice), text);
}

interface TabLink {
  readonly label: string;
  readonly href: string;
  readonly current: boolean;
  readonly active: boolean;
}

function adminTabLinks(html: string): TabLink[] {
  const nav = elementsOf(html).find(
    (element) =>
      element.tagName === 'nav' && attributeOf(element, 'aria-label') === 'Admin views',
  );
  assert.ok(nav !== undefined, 'the shared admin tab header is present');
  return descendantElements(nav)
    .filter((element) => element.tagName === 'a')
    .map((element) => ({
      label: textOf(element).replace(/\s+/g, ' ').trim(),
      href: attributeOf(element, 'href') ?? '',
      current: attributeOf(element, 'aria-current') === 'page',
      active: hasClass(element, 'active'),
    }));
}

function assertActiveTab(html: string, label: string, href: string): void {
  const links = adminTabLinks(html);
  assert.deepEqual(
    links.map((link) => link.label),
    ['Accounts', 'Interactions', 'Authors', 'Blocklist', 'Mappings', 'Tasks', 'Own sites'],
  );
  const active = links.filter((link) => link.current);
  assert.equal(active.length, 1, 'exactly one tab is marked current');
  assert.equal(active[0]?.label, label);
  assert.equal(active[0]?.href, href);
  assert.equal(active[0]?.active, true);
}

function scriptTagCount(html: string): number {
  return elementsOfTag(html, 'script').length;
}

async function addEntry(
  started: Started,
  scope: string,
  authorIdentity: string,
): Promise<void> {
  await started.service.pipeline.blocklist.add({ scope, authorIdentity });
}

test('the Blocklist tab lists stored entries in canonical order with creation times and marks itself active', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const { clock } = started;
  await addEntry(started, 'social-work:@alice@instance', '@bob@example.social');
  clock.set('2026-01-01T00:01:00.000Z');
  await addEntry(started, 'chat:channel:-1002222', 'chat:520334623');
  clock.set('2026-01-01T00:02:00.000Z');
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334624');
  clock.set('2026-01-01T00:03:00.000Z');
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334623');
  clock.set('2026-01-01T00:04:00.000Z');
  await addEntry(started, 'social:@alice@instance', '@bob@example.social');

  const result = await page(started, '/admin/blocklist');
  assert.equal(result.status, 200);
  assert.match(result.contentType, /^text\/html/);
  assert.equal(textOf(elementsOfTag(result.html, 'h1')[0] as HtmlElement), 'Account blocklist');

  // The tab sits between Interactions and Mappings and is the current one.
  assertActiveTab(result.html, 'Blocklist', '/admin/blocklist');

  const rows = listRows(result.html);
  assert.deepEqual(
    rows.map((row) => `${row.scope} ${row.authorIdentity}`),
    [
      'chat:channel:-1001111 chat:520334623',
      'chat:channel:-1001111 chat:520334624',
      'chat:channel:-1002222 chat:520334623',
      'social:@alice@instance @bob@example.social',
      'social-work:@alice@instance @bob@example.social',
    ],
    'rows follow the repository extension/channel-key/author-identity order',
  );
  assert.deepEqual(
    rows.map((row) => row.createdAt),
    [
      '2026-01-01T00:03:00.000Z',
      '2026-01-01T00:02:00.000Z',
      '2026-01-01T00:01:00.000Z',
      '2026-01-01T00:04:00.000Z',
      '2026-01-01T00:00:00.000Z',
    ],
    'each row shows its own creation time in a time element',
  );

  // Each row carries a token-free Remove form posting the exact hidden key.
  for (const row of rows) {
    assert.equal(row.formAction, '/admin/blocklist/remove');
    assert.equal(row.formMethod, 'post');
    assert.deepEqual(
      row.hidden,
      { scope: row.scope, authorIdentity: row.authorIdentity },
      'the hidden inputs carry the canonical scope and stored author identity',
    );
    assert.equal(row.button, 'Remove');
    assert.equal(textOf(row.element).includes(ADMIN_TOKEN), false);
  }
});

test('the Blocklist tab describes public allow-all and the connected account own identity as an ordinary entry in its empty and non-empty states', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const result = await page(started, '/admin/blocklist');
  assert.equal(result.status, 200);
  assert.match(result.contentType, /^text\/html/);
  const { html } = result;
  const text = visibleBodyTextOf(html);

  assert.match(text, /empty by default/i, 'the default is named');
  assert.match(text, /every public interaction is allowed unless its author is listed/i);
  assert.match(text, /default allow-all/i);
  assert.match(
    text,
    /The connected account's own author identity is an ordinary entry: add it or remove it with the same forms/i,
    'the page explains that the connected account own author identity uses the ordinary forms',
  );
  assert.equal(/non-own/i.test(text), false, 'the page no longer mentions a non-own exclusion');
  assert.equal(/non-private/i.test(text), false, 'the page no longer states a non-private allow-all rule');
  assert.deepEqual(listRows(html), [], 'no entry rows are rendered');
  const empty = elementsWithClass(html, 'blocklist-empty');
  assert.equal(empty.length, 1, 'with no active filter the global empty state is rendered');
  assert.equal(
    textOf(empty[0] as HtmlElement),
    'The blocklist is empty. Every public interaction is allowed by default.',
  );
  assert.equal(
    elementsWithClass(html, 'blocklist-filtered-empty').length,
    0,
    'the global empty state is not the filtered-empty message',
  );
  assert.equal(
    text.includes('No blocklist entries match channel scope'),
    false,
    'the global empty state is not the filtered-empty message',
  );
  assert.match(text, /Matching is exact and case-sensitive against the canonical author identity/i);
  assert.match(text, /apply only to newly observed interactions/i);
  assert.match(text, /existing interactions, source pages, targets, and deliveries stay untouched/i);
  assert.match(text, /examined-without-a-Webmention window/i);
  assert.ok(
    elementsOfTag(html, 'a').some(
      (element) => attributeOf(element, 'href') === '/admin/interactions',
    ),
    'the prose links to the Interactions tab where refusals are explained',
  );

  await addEntry(started, 'chat:channel:-1001111', 'chat:520334623');
  const filled = await page(started, '/admin/blocklist');
  assert.equal(filled.status, 200);
  assert.equal(listRows(filled.html).length, 1);
  const filledText = visibleBodyTextOf(filled.html);
  assert.match(filledText, /every public interaction is allowed unless its author is listed/i);
  assert.match(
    filledText,
    /The connected account's own author identity is an ordinary entry: add it or remove it with the same forms/i,
    'a non-empty blocklist still explains that the connected account own identity uses the same forms',
  );
  assert.equal(/non-own/i.test(filledText), false, 'the non-empty page no longer mentions a non-own exclusion');
  assert.equal(/non-private/i.test(filledText), false);
  assert.equal(
    elementsWithClass(filled.html, 'blocklist-empty').length > 0,
    false,
    'a non-empty blocklist omits the empty-state row',
  );
});

test('the Blocklist page explains extension-wide entries, manages a supporting extension wildcard through the existing forms and filters, and rejects other extensions wildcard input', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const author = 'chat:501';
  const wildcardScope = 'chat:*';

  const { html } = await page(started, '/admin/blocklist');
  const introText = visibleBodyTextOf(html);
  assert.match(introText, /extension-wide/i, 'the page explains extension-wide entries');
  assert.ok(
    introText.includes(BLOCKLIST_EXTENSION_WIDE_SCOPE_EXAMPLE),
    'the page names the canonical extension-wide scope example',
  );
  assert.match(
    introText,
    /every public interaction is allowed unless its author is listed/i,
    'the existing allow-all wording stays',
  );
  assert.match(introText, /Matching is exact and case-sensitive against the canonical author identity/i);

  // Add the extension-wide entry through the existing add form.
  const added = await postForm(started, '/admin/blocklist', {
    scope: wildcardScope,
    authorIdentity: `  ${author}  `,
  });
  assert.equal(added.status, 303);
  assert.equal(added.location, '/admin/blocklist?notice=added');

  // Adding a per-channel entry for the same author keeps both rows visible.
  const exactScope = 'chat:channel:-1001111';
  const exactAdded = await postForm(started, '/admin/blocklist', {
    scope: exactScope,
    authorIdentity: author,
  });
  assert.equal(exactAdded.status, 303);
  assert.equal(exactAdded.location, '/admin/blocklist?notice=added');

  const listed = await page(started, '/admin/blocklist');
  assert.equal(listed.status, 200);
  const rows = listRows(listed.html);
  assert.deepEqual(
    rows.map((row) => `${row.scope} ${row.authorIdentity}`),
    [`${wildcardScope} ${author}`, `${exactScope} ${author}`],
  );
  const wildcardRow = rows[0];
  assert.ok(wildcardRow !== undefined);
  assert.deepEqual(
    wildcardRow.hidden,
    { scope: wildcardScope, authorIdentity: author },
    'the per-row Remove form carries the canonical wildcard scope and author identity',
  );
  assert.equal(listed.html.includes(ADMIN_TOKEN), false);

  // The stored wildcard scope appears as a filter link and narrows the rows.
  const links = filterLinks(listed.html);
  assert.ok(
    links.some(
      (link) =>
        link.label === wildcardScope &&
        link.href === `/admin/blocklist?scope=${encodeURIComponent(wildcardScope)}`,
    ),
    'the wildcard scope is offered as a filter',
  );
  const filtered = await page(
    started,
    `/admin/blocklist?scope=${encodeURIComponent(wildcardScope)}`,
  );
  assert.equal(filtered.status, 200);
  assert.deepEqual(
    listRows(filtered.html).map((row) => `${row.scope} ${row.authorIdentity}`),
    [`${wildcardScope} ${author}`],
  );
  assert.equal(
    textOf(elementsWithClass(filtered.html, 'active-filter')[0] as HtmlElement),
    `Showing entries for channel scope ${wildcardScope}.`,
  );

  // Repeating the add through the form is idempotent and keeps the creation time.
  const duplicate = await postForm(started, '/admin/blocklist', {
    scope: wildcardScope,
    authorIdentity: author,
  });
  assert.equal(duplicate.status, 303);
  assert.equal(duplicate.location, '/admin/blocklist?notice=exists');
  assert.equal(listRows((await page(started, '/admin/blocklist')).html).length, 2);

  // A wildcard scope for another extension is rejected without a write and
  // re-renders the page with the ordinary validation error.
  const rejectedScope = 'social:*';
  const rejected = await postForm(started, '/admin/blocklist', {
    scope: rejectedScope,
    authorIdentity: '@bob@example.social',
  });
  assert.equal(rejected.status, 400);
  assert.equal(textOf(elementsOfTag(rejected.body, 'h1')[0] as HtmlElement), 'Account blocklist');
  assert.equal(alertTexts(rejected.body).length, 1);
  assert.match(alertTexts(rejected.body)[0] ?? '', /extension-wide/i);
  assert.ok((alertTexts(rejected.body)[0] ?? '').includes(rejectedScope));
  assertActiveTab(rejected.body, 'Blocklist', '/admin/blocklist');
  assert.equal(inputValue(addForm(rejected.body), 'scope'), rejectedScope);
  const rejectedFilter = await page(
    started,
    `/admin/blocklist?scope=${encodeURIComponent(rejectedScope)}`,
  );
  assert.equal(rejectedFilter.status, 400);
  assert.equal(alertTexts(rejectedFilter.html).length, 1);
  assert.match(alertTexts(rejectedFilter.html)[0] ?? '', /extension-wide/i);
  assert.equal(elementsWithClass(rejectedFilter.html, 'notice-added').length, 0);
  assert.deepEqual(
    listRows(rejectedFilter.html).map((row) => row.scope),
    [wildcardScope, exactScope],
    'the rejected filter falls back to the stored entries and writes nothing',
  );

  // Removing only the wildcard row leaves the per-channel row in place.
  const removed = await postForm(started, '/admin/blocklist/remove', {
    scope: wildcardScope,
    authorIdentity: author,
  });
  assert.equal(removed.status, 303);
  assert.equal(removed.location, '/admin/blocklist?notice=removed');
  const remaining = await page(started, '/admin/blocklist');
  assert.deepEqual(
    listRows(remaining.html).map((row) => row.scope),
    [exactScope],
    'removing the extension-wide entry leaves the per-channel entry intact',
  );
});

test('scope filter links offer All and every stored scope, and ?scope= narrows the visible rows', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334623');
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334624');
  await addEntry(started, 'chat:channel:-1002222', 'chat:520334623');
  await addEntry(started, 'social:@alice@instance', '@bob@example.social');

  const all = await page(started, '/admin/blocklist');
  assert.equal(all.status, 200);
  assert.deepEqual(filterLinks(all.html), [
    { label: 'All', href: '/admin/blocklist', active: true },
    {
      label: 'chat:channel:-1001111',
      href: `/admin/blocklist?scope=${encodeURIComponent('chat:channel:-1001111')}`,
      active: false,
    },
    {
      label: 'chat:channel:-1002222',
      href: `/admin/blocklist?scope=${encodeURIComponent('chat:channel:-1002222')}`,
      active: false,
    },
    {
      label: 'social:@alice@instance',
      href: `/admin/blocklist?scope=${encodeURIComponent('social:@alice@instance')}`,
      active: false,
    },
  ]);
  assert.equal(listRows(all.html).length, 4);
  assert.equal(
    textOf(elementsWithClass(all.html, 'active-filter')[0] as HtmlElement),
    'Showing all blocklist entries.',
  );

  const filtered = await page(
    started,
    `/admin/blocklist?scope=${encodeURIComponent('chat:channel:-1001111')}`,
  );
  assert.equal(filtered.status, 200);
  assert.match(filtered.contentType, /^text\/html/);
  assert.deepEqual(
    listRows(filtered.html).map((row) => `${row.scope} ${row.authorIdentity}`),
    ['chat:channel:-1001111 chat:520334623', 'chat:channel:-1001111 chat:520334624'],
    'only the filtered scope is listed',
  );
  const filteredLinks = filterLinks(filtered.html);
  assert.deepEqual(
    filteredLinks.map((entry) => entry.label),
    ['All', 'chat:channel:-1001111', 'chat:channel:-1002222', 'social:@alice@instance'],
    'every stored scope stays reachable from a filtered page',
  );
  assert.deepEqual(
    filteredLinks.filter((entry) => entry.active).map((entry) => entry.label),
    ['chat:channel:-1001111'],
    'the active filter is marked visibly and with aria-current',
  );
  assert.equal(
    textOf(elementsWithClass(filtered.html, 'active-filter')[0] as HtmlElement),
    'Showing entries for channel scope chat:channel:-1001111.',
  );

  // A valid scope with no stored entries is an empty filtered list, not an error.
  const none = await page(
    started,
    `/admin/blocklist?scope=${encodeURIComponent('chat:channel:-9999999')}`,
  );
  assert.equal(none.status, 200);
  assert.deepEqual(listRows(none.html), []);
  const noneRows = elementsWithClass(none.html, 'blocklist-filtered-empty');
  assert.equal(noneRows.length, 1);
  const noneBar = textOf(noneRows[0] as HtmlElement);
  assert.match(
    noneBar,
    /No blocklist entries match channel scope/i,
    'a valid filter with no matching rows says so for that channel scope',
  );
  assert.match(noneBar, /chat:channel:-9999999/);
  assert.equal(
    noneBar.includes('The blocklist is empty. Every public'),
    false,
    'a filtered-empty list never claims the whole blocklist is empty',
  );
  assert.equal(elementsWithClass(none.html, 'blocklist-empty').length, 0);
  assert.ok(filterLinks(none.html).some((link) => link.label === 'All'), 'All stays available');
});

test('an invalid scope filter answers an HTML 400 naming the problem instead of throwing', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334623');

  const cases: { scope: string; pattern: RegExp }[] = [
    { scope: 'chat', pattern: /<extensionId>:<channelKey>|scope must be/i },
    { scope: 'chat:', pattern: /channel key/i },
    { scope: 'chat:   ', pattern: /channel key/i },
    { scope: ':channel:-1001111', pattern: /extension id/i },
    { scope: '', pattern: /scope is required/i },
  ];
  for (const { scope, pattern } of cases) {
    const result = await page(
      started,
      `/admin/blocklist?scope=${encodeURIComponent(scope)}`,
    );
    assert.equal(result.status, 400, JSON.stringify(scope));
    assert.match(result.contentType, /^text\/html/, JSON.stringify(scope));
    const alerts = alertTexts(result.html);
    assert.equal(alerts.length, 1, 'the reason renders on the Blocklist page');
    assert.match(alerts[0] ?? '', pattern, JSON.stringify(scope));
    assert.equal(textOf(elementsOfTag(result.html, 'h1')[0] as HtmlElement), 'Account blocklist');
    assert.equal(result.html.includes('"error":"'), false, 'the answer is not a JSON error body');
  }
});

test('the add form offers labelled Channel scope and Author identity fields, a datalist of stored scopes, and examples', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334623');
  await addEntry(started, 'social:@alice@instance', '@bob@example.social');
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334624');

  const { html } = await page(started, '/admin/blocklist');
  const form = addForm(html);
  assert.equal(attributeOf(form, 'method'), 'post');
  assert.equal(attributeOf(form, 'action'), '/admin/blocklist');
  assert.equal(labelText(form, 'blocklist-scope'), 'Channel scope');
  assert.equal(labelText(form, 'blocklist-author'), 'Author identity');
  const scopeInput = fieldInput(form, 'scope');
  assert.equal(attributeOf(scopeInput, 'type'), 'text');
  assert.equal(attributeOf(scopeInput, 'list'), 'blocklist-scopes');
  assert.equal(attributeOf(scopeInput, 'placeholder'), BLOCKLIST_SCOPE_EXAMPLE);
  const authorInput = fieldInput(form, 'authorIdentity');
  assert.equal(attributeOf(authorInput, 'type'), 'text');
  assert.equal(attributeOf(authorInput, 'placeholder'), BLOCKLIST_AUTHOR_EXAMPLE);
  const button = descendantElements(form).find((element) => element.tagName === 'button');
  assert.equal(textOf(button as HtmlElement), 'Add entry');
  assert.equal(attributeOf(button as HtmlElement, 'type'), 'submit');

  const datalist = descendantElements(form).find((element) => element.tagName === 'datalist');
  assert.ok(datalist !== undefined, 'the scope datalist is rendered inside the add form');
  assert.equal(attributeOf(datalist, 'id'), 'blocklist-scopes');
  assert.deepEqual(
    descendantElements(datalist)
      .filter((element) => element.tagName === 'option')
      .map((element) => attributeOf(element, 'value')),
    ['chat:channel:-1001111', 'social:@alice@instance'],
    'datalist suggestions are the distinct stored scopes in repository order',
  );
  assert.equal(
    descendantElements(form).some(
      (element) => element.tagName === 'input' && attributeOf(element, 'type') === 'hidden',
    ),
    false,
    'an unfiltered add form carries no hidden state',
  );
  assert.equal(html.includes(ADMIN_TOKEN), false);
});

test('invalid add input answers 400, re-renders the Blocklist page with the reason, and retains the submitted values', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const cases: { fields: Record<string, string>; pattern: RegExp }[] = [
    { fields: {}, pattern: /scope is required/i },
    {
      fields: { scope: 'chat:channel:-1001111' },
      pattern: /authorIdentity is required/i,
    },
    {
      fields: { scope: 'chat:channel:-1001111', authorIdentity: '   ' },
      pattern: /authorIdentity is required/i,
    },
    {
      fields: { scope: 'chat', authorIdentity: 'chat:520334623' },
      pattern: /scope/,
    },
    {
      fields: { scope: 'chat:', authorIdentity: 'chat:520334623' },
      pattern: /channel key is missing/i,
    },
    {
      fields: { scope: 'chat:   ', authorIdentity: 'chat:520334623' },
      pattern: /channel key is missing/i,
    },
    {
      fields: { scope: ':channel:-1001111', authorIdentity: 'chat:520334623' },
      pattern: /extension id is empty or contains whitespace/i,
    },
    {
      fields: { scope: 'unknown:channel:-1001111', authorIdentity: 'chat:520334623' },
      pattern: /no extension registered: unknown/,
    },
  ];
  for (const { fields, pattern } of cases) {
    const result = await postForm(started, '/admin/blocklist', fields);
    assert.equal(result.status, 400, JSON.stringify(fields));
    assert.match(result.contentType, /^text\/html/, JSON.stringify(fields));
    assert.equal(
      textOf(elementsOfTag(result.body, 'h1')[0] as HtmlElement),
      'Account blocklist',
      JSON.stringify(fields),
    );
    assertActiveTab(result.body, 'Blocklist', '/admin/blocklist');
    const alerts = alertTexts(result.body);
    assert.equal(alerts.length, 1, `one role=alert renders for ${JSON.stringify(fields)}`);
    assert.match(alerts[0] ?? '', pattern, `the reason names the problem for ${JSON.stringify(fields)}`);
    assert.equal(
      inputValue(addForm(result.body), 'scope'),
      fields.scope ?? '',
      'the submitted scope is retained',
    );
    assert.equal(
      inputValue(addForm(result.body), 'authorIdentity'),
      fields.authorIdentity ?? '',
      'the submitted author identity is retained',
    );
  }
  assert.equal(
    (await started.service.repository.listBlocklistEntries()).length,
    0,
    'no invalid add stored an entry',
  );

  // Submitted text is escaped when retained and the reason never becomes markup.
  const hostile = await postForm(started, '/admin/blocklist', {
    scope: 'chat',
    authorIdentity: '<script>alert(1)</script>',
  });
  assert.equal(hostile.status, 400);
  assert.equal(elementsOfTag(hostile.body, 'script').length, 1, 'the retained value injects no script');
  assert.equal(elementsOfTag(hostile.body, 'img').length, 0, 'the retained value injects no element');
  assert.equal(
    inputValue(addForm(hostile.body), 'authorIdentity'),
    '<script>alert(1)</script>',
    'the retained hostile value reads back as literal input text',
  );
  assert.ok(hostile.body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});

test('an invalid add from a filtered page keeps the active scope filter and the submitted values', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334623');
  await addEntry(started, 'social:@alice@instance', '@bob@example.social');
  const scope = 'chat:channel:-1001111';

  const filtered = await page(
    started,
    `/admin/blocklist?scope=${encodeURIComponent(scope)}`,
  );
  assert.equal(filtered.status, 200);
  assert.equal(inputValue(addForm(filtered.html), 'filter'), scope);

  const result = await postForm(started, '/admin/blocklist', {
    scope: 'chat',
    authorIdentity: 'chat:520334623',
    filter: scope,
  });
  assert.equal(result.status, 400);
  assert.equal(
    textOf(elementsWithClass(result.body, 'active-filter')[0] as HtmlElement),
    `Showing entries for channel scope ${scope}.`,
  );
  const links = filterLinks(result.body);
  assert.deepEqual(
    links.filter((link) => link.active).map((link) => link.label),
    [scope],
    'the active filter stays marked after the failed add',
  );
  assert.deepEqual(
    listRows(result.body).map((row) => `${row.scope} ${row.authorIdentity}`),
    [`${scope} chat:520334623`],
    'the filtered rows stay visible',
  );
  assert.equal(inputValue(addForm(result.body), 'filter'), scope);
  assert.equal(inputValue(addForm(result.body), 'scope'), 'chat');
  assert.equal(inputValue(addForm(result.body), 'authorIdentity'), 'chat:520334623');
});

test('a valid add persists immediately, redirects 303 with a fixed added notice, and the entry appears in the list', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const result = await postForm(started, '/admin/blocklist', {
    scope: 'chat:channel:-1001111',
    authorIdentity: '  chat:520334623  ',
  });
  assert.equal(result.status, 303);
  assert.equal(result.location, '/admin/blocklist?notice=added');
  assert.equal(
    result.location?.includes('520334623'),
    false,
    'the redirect carries only a fixed notice code',
  );

  const stored = await started.service.pipeline.blocklist.list();
  assert.deepEqual(
    stored.map((entry) => [
      `${entry.scope.extensionId}:${entry.scope.channelKey}`,
      entry.authorIdentity,
      entry.createdAt.toISOString(),
    ]),
    [['chat:channel:-1001111', 'chat:520334623', '2026-01-01T00:00:00.000Z']],
    'the entry is stored trimmed and canonical through the shared service',
  );

  const listed = await fetch(`${started.base}${result.location}`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(listed.status, 200);
  const html = await listed.text();
  assertNotice(html, 'added', 'The blocklist entry was added.');
  const rows = listRows(html);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.scope, 'chat:channel:-1001111');
  assert.equal(rows[0]?.authorIdentity, 'chat:520334623');
  assert.equal(rows[0]?.createdAt, '2026-01-01T00:00:00.000Z');
  assert.equal(html.includes(ADMIN_TOKEN), false);
});

test('repeated URL-encoded add and remove fields use the first submitted value in the running service', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const added = await postForm(
    started,
    '/admin/blocklist',
    new URLSearchParams([
      ['scope', 'chat:channel:-1001111'],
      ['scope', 'chat:channel:-1002222'],
      ['authorIdentity', 'chat:520334623'],
      ['authorIdentity', 'chat:520334624'],
    ]),
  );
  assert.equal(added.status, 303);
  assert.equal(added.location, '/admin/blocklist?notice=added');
  assert.deepEqual(
    (await started.service.pipeline.blocklist.list()).map(
      (entry) => `${entry.scope.extensionId}:${entry.scope.channelKey} ${entry.authorIdentity}`,
    ),
    ['chat:channel:-1001111 chat:520334623'],
    'only the first repeated scope and author identity were stored',
  );

  const removed = await postForm(
    started,
    '/admin/blocklist/remove',
    new URLSearchParams([
      ['scope', 'chat:channel:-1001111'],
      ['scope', 'chat:channel:-1002222'],
      ['authorIdentity', 'chat:520334623'],
      ['authorIdentity', 'chat:520334624'],
    ]),
  );
  assert.equal(removed.status, 303);
  assert.equal(removed.location, '/admin/blocklist?notice=removed');
  assert.deepEqual(
    await started.service.pipeline.blocklist.list(),
    [],
    'the first repeated scope and author identity selected the removed row',
  );
});

test('adding an already-present entry is idempotent, shows the already-exists notice, and preserves the creation time', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const first = await postForm(started, '/admin/blocklist', {
    scope: 'chat:channel:-1001111',
    authorIdentity: 'chat:520334623',
  });
  assert.equal(first.status, 303);
  assert.equal(first.location, '/admin/blocklist?notice=added');

  started.clock.set('2026-02-01T00:00:00.000Z');
  const again = await postForm(started, '/admin/blocklist', {
    scope: 'chat:channel:-1001111',
    authorIdentity: ' chat:520334623 ',
  });
  assert.equal(again.status, 303);
  assert.equal(
    again.location,
    '/admin/blocklist?notice=exists',
    'the duplicate gets its own fixed notice code',
  );

  const listed = await fetch(`${started.base}${again.location}`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(listed.status, 200);
  const html = await listed.text();
  assertNotice(
    html,
    'exists',
    'That blocklist entry already exists; its creation time is unchanged.',
  );
  assert.equal(visibleBodyTextOf(html).includes('The blocklist entry was added.'), false);
  const rows = listRows(html);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.createdAt, '2026-01-01T00:00:00.000Z', 'the original creation time survives');
  assert.equal((await started.service.repository.listBlocklistEntries()).length, 1);
});

test('an entry added through the browser form applies to the next pipeline observation without a restart', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  const added = await postForm(started, '/admin/blocklist', {
    scope: `fake:${ALICE}`,
    authorIdentity: BOB,
  });
  assert.equal(added.status, 303);
  started.extension.setItems([
    item({ id: 'like-blocked', author: BOB, links: [link('https://own.example/post/1')] }),
  ]);
  const blocked = await started.service.pipeline.recordPoll(account.id);
  assert.equal(blocked.suppressed, 1);
  assert.equal(blocked.created, 0);
  assert.equal(started.transport.requests.length, 0);
  assert.deepEqual(await started.service.repository.listInteractions(account.id), []);
  assert.ok(
    started.service.pipeline
      .examinedWithoutWebmention()
      .some(
        (examined) =>
          examined.channelScope === `fake:${ALICE}` && /blocklist/i.test(examined.reason),
      ),
    'the refusal shows in the examined window',
  );

  // Removing the entry through the browser form lets the next observation through.
  const removed = await postForm(started, '/admin/blocklist/remove', {
    scope: `fake:${ALICE}`,
    authorIdentity: BOB,
  });
  assert.equal(removed.status, 303);
  assert.equal(removed.location, '/admin/blocklist?notice=removed');
  const allowed = await started.service.pipeline.recordPoll(account.id);
  assert.equal(allowed.suppressed, 0);
  assert.equal(allowed.created, 1);
  assert.equal(started.transport.requests.length, 1);
});

test('the existing add and remove forms block the connected account own author identity and later re-admit a new self-authored observation', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  // fakeExtension derives this stable identity for the connected account.
  const selfAuthor = '@alice@fake.example';
  const scope = `fake:${selfAuthor}`;
  const selfReply = (id: string) =>
    item({
      id,
      classified: 'in-reply-to',
      author: selfAuthor,
      nativeId: 'alice-native',
      body: 'My own public reply.',
      links: [link('https://own.example/post/1')],
    });

  const added = await postForm(started, '/admin/blocklist', {
    scope,
    authorIdentity: selfAuthor,
  });
  assert.equal(added.status, 303);
  assert.equal(added.location, '/admin/blocklist?notice=added');
  const listed = await page(started, added.location ?? '/admin/blocklist');
  assert.equal(listed.status, 200);
  const rows = listRows(listed.html);
  assert.deepEqual(
    rows.map((row) => `${row.scope} ${row.authorIdentity}`),
    [`${scope} ${selfAuthor}`],
    'the connected account own author identity is listed like any other entry',
  );
  const row = rows[0];
  assert.ok(row !== undefined);
  assert.deepEqual(row.hidden, { scope, authorIdentity: selfAuthor });

  // Add the entry before the first poll, then observe a new self-authored item.
  started.extension.setItems([selfReply('self-reply-1')]);
  const blocked = await started.service.pipeline.recordPoll(account.id);
  assert.equal(blocked.created, 0);
  assert.equal(blocked.suppressed, 1);
  assert.deepEqual(blocked.sourcePagesMinted, [], 'no source page is minted for the blocked self-interaction');
  assert.deepEqual(await started.service.repository.listInteractions(account.id), []);
  assert.equal(started.transport.requests.length, 0, 'no Webmention is delivered');
  const examined = started.service.pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 1);
  assert.equal(examined[0]?.siloItemId, 'self-reply-1');
  assert.equal(examined[0]?.authorIdentity, selfAuthor);
  assert.equal(examined[0]?.reason, 'author is blocklisted for this channel');
  assert.equal(examined[0]?.channelScope, scope);
  const refused = one(started.logger.entries, 'interaction produces no Webmention');
  assert.equal(fields(refused)['siloItemId'], 'self-reply-1');
  assert.equal(fields(refused)['authorIdentity'], selfAuthor);
  assert.equal(fields(refused)['reason'], 'author is blocklisted for this channel');
  assert.equal(fields(refused)['channelScope'], scope);
  assert.equal(JSON.stringify(examined).includes('own action'), false);
  assert.equal(JSON.stringify(started.logger.entries).includes('own action'), false);

  // Submit the row's own Remove form values, as a browser would.
  const removed = await postForm(started, '/admin/blocklist/remove', {
    scope: row.scope,
    authorIdentity: row.authorIdentity,
  });
  assert.equal(removed.status, 303);
  assert.equal(removed.location, '/admin/blocklist?notice=removed');
  assert.deepEqual(await started.service.pipeline.blocklist.list(), []);

  started.extension.setItems([selfReply('self-reply-2')]);
  const allowed = await started.service.pipeline.recordPoll(account.id);
  assert.equal(allowed.created, 1);
  assert.equal(allowed.suppressed, 0);
  const minted = allowed.sourcePagesMinted[0];
  assert.ok(minted !== undefined, 'the later new self-authored observation mints a source page');
  assert.equal(started.transport.requests.length, 1);
  const recorded = await started.service.repository.listInteractions(account.id);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.authorIdentity, selfAuthor);
  assert.equal(recorded[0]?.type, 'in-reply-to');
  assert.equal(
    started.service.pipeline.examinedWithoutWebmention().some((entry) => entry.siloItemId === 'self-reply-2'),
    false,
    'the admitted self-authored observation is not refused',
  );

  const sourcePage = await fetch(`${started.base}/i/${minted.opaqueId}`);
  assert.equal(sourcePage.status, 200);
  const sourceHtml = await sourcePage.text();
  assert.match(sourceHtml, /My own public reply\./);
  assert.match(sourceHtml, /in-reply-to/);
});

test('a row Remove form deletes exactly that entry and redirects 303 with a fixed removed notice', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334623');
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334624');
  await addEntry(started, 'social:@alice@instance', '@bob@example.social');

  const before = await page(started, '/admin/blocklist');
  const target = listRows(before.html).find(
    (row) =>
      row.scope === 'chat:channel:-1001111' && row.authorIdentity === 'chat:520334623',
  );
  assert.ok(target !== undefined);
  assert.equal(
    descendantElements(target.element).filter((element) => element.tagName === 'form').length,
    1,
  );

  const result = await postForm(started, '/admin/blocklist/remove', {
    scope: target.scope,
    authorIdentity: target.authorIdentity,
  });
  assert.equal(result.status, 303);
  assert.equal(result.location, '/admin/blocklist?notice=removed');
  assert.equal(result.location?.includes('520334623'), false);

  const remaining = await started.service.pipeline.blocklist.list();
  assert.deepEqual(
    remaining.map((entry) => `${entry.scope.extensionId}:${entry.scope.channelKey} ${entry.authorIdentity}`),
    ['chat:channel:-1001111 chat:520334624', 'social:@alice@instance @bob@example.social'],
    'only the chosen row is deleted',
  );

  const listed = await fetch(`${started.base}${result.location}`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(listed.status, 200);
  const html = await listed.text();
  assertNotice(html, 'removed', 'The blocklist entry was removed.');
  assert.deepEqual(
    listRows(html).map((row) => `${row.scope} ${row.authorIdentity}`),
    ['chat:channel:-1001111 chat:520334624', 'social:@alice@instance @bob@example.social'],
  );
});

test('removing an entry that is not present is harmless and answers 303 with an absent notice', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334623');

  const absent = await postForm(started, '/admin/blocklist/remove', {
    scope: 'chat:channel:-1001111',
    authorIdentity: 'chat:999999999',
  });
  assert.equal(absent.status, 303);
  assert.equal(absent.location, '/admin/blocklist?notice=absent');
  const listed = await fetch(`${started.base}${absent.location}`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(listed.status, 200);
  const html = await listed.text();
  assertNotice(
    html,
    'absent',
    'That blocklist entry was not present; nothing was removed.',
  );
  assert.deepEqual(
    listRows(html).map((row) => `${row.scope} ${row.authorIdentity}`),
    ['chat:channel:-1001111 chat:520334623'],
    'existing entries stay untouched',
  );
  assert.equal((await started.service.repository.listBlocklistEntries()).length, 1);
});

test('an invalid Remove form post re-renders the Blocklist page with an HTML 400 instead of throwing', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334623');
  const missing = await postForm(started, '/admin/blocklist/remove', {});
  assert.equal(missing.status, 400);
  assert.match(missing.contentType, /^text\/html/);
  assert.match(errorText(missing.body), /scope/i);
  assert.equal(textOf(elementsOfTag(missing.body, 'h1')[0] as HtmlElement), 'Account blocklist');
  assert.equal((await started.service.repository.listBlocklistEntries()).length, 1);
});

test('the Blocklist page offers no bulk clear or confirmation step and carries only the shared time-formatting script', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334623');
  await addEntry(started, 'social:@alice@instance', '@bob@example.social');
  const { html } = await page(started, '/admin/blocklist');

  assert.equal(scriptTagCount(html), 1, 'only the shared time-formatting script is present');
  const script = elementsOfTag(html, 'script')[0] as HtmlElement;
  assert.match(textOf(script), /Intl\.DateTimeFormat/, 'the shared script formats times in the browser');
  assert.equal(elementsOfTag(html, 'dialog').length, 0, 'no confirmation dialog');
  assert.equal(/\bconfirm\s*\(|window\./i.test(textOf(script)), false, 'no confirmation script');
  const forms = elementsOfTag(html, 'form');
  assert.equal(forms.length, 3, 'one add form and one remove form per row');
  for (const form of forms) {
    assert.equal(attributeOf(form, 'method'), 'post');
    assert.equal(
      /clear|bulk|confirm|remove-all/i.test(
        `${attributeOf(form, 'action') ?? ''} ${attributeOf(form, 'class') ?? ''}`,
      ),
      false,
    );
  }
  const buttons = elementsOfTag(html, 'button').map((button) => textOf(button).trim());
  assert.deepEqual(buttons, ['Remove', 'Remove', 'Add entry']);
  assert.equal(
    /clear scope|remove all|clear all|confirm/i.test(visibleBodyTextOf(html)),
    false,
    'no bulk or confirmation control is offered',
  );
  assert.equal(
    elementsOf(html).some(
      (element) =>
        element.tagName === 'input' &&
        /^(?:checkbox|radio|file)$/i.test(attributeOf(element, 'type') ?? ''),
    ),
    false,
  );
  assert.equal(elementsOfTag(html, 'select').length + elementsOfTag(html, 'textarea').length, 0);
});

test('the Blocklist page and both form routes are guarded by the existing admin authentication', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334623');
  const fields = { scope: 'chat:channel:-1002222', authorIdentity: 'chat:520334623' };

  const unauthenticatedPage = await fetch(`${started.base}/admin/blocklist`);
  assert.equal(unauthenticatedPage.status, 401);
  assert.match(unauthenticatedPage.headers.get('content-type') ?? '', /^application\/json/);
  assert.deepEqual(await unauthenticatedPage.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });
  const unauthenticatedFilter = await fetch(
    `${started.base}/admin/blocklist?scope=${encodeURIComponent('chat:channel:-1001111')}`,
  );
  assert.equal(unauthenticatedFilter.status, 401);
  const unauthenticatedAdd = await fetch(`${started.base}/admin/blocklist`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
    redirect: 'manual',
  });
  assert.equal(unauthenticatedAdd.status, 401);
  const unauthenticatedRemove = await fetch(`${started.base}/admin/blocklist/remove`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      scope: 'chat:channel:-1001111',
      authorIdentity: 'chat:520334623',
    }).toString(),
    redirect: 'manual',
  });
  assert.equal(unauthenticatedRemove.status, 401);
  const wrongToken = await fetch(`${started.base}/admin/blocklist`, {
    headers: { authorization: 'Bearer not-the-token' },
  });
  assert.equal(wrongToken.status, 401);
  const wrongCookieAdd = await fetch(`${started.base}/admin/blocklist`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: `${ADMIN_COOKIE_NAME}=wrong`,
    },
    body: new URLSearchParams(fields).toString(),
    redirect: 'manual',
  });
  assert.equal(wrongCookieAdd.status, 401);
  assert.deepEqual(
    (await started.service.repository.listBlocklistEntries()).map((entry) => entry.authorIdentity),
    ['chat:520334623'],
    'unauthenticated posts wrote nothing and removed nothing',
  );

  // The Authorization header alone opens GET, HEAD, and the forms.
  const withHeader = await fetch(`${started.base}/admin/blocklist`, {
    headers: authHeaders(),
  });
  assert.equal(withHeader.status, 200);
  const head = await fetch(`${started.base}/admin/blocklist`, {
    method: 'HEAD',
    headers: authHeaders(),
  });
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type') ?? '', /^text\/html/);
  assert.equal(await head.text(), '');
  const headerAdd = await postForm(started, '/admin/blocklist', fields, authHeaders());
  assert.equal(headerAdd.status, 303);
  assert.equal(headerAdd.location, '/admin/blocklist?notice=added');

  // The cookie set by the management link alone opens the page and the forms.
  const entry = await fetch(`${started.base}/admin?token=${encodeURIComponent(ADMIN_TOKEN)}`, {
    redirect: 'manual',
  });
  assert.equal(entry.status, 302);
  const cookie = (entry.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  assert.equal((await fetch(`${started.base}/admin/blocklist`, { headers: { cookie } })).status, 200);
  const cookieRemove = await postForm(
    started,
    '/admin/blocklist/remove',
    { scope: 'chat:channel:-1002222', authorIdentity: 'chat:520334623' },
    { cookie },
  );
  assert.equal(cookieRemove.status, 303);
  assert.equal(cookieRemove.location, '/admin/blocklist?notice=removed');
});

test('unsupported methods on the form routes answer the standard Fastify 404 without Allow', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const cases: readonly (readonly [method: string, path: string])[] = [
    ['PUT', '/admin/blocklist'],
    ['GET', '/admin/blocklist/remove'],
    ['PUT', '/admin/blocklist/remove'],
  ];
  for (const [method, path] of cases) {
    const response = await fetch(`${started.base}${path}`, {
      method,
      headers: { cookie: started.cookie },
    });
    assert.equal(response.status, 404, `${method} ${path}`);
    assert.equal(response.headers.get('allow'), null, `${method} ${path} has no Allow header`);
    const body = (await response.json()) as {
      statusCode: number;
      error: string;
      message: string;
    };
    assert.equal(body.statusCode, 404);
    assert.equal(body.error, 'Not Found');
    assert.match(body.message, /not found/i);
  }
  // An unsupported method has no registered route, so no credential is consulted.
  const unauthenticatedPut = await fetch(`${started.base}/admin/blocklist`, { method: 'PUT' });
  assert.equal(unauthenticatedPut.status, 404);
  assert.equal(
    ((await unauthenticatedPut.json()) as { error: string }).error,
    'Not Found',
  );
});

test('HTML add and remove emit the existing structured lifecycle logs and no-op writes emit none', async (t) => {
  const logger = new CollectingLogger();
  const started = await runningBlocklistUiService(t).start({ service: { logger } });
  const fields = { scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' };

  const added = await postForm(started, '/admin/blocklist', fields);
  assert.equal(added.status, 303);
  const addedLogs = logger.entries.filter(
    (entry) => entry.message === 'account blocklist entry added',
  );
  assert.equal(addedLogs.length, 1);
  assert.equal(addedLogs[0]?.level, 'info');
  assert.deepEqual(addedLogs[0]?.data, {
    channelScope: 'chat:channel:-1001111',
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
    authorIdentity: 'chat:520334623',
  });

  const duplicate = await postForm(started, '/admin/blocklist', fields);
  assert.equal(duplicate.status, 303);
  assert.equal(
    logger.entries.filter((entry) => entry.message === 'account blocklist entry added').length,
    1,
    'a duplicate add emits no lifecycle event',
  );

  const removed = await postForm(started, '/admin/blocklist/remove', fields);
  assert.equal(removed.status, 303);
  const removedLogs = logger.entries.filter(
    (entry) => entry.message === 'account blocklist entry removed',
  );
  assert.equal(removedLogs.length, 1);
  assert.equal(removedLogs[0]?.level, 'info');
  assert.deepEqual(removedLogs[0]?.data, {
    channelScope: 'chat:channel:-1001111',
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
    authorIdentity: 'chat:520334623',
    removed: true,
  });

  const absent = await postForm(started, '/admin/blocklist/remove', fields);
  assert.equal(absent.status, 303);
  assert.equal(
    logger.entries.filter((entry) => entry.message === 'account blocklist entry removed').length,
    1,
    'removing an absent entry emits no lifecycle event',
  );
  assert.equal(JSON.stringify(logger.entries).includes(ADMIN_TOKEN), false);
});

function assertTokenFree(html: string, context: string): void {
  assert.equal(attributeOf(elementsOfTag(html, 'html')[0] as HtmlElement, 'lang'), 'en', `${context} is English HTML`);
  assert.equal(scriptTagCount(html), 1, `${context} carries only the shared inline script`);
  assert.equal(html.includes(ADMIN_TOKEN), false, `${context} does not embed the token`);
  for (const element of elementsOf(html)) {
    for (const name of ['href', 'action']) {
      const value = attributeOf(element, name);
      if (value === undefined) continue;
      assert.equal(value.includes(ADMIN_TOKEN), false, `${context}: ${value}`);
      let decoded = value;
      try {
        decoded = decodeURIComponent(value);
      } catch {
        // The raw check above already ran.
      }
      assert.equal(decoded.includes(ADMIN_TOKEN), false, `${context}: ${value}`);
    }
  }
}

test('rendered Blocklist pages in every state carry no token in text, links, form actions, or script and only the shared time-formatting script', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334623');
  const pages: { context: string; html: string }[] = [];
  pages.push({ context: 'plain list', html: (await page(started, '/admin/blocklist')).html });
  pages.push({
    context: 'filtered list',
    html: (await page(started, `/admin/blocklist?scope=${encodeURIComponent('chat:channel:-1001111')}`)).html,
  });
  pages.push({
    context: 'added notice',
    html: (await postForm(started, '/admin/blocklist', {
      scope: 'social:@alice@instance',
      authorIdentity: '@bob@example.social',
    })).status === 303
      ? (await page(started, '/admin/blocklist?notice=added')).html
      : '',
  });
  pages.push({
    context: 'exists notice',
    html: (await page(started, '/admin/blocklist?notice=exists')).html,
  });
  pages.push({
    context: 'removed notice',
    html: (await page(started, '/admin/blocklist?notice=removed')).html,
  });
  pages.push({
    context: 'absent notice',
    html: (await page(started, '/admin/blocklist?notice=absent')).html,
  });
  pages.push({
    context: 'invalid filter error',
    html: (await page(started, '/admin/blocklist?scope=chat')).html,
  });
  pages.push({
    context: 'invalid add error',
    html: (await postForm(started, '/admin/blocklist', { scope: 'chat', authorIdentity: 'x' })).body,
  });
  for (const { context, html } of pages) {
    assertTokenFree(html, context);
  }
});

test('a publicUrl subdirectory prefixes Blocklist links, form actions, and redirects', async (t) => {
  const started = await (
    runningBlocklistUiService(t, { publicUrl: 'https://public.example/luigi/' })
  ).start();

  const entry = await fetch(`${started.base}/luigi/admin?token=${encodeURIComponent(ADMIN_TOKEN)}`, {
    redirect: 'manual',
  });
  assert.equal(entry.status, 302);
  assert.equal(entry.headers.get('location'), '/luigi/admin');
  const setCookie = entry.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /Path=\/luigi\/admin(?:;|$)/i);
  const cookie = setCookie.split(';')[0] ?? '';

  const empty = await page(started, '/luigi/admin/blocklist', { cookie });
  assert.equal(empty.status, 200);
  const initialLinks = elementsOfTag(empty.html, 'a').map((element) =>
    attributeOf(element, 'href'),
  );
  const initialActions = elementsOfTag(empty.html, 'form').map((element) =>
    attributeOf(element, 'action'),
  );
  for (const tab of ['', '/interactions', '/blocklist', '/mappings', '/own-sites']) {
    assert.ok(
      initialLinks.includes(`/luigi/admin${tab}`),
      `the prefixed tab link /luigi/admin${tab} is rendered`,
    );
  }
  assert.equal(
    initialLinks.some((href) => href?.startsWith('/admin') === true),
    false,
    'tab links keep the prefix',
  );
  assert.equal(
    initialActions.some((action) => action?.startsWith('/admin') === true),
    false,
    'form actions keep the prefix',
  );
  assert.ok(initialActions.includes('/luigi/admin/blocklist'));

  const added = await postForm(
    started,
    '/luigi/admin/blocklist',
    { scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' },
    { cookie },
  );
  assert.equal(added.status, 303);
  assert.equal(added.location, '/luigi/admin/blocklist?notice=added');

  const listed = await page(started, '/luigi/admin/blocklist?notice=added', { cookie });
  assert.equal(listed.status, 200);
  assertNotice(listed.html, 'added', 'The blocklist entry was added.');
  assert.ok(
    filterLinks(listed.html).some(
      (link) =>
        link.href ===
        `/luigi/admin/blocklist?scope=${encodeURIComponent('chat:channel:-1001111')}`,
    ),
    'filter links keep the prefix',
  );
  assert.ok(
    elementsOfTag(listed.html, 'form').some(
      (form) => attributeOf(form, 'action') === '/luigi/admin/blocklist/remove',
    ),
  );
  for (const element of elementsOf(listed.html)) {
    for (const name of ['href', 'action']) {
      const value = attributeOf(element, name);
      if (value === undefined) continue;
      assert.equal(
        value === '/admin' || value.startsWith('/admin/'),
        false,
        `${name} keeps the prefix: ${value}`,
      );
    }
  }
  assert.equal(listed.html.includes(ADMIN_TOKEN), false);

  const removed = await postForm(
    started,
    '/luigi/admin/blocklist/remove',
    { scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' },
    { cookie },
  );
  assert.equal(removed.status, 303);
  assert.equal(removed.location, '/luigi/admin/blocklist?notice=removed');
  const after = await page(started, '/luigi/admin/blocklist?notice=removed', { cookie });
  assertNotice(after.html, 'removed', 'The blocklist entry was removed.');
  assert.deepEqual(listRows(after.html), []);

  assert.equal((await fetch(`${started.base}/admin/blocklist`)).status, 404, 'no unprefixed alias');
});

test('the JSON blocklist API keeps its response shape for entries the HTML form wrote', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  await postForm(started, '/admin/blocklist', {
    scope: 'chat:channel:-1001111',
    authorIdentity: 'chat:520334623',
  });
  const listed = await fetch(`${started.base}/admin/api/blocklist`, { headers: authHeaders() });
  assert.equal(listed.status, 200);
  const body = (await listed.json()) as { count: number; entries: Record<string, unknown>[] };
  assert.deepEqual(body, {
    count: 1,
    entries: [
      {
        scope: 'chat:channel:-1001111',
        extensionId: 'chat',
        channelKey: 'channel:-1001111',
        authorIdentity: 'chat:520334623',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  });
  const duplicate = await fetch(`${started.base}/admin/api/blocklist`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' }),
  });
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), { entry: body.entries[0] });
});
