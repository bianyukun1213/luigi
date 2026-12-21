import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { HtmlElement } from '../fixtures/html-dom.ts';
import {
  attributeOf,
  attributesOfTag,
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
import type { SyndicationMappingRecord } from '../repository/interface.ts';
import { renderMappingsPage, renderOwnSitesShell } from './admin-views.ts';

/**
 * Ticket 38: the read-only Syndication mappings page renders through the
 * shared Eta administration shell. Assertions read the parsed document, its
 * attributes, roles and text; no test freezes whitespace, attribute order or
 * tag adjacency.
 */

const UPDATED = new Date('2026-02-03T04:05:06.000Z');
const DISCOVERED = new Date('2026-02-04T05:06:07.000Z');

function mapping(
  overrides: Partial<SyndicationMappingRecord> = {},
): SyndicationMappingRecord {
  return {
    id: 'mapping-1',
    siloCopyUrl: 'https://fake.example/@bob/1',
    ownSiteUrl: 'https://own.example/post/1',
    manual: true,
    discovered: false,
    createdAt: new Date('2026-02-01T00:00:00.000Z'),
    updatedAt: UPDATED,
    ...overrides,
  };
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

function assertNavigation(html: string, root: string): void {
  const links = navigation(html);
  assert.deepEqual(
    links.map((link) => link.label),
    ['Accounts', 'Interactions', 'Authors', 'Blocklist', 'Mappings', 'Tasks', 'Own sites'],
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
    const current = link.label === 'Mappings';
    assert.equal(link.current, current, `${link.label}: aria-current marks the current view`);
    assert.equal(link.active, current, `${link.label}: only the current view is visually active`);
  }
}

function mappingRows(html: string): HtmlElement[] {
  return elementsWithClass(html, 'mapping');
}

function cellText(row: HtmlElement, className: string): string {
  const cell = descendantElements(row).find((element) => hasClass(element, className));
  assert.ok(cell !== undefined, `the mapping row has a ${className} cell`);
  return textOf(cell).trim();
}

test('the mappings page renders through the shared admin shell with the Mappings tab current under root and prefixed roots', () => {
  const rootPage = renderMappingsPage([mapping()], DISCOVERED, '/admin');
  const prefixedPage = renderMappingsPage([mapping()], DISCOVERED, '/luigi/admin');

  for (const [html, root] of [
    [rootPage, '/admin'],
    [prefixedPage, '/luigi/admin'],
  ] as const) {
    assert.equal(titleOf(html), 'luigi admin — Syndication mappings');
    assert.equal(attributesOfTag(html, 'html')[0]?.lang, 'en');
    const headings = elementsOfTag(html, 'h1');
    assert.equal(headings.length, 1);
    assert.equal(textOf(headings[0] as HtmlElement), 'Syndication mappings');
    assert.equal(elementsOfTag(html, 'main').length, 1);
    assert.equal(elementsOfTag(html, 'header').length, 1);
    assertNavigation(html, root);

    const styles = elementsOfTag(html, 'style');
    assert.equal(styles.length, 1, 'styles stay inline');
    const scripts = elementsOfTag(html, 'script');
    assert.equal(scripts.length, 1, 'the page carries one shared inline script');
    assert.equal(attributeOf(scripts[0] as HtmlElement, 'src'), undefined);
    assert.match(textOf(scripts[0] as HtmlElement), /Intl\.DateTimeFormat/);
    assert.deepEqual(
      elementsOfTag(html, 'link').map((element) => attributeOf(element, 'rel')),
      [],
      'no external stylesheet link is emitted',
    );
    for (const element of elementsOf(html)) {
      for (const name of ['src', 'href']) {
        const value = attributeOf(element, name);
        if (value === undefined) continue;
        assert.equal(value.startsWith(root), true, `${name} stays on the admin root: ${value}`);
      }
      for (const attribute of element.attrs) {
        assert.equal(attribute.name.startsWith('on'), false, `no inline handler ${attribute.name}`);
      }
    }
    for (const tag of ['form', 'input', 'button', 'textarea', 'select']) {
      assert.equal(elementsOfTag(html, tag).length, 0, `the mappings page stays read-only: ${tag}`);
    }
  }

  const ownSites = renderOwnSitesShell('/admin');
  assert.equal(styleTextOf(rootPage), styleTextOf(ownSites), 'one shared stylesheet');
  const ownSitesInlineScript = elementsOfTag(ownSites, 'script').find(
    (element) => attributeOf(element, 'src') === undefined,
  );
  assert.ok(ownSitesInlineScript !== undefined, 'the own-sites shell keeps the shared inline script');
  assert.equal(
    textOf(elementsOfTag(rootPage, 'script')[0] as HtmlElement),
    textOf(ownSitesInlineScript),
    'one shared script',
  );
});

test('populated mappings show total and active counts, the last discovery, stored URLs, claims and active state', () => {
  const html = renderMappingsPage(
    [
      mapping({ id: 'manual-and-discovered', manual: true, discovered: true }),
      mapping({
        id: 'manual-only',
        ownSiteUrl: 'https://own.example/post/manual',
        manual: true,
        discovered: false,
      }),
      mapping({
        id: 'discovered-only',
        siloCopyUrl: 'https://fake.example/@alice/discovered',
        manual: false,
        discovered: true,
      }),
      mapping({
        id: 'inactive',
        ownSiteUrl: 'https://own.example/post/inactive',
        manual: false,
        discovered: false,
      }),
    ],
    DISCOVERED,
    '/admin',
  );

  const summary = elementsWithClass(html, 'mappings-summary');
  assert.equal(summary.length, 1, 'the mappings summary is present');
  const summaryText = textOf(summary[0] as HtmlElement).replace(/\s+/g, ' ').trim();
  assert.match(summaryText, /Mappings: 4 total, 3 active\./);
  assert.match(summaryText, /Last discovery run:/);
  const discoveryTimes = descendantElements(summary[0] as HtmlElement).filter(
    (element) => element.tagName === 'time',
  );
  assert.equal(discoveryTimes.length, 1);
  assert.equal(attributeOf(discoveryTimes[0] as HtmlElement, 'datetime'), DISCOVERED.toISOString());
  assert.equal(textOf(discoveryTimes[0] as HtmlElement), DISCOVERED.toISOString());
  assert.equal(
    textOf(elementsWithClass(html, 'mapping-count')[0] as HtmlElement).trim(),
    '4',
  );
  assert.equal(
    textOf(elementsWithClass(html, 'active-mapping-count')[0] as HtmlElement).trim(),
    '3',
  );
  assert.equal(visibleBodyTextOf(html).includes('No syndication mappings'), false);

  const table = elementsWithClass(html, 'mappings')[0];
  assert.ok(table !== undefined, 'the mappings table is present');
  const headerCells = descendantElements(table)
    .filter((element) => element.tagName === 'th')
    .map((element) => textOf(element).trim());
  assert.deepEqual(headerCells, [
    'Own-site post',
    'Silo copy',
    'State',
    'Manual claim',
    'Discovered claim',
    'Updated',
  ]);

  const rows = mappingRows(html);
  assert.equal(rows.length, 4);
  assert.deepEqual(
    rows.map((row) => attributeOf(row, 'data-mapping-id')),
    ['manual-and-discovered', 'manual-only', 'discovered-only', 'inactive'],
  );
  assert.deepEqual(
    rows.map((row) => attributeOf(row, 'data-active')),
    ['true', 'true', 'true', 'false'],
  );

  const expected = [
    {
      ownSite: 'https://own.example/post/1',
      siloCopy: 'https://fake.example/@bob/1',
      state: 'active',
      manual: 'yes',
      discovered: 'yes',
    },
    {
      ownSite: 'https://own.example/post/manual',
      siloCopy: 'https://fake.example/@bob/1',
      state: 'active',
      manual: 'yes',
      discovered: 'no',
    },
    {
      ownSite: 'https://own.example/post/1',
      siloCopy: 'https://fake.example/@alice/discovered',
      state: 'active',
      manual: 'no',
      discovered: 'yes',
    },
    {
      ownSite: 'https://own.example/post/inactive',
      siloCopy: 'https://fake.example/@bob/1',
      state: 'inactive',
      manual: 'no',
      discovered: 'no',
    },
  ];
  for (const [index, row] of rows.entries()) {
    const want = expected[index];
    assert.ok(want !== undefined);
    assert.equal(cellText(row, 'own-site-url'), want.ownSite);
    assert.equal(cellText(row, 'silo-copy-url'), want.siloCopy);
    assert.equal(cellText(row, 'mapping-state').toLowerCase(), want.state);
    assert.equal(cellText(row, 'manual-claim').toLowerCase(), want.manual);
    assert.equal(cellText(row, 'discovered-claim').toLowerCase(), want.discovered);
    for (const [className, wanted] of [
      ['own-site-url', want.ownSite],
      ['silo-copy-url', want.siloCopy],
    ] as const) {
      const cell = descendantElements(row).find((element) => hasClass(element, className));
      assert.ok(cell !== undefined);
      const codes = descendantElements(cell).filter((element) => element.tagName === 'code');
      assert.equal(codes.length, 1, `${className} shows the stored URL as code`);
      assert.equal(textOf(codes[0] as HtmlElement), wanted);
    }
    const times = descendantElements(row).filter((element) => element.tagName === 'time');
    assert.equal(times.length, 1);
    assert.equal(attributeOf(times[0] as HtmlElement, 'datetime'), UPDATED.toISOString());
    assert.equal(textOf(times[0] as HtmlElement), UPDATED.toISOString());
  }
});

test('the empty mappings page shows zero counts, the empty state and a never discovery fallback', () => {
  const html = renderMappingsPage([], undefined, '/admin');
  assertNavigation(html, '/admin');

  const summary = elementsWithClass(html, 'mappings-summary')[0];
  assert.ok(summary !== undefined);
  assert.match(textOf(summary).replace(/\s+/g, ' ').trim(), /Mappings: 0 total, 0 active\./);
  assert.match(textOf(summary), /Last discovery run: never\./);
  const fallback = descendantElements(summary).find((element) => hasClass(element, 'never'));
  assert.ok(fallback !== undefined, 'the missing discovery time uses the never fallback');
  assert.equal(textOf(fallback), 'never');
  assert.equal(elementsOfTag(html, 'time').length, 0, 'no discovery or mapping time is invented');

  assert.equal(mappingRows(html).length, 0, 'no mapping rows are rendered');
  const bodyText = visibleBodyTextOf(html);
  assert.match(bodyText, /No syndication mappings have been discovered or imported yet\./);
});

test('hostile mapping ids, URLs and text stay escaped in content and attributes', () => {
  const attack = `"><script>alert("mapping")</script><img src=x onerror=alert(1)>&'`;
  const hostile = mapping({
    id: `id-${attack}`,
    ownSiteUrl: `https://own.example/post/${attack}`,
    siloCopyUrl: `https://fake.example/copy/${attack}`,
    manual: true,
    discovered: true,
  });
  const html = renderMappingsPage([hostile], DISCOVERED, '/admin');

  assert.equal(elementsOfTag(html, 'script').length, 1, 'only the shared script element exists');
  assert.equal(elementsOfTag(html, 'img').length, 0, 'hostile markup creates no image element');
  assert.equal(html.includes('<img'), false);
  for (const element of elementsOf(html)) {
    for (const attribute of element.attrs) {
      assert.equal(attribute.name.startsWith('on'), false, `no event-handler attribute ${attribute.name}`);
    }
  }
  const row = mappingRows(html)[0];
  assert.ok(row !== undefined);
  assert.equal(attributeOf(row, 'data-mapping-id'), hostile.id);
  assert.equal(cellText(row, 'own-site-url'), hostile.ownSiteUrl);
  assert.equal(cellText(row, 'silo-copy-url'), hostile.siloCopyUrl);
  assert.ok(textOf(row).includes(hostile.ownSiteUrl));
  assert.ok(textOf(row).includes(hostile.siloCopyUrl));
  const scripts = elementsOfTag(html, 'script');
  assert.equal(textOf(scripts[0] as HtmlElement).includes(attack), false, 'hostile text never reaches the shared script');
});

test('production template caching still renders current mapping data from another working directory', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'luigi-mappings-eta-cwd-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const moduleUrl = (path: string): string => new URL(path, import.meta.url).href;
  const script = [
    `import { renderMappingsPage } from ${JSON.stringify(moduleUrl('./admin-views.ts'))};`,
    "const first = renderMappingsPage([{ id: 'first', siloCopyUrl: 'https://fake.example/first', ownSiteUrl: 'https://own.example/first', manual: true, discovered: false, createdAt: new Date('2026-01-01T00:00:00.000Z'), updatedAt: new Date('2026-01-01T00:00:00.000Z') }], new Date('2026-01-02T00:00:00.000Z'), '/admin');",
    "const second = renderMappingsPage([{ id: 'second', siloCopyUrl: 'https://fake.example/second', ownSiteUrl: 'https://own.example/second', manual: false, discovered: true, createdAt: new Date('2026-01-01T00:00:00.000Z'), updatedAt: new Date('2026-01-01T00:00:00.000Z') }], undefined, '/admin');",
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
  assert.equal(titleOf(output.first), 'luigi admin — Syndication mappings');
  assert.ok(visibleBodyTextOf(output.first).includes('https://own.example/first'));
  assert.ok(visibleBodyTextOf(output.second).includes('https://own.example/second'));
  assert.equal(visibleBodyTextOf(output.second).includes('https://own.example/first'), false);
  assert.equal(styleTextOf(output.first), styleTextOf(output.second));
});
