import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mf2 } from 'microformats-parser';

import type { InteractionType } from './interaction-types.ts';
import { INTERACTION_TYPES } from './interaction-types.ts';
import { renderSourcePage, type SourcePageView } from './source-page.ts';

const SOURCE_URL = 'https://luigi.example/i/7fK2pQ9vLmZ0aB1cD3eF4g';

function view(overrides: Partial<SourcePageView> = {}): SourcePageView {
  return {
    sourceUrl: SOURCE_URL,
    kind: 'in-reply-to',
    body: 'What a lovely post.',
    authorIdentity: '@bob@fake.example',
    publishedAt: new Date('2026-02-03T04:05:06.000Z'),
    targetUrls: ['https://own.example/post/1'],
    state: 'live',
    ...overrides,
  };
}

function propertiesOf(html: string): Record<string, unknown> {
  const parsed = mf2(html, { baseUrl: SOURCE_URL });
  const item = parsed.items[0];
  assert.ok(item !== undefined, 'the page carries an h-entry');
  assert.deepEqual(item.type, ['h-entry']);
  return item.properties;
}

test('each interaction type renders as its matching microformats2 property', () => {
  const expected: Readonly<Record<InteractionType, string>> = {
    'in-reply-to': 'in-reply-to',
    'like-of': 'like-of',
    'repost-of': 'repost-of',
    'bookmark-of': 'bookmark-of',
    'mention-of': 'mention-of',
    rsvp: 'rsvp',
  };

  for (const type of INTERACTION_TYPES) {
    const properties = propertiesOf(
      renderSourcePage(view({ kind: type, targetUrls: ['https://own.example/post/1'] })),
    );

    assert.deepEqual(
      properties[expected[type]],
      ['https://own.example/post/1'],
      `${type} renders as ${expected[type]}`,
    );
  }
});

test('the page links every target, the second as a mention', () => {
  const properties = propertiesOf(
    renderSourcePage(
      view({
        kind: 'like-of',
        targetUrls: ['https://own.example/liked', 'https://own.example/also-mentioned'],
      }),
    ),
  );

  assert.deepEqual(properties['like-of'], ['https://own.example/liked']);
  assert.deepEqual(properties['mention-of'], ['https://own.example/also-mentioned']);
});

test('a target URL reaches the page exactly as it was computed', () => {
  // Every one of these is a URL a receiver must be able to verify byte for byte:
  // an @ in a path, a percent-escape, a plus, an ampersand, a fragment, a non
  // ASCII path, and a query that looks like an escape.
  const awkward = [
    'https://own.example/@alice/post',
    'https://own.example/post%20with%20spaces',
    'https://own.example/a?x=1&y=%20+2',
    'https://own.example/a?x=1&y=2#frag',
    'https://own.example/über/post',
    'https://own.example/a?x=%2540',
  ];

  for (const target of awkward) {
    const html = renderSourcePage(view({ targetUrls: [target] }));
    // Twice over: the attribute reads as the URL, and a parser resolves it to
    // the same URL.
    assert.ok(html.includes(`href="${target.replace(/&/g, '&amp;')}"`), `raw href for ${target}`);
    assert.deepEqual(propertiesOf(html)['in-reply-to'], [target], `parsed href for ${target}`);
  }
});

test('the body is text, so nothing a silo sends becomes markup on the page', () => {
  const html = renderSourcePage(view({ body: '<script>alert(1)</script> <b>bold</b>' }));

  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('&lt;b&gt;bold&lt;/b&gt;'));
});

test('an interaction with no target still renders, naming no page', () => {
  const html = renderSourcePage(view({ targetUrls: [] }));

  assert.equal(propertiesOf(html)['in-reply-to'], undefined);
  assert.ok(html.includes('h-entry'));
});

test('a tombstoned page reports gone and links no target', () => {
  const html = renderSourcePage(view({ state: 'tombstone' }));
  const properties = propertiesOf(html);

  assert.equal(properties['in-reply-to'], undefined);
  assert.match(html, /deleted on the application/);
  assert.ok(!html.includes('href="https://own.example/post/1"'));
});

test('the page renders at its own URL and links back to the silo', () => {
  const html = renderSourcePage(view({ siloUrl: 'https://fake.example/@bob/123' }));
  const properties = propertiesOf(html);

  assert.deepEqual(properties.url, [SOURCE_URL]);
  assert.ok(html.includes('href="https://fake.example/@bob/123"'));
});
