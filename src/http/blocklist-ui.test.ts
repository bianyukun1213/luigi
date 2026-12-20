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
  readonly html: string;
  readonly scope: string;
  readonly authorIdentity: string;
  readonly createdAt: string;
}

function listRows(html: string): ParsedRow[] {
  const rows: ParsedRow[] = [];
  for (const match of html.matchAll(/<tr class="blocklist-entry"[^>]*>([\s\S]*?)<\/tr>/g)) {
    const row = match[0];
    const scope = /<code class="blocklist-scope">([\s\S]*?)<\/code>/.exec(row)?.[1] ?? '';
    const authorIdentity =
      /<code class="blocklist-author">([\s\S]*?)<\/code>/.exec(row)?.[1] ?? '';
    const createdAt =
      /<time datetime="([^"]*)">[^<]*<\/time>/.exec(row)?.[1] ?? '';
    rows.push({ html: row, scope, authorIdentity, createdAt });
  }
  return rows;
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
  assert.match(result.html, /<h1>Account blocklist<\/h1>/);

  // The tab sits between Interactions and Mappings and is the current one.
  const nav = /<nav\b[^>]*aria-label="Admin views"[^>]*>([\s\S]*?)<\/nav>/.exec(result.html);
  assert.ok(nav !== null, 'the shared admin tab header is present');
  const labels = [...(nav[1] ?? '').matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/g)].map((match) =>
    (match[1] ?? '').replace(/<[^>]*>/g, '').trim(),
  );
  assert.deepEqual(labels, [
    'Accounts',
    'Interactions',
    'Blocklist',
    'Mappings',
    'Tasks',
    'Own sites',
  ]);
  assert.ok(
    result.html.includes('<a class="tab active" aria-current="page" href="/admin/blocklist">Blocklist</a>'),
    'Blocklist marks itself active',
  );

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
    assert.ok(
      row.html.includes(
        `<form class="remove-entry" method="post" action="/admin/blocklist/remove">`,
      ),
      'the Remove form posts to the form removal route',
    );
    assert.ok(
      row.html.includes(`<input type="hidden" name="scope" value="${row.scope}">`),
      'the hidden scope carries the canonical spelling',
    );
    assert.ok(
      row.html.includes(
        `<input type="hidden" name="authorIdentity" value="${row.authorIdentity}">`,
      ),
      'the hidden author identity carries the stored identity',
    );
    assert.ok(row.html.includes('<button type="submit">Remove</button>'));
    assert.equal(row.html.includes(ADMIN_TOKEN), false);
  }
});

test('the Blocklist tab describes public allow-all and the connected account own identity as an ordinary entry in its empty and non-empty states', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const result = await page(started, '/admin/blocklist');
  assert.equal(result.status, 200);
  assert.match(result.contentType, /^text\/html/);
  const { html } = result;

  assert.match(html, /empty by default/i, 'the default is named');
  assert.match(html, /every public interaction is allowed unless its author is listed/i);
  assert.match(html, /default allow-all/i);
  assert.match(
    html,
    /The connected account(?:&#39;|')s own author identity is an ordinary entry: add it or remove it with the same forms/i,
    'the page explains that the connected account own author identity uses the ordinary forms',
  );
  assert.equal(/non-own/i.test(html), false, 'the page no longer mentions a non-own exclusion');
  assert.equal(/non-private/i.test(html), false, 'the page no longer states a non-private allow-all rule');
  assert.deepEqual(listRows(html), [], 'no entry rows are rendered');
  assert.match(
    html,
    /<tr class="blocklist-empty"><td colspan="4">The blocklist is empty\. Every public interaction is allowed by default\.<\/td><\/tr>/,
    'with no active filter the global empty state explains the default allow-all',
  );
  assert.equal(
    html.includes('No blocklist entries match channel scope'),
    false,
    'the global empty state is not the filtered-empty message',
  );
  assert.match(html, /Matching is exact and case-sensitive against the canonical author identity/i);
  assert.match(html, /apply only to newly observed interactions/i);
  assert.match(html, /existing interactions, source pages, targets, and deliveries stay untouched/i);
  assert.match(html, /examined-without-a-Webmention window/i);
  assert.ok(
    html.includes('href="/admin/interactions"'),
    'the prose links to the Interactions tab where refusals are explained',
  );

  await addEntry(started, 'chat:channel:-1001111', 'chat:520334623');
  const filled = await page(started, '/admin/blocklist');
  assert.equal(filled.status, 200);
  assert.equal(listRows(filled.html).length, 1);
  assert.match(filled.html, /every public interaction is allowed unless its author is listed/i);
  assert.match(
    filled.html,
    /The connected account(?:&#39;|')s own author identity is an ordinary entry: add it or remove it with the same forms/i,
    'a non-empty blocklist still explains that the connected account own identity uses the same forms',
  );
  assert.equal(/non-own/i.test(filled.html), false, 'the non-empty page no longer mentions a non-own exclusion');
  assert.equal(/non-private/i.test(filled.html), false);
  assert.equal(
    filled.html.includes('class="blocklist-empty"'),
    false,
    'a non-empty blocklist omits the empty-state row',
  );
});

test('the Blocklist page explains extension-wide entries, manages a supporting extension wildcard through the existing forms and filters, and rejects other extensions wildcard input', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const author = 'chat:501';
  const wildcardScope = 'chat:*';

  const { html } = await page(started, '/admin/blocklist');
  assert.match(html, /extension-wide/i, 'the page explains extension-wide entries');
  assert.ok(
    html.includes(BLOCKLIST_EXTENSION_WIDE_SCOPE_EXAMPLE),
    'the page names the canonical extension-wide scope example',
  );
  assert.match(
    html,
    /every public interaction is allowed unless its author is listed/i,
    'the existing allow-all wording stays',
  );
  assert.match(html, /Matching is exact and case-sensitive against the canonical author identity/i);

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
  assert.ok(
    wildcardRow.html.includes(`<input type="hidden" name="scope" value="${wildcardScope}">`),
    'the per-row Remove form carries the canonical wildcard scope',
  );
  assert.ok(
    wildcardRow.html.includes(`<input type="hidden" name="authorIdentity" value="${author}">`),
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
  assert.match(
    filtered.html,
    /Showing entries for channel scope <code>chat:\*<\/code>\./,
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
  assert.match(rejected.body, /<h1>Account blocklist<\/h1>/);
  assert.match(rejected.body, /role="alert"/);
  assert.match(rejected.body, /extension-wide/i);
  assert.ok(rejected.body.includes(rejectedScope));
  assert.equal(inputValue(addForm(rejected.body), 'scope'), rejectedScope);
  const rejectedFilter = await page(
    started,
    `/admin/blocklist?scope=${encodeURIComponent(rejectedScope)}`,
  );
  assert.equal(rejectedFilter.status, 400);
  assert.match(rejectedFilter.html, /role="alert"/);
  assert.match(rejectedFilter.html, /extension-wide/i);
  assert.equal(rejectedFilter.html.includes('class="notice notice-added"'), false);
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

interface ParsedFilterLink {
  readonly label: string;
  readonly href: string;
  readonly active: boolean;
}

function filterLinks(html: string): ParsedFilterLink[] {
  const nav = /<nav class="blocklist-filters"[^>]*>([\s\S]*?)<\/nav>/.exec(html);
  assert.ok(nav !== null, 'the scope filter links are rendered');
  const links: ParsedFilterLink[] = [];
  for (const match of (nav[1] ?? '').matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)) {
    const attrs = match[1] ?? '';
    links.push({
      label: (match[2] ?? '').replace(/<[^>]*>/g, '').trim(),
      href: /\bhref="([^"]*)"/.exec(attrs)?.[1] ?? '',
      active: /\bactive\b/.test(attrs) && /\baria-current="page"/.test(attrs),
    });
  }
  return links;
}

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
  assert.match(all.html, /Showing all blocklist entries\./);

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
  assert.match(
    filtered.html,
    /Showing entries for channel scope <code>chat:channel:-1001111<\/code>\./,
  );

  // A valid scope with no stored entries is an empty filtered list, not an error.
  const none = await page(
    started,
    `/admin/blocklist?scope=${encodeURIComponent('chat:channel:-9999999')}`,
  );
  assert.equal(none.status, 200);
  assert.deepEqual(listRows(none.html), []);
  const noneBar = /<tr class="blocklist-filtered-empty">([\s\S]*?)<\/tr>/.exec(none.html)?.[0] ?? '';
  assert.match(
    noneBar,
    /No blocklist entries match channel scope/i,
    'a valid filter with no matching rows says so for that channel scope',
  );
  assert.match(noneBar, /chat:channel:-9999999/);
  assert.equal(
    none.html.includes('The blocklist is empty. Every public'),
    false,
    'a filtered-empty list never claims the whole blocklist is empty',
  );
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
    assert.match(result.html, /role="alert"/, 'the reason renders on the Blocklist page');
    assert.match(result.html, pattern, JSON.stringify(scope));
    assert.match(result.html, /<h1>Account blocklist<\/h1>/);
    assert.equal(result.html.includes('"error":"'), false, 'the answer is not a JSON error body');
  }
});

function addForm(html: string): string {
  const form = /<form class="add-entry"[\s\S]*?<\/form>/.exec(html);
  assert.ok(form !== null, 'the add form is rendered');
  return form[0];
}

function inputValue(html: string, name: string): string {
  for (const match of html.matchAll(/<input\b[^>]*>/g)) {
    const tag = match[0];
    if (!new RegExp(`\\bname="${name}"`).test(tag)) continue;
    return /\bvalue="([^"]*)"/.exec(tag)?.[1] ?? '';
  }
  assert.fail(`no input named ${name} is rendered`);
}

function errorText(html: string): string {
  return /<p class="error" role="alert">([\s\S]*?)<\/p>/.exec(html)?.[1] ?? '';
}

test('the add form offers labelled Channel scope and Author identity fields, a datalist of stored scopes, and examples', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334623');
  await addEntry(started, 'social:@alice@instance', '@bob@example.social');
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334624');

  const { html } = await page(started, '/admin/blocklist');
  const form = addForm(html);
  assert.ok(form.includes('method="post"'));
  assert.ok(form.includes('action="/admin/blocklist"'));
  assert.ok(form.includes('<label for="blocklist-scope">Channel scope</label>'));
  assert.ok(form.includes('<label for="blocklist-author">Author identity</label>'));
  const scopeInput = /<input\b[^>]*\bname="scope"[^>]*>/.exec(form)?.[0] ?? '';
  assert.match(scopeInput, /\btype="text"/);
  assert.match(scopeInput, /\blist="blocklist-scopes"/);
  assert.ok(scopeInput.includes(`placeholder="${BLOCKLIST_SCOPE_EXAMPLE}"`));
  const authorInput = /<input\b[^>]*\bname="authorIdentity"[^>]*>/.exec(form)?.[0] ?? '';
  assert.match(authorInput, /\btype="text"/);
  assert.ok(authorInput.includes(`placeholder="${BLOCKLIST_AUTHOR_EXAMPLE}"`));
  assert.ok(form.includes('<button type="submit">Add entry</button>'));

  const datalist = /<datalist id="blocklist-scopes">([\s\S]*?)<\/datalist>/.exec(form);
  assert.ok(datalist !== null, 'the scope datalist is rendered inside the add form');
  assert.deepEqual(
    [...(datalist[1] ?? '').matchAll(/<option value="([^"]*)">/g)].map((match) => match[1]),
    ['chat:channel:-1001111', 'social:@alice@instance'],
    'datalist suggestions are the distinct stored scopes in repository order',
  );
  assert.equal(form.includes('type="hidden"'), false, 'an unfiltered add form carries no hidden state');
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
    assert.match(result.body, /<h1>Account blocklist<\/h1>/, JSON.stringify(fields));
    assert.ok(
      result.body.includes('<a class="tab active" aria-current="page" href="/admin/blocklist">Blocklist</a>'),
      'the 400 re-renders the Blocklist tab',
    );
    assert.match(result.body, pattern, `the reason names the problem for ${JSON.stringify(fields)}`);
    assert.match(result.body, /role="alert"/);
    assert.equal(
      inputValue(addForm(result.body), 'scope'),
      fields.scope === undefined ? '' : escapeAttribute(fields.scope),
      'the submitted scope is retained',
    );
    assert.equal(
      inputValue(addForm(result.body), 'authorIdentity'),
      fields.authorIdentity === undefined ? '' : escapeAttribute(fields.authorIdentity),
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
  assert.equal(scriptTagCount(hostile.body), 1, 'the retained value injects no script');
  assert.ok(hostile.body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});

function scriptTagCount(html: string): number {
  return (html.match(/<script\b/gi) ?? []).length;
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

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
  assert.match(result.body, /<code>chat:channel:-1001111<\/code>\.<\/p>/);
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
  assert.match(html, /<p class="notice notice-added" role="status">The blocklist entry was added\.<\/p>/);
  const rows = listRows(html);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.scope, 'chat:channel:-1001111');
  assert.equal(rows[0]?.authorIdentity, 'chat:520334623');
  assert.equal(rows[0]?.createdAt, '2026-01-01T00:00:00.000Z');
  assert.equal(html.includes(ADMIN_TOKEN), false);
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
  assert.match(html, /already exists/i);
  assert.equal(html.includes('The blocklist entry was added.'), false);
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
  assert.ok(row.html.includes(`<input type="hidden" name="scope" value="${scope}">`));
  assert.ok(row.html.includes(`<input type="hidden" name="authorIdentity" value="${selfAuthor}">`));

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
  const forms = [...target.html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/g)].map((match) => match[0]);
  assert.equal(forms.length, 1);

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
  assert.match(html, /<p class="notice notice-removed" role="status">The blocklist entry was removed\.<\/p>/);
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
  assert.match(html, /<p class="notice notice-absent" role="status">That blocklist entry was not present; nothing was removed\.<\/p>/);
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
  assert.match(missing.body, /<h1>Account blocklist<\/h1>/);
  assert.equal((await started.service.repository.listBlocklistEntries()).length, 1);
});

test('the Blocklist page offers no bulk clear or confirmation step and carries only the shared time-formatting script', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334623');
  await addEntry(started, 'social:@alice@instance', '@bob@example.social');
  const { html } = await page(started, '/admin/blocklist');

  assert.equal(scriptTagCount(html), 1, 'only the shared time-formatting script is present');
  assert.match(html, /Intl\.DateTimeFormat/, 'the shared script formats times in the browser');
  assert.equal(/<dialog\b|\bconfirm\s*\(|window\./i.test(html), false, 'no confirmation dialog');
  const forms = [...html.matchAll(/<form\b([^>]*)>/g)].map((match) => match[1] ?? '');
  assert.equal(forms.length, 3, 'one add form and one remove form per row');
  for (const attrs of forms) {
    assert.match(attrs, /\bmethod="post"/);
    assert.equal(/clear|bulk|confirm|remove-all/i.test(attrs), false);
  }
  const buttons = [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map((match) =>
    (match[1] ?? '').replace(/<[^>]*>/g, '').trim(),
  );
  assert.deepEqual(buttons, ['Remove', 'Remove', 'Add entry']);
  assert.equal(
    /clear scope|remove all|clear all|confirm/i.test(html.replace(/<[^>]*>/g, ' ')),
    false,
    'no bulk or confirmation control is offered',
  );
  assert.equal(/<input\b[^>]*\btype="(?:checkbox|radio|file)"/i.test(html), false);
  assert.equal(/<select\b|<textarea\b/i.test(html), false);
});

test('the Blocklist page and both form routes are guarded by the existing admin authentication', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  await addEntry(started, 'chat:channel:-1001111', 'chat:520334623');
  const fields = { scope: 'chat:channel:-1002222', authorIdentity: 'chat:520334623' };

  const unauthenticatedPage = await fetch(`${started.base}/admin/blocklist`);
  assert.equal(unauthenticatedPage.status, 401);
  assert.match(unauthenticatedPage.headers.get('content-type') ?? '', /^text\/plain/);
  assert.equal(await unauthenticatedPage.text(), 'unauthorized');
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

test('unsupported methods on the form routes answer 405 with the allowed methods', async (t) => {
  const started = await runningBlocklistUiService(t).start();
  const put = await fetch(`${started.base}/admin/blocklist`, {
    method: 'PUT',
    headers: { cookie: started.cookie },
  });
  assert.equal(put.status, 405);
  assert.equal(put.headers.get('allow'), 'GET, HEAD, POST');
  const getRemove = await fetch(`${started.base}/admin/blocklist/remove`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(getRemove.status, 405);
  assert.equal(getRemove.headers.get('allow'), 'POST');
  const putRemove = await fetch(`${started.base}/admin/blocklist/remove`, {
    method: 'PUT',
    headers: { cookie: started.cookie },
  });
  assert.equal(putRemove.status, 405);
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
  assert.match(html, /^<!doctype html><html lang="en">/i, `${context} is English HTML`);
  assert.equal(scriptTagCount(html), 1, `${context} carries only the shared inline script`);
  assert.equal(html.includes(ADMIN_TOKEN), false, `${context} does not embed the token`);
  for (const attribute of html.matchAll(/\b(?:href|action)\s*=\s*"([^"]*)"/gi)) {
    const value = attribute[1] ?? '';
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
  for (const tab of ['', '/interactions', '/blocklist', '/mappings', '/own-sites']) {
    assert.ok(
      empty.html.includes(`href="/luigi/admin${tab}"`),
      `the prefixed tab link /luigi/admin${tab} is rendered`,
    );
  }
  assert.equal(empty.html.includes('href="/admin'), false, 'tab links keep the prefix');
  assert.equal(empty.html.includes('action="/admin'), false, 'form actions keep the prefix');
  assert.ok(empty.html.includes('action="/luigi/admin/blocklist"'));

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
  assert.match(listed.html, /The blocklist entry was added\./);
  assert.ok(
    listed.html.includes(
      `href="/luigi/admin/blocklist?scope=${encodeURIComponent('chat:channel:-1001111')}"`,
    ),
    'filter links keep the prefix',
  );
  assert.ok(listed.html.includes('action="/luigi/admin/blocklist/remove"'));
  assert.equal(/href="\/admin|action="\/admin/.test(listed.html), false);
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
  assert.match(after.html, /The blocklist entry was removed\./);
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
