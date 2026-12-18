import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mf2 } from 'microformats-parser';

import type { InteractionType } from './interaction-types.ts';
import { INTERACTION_TYPES } from './interaction-types.ts';
import { renderSourcePage, sourcePageEtag, type SourcePageView } from './source-page.ts';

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

/** The nested h-card the microformats parser finds in the author property. */
function authorPropertiesOf(html: string): Record<string, unknown[]> {
  const parsed = mf2(html, { baseUrl: SOURCE_URL });
  const item = parsed.items[0];
  assert.ok(item !== undefined);
  const author = item.properties.author?.[0] as
    | { type?: unknown; properties?: Record<string, unknown[]> }
    | undefined;
  assert.ok(author !== undefined && author.properties !== undefined, 'the author is a nested h-card');
  assert.deepEqual(author.type, ['h-card']);
  return author.properties;
}

function titleOf(html: string): string {
  const match = /<title>([\s\S]*?)<\/title>/.exec(html);
  assert.ok(match !== null, 'the page has a title');
  return match[1] ?? '';
}

test('an author profile renders as p-name, p-nickname and a linked u-url in the h-card', () => {
  const html = renderSourcePage(
    view({
      authorDisplayName: 'Bob B.',
      authorHandle: '@bob@fake.example',
      authorProfileUrl: 'https://fake.example/@bob',
    }),
  );
  const author = authorPropertiesOf(html);

  assert.deepEqual(author.name, ['Bob B.']);
  assert.deepEqual(author.nickname, ['@bob@fake.example']);
  assert.deepEqual(author.url, ['https://fake.example/@bob']);
  assert.match(
    html,
    /<p class="p-author h-card"><a class="u-url p-name" href="https:\/\/fake\.example\/@bob">Bob B\.<\/a>/,
  );
});

test('the visible author falls back through display name, handle, then identity', () => {
  const identityOnly = renderSourcePage(
    view({ authorDisplayName: '   ', authorHandle: '', authorProfileUrl: '' }),
  );
  assert.deepEqual(authorPropertiesOf(identityOnly).name, ['@bob@fake.example']);

  const handleOnly = renderSourcePage(view({ authorHandle: '  @bob@fake.example  ' }));
  assert.deepEqual(authorPropertiesOf(handleOnly).name, ['@bob@fake.example']);
  assert.equal(authorPropertiesOf(handleOnly).nickname, undefined, 'the name is not repeated');

  const named = renderSourcePage(
    view({ authorDisplayName: '  Bob  ', authorHandle: '  @bob@fake.example  ' }),
  );
  assert.deepEqual(authorPropertiesOf(named).name, ['Bob']);
  assert.deepEqual(authorPropertiesOf(named).nickname, ['@bob@fake.example']);
  assert.deepEqual(authorPropertiesOf(named).url, undefined, 'a name alone is plain text');
});

test('a handle equal to the display name is omitted', () => {
  const html = renderSourcePage(view({ authorDisplayName: 'Bob', authorHandle: '  Bob  ' }));

  assert.deepEqual(authorPropertiesOf(html).name, ['Bob']);
  assert.equal(authorPropertiesOf(html).nickname, undefined);
  assert.equal(html.includes('p-nickname'), false);
});

test('only an absolute http(s) profile URL makes the name a link', () => {
  for (const profileUrl of [
    'javascript:alert(1)',
    'ftp://fake.example/@bob',
    '/@bob',
    'not a url',
    '',
    '   ',
  ]) {
    const html = renderSourcePage(
      view({ authorDisplayName: 'Bob', authorProfileUrl: profileUrl }),
    );
    const author = authorPropertiesOf(html);
    assert.deepEqual(author.name, ['Bob']);
    assert.equal(author.url, undefined, `${profileUrl} is ignored`);
    assert.equal(html.includes('href="javascript:'), false);
    assert.match(html, /<span class="p-name">Bob<\/span>/);
  }

  for (const profileUrl of ['http://fake.example/@bob', 'https://fake.example/@bob']) {
    const author = authorPropertiesOf(
      renderSourcePage(view({ authorDisplayName: 'Bob', authorProfileUrl: profileUrl })),
    );
    assert.deepEqual(author.url, [profileUrl]);
  }
});

test('profile values are escaped as text and attributes and never become markup', () => {
  const name = `<script>alert("x")</script> & 'friends'`;
  const handle = `<b>@bob</b> & "co"`;
  const profileUrl = 'https://fake.example/@bob?x=1&y=2';
  const html = renderSourcePage(
    view({
      authorDisplayName: name,
      authorHandle: handle,
      authorProfileUrl: profileUrl,
    }),
  );

  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('<b>@bob</b>'), false);
  assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;friends&#39;'));
  assert.ok(html.includes('&lt;b&gt;@bob&lt;/b&gt; &amp; &quot;co&quot;'));
  assert.ok(html.includes('href="https://fake.example/@bob?x=1&amp;y=2"'));
  assert.ok(titleOf(html).includes('&lt;script&gt;'), 'the title is escaped too');

  const author = authorPropertiesOf(html);
  assert.deepEqual(author.name, [name]);
  assert.deepEqual(author.nickname, [handle]);
  assert.deepEqual(author.url, [profileUrl]);
});

test('live and tombstoned titles use the same visible-name fallback', () => {
  assert.equal(
    titleOf(renderSourcePage(view({ authorDisplayName: 'Bob' }))),
    'Interaction from Bob',
  );
  assert.equal(
    titleOf(renderSourcePage(view({ authorDisplayName: 'Bob', authorHandle: '@bob' }))),
    'Interaction from Bob',
  );
  assert.equal(
    titleOf(renderSourcePage(view({ authorDisplayName: '  ', authorHandle: '@bob' }))),
    'Interaction from @bob',
  );
  assert.equal(titleOf(renderSourcePage(view())), 'Interaction from @bob@fake.example');

  const tombstone = renderSourcePage(
    view({ state: 'tombstone', authorDisplayName: 'Bob', authorHandle: '@bob' }),
  );
  assert.equal(titleOf(tombstone), 'Interaction from Bob (deleted)');
  assert.deepEqual(authorPropertiesOf(tombstone).name, ['Bob']);
  assert.ok(tombstone.includes('was deleted on the application'));
  assert.equal(tombstone.includes('href="https://own.example/post/1"'), false);
});

test('a profile change produces a different ETag over the exact rendered bytes', () => {
  const original = renderSourcePage(view());
  const renamed = renderSourcePage(view({ authorDisplayName: 'Bob' }));
  const renamedAgain = renderSourcePage(view({ authorDisplayName: 'Bobby' }));
  const relinked = renderSourcePage(
    view({ authorDisplayName: 'Bobby', authorProfileUrl: 'https://fake.example/@bobby' }),
  );

  assert.notEqual(renamed, original);
  assert.notEqual(sourcePageEtag(renamed), sourcePageEtag(original));
  assert.notEqual(sourcePageEtag(renamedAgain), sourcePageEtag(renamed));
  assert.notEqual(sourcePageEtag(relinked), sourcePageEtag(renamedAgain));
  assert.equal(sourcePageEtag(renamedAgain), sourcePageEtag(renamedAgain));
});

test('exact target links and existing h-entry properties survive a profile', () => {
  const awkward = 'https://own.example/a?x=1&y=%20+2#frag';
  const html = renderSourcePage(
    view({
      authorDisplayName: 'Bob',
      authorHandle: '@bob',
      authorProfileUrl: 'https://fake.example/@bob',
      targetUrls: [awkward],
      siloUrl: 'https://fake.example/@bob/123',
    }),
  );
  const properties = propertiesOf(html);

  assert.deepEqual(properties['in-reply-to'], [awkward]);
  assert.deepEqual(properties.url, [SOURCE_URL]);
  assert.deepEqual(properties.published, ['2026-02-03T04:05:06.000Z']);
  assert.ok(html.includes('<div class="e-content">What a lovely post.</div>'));
  assert.ok(html.includes(`href="${awkward.replace(/&/g, '&amp;')}"`));
});

test('a stored avatar URL renders as img.u-photo inside the author h-card alongside the profile text', () => {
  const html = renderSourcePage(
    view({
      authorDisplayName: 'Bob B.',
      authorHandle: '@bob@fake.example',
      authorProfileUrl: 'https://fake.example/@bob',
      authorAvatarUrl: 'https://avatars.example.com/avatars/abc123.jpg',
    }),
  );
  const author = authorPropertiesOf(html);
  assert.deepEqual(author['photo'], ['https://avatars.example.com/avatars/abc123.jpg']);
  assert.deepEqual(author['name'], ['Bob B.']);
  assert.deepEqual(author['nickname'], ['@bob@fake.example']);
  assert.deepEqual(author['url'], ['https://fake.example/@bob']);
  assert.ok(
    html.includes(
      '<p class="p-author h-card"><a class="u-url p-name" href="https://fake.example/@bob"><img class="u-photo" src="https://avatars.example.com/avatars/abc123.jpg" alt=""> Bob B.</a>',
    ),
    'both the avatar and the name are inside the profile link',
  );
  assert.equal(propertiesOf(html)['photo'], undefined, 'u-photo belongs to the nested h-card');
});

test('an avatar without a valid profile URL stays unlinked beside the plain p-name', () => {
  const html = renderSourcePage(
    view({
      authorDisplayName: 'Bob',
      authorHandle: '@bob@fake.example',
      authorAvatarUrl: 'https://avatars.example.com/a.jpg',
    }),
  );
  const author = authorPropertiesOf(html);
  assert.deepEqual(author.photo, ['https://avatars.example.com/a.jpg']);
  assert.deepEqual(author.name, ['Bob']);
  assert.deepEqual(author.nickname, ['@bob@fake.example']);
  assert.equal(author.url, undefined);
  assert.ok(
    html.includes(
      '<p class="p-author h-card"><img class="u-photo" src="https://avatars.example.com/a.jpg" alt=""> <span class="p-name">Bob</span>',
    ),
  );
  assert.equal(html.includes('<a class="u-url p-name"'), false);

  for (const authorProfileUrl of ['javascript:alert(1)', '/@bob', 'not a url']) {
    const unlinked = renderSourcePage(
      view({
        authorDisplayName: 'Bob',
        authorProfileUrl,
        authorAvatarUrl: 'https://avatars.example.com/a.jpg',
      }),
    );
    const parsed = authorPropertiesOf(unlinked);
    assert.deepEqual(parsed.photo, ['https://avatars.example.com/a.jpg']);
    assert.deepEqual(parsed.name, ['Bob']);
    assert.equal(parsed.url, undefined);
  }
});

test('a linked avatar and name are escaped as text and attributes and still parse as the exact values', () => {
  const name = 'Bob "quote" <img src=x onerror=alert(1)> & friends';
  const profileUrl = 'https://fake.example/@bob?x=1&y=2';
  const avatarUrl = 'https://avatars.example.com/a.jpg?x=1&y="quoted"';
  const html = renderSourcePage(
    view({
      authorDisplayName: name,
      authorProfileUrl: profileUrl,
      authorAvatarUrl: avatarUrl,
    }),
  );

  assert.equal(html.includes('<img src=x'), false);
  assert.equal(html.includes('onerror=alert(1)>'), false);
  assert.ok(html.includes('href="https://fake.example/@bob?x=1&amp;y=2"'));
  assert.ok(html.includes('src="https://avatars.example.com/a.jpg?x=1&amp;y=&quot;quoted&quot;"'));
  assert.match(
    html,
    /<a class="u-url p-name" href="https:\/\/fake\.example\/@bob\?x=1&amp;y=2"><img class="u-photo" src="https:\/\/avatars\.example\.com\/a\.jpg\?x=1&amp;y=&quot;quoted&quot;" alt=""> /,
  );

  const author = authorPropertiesOf(html);
  assert.deepEqual(author.name, [name]);
  assert.deepEqual(author.url, [profileUrl]);
  assert.deepEqual(author.photo, [avatarUrl]);
});

test('an absent, empty, or non-http(s) avatar URL renders no image element', () => {
  const withoutAvatar = renderSourcePage(view({ authorDisplayName: 'Bob' }));
  assert.equal(withoutAvatar.includes('<img'), false);
  assert.equal(withoutAvatar.includes('u-photo'), false);
  for (const authorAvatarUrl of ['', '   ', 'javascript:alert(1)', 'data:image/png;base64,AAAA', '/relative.jpg']) {
    const html = renderSourcePage(view({ authorDisplayName: 'Bob', authorAvatarUrl }));
    assert.equal(html.includes('<img'), false, JSON.stringify(authorAvatarUrl));
    assert.equal(html.includes('u-photo'), false, JSON.stringify(authorAvatarUrl));
    assert.equal(html, withoutAvatar, 'an unusable avatar leaves the page byte-identical');
  }
});

test('avatar URLs are escaped as attribute values and survive a tombstone with the author card', () => {
  const awkward = 'https://avatars.example.com/a.jpg?x=1&y="quoted"';
  const html = renderSourcePage(
    view({ authorDisplayName: 'Bob', authorAvatarUrl: awkward, state: 'tombstone' }),
  );
  assert.ok(html.includes('src="https://avatars.example.com/a.jpg?x=1&amp;y=&quot;quoted&quot;"'));
  assert.equal(html.includes('src="https://avatars.example.com/a.jpg?x=1&y="quoted""'), false);
  assert.deepEqual(authorPropertiesOf(html)['photo'], [awkward]);
  assert.equal(titleOf(html), 'Interaction from Bob (deleted)');
  assert.ok(html.includes('was deleted on the application'));
});

test('adding an avatar changes the ETag over the exact rendered bytes', () => {
  const before = renderSourcePage(view({ authorDisplayName: 'Bob' }));
  const after = renderSourcePage(
    view({ authorDisplayName: 'Bob', authorAvatarUrl: 'https://avatars.example.com/a.jpg' }),
  );
  assert.notEqual(sourcePageEtag(before), sourcePageEtag(after));
  assert.equal(sourcePageEtag(after), sourcePageEtag(after));
});
