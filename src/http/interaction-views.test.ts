import { test } from 'node:test';
import assert from 'node:assert/strict';

import type {
  InteractionRecord,
  SourcePageRecord,
  TargetRecord,
} from '../repository/interface.ts';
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
} from '../fixtures/html-dom.ts';
import type { AdminExaminedView, AdminInteractionView } from './admin-views.ts';
import {
  GONE_EXPLANATION,
  NO_TARGETS_EXPLANATION,
  describeTargetReason,
  interactionPath,
  renderAccountsShell,
  renderInteractionPage,
  renderInteractionsPage,
} from './admin-views.ts';

/**
 * Ticket 36: the Interactions list and detail through the shared Eta shell.
 * Assertions read the parsed document, attributes, roles and text; they do not
 * freeze whitespace, attribute order or tag adjacency.
 */

const PUBLISHED = new Date('2026-02-03T04:05:06.000Z');
const LAST_ATTEMPT = new Date('2026-02-03T04:10:00.000Z');
const NEXT_ATTEMPT = new Date('2026-02-03T04:20:00.000Z');

function target(overrides: Partial<TargetRecord> = {}): TargetRecord {
  return {
    id: 'target-1',
    sourcePageId: 'page-1',
    targetUrl: 'https://own.example/post/1',
    state: 'failed',
    attempts: 1,
    lastAttemptAt: LAST_ATTEMPT,
    endpoint: 'https://own.example/webmention',
    statusCode: 404,
    lastReason: 'client-error',
    lastError: 'the endpoint answered 404',
    createdAt: PUBLISHED,
    updatedAt: LAST_ATTEMPT,
    ...overrides,
  };
}

function interaction(overrides: Partial<InteractionRecord> = {}): InteractionRecord {
  return {
    id: 'interaction-1',
    siloAccountId: 'account-1',
    siloItemId: 'silo-item-1',
    type: 'in-reply-to',
    authorIdentity: '@bob@fake.example',
    avatarVersion: 0,
    body: 'A recorded interaction body.',
    siloPermalink: 'https://fake.example/@bob/1',
    publishedAt: PUBLISHED,
    links: [
      { url: 'https://own.example/post/1', role: 'reply-to' },
      { url: 'https://own.example/post/2', role: 'mentioned' },
    ],
    contentHash: 'hash-1',
    createdAt: PUBLISHED,
    updatedAt: PUBLISHED,
    ...overrides,
  };
}

function sourcePage(overrides: Partial<SourcePageRecord> = {}): SourcePageRecord {
  return {
    id: 'page-1',
    interactionId: 'interaction-1',
    opaqueId: 'opaque-1',
    state: 'live',
    createdAt: PUBLISHED,
    updatedAt: PUBLISHED,
    ...overrides,
  };
}

function view(options: {
  readonly interaction?: Partial<InteractionRecord>;
  readonly targets?: readonly TargetRecord[];
  readonly sourcePage?: SourcePageRecord | undefined;
  readonly sourceUrl?: string;
  readonly extensionId?: string;
  readonly extensionName?: string;
  readonly accountIdentity?: AdminInteractionView['accountIdentity'];
} = {}): AdminInteractionView {
  const record = interaction(options.interaction);
  return {
    interaction: record,
    extensionId: 'extensionId' in options ? options.extensionId : 'fake',
    extensionName: 'extensionName' in options ? options.extensionName : 'Fake Application',
    accountIdentity:
      'accountIdentity' in options
        ? options.accountIdentity
        : { accountId: '@alice@fake.example', displayName: 'Alice' },
    ...(options.sourcePage === undefined ? {} : { sourcePage: options.sourcePage }),
    ...(options.sourceUrl === undefined ? {} : { sourceUrl: options.sourceUrl }),
    targets: options.targets ?? [],
  };
}

function withPage(options: Parameters<typeof view>[0] = {}): AdminInteractionView {
  return view({
    ...options,
    sourcePage: options.sourcePage ?? sourcePage(),
    sourceUrl: options.sourceUrl ?? 'https://public.example/i/opaque-1',
  });
}

function examined(overrides: Partial<AdminExaminedView> = {}): AdminExaminedView {
  return {
    item: {
      siloAccountId: 'account-1',
      siloItemId: 'private-1',
      type: 'like-of',
      authorIdentity: '@carol@fake.example',
      body: 'A refused observation.',
      reason: 'not public on the silo',
      examinedAt: PUBLISHED,
    },
    extensionName: 'Fake Application',
    accountIdentity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    ...overrides,
  };
}

function main(html: string): HtmlElement {
  const found = elementsOfTag(html, 'main')[0];
  assert.ok(found !== undefined, 'the page has one main region');
  return found;
}

function mainText(html: string): string {
  return textOf(main(html)).replace(/\s+/g, ' ').trim();
}

function tableWithClass(html: string, className: string): HtmlElement {
  const found = elementsWithClass(html, className).find((element) => element.tagName === 'table');
  assert.ok(found !== undefined, `the ${className} table is present`);
  return found;
}

function headersOf(table: HtmlElement): string[] {
  return descendantElements(table)
    .filter((element) => element.tagName === 'th')
    .map((element) => textOf(element).trim());
}

function rowWithAttr(
  root: HtmlElement,
  tagName: string,
  attribute: string,
  value: string,
): HtmlElement {
  const found = descendantElements(root).find(
    (element) => element.tagName === tagName && attributeOf(element, attribute) === value,
  );
  assert.ok(found !== undefined, `the ${tagName} with ${attribute}=${value} is present`);
  return found;
}

function cellText(row: HtmlElement, className: string): string {
  const cell = descendantElements(row).find(
    (element) => element.tagName === 'td' && hasClass(element, className),
  );
  assert.ok(cell !== undefined, `the row has a ${className} cell`);
  return textOf(cell).replace(/\s+/g, ' ').trim();
}

function resendForm(row: HtmlElement): HtmlElement | undefined {
  return descendantElements(row).find(
    (element) => element.tagName === 'form' && hasClass(element, 'resend'),
  );
}

function formButtonLabel(form: HtmlElement): string {
  const button = descendantElements(form).find((element) => element.tagName === 'button');
  assert.ok(button !== undefined, 'the form carries a submit button');
  return textOf(button).trim();
}

function scopeNavigation(html: string): { readonly label: string; readonly href: string; readonly current: boolean }[] {
  const nav = elementsOf(html).find(
    (element) =>
      element.tagName === 'nav' && attributeOf(element, 'aria-label') === 'Interaction scope',
  );
  assert.ok(nav !== undefined, 'the Interactions scope navigation is present');
  return descendantElements(nav)
    .filter((element) => element.tagName === 'a')
    .map((element) => ({
      label: textOf(element).trim(),
      href: attributeOf(element, 'href') ?? '',
      current: attributeOf(element, 'aria-current') === 'page',
    }));
}

function tabNavigation(html: string): { readonly label: string; readonly href: string; readonly current: boolean }[] {
  const nav = elementsOf(html).find(
    (element) => element.tagName === 'nav' && attributeOf(element, 'aria-label') === 'Admin views',
  );
  assert.ok(nav !== undefined, 'the shared admin navigation is present');
  return descendantElements(nav)
    .filter((element) => element.tagName === 'a')
    .map((element) => ({
      label: textOf(element).trim(),
      href: attributeOf(element, 'href') ?? '',
      current: attributeOf(element, 'aria-current') === 'page',
    }));
}

function tagOf(html: string, name: string): Record<string, string>[] {
  return attributesOfTag(html, name);
}

test('the interactions list and detail use the shared Eta shell with inline styles and the one shared script', () => {
  const list = renderInteractionsPage(
    [withPage({ targets: [target()] })],
    [examined()],
    '/admin',
    'all',
  );
  const detail = renderInteractionPage(
    withPage({ targets: [target()] }),
    '/admin',
  );
  const accounts = renderAccountsShell('/admin');

  for (const [html, expectedTitle] of [
    [list, 'luigi admin — Interactions'],
    [detail, 'luigi admin — Interaction'],
  ] as const) {
    assert.equal(titleOf(html), expectedTitle);
    assert.equal(tagOf(html, 'html')[0]?.lang, 'en');
    assert.equal(elementsOfTag(html, 'main').length, 1);
    assert.equal(elementsOfTag(html, 'header').length, 1);
    const tabs = tabNavigation(html);
    assert.deepEqual(
      tabs.map((tab) => tab.label),
      ['Accounts', 'Interactions', 'Authors', 'Blocklist', 'Mappings', 'Tasks', 'Own sites'],
    );
    assert.deepEqual(
      tabs.filter((tab) => tab.current).map((tab) => tab.label),
      ['Interactions'],
      'every Interactions page marks the Interactions tab current',
    );
    for (const tab of tabs) {
      assert.equal(tab.href.startsWith('/admin'), true, `${tab.label} stays on the configured root`);
    }

    const styles = elementsOfTag(html, 'style');
    assert.equal(styles.length, 1, 'styles stay inline');
    assert.match(textOf(styles[0] as HtmlElement), /\.tabs/);
    assert.equal(
      elementsOfTag(html, 'link').some(
        (element) => (attributeOf(element, 'rel') ?? '').toLowerCase() === 'stylesheet',
      ),
      false,
      'no external stylesheet is loaded',
    );

    const scripts = elementsOfTag(html, 'script');
    assert.equal(scripts.length, 1, 'the page carries exactly one inline script');
    assert.equal(attributeOf(scripts[0] as HtmlElement, 'src'), undefined);
    assert.match(textOf(scripts[0] as HtmlElement), /Intl\.DateTimeFormat/);
    assert.match(textOf(scripts[0] as HtmlElement), /time\[datetime\]/);
    assert.equal(styleTextOf(html), styleTextOf(accounts), 'one shared stylesheet');
    const accountsInline = elementsOfTag(accounts, 'script').find(
      (element) => attributeOf(element, 'src') === undefined,
    );
    assert.ok(accountsInline !== undefined);
    assert.equal(
      textOf(scripts[0] as HtmlElement),
      textOf(accountsInline),
      'one shared script',
    );
    for (const element of elementsOf(html)) {
      for (const attribute of element.attrs) {
        assert.equal(attribute.name.startsWith('on'), false, `no inline handler ${attribute.name}`);
      }
    }
  }

  const detailTimes = descendantElements(main(detail))
    .filter((element) => element.tagName === 'time')
    .map((element) => ({ datetime: attributeOf(element, 'datetime'), text: textOf(element) }));
  assert.deepEqual(detailTimes, [
    { datetime: PUBLISHED.toISOString(), text: PUBLISHED.toISOString() },
    { datetime: LAST_ATTEMPT.toISOString(), text: LAST_ATTEMPT.toISOString() },
  ]);
});

test('the interactions list renders scopes, rows, examined items, explanations and navigation targets', () => {
  const withTargets = withPage({
    interaction: {
      id: 'with-targets',
      type: 'like-of',
      authorIdentity: '@bob@fake.example',
      body: 'Line one\n  line two',
      siloItemId: 'item-with-targets',
    },
    targets: [
      target({ id: 'target-sent', state: 'sent', lastReason: undefined, lastError: undefined }),
      target({ id: 'target-skipped', state: 'skipped', lastReason: 'no-endpoint', lastError: undefined }),
    ],
  });
  const waiting = view({
    interaction: { id: 'waiting', body: 'Waiting body', siloItemId: 'item-waiting' },
    targets: [],
    extensionId: undefined,
    extensionName: undefined,
    accountIdentity: undefined,
  });
  const gone = view({
    interaction: {
      id: 'gone',
      body: 'Gone body',
      siloItemId: 'item-gone',
      goneAt: new Date('2026-02-04T00:00:00.000Z'),
    },
    targets: [],
  });

  const defaultHtml = renderInteractionsPage(
    [withTargets, gone],
    [examined()],
    '/luigi/admin',
    'default',
  );
  assert.deepEqual(scopeNavigation(defaultHtml), [
    { label: 'Own-site interactions', href: '/luigi/admin/interactions', current: true },
    { label: 'All interactions', href: '/luigi/admin/interactions?scope=all', current: false },
  ]);
  const table = tableWithClass(defaultHtml, 'interactions');
  assert.deepEqual(headersOf(table), ['Interaction', 'Author', 'Account', 'Targets', 'Outcome']);
  const rows = descendantElements(table).filter(
    (element) => element.tagName === 'tr' && hasClass(element, 'interaction'),
  );
  assert.equal(rows.length, 2);

  const withTargetsRow = rowWithAttr(table, 'tr', 'data-interaction-id', 'with-targets');
  const typeLink = descendantElements(withTargetsRow).find(
    (element) => element.tagName === 'a',
  );
  assert.ok(typeLink !== undefined);
  assert.equal(attributeOf(typeLink, 'href'), interactionPath('with-targets', '/luigi/admin'));
  assert.equal(textOf(typeLink).trim(), 'like-of');
  assert.equal(cellText(withTargetsRow, 'author'), '@bob@fake.example');
  assert.equal(cellText(withTargetsRow, 'account'), 'Fake Application fakeAlice @alice@fake.example');
  assert.equal(visibleTextOfClassName(withTargetsRow, 'silo-item-id'), 'item-with-targets');
  assert.deepEqual(
    descendantElements(withTargetsRow)
      .filter((element) => element.tagName === 'span' && hasClass(element, 'delivery-state'))
      .map((element) => textOf(element).trim()),
    ['sent', 'skipped'],
  );
  assert.equal(cellText(withTargetsRow, 'outcome'), '2 targets');
  assert.ok(
    textOf(withTargetsRow).replace(/\s+/g, ' ').includes('Line one line two'),
    'the list collapses the body excerpt',
  );
  const targetReasons = descendantElements(withTargetsRow)
    .filter((element) => element.tagName === 'code' && hasClass(element, 'reason-code'))
    .map((element) => textOf(element));
  assert.deepEqual(targetReasons, ['no-endpoint']);

  const goneRow = rowWithAttr(table, 'tr', 'data-interaction-id', 'gone');
  assert.equal(cellText(goneRow, 'targets'), 'gone');
  assert.equal(cellText(goneRow, 'outcome'), GONE_EXPLANATION);
  assert.equal(cellText(goneRow, 'outcome').includes(NO_TARGETS_EXPLANATION), false);

  const waitingAllHtml = renderInteractionsPage(
    [withTargets, waiting, gone],
    [examined()],
    '/luigi/admin',
    'all',
  );
  assert.deepEqual(scopeNavigation(waitingAllHtml), [
    { label: 'Own-site interactions', href: '/luigi/admin/interactions', current: false },
    { label: 'All interactions', href: '/luigi/admin/interactions?scope=all', current: true },
  ]);
  const waitingTable = tableWithClass(waitingAllHtml, 'interactions');
  const waitingRow = rowWithAttr(waitingTable, 'tr', 'data-interaction-id', 'waiting');
  assert.equal(cellText(waitingRow, 'targets'), 'no targets');
  assert.equal(cellText(waitingRow, 'outcome'), NO_TARGETS_EXPLANATION);
  assert.equal(cellText(waitingRow, 'account'), 'unknown account');

  const examinedTable = tableWithClass(waitingAllHtml, 'examined');
  assert.deepEqual(headersOf(examinedTable), ['Classification', 'Item', 'Author', 'Reason', 'Account']);
  const examinedRows = descendantElements(examinedTable).filter(
    (element) => element.tagName === 'tr' && hasClass(element, 'examined-item'),
  );
  assert.equal(examinedRows.length, 1);
  const examinedRow = examinedRows[0] as HtmlElement;
  assert.equal(attributeOf(examinedRow, 'data-silo-item-id'), 'private-1');
  assert.equal(cellText(examinedRow, 'kind'), 'like-of');
  assert.match(cellText(examinedRow, 'item'), /private-1/);
  assert.match(cellText(examinedRow, 'item'), /A refused observation\./);
  assert.equal(cellText(examinedRow, 'author'), '@carol@fake.example');
  assert.equal(cellText(examinedRow, 'reason'), 'not public on the silo');
  assert.equal(cellText(examinedRow, 'account'), 'Fake ApplicationAlice @alice@fake.example');

  const sparseExamined = renderInteractionsPage(
    [],
    [
      {
        item: {
          siloAccountId: 'account-1',
          siloItemId: 'sparse-1',
          type: 'mention-of',
          reason: 'unsupported item',
          examinedAt: PUBLISHED,
        },
      },
    ],
    '/admin',
    'all',
  );
  const sparseRow = rowWithAttr(
    tableWithClass(sparseExamined, 'examined'),
    'tr',
    'data-silo-item-id',
    'sparse-1',
  );
  assert.equal(cellText(sparseRow, 'author'), 'unknown');
  assert.equal(cellText(sparseRow, 'account'), 'unknown account');
  assert.equal(
    descendantElements(sparseRow).some(
      (element) => element.tagName === 'div' && hasClass(element, 'body'),
    ),
    false,
    'a body-less examined item renders no body excerpt',
  );
});

function visibleTextOfClassName(row: HtmlElement, className: string): string {
  const found = descendantElements(row).find((element) => hasClass(element, className));
  assert.ok(found !== undefined, `the row has a ${className} element`);
  return textOf(found).trim();
}

test('empty interactions lists preserve the default and all-scope wording and the examined table', () => {
  const defaultHtml = renderInteractionsPage([], [], '/admin', 'default');
  assert.equal(
    mainText(defaultHtml).includes('No own-site interactions have been recorded yet.'),
    true,
  );
  assert.equal(mainText(defaultHtml).includes('No interactions have been recorded yet.'), false);
  assert.ok(
    elementsOfTag(defaultHtml, 'h2').some(
      (heading) => textOf(heading).trim() === 'Examined without a Webmention',
    ),
  );
  assert.ok(mainText(defaultHtml).includes('No examined items were refused or dropped.'));

  const allHtml = renderInteractionsPage([], [], '/admin', 'all');
  assert.equal(mainText(allHtml).includes('No interactions have been recorded yet.'), true);
  assert.equal(
    mainText(allHtml).includes('No own-site interactions have been recorded yet.'),
    false,
  );
});

test('the interaction detail renders interaction, author, account, source page, links and every target delivery state', () => {
  const targets = [
    target({ id: 'unsent-1', state: 'unsent', attempts: 0, lastAttemptAt: undefined, endpoint: undefined, statusCode: undefined, lastReason: undefined, lastError: undefined }),
    target({ id: 'sent-1', state: 'sent', attempts: 2, statusCode: 200, lastReason: undefined, lastError: undefined }),
    target({ id: 'failed-1', state: 'failed', attempts: 1 }),
    target({ id: 'error-1', state: 'error', attempts: 3, statusCode: 503, lastReason: 'server-error', lastError: 'the endpoint answered 503', nextAttemptAt: NEXT_ATTEMPT }),
    target({ id: 'skipped-1', state: 'skipped', attempts: 1, endpoint: undefined, statusCode: undefined, lastReason: 'no-endpoint', lastError: undefined }),
  ];
  const detail = renderInteractionPage(
    withPage({
      targets,
      interaction: {
        type: 'in-reply-to',
        authorIdentity: '@bob@fake.example',
        siloItemId: 'item-42',
        body: 'A body that stays plain text.',
        siloPermalink: 'https://fake.example/@bob/42',
        links: [
          { url: 'https://own.example/post/1', role: 'reply-to' },
          { url: 'https://own.example/post/2', role: 'mentioned' },
        ],
      },
      accountIdentity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    }),
    '/luigi/admin',
  );

  assert.equal(textOf(elementsOfTag(detail, 'h1')[0] as HtmlElement), 'Interaction in-reply-to');
  const dl = elementsWithClass(detail, 'interaction-meta')[0];
  assert.ok(dl !== undefined, 'the interaction metadata list is present');
  const terms = descendantElements(dl)
    .filter((element) => element.tagName === 'dt')
    .map((element) => textOf(element).trim());
  const values = descendantElements(dl)
    .filter((element) => element.tagName === 'dd')
    .map((element) => textOf(element).replace(/\s+/g, ' ').trim());
  assert.deepEqual(terms, ['Author', 'Account', 'Silo item', 'Published', 'Silo permalink', 'Body', 'Links']);
  assert.deepEqual(values.slice(0, 5), [
    '@bob@fake.example',
    'Fake Application fake Alice @alice@fake.example',
    'item-42',
    PUBLISHED.toISOString(),
    'https://fake.example/@bob/42',
  ]);
  assert.equal(values[5], 'A body that stays plain text.');
  assert.match(values[6] ?? '', /https:\/\/own\.example\/post\/1/);
  assert.match(values[6] ?? '', /\(reply-to\)/);
  assert.match(values[6] ?? '', /https:\/\/own\.example\/post\/2/);
  assert.match(values[6] ?? '', /\(mentioned\)/);
  const publishedTime = descendantElements(dl).find(
    (element) => element.tagName === 'time' && textOf(element) === PUBLISHED.toISOString(),
  );
  assert.ok(publishedTime !== undefined);
  assert.equal(attributeOf(publishedTime, 'datetime'), PUBLISHED.toISOString());

  const sourceLine = visibleTextOfClassName(main(detail), 'source-page').replace(/\s+/g, ' ').trim();
  assert.equal(
    sourceLine,
    'Source page: /i/opaque-1 (live) — public URL https://public.example/i/opaque-1',
  );
  const sourceLink = descendantElements(main(detail)).find(
    (element) => element.tagName === 'a' && attributeOf(element, 'href') === '/i/opaque-1',
  );
  assert.ok(sourceLink !== undefined, 'the internal source page link stays unprefixed');
  assert.equal(visibleTextOfClassName(main(detail), 'source-state'), '(live)');

  const table = tableWithClass(detail, 'targets');
  assert.deepEqual(headersOf(table), [
    'Target', 'State', 'Attempts', 'Last reason or error', 'Status code', 'Endpoint',
    'Last attempt', 'Next attempt', 'Resend',
  ]);

  const unsentRow = rowWithAttr(table, 'tr', 'data-target-id', 'unsent-1');
  assert.equal(cellText(unsentRow, 'state'), 'unsent');
  assert.equal(cellText(unsentRow, 'attempts'), '0');
  assert.equal(cellText(unsentRow, 'status-code'), 'none');
  assert.equal(cellText(unsentRow, 'endpoint'), 'none');
  assert.equal(cellText(unsentRow, 'last-attempt'), 'never');
  assert.equal(cellText(unsentRow, 'next-attempt'), 'none');
  assert.equal(cellText(unsentRow, 'resend'), 'not resendable');
  assert.equal(resendForm(unsentRow), undefined);
  assert.match(cellText(unsentRow, 'reason'), /due for delivery; no attempt has finished yet\./);

  const sentRow = rowWithAttr(table, 'tr', 'data-target-id', 'sent-1');
  assert.equal(cellText(sentRow, 'state'), 'sent');
  assert.equal(cellText(sentRow, 'status-code'), '200');
  assert.match(cellText(sentRow, 'reason'), /the destination accepted it \(2xx\)\./);
  const sentForm = resendForm(sentRow);
  assert.ok(sentForm !== undefined, 'a sent target offers its separate resend form');
  assert.equal(attributeOf(sentForm, 'method'), 'post');
  assert.equal(attributeOf(sentForm, 'action'), '/luigi/admin/targets/sent-1/resend');
  assert.equal(formButtonLabel(sentForm), 'Re-send anyway');

  const failedRow = rowWithAttr(table, 'tr', 'data-target-id', 'failed-1');
  assert.equal(cellText(failedRow, 'state'), 'failed');
  assert.equal(cellText(failedRow, 'status-code'), '404');
  assert.equal(cellText(failedRow, 'endpoint'), 'https://own.example/webmention');
  assert.equal(cellText(failedRow, 'last-attempt'), LAST_ATTEMPT.toISOString());
  assert.match(cellText(failedRow, 'reason'), /client-error/);
  assert.match(cellText(failedRow, 'reason'), /the destination rejected it/i);
  assert.match(cellText(failedRow, 'reason'), /the endpoint answered 404/);
  const failedForm = resendForm(failedRow);
  assert.ok(failedForm !== undefined);
  assert.equal(attributeOf(failedForm, 'action'), '/luigi/admin/targets/failed-1/resend');
  assert.equal(formButtonLabel(failedForm), 'Resend');

  const errorRow = rowWithAttr(table, 'tr', 'data-target-id', 'error-1');
  assert.equal(cellText(errorRow, 'state'), 'error');
  assert.equal(cellText(errorRow, 'attempts'), '3');
  assert.equal(cellText(errorRow, 'status-code'), '503');
  assert.equal(cellText(errorRow, 'next-attempt'), NEXT_ATTEMPT.toISOString());
  assert.equal(
    attributeOf(
      descendantElements(errorRow).find((element) => element.tagName === 'time') as HtmlElement,
      'datetime',
    ),
    LAST_ATTEMPT.toISOString(),
  );
  assert.match(cellText(errorRow, 'reason'), /the destination was temporarily unreachable/i);
  const errorForm = resendForm(errorRow);
  assert.ok(errorForm !== undefined);
  assert.equal(attributeOf(errorForm, 'action'), '/luigi/admin/targets/error-1/resend');
  assert.equal(formButtonLabel(errorForm), 'Resend');

  const skippedRow = rowWithAttr(table, 'tr', 'data-target-id', 'skipped-1');
  assert.equal(cellText(skippedRow, 'state'), 'skipped');
  assert.equal(cellText(skippedRow, 'resend'), 'not resendable');
  assert.equal(resendForm(skippedRow), undefined);
  assert.equal(
    descendantElements(skippedRow).some((element) => element.tagName === 'button'),
    false,
  );
  assert.equal(cellText(skippedRow, 'status-code'), 'none');
  assert.equal(cellText(skippedRow, 'endpoint'), 'none');
  assert.match(cellText(skippedRow, 'reason'), /no-endpoint/);
  assert.match(cellText(skippedRow, 'reason'), /no Webmention endpoint was found/i);

  const nav = tabNavigation(detail);
  for (const tab of nav) {
    assert.equal(tab.href.startsWith('/luigi/admin'), true);
  }
});

test('a page-less interaction detail explains no targets or gone and shows no links or forms', () => {
  const waiting = view({ targets: [], interaction: { links: [] } });
  const waitingHtml = renderInteractionPage(waiting, '/admin');
  assert.ok(mainText(waitingHtml).includes('No links were reported on the silo.'));
  assert.ok(mainText(waitingHtml).includes('No source page has been minted for this item.'));
  assert.ok(mainText(waitingHtml).includes(NO_TARGETS_EXPLANATION));
  assert.equal(mainText(waitingHtml).includes(GONE_EXPLANATION), false);
  assert.equal(mainText(waitingHtml).includes('Source page:'), false);
  assert.equal(elementsOfTag(waitingHtml, 'form').length, 0);

  const goneHtml = renderInteractionPage(
    view({
      targets: [],
      interaction: { goneAt: new Date('2026-02-04T00:00:00.000Z') },
    }),
    '/admin',
  );
  assert.ok(mainText(goneHtml).includes(GONE_EXPLANATION));
  assert.equal(mainText(goneHtml).includes(NO_TARGETS_EXPLANATION), false);
});

test('every target delivery state keeps its existing explanation', () => {
  const cases: readonly [TargetRecord['state'], string | undefined, string][] = [
    ['sent', undefined, 'the destination accepted it (2xx).'],
    ['unsent', undefined, 'due for delivery; no attempt has finished yet.'],
    ['skipped', 'no-endpoint', 'no Webmention endpoint was found for this target.'],
    ['failed', 'malformed-url', 'the target URL is malformed, so there is no URL to send to.'],
    ['skipped', 'delivery-disabled', 'delivery is disabled in this configuration.'],
    ['failed', 'client-error', 'the destination rejected it (client error).'],
    ['error', 'dns', 'the destination host name did not resolve (DNS failure).'],
    ['failed', 'ineligible-address', 'the destination address is not permitted for delivery.'],
    ['error', 'oversized-response', 'the response from the destination was too large.'],
    ['error', 'server-error', 'the destination was temporarily unreachable (server error).'],
    ['error', 'timeout', 'the destination was temporarily unreachable (timed out).'],
    ['error', 'rate-limited', 'the destination was temporarily unreachable (rate limited).'],
    ['error', undefined, 'the destination was temporarily unreachable; a retry is scheduled.'],
    ['failed', undefined, 'the destination rejected it.'],
    ['skipped', undefined, 'delivery was skipped.'],
  ];
  for (const [state, lastReason, expected] of cases) {
    assert.equal(
      describeTargetReason(
        target({ state, lastReason }),
      ),
      expected,
      `${state} ${lastReason ?? ''}`,
    );
  }
});

test('hostile interaction, examined, target and request text stays escaped in content and attributes', () => {
  const attack = '"><script>alert("x")</script><img src=x onerror=alert(1)>&\'</p><script>alert(2)</script>';
  const hostileTarget = target({
    id: `target-${attack}`,
    targetUrl: `https://own.example/${attack}`,
    lastReason: `reason-${attack}`,
    lastError: `error-${attack}`,
    endpoint: `https://own.example/${attack}`,
    statusCode: 599,
    state: 'failed',
  });
  const hostileView = withPage({
    interaction: {
      id: `id-${attack}`,
      type: `type-${attack}` as InteractionRecord['type'],
      authorIdentity: `author-${attack}`,
      body: `body-${attack}`,
      siloItemId: `item-${attack}`,
      siloPermalink: `permalink-${attack}`,
      links: [
        {
          url: `link-${attack}`,
          role: `role-${attack}` as InteractionRecord['links'][number]['role'],
        },
      ],
    },
    targets: [hostileTarget],
    extensionId: `ext-${attack}`,
    extensionName: `name-${attack}`,
    accountIdentity: { accountId: `acct-${attack}`, displayName: `display-${attack}` },
    sourcePage: sourcePage({ opaqueId: `opaque-${attack}`, state: `state-${attack}` as SourcePageRecord['state'] }),
    sourceUrl: `https://public.example/${attack}`,
  });
  const hostileExamined: AdminExaminedView = {
    item: {
      siloAccountId: 'account-1',
      siloItemId: `examined-${attack}`,
      type: `examined-type-${attack}` as AdminExaminedView['item']['type'],
      authorIdentity: `examined-author-${attack}`,
      body: `examined-body-${attack}`,
      reason: `examined-reason-${attack}`,
      examinedAt: PUBLISHED,
    },
    extensionName: `examined-ext-${attack}`,
    accountIdentity: { accountId: `examined-acct-${attack}`, displayName: `examined-display-${attack}` },
  };
  const list = renderInteractionsPage(
    [hostileView],
    [hostileExamined],
    '/admin',
    'all',
  );
  const detail = renderInteractionPage(hostileView, '/admin');

  for (const html of [list, detail]) {
    assert.equal(
      elementsOfTag(html, 'script').length,
      1,
      'only the shared script element survives',
    );
    assert.equal(/<img\b/i.test(html), false, 'hostile markup creates no image element');
    assert.equal(/<iframe\b/i.test(html), false);
    assert.equal(elementsOfTag(html, 'img').length, 0);
    assert.equal(elementsOfTag(html, 'iframe').length, 0);
    const scripts = elementsOfTag(html, 'script');
    assert.equal(textOf(scripts[0] as HtmlElement).includes(attack), false);
    assert.equal(textOf(scripts[0] as HtmlElement).includes('alert('), false);
    assert.equal(textOf(elementsOfTag(html, 'style')[0] as HtmlElement).includes(attack), false);
    for (const element of elementsOf(html)) {
      for (const attribute of element.attrs) {
        assert.equal(attribute.name.startsWith('on'), false, `no event handler ${attribute.name}`);
      }
    }
  }

  const listTable = tableWithClass(list, 'interactions');
  const row = rowWithAttr(
    listTable,
    'tr',
    'data-interaction-id',
    `id-${attack}`,
  );
  const rowText = textOf(row).replace(/\s+/g, ' ');
  assert.ok(rowText.includes(`author-${attack}`), 'the hostile author stays readable text');
  assert.ok(rowText.includes(`name-${attack}`), 'the hostile extension name stays readable text');
  assert.ok(rowText.includes(`acct-${attack}`), 'the hostile account id stays readable text');
  assert.ok(rowText.includes(`item-${attack}`), 'the hostile silo item id stays readable text');
  assert.equal(
    descendantElements(row).find((element) => element.tagName === 'a')?.attrs.find(
      (attribute) => attribute.name === 'href',
    )?.value,
    `/admin/interactions/${encodeURIComponent(`id-${attack}`)}`,
  );
  const examinedRow = rowWithAttr(
    tableWithClass(list, 'examined'),
    'tr',
    'data-silo-item-id',
    `examined-${attack}`,
  );
  const examinedText = textOf(examinedRow).replace(/\s+/g, ' ');
  assert.ok(examinedText.includes(`examined-author-${attack}`));
  assert.ok(examinedText.includes(`examined-reason-${attack}`));
  assert.ok(examinedText.includes(`examined-ext-${attack}`));
  assert.ok(examinedText.includes(`examined-body-${attack}`));

  const detailTable = tableWithClass(detail, 'targets');
  const targetRow = rowWithAttr(detailTable, 'tr', 'data-target-id', `target-${attack}`);
  assert.equal(cellText(targetRow, 'target-url'), `https://own.example/${attack}`);
  assert.ok(textOf(targetRow).includes(`reason-${attack}`));
  assert.ok(textOf(targetRow).includes(`error-${attack}`));
  assert.ok(textOf(targetRow).includes(`https://own.example/${attack}`));
  const hostileForm = resendForm(targetRow);
  assert.ok(hostileForm !== undefined);
  assert.equal(
    attributeOf(hostileForm, 'action'),
    `/admin/targets/${encodeURIComponent(`target-${attack}`)}/resend`,
  );
  assert.equal(formButtonLabel(hostileForm), 'Resend');
  const sourceLink = descendantElements(main(detail)).find(
    (element) =>
      element.tagName === 'a' &&
      attributeOf(element, 'href') === `/i/${encodeURIComponent(`opaque-${attack}`)}`,
  );
  assert.ok(sourceLink !== undefined, 'the hostile source-page id is percent-encoded in the href');
  const detailText = mainText(detail);
  assert.ok(detailText.includes(`body-${attack}`));
  assert.ok(detailText.includes(`permalink-${attack}`));
  assert.ok(detailText.includes(`link-${attack}`));
  assert.ok(detailText.includes(`role-${attack}`));
  assert.ok(detailText.includes(`https://public.example/${attack}`));
  assert.ok(
    elementsOfTag(detail, 'h1')[0] !== undefined &&
      textOf(elementsOfTag(detail, 'h1')[0] as HtmlElement).includes(`type-${attack}`),
  );
});
