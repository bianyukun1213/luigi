import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseFeedDocument } from '../../src/crawler/feed-parser.ts';
import { WorkerFeedParser } from '../../src/crawler/worker-feed-parser.ts';

/**
 * Ticket 04: Atom and RSS documents are parsed with fast-xml-parser.
 *
 * These fixtures are observed at the pure parser seam: one feed document in,
 * one `ParsedFeedDocument` out, with literal expected entries, links and
 * timestamps.
 */

test('malformed XML yields an empty usable document', () => {
  const result = parseFeedDocument({
    url: 'https://own.example/feed.xml',
    contentType: 'application/rss+xml',
    body:
      '<?xml version="1.0"?>' +
      '<rss version="2.0"><channel>' +
      '<item><title>Broken</title><link>https://own.example/posts/broken</link></item>' +
      '</channel></wrong>',
  });

  assert.deepEqual(result, { feedUrls: [], entries: [], syndicationUrls: [] });
});

test('a prefixed Atom feed keeps alternate-first own-site URLs, id fallback, CDATA, entities and timestamps', () => {
  const body = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<atom:feed xmlns:atom="http://www.w3.org/2005/Atom">',
    '  <atom:title>Blog &amp; notes</atom:title>',
    '  <atom:link rel="next" href="/blog/atom.xml?page=2&amp;size=10"/>',
    '  <atom:entry>',
    '    <atom:id>tag:own.example,2026:post-1</atom:id>',
    '    <atom:title><![CDATA[Post <one> &amp; more]]></atom:title>',
    '    <atom:link rel="syndication" href="https://silo.example/copy/1"/>',
    '    <atom:link rel="alternate" href="posts/one?utm=1&amp;x=&#50;"/>',
    '    <atom:link rel="alternate" href="https://own.example/blog/posts/ignored-second-alternate"/>',
    '    <atom:syndication><![CDATA[https://silo.example/copy/2?a=1&b=2]]></atom:syndication>',
    '    <atom:updated>2026-01-05T00:00:00Z</atom:updated>',
    '    <atom:published>2026-01-01T00:00:00Z</atom:published>',
    '  </atom:entry>',
    '  <atom:entry>',
    '    <atom:id>posts/two</atom:id>',
    '    <atom:link href="posts/two-empty-rel"/>',
    '    <atom:link rel="alternate" href="posts/two-alternate"/>',
    '    <atom:published><![CDATA[2026-01-04T00:00:00Z]]></atom:published>',
    '  </atom:entry>',
    '  <atom:entry>',
    '    <atom:id>00&#49;23</atom:id>',
    '    <atom:updated>2026-01-03T00:00:00Z</atom:updated>',
    '  </atom:entry>',
    '</atom:feed>',
  ].join('\n');

  const result = parseFeedDocument({
    url: 'https://own.example/blog/feed.xml',
    contentType: 'application/atom+xml',
    body,
  });

  assert.deepEqual(result, {
    feedUrls: [],
    entries: [
      {
        ownSiteUrl: 'https://own.example/blog/posts/one?utm=1&x=2',
        syndicationUrls: [
          'https://silo.example/copy/1',
          'https://silo.example/copy/2?a=1&b=2',
        ],
        updatedAt: '2026-01-05T00:00:00Z',
        publishedAt: '2026-01-01T00:00:00Z',
      },
      {
        ownSiteUrl: 'https://own.example/blog/posts/two-empty-rel',
        syndicationUrls: [],
        publishedAt: '2026-01-04T00:00:00Z',
      },
      {
        ownSiteUrl: 'https://own.example/blog/00123',
        syndicationUrls: [],
        updatedAt: '2026-01-03T00:00:00Z',
      },
    ],
    syndicationUrls: [
      'https://silo.example/copy/1',
      'https://silo.example/copy/2?a=1&b=2',
    ],
    nextPageUrl: 'https://own.example/blog/atom.xml?page=2&size=10',
  });
});

test('a namespace-prefixed Atom feed without an XML declaration is still recognized as XML', () => {
  const result = parseFeedDocument({
    url: 'https://own.example/blog/feed.xml',
    body:
      '<atom:feed xmlns:atom="http://www.w3.org/2005/Atom">' +
      '<atom:entry><id>posts/prefixed-root</id></atom:entry>' +
      '</atom:feed>',
  });

  assert.deepEqual(result, {
    feedUrls: [],
    entries: [{ ownSiteUrl: 'https://own.example/blog/posts/prefixed-root', syndicationUrls: [] }],
    syndicationUrls: [],
  });
});

test('leading whitespace and a BOM before the XML declaration still produce entries', () => {
  const atom = parseFeedDocument({
    url: 'https://own.example/blog/feed.xml',
    body:
      '\uFEFF\r\n  <?xml version="1.0" encoding="utf-8"?>\n' +
      '<atom:feed xmlns:atom="http://www.w3.org/2005/Atom">' +
      '<atom:entry><atom:link rel="alternate" href="/blog/posts/after-whitespace"/>' +
      '<atom:updated>2026-02-02T00:00:00Z</atom:updated></atom:entry>' +
      '</atom:feed>',
  });

  assert.deepEqual(atom, {
    feedUrls: [],
    entries: [
      {
        ownSiteUrl: 'https://own.example/blog/posts/after-whitespace',
        syndicationUrls: [],
        updatedAt: '2026-02-02T00:00:00Z',
      },
    ],
    syndicationUrls: [],
  });

  const rss = parseFeedDocument({
    url: 'https://own.example/feed.xml',
    body:
      '\r\n\t<?xml version="1.0"?>\r\n' +
      '<rss version="2.0"><channel>' +
      '<item><link>https://own.example/posts/after-leading-whitespace</link>' +
      '<pubDate>2026-02-03T00:00:00Z</pubDate></item>' +
      '</channel></rss>',
  });

  assert.deepEqual(rss, {
    feedUrls: [],
    entries: [
      {
        ownSiteUrl: 'https://own.example/posts/after-leading-whitespace',
        syndicationUrls: [],
        publishedAt: '2026-02-03T00:00:00Z',
      },
    ],
    syndicationUrls: [],
  });

  const bomAfterWhitespace = parseFeedDocument({
    url: 'https://own.example/feed.xml',
    body:
      '\r\n\uFEFF<?xml version="1.0"?>' +
      '<rss version="2.0"><channel>' +
      '<item><link>https://own.example/posts/after-leading-space-bom</link></item>' +
      '</channel></rss>',
  });

  assert.deepEqual(bomAfterWhitespace, {
    feedUrls: [],
    entries: [
      {
        ownSiteUrl: 'https://own.example/posts/after-leading-space-bom',
        syndicationUrls: [],
      },
    ],
    syndicationUrls: [],
  });
});

test('a single Atom entry is still a one-item list', () => {
  const result = parseFeedDocument({
    url: 'https://own.example/blog/feed.xml',
    contentType: 'application/atom+xml',
    body:
      '<?xml version="1.0"?>' +
      '<feed xmlns="http://www.w3.org/2005/Atom">' +
      '<entry><id>https://own.example/posts/only</id></entry>' +
      '</feed>',
  });

  assert.deepEqual(result, {
    feedUrls: [],
    entries: [{ ownSiteUrl: 'https://own.example/posts/only', syndicationUrls: [] }],
    syndicationUrls: [],
  });
});

test('an RSS feed keeps link text/href alternates, guid isPermaLink rules, syndication links and timestamp precedence', () => {
  const body = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">',
    '  <channel>',
    '    <title>Posts &amp; updates</title>',
    '    <atom:link rel="next" href="rss.xml?page=2&amp;size=2"/>',
    '    <item>',
    '      <title><![CDATA[First & <b>one</b>]]></title>',
    '      <link>posts/rss-one?a=1&amp;b=&#50;</link>',
    '      <guid isPermaLink="false">https://silo.example/guid-is-not-a-link</guid>',
    '      <link rel="syndication" href="https://silo.example/copy/1"/>',
    '      <syndication>https://silo.example/copy/2?from=rss&amp;x=&#51;</syndication>',
    '      <syndication><![CDATA[https://silo.example/copy/2?from=rss&x=3]]></syndication>',
    '      <syndication><![CDATA[https://silo.example/copy/3?from=rss&raw=1]]></syndication>',
    '      <pubDate>Fri, 02 Jan 2026 00:00:00 GMT</pubDate>',
    '      <dc:date>2026-01-09T00:00:00Z</dc:date>',
    '      <updated>2026-01-06T00:00:00Z</updated>',
    '    </item>',
    '    <item>',
    '      <title>Second</title>',
    '      <link rel="alternate" href="posts/rss-two"/>',
    '      <link rel="alternate" href="posts/rss-two-ignored"/>',
    '      <link rel="syndication" href="https://silo.example/copy/4"/>',
    '      <published>2026-01-04T00:00:00Z</published>',
    '      <dc:date>2026-01-08T00:00:00Z</dc:date>',
    '    </item>',
    '    <item>',
    '      <link rel="alternate" href="posts/rss-date"/>',
    '      <dc:date>2026-01-03T00:00:00Z</dc:date>',
    '    </item>',
    '    <item>',
    '      <guid isPermaLink="false">https://silo.example/guid-is-not-a-link</guid>',
    '      <link rel="syndication" href="https://silo.example/orphan"/>',
    '      <pubDate>2026-01-10T00:00:00Z</pubDate>',
    '    </item>',
    '    <item>',
    '      <guid><![CDATA[posts/rss-guid-cdata?a=1&b=2]]></guid>',
    '    </item>',
    '    <item>',
    '      <guid isPermaLink="true">posts/rss-guid-true</guid>',
    '      <updated>2026-01-07T00:00:00Z</updated>',
    '    </item>',
    '  </channel>',
    '</rss>',
  ].join('\n');

  const result = parseFeedDocument({
    url: 'https://own.example/blog/feed.xml',
    contentType: 'application/rss+xml; charset=utf-8',
    body,
  });

  assert.deepEqual(result, {
    feedUrls: [],
    entries: [
      {
        ownSiteUrl: 'https://own.example/blog/posts/rss-guid-true',
        syndicationUrls: [],
        updatedAt: '2026-01-07T00:00:00Z',
      },
      {
        ownSiteUrl: 'https://own.example/blog/posts/rss-one?a=1&b=2',
        syndicationUrls: [
          'https://silo.example/copy/1',
          'https://silo.example/copy/2?from=rss&x=3',
          'https://silo.example/copy/3?from=rss&raw=1',
        ],
        updatedAt: '2026-01-06T00:00:00Z',
        publishedAt: 'Fri, 02 Jan 2026 00:00:00 GMT',
      },
      {
        ownSiteUrl: 'https://own.example/blog/posts/rss-two',
        syndicationUrls: ['https://silo.example/copy/4'],
        publishedAt: '2026-01-04T00:00:00Z',
      },
      {
        ownSiteUrl: 'https://own.example/blog/posts/rss-date',
        syndicationUrls: [],
        publishedAt: '2026-01-03T00:00:00Z',
      },
      {
        ownSiteUrl: 'https://own.example/blog/posts/rss-guid-cdata?a=1&b=2',
        syndicationUrls: [],
      },
    ],
    syndicationUrls: [
      'https://silo.example/copy/1',
      'https://silo.example/copy/2?from=rss&x=3',
      'https://silo.example/copy/3?from=rss&raw=1',
      'https://silo.example/copy/4',
    ],
    nextPageUrl: 'https://own.example/blog/rss.xml?page=2&size=2',
  });
});

test('XML pagination prefers a feed/channel next link and otherwise uses the HTTP Link header', () => {
  const documentDriven = parseFeedDocument({
    url: 'https://own.example/blog/feed.xml',
    contentType: 'application/rss+xml',
    linkHeader: '<https://other.example/header-next>; rel="next"',
    body:
      '<?xml version="1.0"?><rss version="2.0"><channel>' +
      '<link rel="next" href="/blog/rss-page-2#older"/>' +
      '<item><link>posts/one</link>' +
      '<link rel="next" href="https://own.example/posts/entry-next"/>' +
      '</item>' +
      '</channel></rss>',
  });

  assert.deepEqual(documentDriven, {
    feedUrls: [],
    entries: [{ ownSiteUrl: 'https://own.example/blog/posts/one', syndicationUrls: [] }],
    syndicationUrls: [],
    nextPageUrl: 'https://own.example/blog/rss-page-2',
  });

  const headerDriven = parseFeedDocument({
    url: 'https://own.example/blog/feed.xml',
    contentType: 'application/atom+xml',
    linkHeader: '<https://own.example/previous>; rel="prev", </blog/atom-page-2#older>; rel="next"',
    body:
      '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">' +
      '<entry><link rel="alternate" href="posts/two"/>' +
      '<link rel="next" href="https://own.example/posts/entry-next"/>' +
      '</entry></feed>',
  });

  assert.deepEqual(headerDriven, {
    feedUrls: [],
    entries: [{ ownSiteUrl: 'https://own.example/blog/posts/two', syndicationUrls: [] }],
    syndicationUrls: [],
    nextPageUrl: 'https://own.example/blog/atom-page-2',
  });
});

test('a feed-level next link after entries still paginates while entry next links are ignored', () => {
  const result = parseFeedDocument({
    url: 'https://own.example/blog/feed.xml',
    contentType: 'application/atom+xml',
    body:
      '<?xml version="1.0"?>' +
      '<feed xmlns="http://www.w3.org/2005/Atom">' +
      '<entry><link rel="alternate" href="/blog/posts/one"/>' +
      '<link rel="next" href="https://own.example/posts/entry-next"/></entry>' +
      '<link rel="next" href="/blog/feed.xml?page=2#older"/>' +
      '</feed>',
  });

  assert.deepEqual(result, {
    feedUrls: [],
    entries: [
      { ownSiteUrl: 'https://own.example/blog/posts/one', syndicationUrls: [] },
    ],
    syndicationUrls: [],
    nextPageUrl: 'https://own.example/blog/feed.xml?page=2',
  });
});

test('XML entries merge by own-site URL, keep first occurrence order on timestamp ties, and sort newest first', () => {
  const body = [
    '<?xml version="1.0"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    '  <entry>',
    '    <link rel="alternate" href="/posts/dup"/>',
    '    <link rel="alternate" href="/posts/dup"/>',
    '    <link rel="syndication" href="https://silo.example/s1"/>',
    '    <link rel="syndication" href="https://silo.example/s2"/>',
    '    <updated>2026-01-02T00:00:00Z</updated>',
    '    <published>2026-01-01T00:00:00Z</published>',
    '  </entry>',
    '  <entry>',
    '    <link rel="alternate" href="/posts/dup"/>',
    '    <syndication>https://silo.example/s2</syndication>',
    '    <syndication>https://silo.example/s3</syndication>',
    '    <updated>2026-01-03T00:00:00Z</updated>',
    '    <published>2025-12-31T00:00:00Z</published>',
    '  </entry>',
    '  <entry>',
    '    <link rel="alternate" href="/posts/tie-a"/>',
    '    <link rel="syndication" href="https://silo.example/s4"/>',
    '    <published>2026-01-05T00:00:00Z</published>',
    '  </entry>',
    '  <entry>',
    '    <link rel="alternate" href="/posts/tie-b"/>',
    '    <updated>2026-01-05T00:00:00Z</updated>',
    '  </entry>',
    '  <entry>',
    '    <link rel="alternate" href="/posts/no-time"/>',
    '    <syndication>https://silo.example/s5</syndication>',
    '  </entry>',
    '</feed>',
  ].join('\n');

  const result = parseFeedDocument({
    url: 'https://own.example/feed.xml',
    contentType: 'application/atom+xml',
    body,
  });

  assert.deepEqual(result, {
    feedUrls: [],
    entries: [
      {
        ownSiteUrl: 'https://own.example/posts/tie-a',
        syndicationUrls: ['https://silo.example/s4'],
        publishedAt: '2026-01-05T00:00:00Z',
      },
      {
        ownSiteUrl: 'https://own.example/posts/tie-b',
        syndicationUrls: [],
        updatedAt: '2026-01-05T00:00:00Z',
      },
      {
        ownSiteUrl: 'https://own.example/posts/dup',
        syndicationUrls: [
          'https://silo.example/s1',
          'https://silo.example/s2',
          'https://silo.example/s3',
        ],
        updatedAt: '2026-01-03T00:00:00Z',
        publishedAt: '2026-01-01T00:00:00Z',
      },
      {
        ownSiteUrl: 'https://own.example/posts/no-time',
        syndicationUrls: ['https://silo.example/s5'],
      },
    ],
    syndicationUrls: [
      'https://silo.example/s4',
      'https://silo.example/s1',
      'https://silo.example/s2',
      'https://silo.example/s3',
      'https://silo.example/s5',
    ],
  });
});

test('malformed or empty XML never throws and yields no usable entries', () => {
  const malformedBodies = [
    '<?xml version="1.0"?><rss version="2.0"><channel><item><link>https://own.example/posts/unclosed</link></item></channel>',
    '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><link href="https://own.example/posts/two"></entry></feed>',
    '\r\n<?xml version="1.0"?><rss version="2.0"><channel><item><link>https://own.example/posts/broken-leading</link></item></channel></wrong>',
    'this is not XML at all',
    '',
  ];

  for (const body of malformedBodies) {
    assert.deepEqual(
      parseFeedDocument({
        url: 'https://own.example/feed.xml',
        contentType: 'application/rss+xml',
        body,
      }),
      { feedUrls: [], entries: [], syndicationUrls: [] },
      `malformed body: ${JSON.stringify(body)}`,
    );
  }

  assert.deepEqual(
    parseFeedDocument({
      url: 'https://own.example/feed.xml',
      contentType: 'application/rss+xml',
      linkHeader: '</feed.xml?page=2>; rel="next"',
      body: '<?xml version="1.0"?><rss version="2.0"><channel><item><link>https://own.example/posts/broken</link></item></channel></wrong>',
    }),
    {
      feedUrls: [],
      entries: [],
      syndicationUrls: [],
      nextPageUrl: 'https://own.example/feed.xml?page=2',
    },
  );

  const emptyFeeds = [
    '<?xml version="1.0"?><rss version="2.0"><channel><title>No entries</title></channel></rss>',
    '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>No entries</title></feed>',
    '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"/>',
  ];

  for (const body of emptyFeeds) {
    assert.deepEqual(
      parseFeedDocument({
        url: 'https://own.example/feed.xml',
        contentType: 'application/atom+xml',
        body,
      }),
      { feedUrls: [], entries: [], syndicationUrls: [] },
      `empty feed: ${JSON.stringify(body)}`,
    );
  }
});

test('the parser worker returns XML results and resolves malformed XML to an empty document', async (t) => {
  const parser = new WorkerFeedParser();
  t.after(async () => {
    await parser.close();
  });

  assert.deepEqual(
    await parser.parse({
      url: 'https://own.example/blog/feed.xml',
      contentType: 'application/atom+xml',
      linkHeader: '</blog/feed.xml?page=2>; rel="next"',
      body:
        '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">' +
        '<entry><id>/blog/posts/worker</id>' +
        '<link rel="syndication" href="https://silo.example/worker"/>' +
        '<updated>2026-02-01T00:00:00Z</updated></entry></feed>',
    }),
    {
      feedUrls: [],
      entries: [
        {
          ownSiteUrl: 'https://own.example/blog/posts/worker',
          syndicationUrls: ['https://silo.example/worker'],
          updatedAt: '2026-02-01T00:00:00Z',
        },
      ],
      syndicationUrls: ['https://silo.example/worker'],
      nextPageUrl: 'https://own.example/blog/feed.xml?page=2',
    },
  );

  assert.deepEqual(
    await parser.parse({
      url: 'https://own.example/blog/feed.xml',
      contentType: 'application/rss+xml',
      body:
        '<?xml version="1.0"?><rss version="2.0"><channel>' +
        '<item><link>https://own.example/posts/broken</link></item>' +
        '</channel></wrong>',
    }),
    { feedUrls: [], entries: [], syndicationUrls: [] },
  );
});
