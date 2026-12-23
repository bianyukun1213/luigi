import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { LinkRef } from '../../src/extension/interface.ts';
import { computeTargets } from '../../src/core/targets.ts';

const OWN = new Set(['own.example', 'second.example']);

function link(url: string, role: LinkRef['role'] = 'mentioned'): LinkRef {
  return { url, role };
}

test('links that point only at other people sites produce no target', () => {
  const targets = computeTargets(
    [
      link('https://friend.example/post/1', 'reply-to'),
      link('https://elsewhere.example/2', 'in-body'),
    ],
    OWN,
  );

  assert.deepEqual(targets, []);
});

test('an own-site link produces exactly one target', () => {
  const targets = computeTargets([link('https://own.example/post/1', 'reply-to')], OWN);

  assert.deepEqual(targets, [{ url: 'https://own.example/post/1', role: 'reply-to' }]);
});

test('the same own-site URL reached through two links is one target', () => {
  const targets = computeTargets(
    [
      link('https://own.example/post/1', 'mentioned'),
      link('https://own.example/post/1', 'reply-to'),
      link('https://friend.example/post/2', 'mentioned'),
    ],
    OWN,
  );

  assert.equal(targets.length, 1);
  assert.equal(targets[0]?.url, 'https://own.example/post/1');
});

test('two distinct own-site URLs on different domains produce two targets', () => {
  const targets = computeTargets(
    [link('https://own.example/a', 'reply-to'), link('https://second.example/b', 'in-body')],
    OWN,
  );

  assert.deepEqual(
    targets.map((target) => target.url),
    ['https://own.example/a', 'https://second.example/b'],
  );
});

test('a subdomain of an own domain is not the user own site', () => {
  const targets = computeTargets([link('https://blog.own.example/post', 'reply-to')], OWN);

  assert.deepEqual(targets, []);
});

test('the target URL is handed through byte for byte', () => {
  // The prior art's defect was a URL-encoding quirk split between the core and
  // the silo module. Nothing here decodes, re-encodes, or re-parses the URL.
  const awkward = 'https://own.example/post/%40alice?x=1&y=%20+2#frag';
  const targets = computeTargets([link(awkward, 'reply-to')], OWN);

  assert.equal(targets[0]?.url, awkward);
});

test('a non-http scheme cannot be a target', () => {
  const targets = computeTargets(
    [link('mailto:alice@own.example', 'mentioned'), link('javascript:alert(1)', 'in-body')],
    OWN,
  );

  assert.deepEqual(targets, []);
});

test('the interaction subject comes first, whichever order the silo listed it in', () => {
  const targets = computeTargets(
    [
      link('https://own.example/a-mentioned', 'mentioned'),
      link('https://own.example/b-replied', 'reply-to'),
      link('https://own.example/c-quoted', 'quoted-post'),
    ],
    OWN,
  );

  assert.deepEqual(
    targets.map((target) => target.role),
    ['reply-to', 'quoted-post', 'mentioned'],
  );
});

test('a link wrapper expands to its link destination before own-site matching', () => {
  const wrapper = 'https://wrapper.example/go?to=https%3A%2F%2Fown.example%2Fposts%2F1';
  const destination = 'https://own.example/posts/1?x=1#frag';
  const targets = computeTargets([link(wrapper, 'reply-to')], OWN, {
    expandLinkUrl: (url) => (url === wrapper ? `  ${destination}  ` : null),
  });

  assert.deepEqual(targets, [{ url: destination, role: 'reply-to' }]);
});

test('a resolver returning null leaves the published URL as the candidate', () => {
  const targets = computeTargets([link('https://own.example/posts/1', 'reply-to')], OWN, {
    expandLinkUrl: () => null,
  });

  assert.deepEqual(targets, [{ url: 'https://own.example/posts/1', role: 'reply-to' }]);
});

test('a resolver returning an empty or whitespace-only string yields no candidate instead of falling back', () => {
  const published = 'https://own.example/posts/1';
  for (const empty of ['', '   ', '\n\t']) {
    assert.deepEqual(
      computeTargets([link(published, 'reply-to')], OWN, {
        expandLinkUrl: () => empty,
      }),
      [],
      JSON.stringify(empty),
    );
  }

  assert.deepEqual(
    computeTargets([link(published, 'reply-to')], OWN, { expandLinkUrl: () => null }),
    [{ url: published, role: 'reply-to' }],
    'a null return still falls back to the published URL',
  );
});

test('a wrapper whose destination is on a foreign site produces no target', () => {
  const wrapper = 'https://wrapper.example/go?to=https%3A%2F%2Ffriend.example%2Fposts%2F1';
  const targets = computeTargets([link(wrapper, 'reply-to')], OWN, {
    expandLinkUrl: () => 'https://friend.example/posts/1',
  });

  assert.deepEqual(targets, []);
});

test('wrappers and a plain link to the same destination dedupe under the existing role priority', () => {
  const destination = 'https://own.example/posts/1';
  const wrapperA = 'https://wrapper.example/go?to=https%3A%2F%2Fown.example%2Fposts%2F1&variant=a';
  const wrapperB = 'https://wrapper.example/go?to=https%3A%2F%2Fown.example%2Fposts%2F1&variant=b';
  const expandLinkUrl = (url: string): string | null =>
    url.startsWith('https://wrapper.example/go?') ? destination : null;

  assert.deepEqual(
    computeTargets(
      [
        link(wrapperA, 'mentioned'),
        link(destination, 'quoted-post'),
        link(wrapperB, 'reply-to'),
      ],
      OWN,
      { expandLinkUrl },
    ),
    [{ url: destination, role: 'reply-to' }],
  );
});

test('mapping triggers compare the raw silo-published URL under the existing canonicalizer', () => {
  const wrapper = 'https://wrapper.example/go?to=https%3A%2F%2Fown.example%2Fposts%2F1';
  const decoded = 'https://own.example/posts/1';
  const copy = 'https://mirror.example/items/copy-1';
  const mappings = [
    {
      siloCopyUrl: copy,
      ownSiteUrl: 'https://own.example/mapped-from-copy',
    },
  ];
  // The canonicalizer recognizes the wrapper spelling and its mirror spelling;
  // it knows nothing about the decoded destination.
  const canonicalizeSiloUrl = (url: string): string | null => {
    if (url === wrapper || url === copy) return 'copy-1';
    return null;
  };

  assert.deepEqual(
    computeTargets([link(wrapper, 'reply-to')], OWN, {
      mappings,
      canonicalizeSiloUrl,
      expandLinkUrl: (url) => (url === wrapper ? decoded : null),
    }),
    [
      { url: 'https://own.example/mapped-from-copy', role: 'reply-to' },
      { url: decoded, role: 'reply-to' },
    ],
  );

  // A canonicalizer that only recognizes the decoded destination cannot make
  // the mapping trigger from the raw wrapper link.
  assert.deepEqual(
    computeTargets([link(wrapper, 'reply-to')], OWN, {
      mappings,
      canonicalizeSiloUrl: (url) => (url === decoded ? 'copy-1' : url === copy ? 'copy-1' : null),
      expandLinkUrl: (url) => (url === wrapper ? decoded : null),
    }),
    [{ url: decoded, role: 'reply-to' }],
  );
});

test('a mapped target and a resolved direct target naming the same URL merge under role priority', () => {
  const copy = 'https://social.example/@alice/copy-1';
  const destination = 'https://own.example/posts/1';
  const wrapper = 'https://wrapper.example/go?to=https%3A%2F%2Fown.example%2Fposts%2F1';
  const mappings = [{ siloCopyUrl: copy, ownSiteUrl: destination }];
  const expandLinkUrl = (url: string): string | null => (url === wrapper ? destination : null);

  // The mapping is triggered by the silo permalink (reply-to) while the resolved
  // direct candidate is only mentioned: the merged target keeps reply-to.
  assert.deepEqual(
    computeTargets([link(wrapper, 'mentioned')], OWN, {
      siloPermalink: copy,
      mappings,
      expandLinkUrl,
    }),
    [{ url: destination, role: 'reply-to' }],
  );

  // A resolved direct reply-to outranks a mapped quoted-post.
  assert.deepEqual(
    computeTargets(
      [link(wrapper, 'reply-to'), link(copy, 'quoted-post')],
      OWN,
      { mappings, expandLinkUrl },
    ),
    [{ url: destination, role: 'reply-to' }],
  );
});

test('a mapping from the interaction silo permalink produces its own-site post as a target', () => {
  const targets = computeTargets([], OWN, {
    siloPermalink: 'https://social.example/@alice/copy-1',
    mappings: [
      {
        siloCopyUrl: 'https://social.example/@alice/copy-1',
        ownSiteUrl: 'https://own.example/posts/1',
      },
    ],
  });

  assert.deepEqual(targets, [{ url: 'https://own.example/posts/1', role: 'reply-to' }]);
});

test('a mapping on a subject link URL produces its own-site post, with the link role', () => {
  const targets = computeTargets(
    [link('https://social.example/@alice/copy-1', 'reply-to')],
    OWN,
    {
      mappings: [
        {
          siloCopyUrl: 'https://social.example/@alice/copy-1',
          ownSiteUrl: 'https://own.example/posts/1',
        },
      ],
    },
  );

  assert.deepEqual(targets, [{ url: 'https://own.example/posts/1', role: 'reply-to' }]);
});

test('merely mentioning or quoting a mapped copy in the body does not turn it into a target', () => {
  for (const role of ['in-body', 'mentioned', 'card'] as const) {
    assert.deepEqual(
      computeTargets([link('https://social.example/@alice/copy-1', role)], OWN, {
        mappings: [
          {
            siloCopyUrl: 'https://social.example/@alice/copy-1',
            ownSiteUrl: 'https://own.example/posts/1',
          },
        ],
      }),
      [],
      `${role} is a citation, not an interaction about the copy`,
    );
  }
});

test('a mapping to a URL outside the configured own sites never produces a target', () => {
  const targets = computeTargets([], OWN, {
    siloPermalink: 'https://social.example/@alice/copy-1',
    mappings: [
      {
        siloCopyUrl: 'https://social.example/@alice/copy-1',
        ownSiteUrl: 'https://stranger.example/posts/1',
      },
      {
        siloCopyUrl: 'https://social.example/@alice/copy-1',
        ownSiteUrl: 'https://blog.own.example/posts/1',
      },
    ],
  });

  assert.deepEqual(targets, []);
});

test('a mapping can match through the extension canonicalizer when the URLs are spelled differently', () => {
  const canonicalizeSiloUrl = (url: string): string | null => {
    if (url.startsWith('https://social.example/@alice/')) return url.split('/').at(-1) ?? null;
    if (url.startsWith('https://mirror.example/statuses/')) return url.split('/').at(-1) ?? null;
    if (url === 'https://social.example/copy/1') return 'copy-1';
    return null;
  };
  const targets = computeTargets(
    [link('https://social.example/copy/1', 'in-body')],
    OWN,
    {
      siloPermalink: 'https://social.example/@alice/copy-1',
      mappings: [
        {
          siloCopyUrl: 'https://mirror.example/statuses/copy-1',
          ownSiteUrl: 'https://own.example/posts/1',
        },
      ],
      canonicalizeSiloUrl,
    },
  );

  assert.deepEqual(targets, [{ url: 'https://own.example/posts/1', role: 'reply-to' }]);
});

test('a mapped target and a direct link to the same own-site URL resolve to one target', () => {
  const targets = computeTargets([link('https://own.example/posts/1', 'mentioned')], OWN, {
    siloPermalink: 'https://social.example/@alice/copy-1',
    mappings: [
      {
        siloCopyUrl: 'https://social.example/@alice/copy-1',
        ownSiteUrl: 'https://own.example/posts/1',
      },
    ],
  });

  assert.equal(targets.length, 1);
  assert.equal(targets[0]?.url, 'https://own.example/posts/1');
});

test('a mapped target ranks ahead of a secondary own-site link and an explicit reply-to link outranks a mapped quote', () => {
  const mapped = computeTargets(
    [link('https://own.example/aside', 'in-body')],
    OWN,
    {
      siloPermalink: 'https://social.example/@alice/copy-1',
      mappings: [
        {
          siloCopyUrl: 'https://social.example/@alice/copy-1',
          ownSiteUrl: 'https://own.example/posts/1',
        },
      ],
    },
  );
  assert.deepEqual(
    mapped.map((target) => target.url),
    ['https://own.example/posts/1', 'https://own.example/aside'],
  );

  const reply = computeTargets(
    [
      link('https://own.example/posts/direct-reply', 'reply-to'),
      link('https://social.example/@alice/copy-1', 'quoted-post'),
    ],
    OWN,
    {
      mappings: [
        {
          siloCopyUrl: 'https://social.example/@alice/copy-1',
          ownSiteUrl: 'https://own.example/posts/mapped',
        },
      ],
    },
  );
  assert.deepEqual(
    reply.map((target) => target.role),
    ['reply-to', 'quoted-post'],
  );
  assert.equal(reply[0]?.url, 'https://own.example/posts/direct-reply');

  assert.deepEqual(
    computeTargets([link('https://social.example/@alice/copy-1', 'in-body')], OWN, {
      siloPermalink: 'https://social.example/@alice/copy-1',
      mappings: [
        {
          siloCopyUrl: 'https://social.example/@alice/copy-other',
          ownSiteUrl: 'https://own.example/posts/1',
        },
      ],
    }),
    [],
  );
});
