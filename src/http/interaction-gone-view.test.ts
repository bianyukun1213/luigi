import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { InteractionRecord } from '../repository/interface.ts';
import type { AdminInteractionView } from './admin-views.ts';
import {
  NO_TARGETS_EXPLANATION,
  renderInteractionPage,
  renderInteractionsPage,
} from './admin-views.ts';
import type { HtmlElement } from '../fixtures/html-dom.ts';
import {
  attributeOf,
  descendantElements,
  elementsOf,
  elementsOfTag,
  hasClass,
  textOf,
} from '../fixtures/html-dom.ts';

/**
 * Ticket 23: the server-rendered admin views distinguish a gone interaction
 * from a targetless one waiting for its first target, and never show the
 * waiting wording for a gone interaction.
 */

const GONE_EXPLANATION =
  'Gone: the silo subject was deleted before any source page was created.';

function interaction(id: string, overrides: Partial<InteractionRecord> = {}): InteractionRecord {
  return {
    id,
    siloAccountId: 'account-1',
    siloItemId: `${id}-item`,
    type: 'mention-of',
    authorIdentity: '@bob@fake.example',
    avatarVersion: 0,
    body: 'A recorded interaction with no source page.',
    siloPermalink: 'https://fake.example/@bob/1',
    publishedAt: new Date('2026-01-01T00:00:00.000Z'),
    links: [],
    contentHash: `hash-${id}`,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function view(record: InteractionRecord): AdminInteractionView {
  return {
    interaction: record,
    extensionId: 'fake',
    extensionName: 'Fake Application',
    accountIdentity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    targets: [],
  };
}

function row(html: string, interactionId: string): HtmlElement {
  const found = elementsOf(html).find(
    (element) =>
      element.tagName === 'tr' &&
      hasClass(element, 'interaction') &&
      attributeOf(element, 'data-interaction-id') === interactionId,
  );
  assert.ok(found !== undefined, `the row for ${interactionId} is rendered`);
  return found;
}

function rowText(element: HtmlElement): string {
  return textOf(element).replace(/\s+/g, ' ').trim();
}

function mainText(html: string): string {
  const main = elementsOfTag(html, 'main')[0];
  assert.ok(main !== undefined, 'the page has a main region');
  return textOf(main).replace(/\s+/g, ' ').trim();
}

test('the all-interactions list shows gone with explicit deleted-before-page wording and keeps the waiting wording for targetless interactions', () => {
  const gone = interaction('gone-1', {
    goneAt: new Date('2026-01-02T00:00:00.000Z'),
  });
  const waiting = interaction('waiting-1');
  const html = renderInteractionsPage([view(gone), view(waiting)], [], '/admin', 'all');

  const goneRow = row(html, 'gone-1');
  assert.ok(rowText(goneRow).includes(GONE_EXPLANATION), 'the gone row uses explicit gone wording');
  assert.equal(
    rowText(goneRow).includes(NO_TARGETS_EXPLANATION),
    false,
    'a gone row never uses the targetless waiting wording',
  );
  assert.ok(
    descendantElements(goneRow).some(
      (element) =>
        element.tagName === 'a' &&
        attributeOf(element, 'href') === '/admin/interactions/gone-1',
    ),
    'the gone detail stays reachable',
  );

  const waitingRow = row(html, 'waiting-1');
  assert.ok(rowText(waitingRow).includes(NO_TARGETS_EXPLANATION));
  assert.equal(rowText(waitingRow).includes(GONE_EXPLANATION), false);
});

test('a gone interaction detail shows the gone state and no source page instead of the waiting wording', () => {
  const gone = interaction('gone-1', {
    goneAt: new Date('2026-01-02T00:00:00.000Z'),
  });
  const html = renderInteractionPage(view(gone), '/admin');
  const text = mainText(html);

  assert.ok(text.includes(GONE_EXPLANATION), 'the detail explains that the subject was gone before a page');
  assert.equal(
    text.includes(NO_TARGETS_EXPLANATION),
    false,
    'gone detail never uses the targetless waiting wording',
  );
  assert.ok(text.includes('No source page has been minted for this item.'));
  assert.equal(text.includes('Source page:'), false);
  assert.equal(
    elementsOf(html).some((element) => attributeOf(element, 'data-interaction-id') !== undefined),
    false,
    'the detail is not a list row',
  );
  assert.ok(text.includes('gone-1-item'), 'the stored silo metadata is still shown');
  assert.ok(text.includes('@bob@fake.example'), 'the stored author is still shown');

  const waiting = renderInteractionPage(view(interaction('waiting-1')), '/admin');
  assert.ok(mainText(waiting).includes(NO_TARGETS_EXPLANATION));
  assert.equal(mainText(waiting).includes(GONE_EXPLANATION), false);
});

test('an empty default Interactions view says no own-site interactions are recorded while the examined table stays visible', () => {
  const html = renderInteractionsPage([], [], '/admin', 'default');
  const text = mainText(html);
  assert.ok(text.includes('No own-site interactions have been recorded yet.'));
  assert.equal(
    text.includes('No interactions have been recorded yet.'),
    false,
    'the default empty state never claims that no interactions were recorded at all',
  );
  assert.ok(
    elementsOfTag(html, 'h2').some((heading) => textOf(heading).trim() === 'Examined without a Webmention'),
  );
});

test('an empty all-interactions view says no interactions have been recorded', () => {
  const html = renderInteractionsPage([], [], '/admin', 'all');
  const text = mainText(html);
  assert.ok(text.includes('No interactions have been recorded yet.'));
  assert.equal(text.includes('No own-site interactions have been recorded yet.'), false);
});
