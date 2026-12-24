import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mf2 } from 'microformats-parser';

import { siloItemId } from '../../src/extension/interface.ts';
import type {
  AccountStatus,
  AccountStatusRequest,
  AuthorProfile,
  ConfiguredReplyRequest,
} from '../../src/extension/interface.ts';
import { CREDENTIAL_REENTRY_REASON } from '../../src/core/credential-cipher.ts';
import { InvalidClassificationError } from '../../src/core/errors.ts';
import { INTERACTION_TYPES } from '../../src/core/interaction-types.ts';
import { BASE_URL, item, link, sourcePages, walkthrough } from '../support/harness/harness.ts';
import {
  elementsOfTag,
  hasClass,
  hasElementWithClass,
} from '../support/assertions/html-dom.ts';
import { ScriptedTransport, fields, one, settle } from '../support/doubles/test-doubles.ts';
import type { FakeItem } from '../support/doubles/fake-extension.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { stubFetch } from '../support/doubles/test-doubles.ts';

const OWN = 'https://own.example';
const FRIEND = 'https://friend.example';

/** The fixture of the walkthrough: five propagatable items, a silo post, and noise. */
function checklistFixture(): FakeItem[] {
  return [
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      body: 'I disagree, slightly.',
      links: [link(`${OWN}/post/1`, 'reply-to')],
    }),
    item({ id: 'like-1', classified: 'like-of', links: [link(`${OWN}/post/1`)] }),
    item({ id: 'boost-1', classified: 'repost-of', links: [link(`${OWN}/post/2`)] }),
    item({ id: 'bookmark-1', classified: 'bookmark-of', links: [link(`${OWN}/post/2`)] }),
    item({
      id: 'mention-1',
      classified: 'mention-of',
      body: 'Worth reading: https://own.example/post/3',
      links: [link(`${OWN}/post/3`, 'in-body')],
    }),
    item({
      id: 'silo-post-1',
      classified: 'silo-post',
      author: '@alice@fake.example',
      links: [link(`${OWN}/post/1`)],
    }),
    item({ id: 'noise-1', classified: null }),
  ];
}

async function polledChecklist() {
  const w = await walkthrough({ items: checklistFixture() });
  const poll = await w.pipeline.recordPoll(w.account.id);
  return { w, poll };
}

test('a poll records five interactions, one silo post, and stores the unclassifiable item nowhere', async () => {
  const { w, poll } = await polledChecklist();
  const interactions = await w.repo.listInteractions(w.account.id);
  const siloPosts = await w.repo.listSiloPosts(w.account.id);

  assert.equal(poll.fetched, 7);
  assert.equal(poll.created, 5, 'created counts interactions only');
  assert.equal(poll.siloPosts, 1, 'siloPosts counts the silo post');
  assert.equal(interactions.length, 5, 'five interactions');
  assert.deepEqual(
    interactions.map((record) => record.type).sort(),
    ['bookmark-of', 'in-reply-to', 'like-of', 'mention-of', 'repost-of'],
  );
  assert.equal(siloPosts.length, 1, 'the silo post is stored in its own table');
  assert.equal(siloPosts[0]?.siloItemId, 'silo-post-1');
  assert.equal(siloPosts[0]?.body, 'What a lovely post.');
  assert.equal(siloPosts[0]?.siloPermalink, 'https://fake.example/@bob/1');
  assert.equal(siloPosts[0]?.contentHash.length, 64);
  assert.equal(
    await w.repo.findInteractionBySiloItem(w.account.id, 'silo-post-1'),
    undefined,
    'a silo post is never returned as an interaction',
  );
  assert.deepEqual(await w.repo.listAuthors(), [], 'a silo post creates no shared author record');
  assert.deepEqual(await w.repo.listAllAvatarJobs(), [], 'a silo post creates no avatar job');

  assert.equal(poll.dropped, 1);
  assert.equal(
    await w.repo.findInteractionBySiloItem(w.account.id, 'noise-1'),
    undefined,
    'nothing is stored for an item classified as nothing',
  );
});

test('each propagatable interaction is served at its own permanent source page', async () => {
  const { w, poll } = await polledChecklist();

  assert.equal(poll.sourcePagesMinted.length, 5);
  const opaqueIds = poll.sourcePagesMinted.map((page) => page.opaqueId);
  assert.equal(new Set(opaqueIds).size, 5);

  for (const page of poll.sourcePagesMinted) {
    const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.equal(rendered.sourceUrl, `${BASE_URL}/i/${page.opaqueId}`);
    assert.equal(rendered.state, 'live');
    assert.ok(hasElementWithClass(rendered.html, 'h-entry'));
  }

  const siloPost = await w.repo.findSiloPostBySiloItem(w.account.id, 'silo-post-1');
  assert.ok(siloPost !== undefined);
  assert.equal(
    await w.repo.findSourcePageByInteraction(siloPost.id),
    undefined,
    'a silo post never becomes a source page',
  );
});

test('each of the six interaction types renders as its matching property on the served page', async () => {
  const items = INTERACTION_TYPES.map((type) =>
    item({ id: `item-${type}`, classified: type, links: [link(`${OWN}/post/1`)] }),
  );
  const w = await walkthrough({ items });
  const poll = await w.pipeline.recordPoll(w.account.id);

  assert.equal(poll.created, 6);

  for (const type of INTERACTION_TYPES) {
    const record = await w.repo.findInteractionBySiloItem(w.account.id, `item-${type}`);
    assert.ok(record !== undefined);
    const page = await w.repo.findSourcePageByInteraction(record.id);
    assert.ok(page !== undefined);

    const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    const parsed = mf2(rendered.html, { baseUrl: rendered.sourceUrl });
    assert.deepEqual(
      parsed.items[0]?.properties[type],
      [`${OWN}/post/1`],
      `${type} renders as the ${type} property`,
    );
    assert.deepEqual(
      parsed.items[0]?.properties.url,
      ['https://fake.example/@bob/1'],
      `${type} identifies the stored silo permalink`,
    );
    assert.ok(
      rendered.html.includes(
        '<meta http-equiv="refresh" content="0;url=https://fake.example/@bob/1">',
      ),
      `${type} refreshes to the stored silo permalink`,
    );
    assert.ok(
      rendered.html.includes('<link rel="canonical" href="https://fake.example/@bob/1">'),
      `${type} names the stored silo permalink as canonical`,
    );
  }
});

test('the served page links each target exactly, with no normalization in between', async () => {
  const awkward = `${OWN}/@alice/post%20one?x=1&y=%20+2#frag`;
  const w = await walkthrough({
    items: [item({ id: 'reply-1', classified: 'in-reply-to', links: [link(awkward)] })],
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);

  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);

  const parsed = mf2(rendered.html, { baseUrl: rendered.sourceUrl });
  assert.deepEqual(parsed.items[0]?.properties['in-reply-to'], [awkward]);

  const [target] = await w.repo.listTargets(page.id);
  assert.equal(target?.targetUrl, awkward, 'the row holds the URL byte for byte');
});

test('links that point only at other people sites leave the interaction targetless with no page, target or delivery', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'reply-1',
        classified: 'in-reply-to',
        links: [
          link(`${FRIEND}/post/1`, 'reply-to'),
          link('https://third.example/post/2', 'quoted-post'),
        ],
      }),
    ],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);

  assert.equal(poll.created, 1);
  assert.deepEqual(poll.sourcePagesMinted, []);
  assert.deepEqual(poll.targetsCreated, []);
  assert.equal(transport.requests.length, 0);
  assert.equal(poll.delivery.attempted, 0);

  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
  assert.ok(interaction !== undefined, 'the interaction itself is still recorded');
  assert.equal(await w.repo.findSourcePageByInteraction(interaction.id), undefined);
  assert.deepEqual(await w.repo.listPendingDeliveryTargets(), []);
  assert.equal(
    w.logger.entries.some((entry) => entry.message === 'source page minted'),
    false,
  );
});

test('targets and the rendered page follow the own-site set the pipeline is given', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    ownSites: ['https://Own.Example/', 'second.example.'],
    transport,
    items: [
      item({
        id: 'reply-1',
        classified: 'in-reply-to',
        links: [
          link(`${OWN}/post/1`),
          link('https://second.example/post/2'),
          link('https://blog.own.example/post/3'),
          link(`${FRIEND}/post/4`),
        ],
      }),
    ],
  });
  const poll = await w.pipeline.recordPoll(w.account.id);

  assert.deepEqual(
    poll.targetsCreated.map((target) => target.targetUrl),
    [`${OWN}/post/1`, 'https://second.example/post/2'],
    'the supplied domains are canonicalized, and a subdomain is never inherited',
  );

  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes(`${OWN}/post/1`));
  assert.ok(rendered.html.includes('https://second.example/post/2'));
  assert.equal(rendered.html.includes('blog.own.example'), false);
  assert.equal(rendered.html.includes(`${FRIEND}/post/4`), false);
});

test('an interaction naming the user own site produces one target per distinct URL', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'reply-1',
        classified: 'in-reply-to',
        links: [
          link(`${OWN}/post/1`, 'reply-to'),
          link(`${OWN}/post/1`, 'mentioned'),
          link(`${OWN}/post/2`, 'in-body'),
          link(`${FRIEND}/post/9`, 'mentioned'),
        ],
      }),
    ],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);

  assert.deepEqual(
    poll.targetsCreated.map((target) => target.targetUrl),
    [`${OWN}/post/1`, `${OWN}/post/2`],
  );
  assert.deepEqual(
    transport.requests.map((request) => request.target),
    [`${OWN}/post/1`, `${OWN}/post/2`],
  );
  assert.deepEqual(poll.delivery, {
    attempted: 2,
    sent: 2,
    skipped: 0,
    failed: 0,
    errored: 0,
  });
});

test('re-polling an unchanged fixture re-sends nothing and duplicates nothing', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({ items: checklistFixture(), transport });
  await w.pipeline.recordPoll(w.account.id);
  const afterFirst = {
    interactions: await w.repo.listInteractions(w.account.id),
    requests: transport.requests.length,
    sourcePages: await sourcePages(w),
  };
  assert.equal(afterFirst.requests, 5);

  const second = await w.pipeline.recordPoll(w.account.id);

  assert.equal(second.created, 0);
  assert.equal(second.updated, 0);
  assert.equal(second.unchanged, 5);
  assert.deepEqual(second.sourcePagesMinted, []);
  assert.deepEqual(second.targetsCreated, []);
  assert.equal(transport.requests.length, afterFirst.requests, 'nothing re-sent');
  assert.deepEqual(
    await w.repo.listInteractions(w.account.id),
    afterFirst.interactions,
    'no duplicate or rewritten interaction',
  );
  assert.deepEqual(
    await sourcePages(w),
    afterFirst.sourcePages,
    'the same source pages, unchanged',
  );
});

test('a target row survives an edit that stops linking it', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'reply-1',
        classified: 'in-reply-to',
        links: [link(`${OWN}/post/1`), link(`${OWN}/post/2`)],
      }),
    ],
    transport,
  });
  const first = await w.pipeline.recordPoll(w.account.id);
  const page = first.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const before = await w.repo.listTargets(page.id);
  assert.equal(before.length, 2);
  const removed = before.find((target) => target.targetUrl === `${OWN}/post/2`);
  assert.equal(removed?.state, 'sent');

  // The silo reports the reply edited so that it no longer names post/2.
  w.extension.setItems([
    item({ id: 'reply-1', classified: 'in-reply-to', links: [link(`${OWN}/post/1`)] }),
  ]);
  const second = await w.pipeline.recordPoll(w.account.id);
  assert.equal(second.updated, 1);

  const after = await w.repo.listTargets(page.id);
  assert.equal(after.length, 2, 'the row is what was previously notified; it is never removed');
  const survivor = after.find((target) => target.targetUrl === `${OWN}/post/2`);
  assert.equal(survivor?.state, 'sent');
  assert.equal(survivor?.attempts, 2, 'the edit re-notified the target it stopped linking');
  assert.equal(survivor?.id, removed?.id);

  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(
    !rendered.html.includes(`${OWN}/post/2`),
    'a target that is no longer linked is no longer rendered',
  );
  assert.ok(rendered.html.includes(`${OWN}/post/1`));
});

test('a silo whose native identifiers contain slashes needs no core change', async () => {
  const atUri = 'at://did:plc:z72i7hdynmk6r22z27h6tvur/app.example.feed.post/3k2abc';
  const repoPath = 'owner/repo#issuecomment-1234';
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({ id: atUri, classified: 'like-of', links: [link(`${OWN}/post/1`)] }),
      item({ id: repoPath, classified: 'in-reply-to', links: [link(`${OWN}/post/2`)] }),
    ],
    transport,
  });

  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 2);

  for (const page of poll.sourcePagesMinted) {
    assert.match(page.opaqueId, /^[A-Za-z0-9_-]+$/, 'the URL segment carries no separators');
    assert.equal(w.pipeline.sourceUrl(page.opaqueId), `${BASE_URL}/i/${page.opaqueId}`);
  }

  const atPage = await w.repo.findSourcePageByInteraction(
    (await w.repo.findInteractionBySiloItem(w.account.id, atUri))!.id,
  );
  assert.equal(
    atPage?.opaqueId.includes('3k2abc'),
    false,
    'the silo identifier never reaches the URL',
  );

  const second = await w.pipeline.recordPoll(w.account.id);
  assert.equal(second.unchanged, 2, 'the slash-bearing ids are stable dedup keys');
  assert.equal(transport.requests.length, 2);
});

test('the fixture is handed no URL that luigi serves', async () => {
  const w = await walkthrough({ items: checklistFixture(), nextCursor: 'silo-cursor-1' });
  await w.pipeline.recordPoll(w.account.id);
  const pages = await w.repo.listInteractions(w.account.id);
  for (const record of pages) {
    const page = await w.repo.findSourcePageByInteraction(record.id);
    if (page !== undefined) {
      await w.pipeline.renderSourcePage(page.opaqueId);
    }
  }
  await w.extension.fetchItem(
    { fetch: stubFetch(), signal: new AbortController().signal, logger: w.logger },
    w.account.identity,
    siloItemId(w.extension.items[0]!.id),
    'a-credential',
  );

  const recorded = w.log.strings();
  assert.ok(recorded.length > 0, 'the fixture recorded what it was handed');
  assert.ok(w.log.methods().includes('fetchItems'));
  assert.ok(w.log.methods().includes('classify'));
  assert.ok(w.log.methods().includes('normalize'));

  for (const value of recorded) {
    assert.equal(value.startsWith(BASE_URL), false, `luigi URL crossed the seam: ${value}`);
  }
  for (const page of await sourcePages(w)) {
    assert.equal(
      recorded.some((value) => value.includes(page.opaqueId)),
      false,
      `a source page id crossed the seam: ${page.opaqueId}`,
    );
  }
});

test('a classification outside the closed vocabulary is refused rather than rendered', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [item({ id: 'quote-1', classified: 'quote-of', links: [link(`${OWN}/post/1`)] })],
    transport,
  });

  await assert.rejects(
    () => w.pipeline.recordPoll(w.account.id),
    (error: unknown) => {
      assert.ok(error instanceof InvalidClassificationError);
      assert.equal(error.value, 'quote-of');
      return true;
    },
  );
  assert.deepEqual(await w.repo.listInteractions(w.account.id), []);
  assert.equal(transport.requests.length, 0);
});

test('the core decides that a non-public interaction produces no Webmention', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'like-1',
        classified: 'like-of',
        isPublic: false,
        links: [link(`${OWN}/post/1`)],
      }),
    ],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);

  assert.equal(poll.suppressed, 1);
  assert.deepEqual(await w.repo.listInteractions(w.account.id), []);
  assert.equal(transport.requests.length, 0);
});

test('a public interaction by the connected identity is recorded and delivered like any other author', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'like-1',
        classified: 'like-of',
        author: '@alice@fake.example',
        nativeId: 'fake-alice',
        links: [link(`${OWN}/post/1`)],
        body: 'Liked it myself.',
        profile: { displayName: 'Alice', handle: '@alice@fake.example' },
      }),
    ],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);

  assert.equal(poll.created, 1);
  assert.equal(poll.suppressed, 0);
  assert.equal(poll.sourcePagesMinted.length, 1);
  assert.equal(poll.targetsCreated.length, 1);
  const stored = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(stored !== undefined);
  assert.equal(stored.type, 'like-of');
  assert.equal(stored.authorIdentity, '@alice@fake.example');
  const author = await w.repo.findAuthorByNativeId('fake', 'fake-alice');
  assert.ok(author !== undefined);
  assert.equal(author.authorIdentity, '@alice@fake.example');
  assert.equal(stored.authorId, author.id);
  const page = await w.repo.findSourcePageByInteraction(stored.id);
  assert.ok(page !== undefined);
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(rendered?.statusCode, 200);
  assert.ok(rendered?.html.includes('Liked it myself.'));
  assert.equal(transport.requests.length, 1);
  assert.equal(transport.requests[0]?.target, `${OWN}/post/1`);
  assert.deepEqual(w.pipeline.examinedWithoutWebmention(), []);
});

test('the cursor is persisted verbatim and handed back unread', async () => {
  const w = await walkthrough({
    items: [item({ id: 'like-1', classified: 'like-of', links: [link(`${OWN}/post/1`)] })],
    nextCursor: 'min_id=114444444444444444',
  });

  await w.pipeline.recordPoll(w.account.id);
  assert.equal((await w.repo.getSiloAccount(w.account.id))?.cursor, 'min_id=114444444444444444');

  await w.pipeline.recordPoll(w.account.id);
  const cursors = w.log.calls
    .filter((call) => call.method === 'fetchItems')
    .map((call) => call.values[0]);
  assert.deepEqual(cursors, [null, 'min_id=114444444444444444']);
});

test('connecting an account derives its identity once and stores the credential', async () => {
  const w = await walkthrough();
  const account = await w.repo.getSiloAccount(w.account.id);

  assert.equal(account?.identity.accountId, '@alice@fake.example');
  assert.equal(account?.extensionId, 'fake');
  assert.notEqual(account?.credential, 'a-credential');
  assert.equal(w.credentialCipher.decrypt(account?.credential ?? ''), 'a-credential');
  assert.deepEqual(
    w.log.methods().filter((method) => method === 'deriveIdentity'),
    ['deriveIdentity'],
  );
});

test('reconnecting an account re-enables it and lets the next poll be prompt again', async () => {
  const w = await walkthrough();
  // As a scheduler would have left it: disabled by a rejected credential, and
  // backed well off by the quiet polls before that.
  await w.repo.updateSiloAccount({
    ...w.account,
    disabledAt: w.clock.now(),
    credentialError: CREDENTIAL_REENTRY_REASON,
    nextPollAt: new Date(w.clock.now().getTime() + 3_600_000),
    pollIntervalMs: 3_600_000,
  });

  const reconnected = await w.pipeline.connectAccount({
    extensionId: w.account.extensionId,
    credential: 'a-fresh-credential',
  });

  assert.equal(reconnected.id, w.account.id, 'the same connection, with a new grant');
  assert.notEqual(reconnected.credential, 'a-fresh-credential');
  assert.equal(w.credentialCipher.decrypt(reconnected.credential), 'a-fresh-credential');
  assert.equal(reconnected.disabledAt, undefined);
  assert.equal(reconnected.credentialError, undefined);
  assert.equal(reconnected.nextPollAt, undefined, 'which makes it due at once');
  assert.equal(reconnected.pollIntervalMs, undefined);
  assert.deepEqual(await w.repo.listSiloAccounts(), [reconnected]);
});

test('a poll stores the trimmed author profile snapshot and renders it on the source page', async () => {
  const profile: AuthorProfile = {
    displayName: '  Bob B.  ',
    handle: '  @bob@fake.example  ',
    profileUrl: '  https://fake.example/@bob  ',
  };
  const withProfile = await walkthrough({
    items: [
      item({
        id: 'reply-1',
        classified: 'in-reply-to',
        links: [link(`${OWN}/post/1`)],
        profile,
      }),
    ],
  });
  const poll = await withProfile.pipeline.recordPoll(withProfile.account.id);
  const record = await withProfile.repo.findInteractionBySiloItem(
    withProfile.account.id,
    'reply-1',
  );
  assert.ok(record !== undefined);
  assert.equal(record.authorDisplayName, 'Bob B.');
  assert.equal(record.authorHandle, '@bob@fake.example');
  assert.equal(record.authorProfileUrl, 'https://fake.example/@bob');

  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const rendered = await withProfile.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  const parsed = mf2(rendered.html, { baseUrl: rendered.sourceUrl });
  const author = parsed.items[0]?.properties.author?.[0] as
    | { properties: Record<string, unknown[]> }
    | undefined;
  assert.ok(author !== undefined && author.properties !== undefined);
  assert.deepEqual(author.properties.name, ['Bob B.']);
  assert.deepEqual(author.properties.nickname, ['@bob@fake.example']);
  assert.deepEqual(author.properties.url, ['https://fake.example/@bob']);

  // The re-send hash is the same as the profile-less observation.
  const without = await walkthrough({
    items: [
      item({ id: 'reply-1', classified: 'in-reply-to', links: [link(`${OWN}/post/1`)] }),
    ],
  });
  await without.pipeline.recordPoll(without.account.id);
  const plain = await without.repo.findInteractionBySiloItem(without.account.id, 'reply-1');
  assert.equal(record.contentHash, plain?.contentHash);
});

test('empty profile values are stored as absent and fall back to the identity on the page', async () => {
  const w = await walkthrough({
    items: [
      item({
        id: 'like-1',
        classified: 'like-of',
        links: [link(`${OWN}/post/1`)],
        profile: { displayName: '   ', handle: '', profileUrl: '   ' },
      }),
    ],
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const record = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(record !== undefined);
  assert.equal(record.authorDisplayName, undefined);
  assert.equal(record.authorHandle, undefined);
  assert.equal(record.authorProfileUrl, undefined);

  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes('<span class="p-name" dir="auto">@bob@fake.example</span>'));
  assert.equal(hasElementWithClass(rendered.html, 'p-nickname'), false);
  assert.equal(
    elementsOfTag(rendered.html, 'a').some(
      (anchor) => hasClass(anchor, 'u-url') && hasClass(anchor, 'p-name'),
    ),
    false,
    'the author name is not a profile link',
  );
  assert.equal(rendered.html.includes('href="https://fake.example/@bob"'), false);
});

test('a profile-only change updates the snapshot and page without changing the hash or re-sending', async () => {
  const firstProfile: AuthorProfile = {
    displayName: 'Bob',
    handle: '@bob@fake.example',
    profileUrl: 'https://fake.example/@bob',
  };
  const otherProfile: AuthorProfile = {
    displayName: 'Carol',
    handle: '@carol@fake.example',
    profileUrl: 'https://fake.example/@carol',
  };
  const fixture = (replyProfile: AuthorProfile | undefined) => [
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      links: [link(`${OWN}/post/1`)],
      profile: replyProfile,
    }),
    item({
      id: 'like-2',
      classified: 'like-of',
      links: [link(`${OWN}/post/2`)],
      profile: otherProfile,
    }),
  ];

  const transport = new ScriptedTransport();
  const w = await walkthrough({ items: fixture(firstProfile), transport });
  const first = await w.pipeline.recordPoll(w.account.id);
  assert.equal(first.created, 2);
  assert.equal(transport.requests.length, 2);

  const reply = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
  const like = await w.repo.findInteractionBySiloItem(w.account.id, 'like-2');
  assert.ok(reply !== undefined && like !== undefined);
  const replyPage = await w.repo.findSourcePageByInteraction(reply.id);
  assert.ok(replyPage !== undefined);
  const beforeReply = await w.repo.getInteraction(reply.id);
  const beforeLike = await w.repo.getInteraction(like.id);
  const beforeTargets = await w.repo.listTargets(replyPage.id);
  const beforeRender = await w.pipeline.renderSourcePage(replyPage.opaqueId);
  assert.ok(beforeReply !== undefined && beforeLike !== undefined && beforeRender !== undefined);

  const renamedProfile: AuthorProfile = {
    displayName: 'Bob B.',
    handle: '@bobby@fake.example',
    profileUrl: 'https://fake.example/@bobby',
  };
  w.extension.setItems(fixture(renamedProfile));
  const second = await w.pipeline.recordPoll(w.account.id);

  assert.equal(second.created, 0);
  assert.equal(second.updated, 1, 'the profile-only change counts as an update');
  assert.equal(second.unchanged, 1);
  assert.deepEqual(second.sourcePagesMinted, []);
  assert.deepEqual(second.targetsCreated, []);
  assert.equal(transport.requests.length, 2, 'a profile-only change sends nothing');
  assert.equal(second.delivery.attempted, 0);

  const afterReply = await w.repo.getInteraction(reply.id);
  assert.ok(afterReply !== undefined);
  assert.equal(afterReply.contentHash, beforeReply.contentHash, 'the re-send hash ignores the profile');
  assert.equal(afterReply.body, beforeReply.body);
  assert.equal(afterReply.authorDisplayName, 'Bob B.');
  assert.equal(afterReply.authorHandle, '@bobby@fake.example');
  assert.equal(afterReply.authorProfileUrl, 'https://fake.example/@bobby');
  assert.deepEqual(await w.repo.listTargets(replyPage.id), beforeTargets, 'no target is staged');
  assert.deepEqual(await w.repo.getInteraction(like.id), beforeLike, 'the other snapshot is untouched');

  const afterRender = await w.pipeline.renderSourcePage(replyPage.opaqueId);
  assert.ok(afterRender !== undefined);
  assert.notEqual(afterRender.html, beforeRender.html);
  assert.notEqual(afterRender.etag, beforeRender.etag);
  assert.ok(afterRender.html.includes('Bob B.'));
  assert.ok(afterRender.html.includes('@bobby@fake.example'));
  assert.ok(afterRender.html.includes('https://fake.example/@bobby'));

  // A content edit still re-notifies the target as before.
  w.extension.setItems([
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      body: 'An edited reply.',
      links: [link(`${OWN}/post/1`)],
      profile: renamedProfile,
    }),
    item({
      id: 'like-2',
      classified: 'like-of',
      links: [link(`${OWN}/post/2`)],
      profile: otherProfile,
    }),
  ]);
  const third = await w.pipeline.recordPoll(w.account.id);
  assert.equal(third.updated, 1);
  assert.equal(transport.requests.length, 3, 'a content edit still notifies');
  const edited = await w.repo.getInteraction(reply.id);
  assert.ok(edited !== undefined);
  assert.notEqual(edited.contentHash, beforeReply.contentHash);
  assert.equal(edited.body, 'An edited reply.');
});

test('a later observation without profile fields clears the snapshot and falls back to identity', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    transport,
    items: [
      item({
        id: 'reply-1',
        classified: 'in-reply-to',
        links: [link(`${OWN}/post/1`)],
        profile: { displayName: 'Bob', handle: '@bob@fake.example' },
      }),
    ],
  });
  const first = await w.pipeline.recordPoll(w.account.id);
  assert.equal(transport.requests.length, 1);
  const reply = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
  assert.ok(reply !== undefined);
  const page = await w.repo.findSourcePageByInteraction(reply.id);
  assert.ok(page !== undefined);
  const before = await w.repo.getInteraction(reply.id);
  assert.ok(before !== undefined);

  w.extension.setItems([
    item({ id: 'reply-1', classified: 'in-reply-to', links: [link(`${OWN}/post/1`)] }),
  ]);
  const second = await w.pipeline.recordPoll(w.account.id);

  assert.equal(second.updated, 1);
  assert.equal(second.unchanged, 0);
  assert.equal(transport.requests.length, 1, 'clearing a profile sends nothing');
  const after = await w.repo.getInteraction(reply.id);
  assert.ok(after !== undefined);
  assert.equal(after.authorDisplayName, undefined);
  assert.equal(after.authorHandle, undefined);
  assert.equal(after.authorProfileUrl, undefined);
  assert.equal(after.contentHash, before.contentHash);

  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes('<span class="p-name" dir="auto">@bob@fake.example</span>'));
  assert.equal(rendered.html.includes('Bob'), false);
  assert.equal(hasElementWithClass(rendered.html, 'p-nickname'), false);
  assert.equal(first.updated, 0);
});

test('a stored profile survives an unchanged re-poll without rewriting the record', async () => {
  const w = await walkthrough({
    items: [
      item({
        id: 'reply-1',
        classified: 'in-reply-to',
        links: [link(`${OWN}/post/1`)],
        profile: { displayName: 'Bob', handle: '@bob@fake.example' },
      }),
    ],
  });
  await w.pipeline.recordPoll(w.account.id);
  const before = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
  assert.ok(before !== undefined);

  const second = await w.pipeline.recordPoll(w.account.id);
  assert.equal(second.unchanged, 1);
  assert.equal(second.updated, 0);
  assert.deepEqual(await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1'), before);
});

test('a silo post may store its author profile without gaining a source page, author record, avatar job or target', async () => {
  const w = await walkthrough({
    items: [
      item({
        id: 'silo-post-1',
        classified: 'silo-post',
        author: '@alice@fake.example',
        nativeId: 'alice-native',
        profile: {
          displayName: 'Alice',
          handle: '@alice@fake.example',
          profileUrl: 'https://fake.example/@alice',
        },
        links: [link(`${OWN}/post/1`)],
      }),
    ],
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.siloPosts, 1);
  assert.equal(poll.created, 0);
  assert.equal(poll.updated, 0);
  assert.equal(poll.unchanged, 0);
  assert.equal(poll.sourcePagesMinted.length, 0);
  assert.equal(poll.targetsCreated.length, 0);
  const siloPost = await w.repo.findSiloPostBySiloItem(w.account.id, 'silo-post-1');
  assert.ok(siloPost !== undefined);
  assert.equal(siloPost.authorDisplayName, 'Alice');
  assert.equal(siloPost.authorHandle, '@alice@fake.example');
  assert.equal(siloPost.authorProfileUrl, 'https://fake.example/@alice');
  assert.equal(await w.repo.findSourcePageByInteraction(siloPost.id), undefined);
  assert.equal(await w.repo.findInteractionBySiloItem(w.account.id, 'silo-post-1'), undefined);
  assert.deepEqual(await w.repo.listInteractions(w.account.id), []);
  assert.deepEqual(await w.repo.listAuthors(), [], 'no shared author record is created');
  assert.deepEqual(await w.repo.listAllAvatarJobs(), [], 'no avatar job is created');
});

test('a silo post keeps content-hash edit detection across polls and is counted per poll', async () => {
  const w = await walkthrough({
    items: [
      item({
        id: 'silo-post-1',
        classified: 'silo-post',
        body: 'First body.',
        links: [link(`${OWN}/post/1`)],
      }),
    ],
  });
  const first = await w.pipeline.recordPoll(w.account.id);
  assert.equal(first.siloPosts, 1);
  assert.equal(first.created, 0);
  assert.equal(first.updated, 0);
  assert.equal(first.unchanged, 0);
  const created = await w.repo.findSiloPostBySiloItem(w.account.id, 'silo-post-1');
  assert.ok(created !== undefined);
  assert.equal(created.body, 'First body.');

  w.clock.advance(1_000);
  const second = await w.pipeline.recordPoll(w.account.id);
  assert.equal(second.siloPosts, 1, 'siloPosts counts the item on every poll');
  assert.equal(
    second.created + second.updated + second.unchanged,
    0,
    'interaction counters ignore silo posts',
  );
  assert.deepEqual(
    await w.repo.findSiloPostBySiloItem(w.account.id, 'silo-post-1'),
    created,
    'an unchanged silo post is not rewritten',
  );
  assert.equal((await w.repo.listSiloPosts(w.account.id)).length, 1);

  w.extension.setItems([
    item({
      id: 'silo-post-1',
      classified: 'silo-post',
      body: 'Edited body.',
      links: [link(`${OWN}/post/1`)],
    }),
  ]);
  w.clock.advance(1_000);
  const third = await w.pipeline.recordPoll(w.account.id);
  assert.equal(third.siloPosts, 1);
  assert.equal(third.updated, 0, 'an edited silo post is not an updated interaction');
  const edited = await w.repo.getSiloPost(created.id);
  assert.ok(edited !== undefined);
  assert.equal(edited.body, 'Edited body.');
  assert.notEqual(edited.contentHash, created.contentHash);
  assert.equal(edited.createdAt.getTime(), created.createdAt.getTime());
  assert.equal(edited.updatedAt.getTime(), w.clock.now().getTime());
  assert.equal(await w.repo.findSourcePageByInteraction(created.id), undefined);
  assert.equal((await w.repo.listSiloPosts(w.account.id)).length, 1);
});

test('a configured-reply stream entry is written back at its stream position, never counts as fetched, and never touches blocklist state', async () => {
  const first = item({
    id: 'first-reply',
    classified: 'in-reply-to',
    links: [link(`${OWN}/post/1`)],
  });
  const second = item({ id: 'second-reply', classified: 'like-of', links: [link(`${OWN}/post/1`)] });
  const received: ConfiguredReplyRequest[] = [];
  const extension = fakeExtension({
    items: [first, second],
    stream: [
      { kind: 'item', item: { itemId: siloItemId(first.id), item: first } },
      {
        kind: 'configured-reply',
        request: {
          authorIdentity: '@bob@fake.example',
          replyKind: 'greeting',
          replyRef: 'opaque-reply-ref',
        },
      },
      { kind: 'item', item: { itemId: siloItemId(second.id), item: second } },
    ],
    writeConfiguredReply: async (_ctx, _identity, request) => {
      received.push(request);
    },
  });
  const w = await walkthrough({ extension });
  const poll = await w.pipeline.recordPoll(w.account.id);

  assert.equal(poll.fetched, 2, 'only ordinary items count as fetched');
  assert.equal(poll.created, 2);
  assert.equal(poll.suppressed, 0);
  assert.deepEqual(received, [
    { authorIdentity: '@bob@fake.example', replyKind: 'greeting', replyRef: 'opaque-reply-ref' },
  ]);
  const methods = w.log.methods();
  const replyIndex = methods.indexOf('writeConfiguredReply');
  assert.ok(replyIndex > 0, 'the configured reply write-back ran');
  assert.equal(
    methods.slice(0, replyIndex).filter((method) => method === 'classify').length,
    1,
    'the first item precedes the configured reply',
  );
  assert.equal(
    methods.slice(replyIndex + 1).filter((method) => method === 'classify').length,
    1,
    'the later item follows the configured reply',
  );
  assert.deepEqual(await w.repo.listBlocklistEntries(), []);
  assert.deepEqual(
    w.logger.entries.filter((entry) => entry.message === 'account blocklist control applied'),
    [],
  );
  assert.deepEqual(
    w.logger.entries.filter((entry) => entry.message === 'account control event applied'),
    [],
  );
  const receivedLog = one(w.logger.entries, 'configured reply event received');
  assert.equal(receivedLog.level, 'info');
  const receivedFields = fields(receivedLog);
  assert.equal(receivedFields['authorIdentity'], '@bob@fake.example');
  assert.equal(receivedFields['replyKind'], 'greeting');
  assert.equal(receivedFields['extensionId'], 'fake');
  assert.equal(receivedFields['siloAccountId'], w.account.id);
});

test('a configured reply without an extension write-back warns and is consumed without blocking later items', async () => {
  const after = item({ id: 'after-reply', classified: 'like-of', links: [link(`${OWN}/post/1`)] });
  const extension = fakeExtension({
    items: [after],
    stream: [
      {
        kind: 'configured-reply',
        request: { authorIdentity: '@bob@fake.example', replyKind: 'greeting' },
      },
      { kind: 'item', item: { itemId: siloItemId(after.id), item: after } },
    ],
  });
  const w = await walkthrough({ extension });
  const poll = await w.pipeline.recordPoll(w.account.id);

  assert.equal(poll.fetched, 1);
  assert.equal(poll.created, 1);
  const warning = one(w.logger.entries, 'configured reply is not supported by the extension');
  assert.equal(warning.level, 'warn');
  const warningFields = fields(warning);
  assert.equal(warningFields['siloAccountId'], w.account.id);
  assert.equal(warningFields['extensionId'], 'fake');
  assert.equal(warningFields['authorIdentity'], '@bob@fake.example');
  assert.equal(warningFields['replyKind'], 'greeting');
  assert.equal(
    w.logger.entries.filter((entry) => entry.message === 'configured reply event received').length,
    1,
    'the unsupported reply is still logged as received',
  );
});

test('a thrown configured-reply write-back is caught, logged with metadata only, and later stream elements continue', async () => {
  const after = item({ id: 'after-failure', classified: 'like-of', links: [link(`${OWN}/post/1`)] });
  const extension = fakeExtension({
    items: [after],
    stream: [
      {
        kind: 'configured-reply',
        request: { authorIdentity: '@bob@fake.example', replyKind: 'greeting', replyRef: 'ref' },
      },
      { kind: 'item', item: { itemId: siloItemId(after.id), item: after } },
    ],
    writeConfiguredReply: async () => {
      throw new Error('PRIVATE-REPLY-DIAGNOSTIC');
    },
  });
  const w = await walkthrough({ extension });
  const poll = await w.pipeline.recordPoll(w.account.id);

  assert.equal(poll.fetched, 1);
  assert.equal(poll.created, 1, 'the later item still processes after the reply failure');
  const warning = one(w.logger.entries, 'configured reply failed');
  assert.equal(warning.level, 'warn');
  const warningFields = fields(warning);
  assert.equal(warningFields['siloAccountId'], w.account.id);
  assert.equal(warningFields['extensionId'], 'fake');
  assert.equal(warningFields['authorIdentity'], '@bob@fake.example');
  assert.equal(warningFields['replyKind'], 'greeting');
  assert.equal('error' in warningFields, false, 'the core logs no extension-owned error text');
  assert.equal(JSON.stringify(w.logger.entries).includes('PRIVATE-REPLY-DIAGNOSTIC'), false);
  assert.equal(
    w.logger.entries.filter((entry) => entry.message === 'configured reply event received').length,
    1,
    'the failed reply is logged as received, never as applied',
  );
});

test('an earlier thrown account-control transition propagates before cursor save and leaves a later configured reply unwritten', async () => {
  const later = item({
    id: 'after-transition-failure',
    classified: 'like-of',
    author: '@carol@fake.example',
    links: [link(`${OWN}/post/1`)],
  });
  let replies = 0;
  const extension = fakeExtension({
    items: [later],
    stream: [
      {
        kind: 'account-control',
        request: { authorIdentity: '@bob@fake.example', intent: 'disable' },
      },
      {
        kind: 'configured-reply',
        request: { authorIdentity: '@bob@fake.example', replyKind: 'greeting', replyRef: 'ref' },
      },
      { kind: 'item', item: { itemId: siloItemId(later.id), item: later } },
    ],
    writeConfiguredReply: async () => {
      replies += 1;
    },
  });
  const w = await walkthrough({ extension });
  const original = w.repo.addBlocklistEntry.bind(w.repo);
  let failOnce = true;
  const patched = w.repo as unknown as {
    addBlocklistEntry: typeof w.repo.addBlocklistEntry;
  };
  patched.addBlocklistEntry = async (entry) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('simulated blocklist transition failure');
    }
    return original(entry);
  };
  const cursorBefore = (await w.repo.getSiloAccount(w.account.id))?.cursor;
  await assert.rejects(
    () => w.pipeline.recordPoll(w.account.id),
    /simulated blocklist transition failure/,
  );
  assert.equal(replies, 0, 'the later configured reply was not reached');
  assert.equal((await w.repo.getSiloAccount(w.account.id))?.cursor, cursorBefore);
  assert.deepEqual(await w.repo.listBlocklistEntries(), []);
  assert.equal((await w.repo.listInteractions(w.account.id)).length, 0);

  const retried = await w.pipeline.recordPoll(w.account.id);
  assert.equal(retried.fetched, 1);
  assert.equal(retried.created, 1);
  assert.equal(replies, 1, 'the retried batch reaches the configured reply once');
  assert.equal((await w.repo.listBlocklistEntries()).length, 1);
});

test('an account-status stream entry reads only the exact extension-wide state, replies at its stream position, never counts as fetched and writes no blocklist entry', async () => {
  const first = item({
    id: 'before-status',
    classified: 'in-reply-to',
    links: [link(`${OWN}/post/1`)],
  });
  const second = item({
    id: 'after-status',
    classified: 'like-of',
    links: [link(`${OWN}/post/1`)],
  });
  const received: Array<{
    readonly request: AccountStatusRequest;
    readonly status: AccountStatus;
  }> = [];
  const extension = fakeExtension({
    items: [first, second],
    stream: [
      { kind: 'item', item: { itemId: siloItemId(first.id), item: first } },
      {
        kind: 'account-status',
        request: { authorIdentity: '@bob@fake.example', replyRef: 'opaque-status-ref' },
      },
      { kind: 'item', item: { itemId: siloItemId(second.id), item: second } },
    ],
    writeAccountStatusReply: async (_ctx, _identity, request, status) => {
      received.push({ request, status });
    },
  });
  const w = await walkthrough({ extension });
  // Rows that must not count as @bob@fake.example being disabled extension-wide.
  await w.repo.addBlocklistEntry({
    scope: { extensionId: 'fake', channelKey: 'channel:1' },
    authorIdentity: '@bob@fake.example',
  });
  await w.repo.addBlocklistEntry({
    scope: { extensionId: 'fake', channelKey: '*' },
    authorIdentity: '@carol@fake.example',
  });
  await w.repo.addBlocklistEntry({
    scope: { extensionId: 'other', channelKey: '*' },
    authorIdentity: '@bob@fake.example',
  });
  const entriesBefore = await w.repo.listBlocklistEntries();

  const enabledPoll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(enabledPoll.fetched, 2, 'only ordinary items count as fetched');
  assert.equal(enabledPoll.created, 2);
  assert.equal(enabledPoll.suppressed, 0);
  assert.deepEqual(received, [
    {
      request: { authorIdentity: '@bob@fake.example', replyRef: 'opaque-status-ref' },
      status: 'enabled',
    },
  ]);
  assert.deepEqual(await w.repo.listBlocklistEntries(), entriesBefore, 'reading status writes nothing');
  const methods = w.log.methods();
  const replyIndex = methods.indexOf('writeAccountStatusReply');
  assert.ok(replyIndex > 0, 'the status reply write-back ran');
  assert.equal(
    methods.slice(0, replyIndex).filter((method) => method === 'classify').length,
    1,
    'the first item precedes the status request',
  );
  assert.equal(
    methods.slice(replyIndex + 1).filter((method) => method === 'classify').length,
    1,
    'the later item follows the status request',
  );
  assert.equal(
    w.logger.entries.some((entry) => entry.message === 'account blocklist control applied'),
    false,
  );
  assert.equal(
    w.logger.entries.some((entry) => entry.message === 'account control event applied'),
    false,
  );
  const statusLog = one(w.logger.entries, 'account status event read');
  assert.equal(statusLog.level, 'info');
  const statusFields = fields(statusLog);
  assert.equal(statusFields['authorIdentity'], '@bob@fake.example');
  assert.equal(statusFields['status'], 'enabled');
  assert.equal(statusFields['channelScope'], 'fake:*');
  assert.equal(statusFields['extensionId'], 'fake');
  assert.equal(statusFields['siloAccountId'], w.account.id);
  assert.equal('replyRef' in statusFields, false, 'the opaque reply reference is not logged');

  await w.repo.addBlocklistEntry({
    scope: { extensionId: 'fake', channelKey: '*' },
    authorIdentity: '@bob@fake.example',
  });
  const entriesDisabled = await w.repo.listBlocklistEntries();
  await w.pipeline.recordPoll(w.account.id);
  assert.deepEqual(received.at(-1), {
    request: { authorIdentity: '@bob@fake.example', replyRef: 'opaque-status-ref' },
    status: 'disabled',
  });
  assert.deepEqual(
    await w.repo.listBlocklistEntries(),
    entriesDisabled,
    'a disabled status reply never adds, removes or rewrites an entry',
  );
});

test('a thrown or missing account-status reply write-back is caught with metadata only and later stream elements continue', async () => {
  for (const variant of ['thrown', 'missing'] as const) {
    const after = item({
      id: `after-status-${variant}`,
      classified: 'like-of',
      links: [link(`${OWN}/post/1`)],
    });
    const extension = fakeExtension({
      items: [after],
      stream: [
        {
          kind: 'account-status',
          request: { authorIdentity: '@bob@fake.example', replyRef: 'opaque-status-ref' },
        },
        { kind: 'item', item: { itemId: siloItemId(after.id), item: after } },
      ],
      ...(variant === 'thrown'
        ? {
            writeAccountStatusReply: async (): Promise<void> => {
              throw new Error('PRIVATE-STATUS-DIAGNOSTIC');
            },
          }
        : {}),
    });
    const w = await walkthrough({ extension });
    const poll = await w.pipeline.recordPoll(w.account.id);

    assert.equal(poll.fetched, 1, variant);
    assert.equal(poll.created, 1, `${variant}: the later item still processes`);
    const warning = one(
      w.logger.entries,
      variant === 'thrown'
        ? 'account status reply failed'
        : 'account status reply is not supported by the extension',
    );
    assert.equal(warning.level, 'warn');
    const warningFields = fields(warning);
    assert.equal(warningFields['siloAccountId'], w.account.id, variant);
    assert.equal(warningFields['extensionId'], 'fake', variant);
    assert.equal(warningFields['authorIdentity'], '@bob@fake.example', variant);
    assert.equal(warningFields['status'], 'enabled', variant);
    assert.equal(warningFields['channelScope'], 'fake:*', variant);
    assert.equal('error' in warningFields, false, 'the core logs no extension-owned error text');
    assert.equal(JSON.stringify(w.logger.entries).includes('PRIVATE-STATUS-DIAGNOSTIC'), false);
    assert.equal(JSON.stringify(w.logger.entries).includes('opaque-status-ref'), false);
  }
});

test('an account-status read failure propagates before cursor save, writes no reply and retries the batch', async () => {
  const later = item({
    id: 'after-status-read-failure',
    classified: 'like-of',
    links: [link(`${OWN}/post/1`)],
  });
  const received: AccountStatus[] = [];
  const extension = fakeExtension({
    items: [later],
    nextCursor: 'next-cursor',
    stream: [
      {
        kind: 'account-status',
        request: { authorIdentity: '@bob@fake.example', replyRef: 'ref' },
      },
      { kind: 'item', item: { itemId: siloItemId(later.id), item: later } },
    ],
    writeAccountStatusReply: async (_ctx, _identity, _request, status) => {
      received.push(status);
    },
  });
  const w = await walkthrough({ extension });
  const original = w.repo.isBlocklisted.bind(w.repo);
  let failOnce = true;
  const patched = w.repo as unknown as {
    isBlocklisted: typeof w.repo.isBlocklisted;
  };
  patched.isBlocklisted = async (entry) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('simulated blocklist read failure');
    }
    return original(entry);
  };
  const cursorBefore = (await w.repo.getSiloAccount(w.account.id))?.cursor;
  await assert.rejects(
    () => w.pipeline.recordPoll(w.account.id),
    /simulated blocklist read failure/,
  );
  assert.deepEqual(received, [], 'no status reply was written for the failed read');
  assert.equal((await w.repo.getSiloAccount(w.account.id))?.cursor, cursorBefore);
  assert.equal((await w.repo.listInteractions(w.account.id)).length, 0);

  const retried = await w.pipeline.recordPoll(w.account.id);
  assert.equal(retried.fetched, 1);
  assert.equal(retried.created, 1);
  assert.deepEqual(received, ['enabled']);
  assert.notEqual((await w.repo.getSiloAccount(w.account.id))?.cursor, cursorBefore);
});

test('recording an observation computes targets from the resolved link destination while storing the raw link and hash', async () => {
  const wrapper = 'https://wrapper.example/go?to=https%3A%2F%2Fown.example%2Fposts%2F1';
  const destination = 'https://own.example/posts/1?ref=wrapped#section';
  const rawItem = item({
    id: 'wrapped-comment',
    classified: 'in-reply-to',
    body: 'A comment carrying a wrapped link.',
    links: [link(wrapper, 'reply-to')],
  });
  const transport = new ScriptedTransport();
  const resolving = await walkthrough({
    extension: fakeExtension({
      id: 'fake',
      items: [rawItem],
      expandLinkUrl: (url) => (url === wrapper ? destination : null),
    }),
    transport,
  });
  const poll = await resolving.pipeline.recordPoll(resolving.account.id);
  assert.equal(poll.created, 1);
  assert.deepEqual(
    poll.sourcePagesMinted.map((page) => page.opaqueId),
    ['opaque-1'],
  );

  const interaction = await resolving.repo.findInteractionBySiloItem(
    resolving.account.id,
    'wrapped-comment',
  );
  assert.ok(interaction !== undefined);
  assert.deepEqual(
    interaction.links,
    [link(wrapper, 'reply-to')],
    'the stored link keeps the published wrapper URL',
  );
  const page = await resolving.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  assert.deepEqual(
    (await resolving.repo.listTargets(page.id)).map((target) => [
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [[destination, 'sent', 1]],
  );
  assert.deepEqual(
    transport.requests.map((request) => [request.source, request.target]),
    [[`${resolving.baseUrl}/i/${page.opaqueId}`, destination]],
  );
  const resolverCall = resolving.log.calls.find((call) => call.method === 'expandLinkUrl');
  assert.deepEqual(
    resolverCall?.values,
    [wrapper, resolving.account.identity.accountId],
    'the resolver receives the published URL and the account-bound identity',
  );

  const rendered = await resolving.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  const parsed = mf2(rendered.html, { baseUrl: rendered.sourceUrl });
  assert.deepEqual(parsed.items[0]?.properties['in-reply-to'], [destination]);
  assert.ok(
    rendered.html.includes(`href="${destination}"`),
    'the stored source page links to the decoded destination exactly',
  );
  assert.equal(rendered.html.includes(wrapper), false, 'the wrapper URL is not rendered as a target');
  await settle();

  // The same item recorded by an extension with no resolver stays raw and targetless.
  const plain = await walkthrough({
    extension: fakeExtension({ id: 'fake', items: [rawItem] }),
  });
  const plainPoll = await plain.pipeline.recordPoll(plain.account.id);
  assert.deepEqual(plainPoll.sourcePagesMinted, []);
  const plainInteraction = await plain.repo.findInteractionBySiloItem(
    plain.account.id,
    'wrapped-comment',
  );
  assert.ok(plainInteraction !== undefined);
  assert.deepEqual(plainInteraction.links, [link(wrapper, 'reply-to')]);
  assert.equal(
    plainInteraction.contentHash,
    interaction.contentHash,
    'the content hash keeps using the raw normalized values',
  );
  assert.equal(
    plain.log.calls.some((call) => call.method === 'expandLinkUrl'),
    false,
    'an extension without the optional method is never asked to expand',
  );
});

test('a source page refresh resolves the edited stored wrapper link and adds the decoded target', async () => {
  const wrapperOne = 'https://wrapper.example/go?to=https%3A%2F%2Fown.example%2Fposts%2F1';
  const wrapperTwo = 'https://wrapper.example/go?to=https%3A%2F%2Fown.example%2Fposts%2F2';
  const destinationOne = 'https://own.example/posts/1';
  const destinationTwo = 'https://own.example/posts/2';
  const transport = new ScriptedTransport();
  const extension = fakeExtension({
    id: 'fake',
    items: [
      item({ id: 'reply-1', body: 'original', links: [link(wrapperOne, 'reply-to')] }),
    ],
    expandLinkUrl: (url) =>
      url === wrapperOne ? destinationOne : url === wrapperTwo ? destinationTwo : null,
  });
  const w = await walkthrough({ extension, transport });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  assert.deepEqual(
    (await w.repo.listTargets(page.id)).map((target) => [
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [[destinationOne, 'sent', 1]],
  );

  extension.setItems([
    item({
      id: 'reply-1',
      body: 'edited on the silo',
      links: [link(wrapperTwo, 'reply-to')],
    }),
  ]);
  const triggering = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(triggering !== undefined);
  assert.ok(
    triggering.html.includes(destinationOne),
    'the triggering response is still the stored snapshot',
  );
  await settle();

  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
  assert.ok(interaction !== undefined);
  assert.deepEqual(
    interaction.links,
    [link(wrapperTwo, 'reply-to')],
    'the refreshed record stores the raw edited wrapper link',
  );
  assert.deepEqual(
    (await w.repo.listTargets(page.id)).map((target) => [
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [
      [destinationOne, 'sent', 2],
      [destinationTwo, 'sent', 1],
    ],
  );
  assert.deepEqual(
    transport.requests.slice(1).map((request) => request.target).sort(),
    [destinationOne, destinationTwo].sort(),
  );

  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes(`href="${destinationTwo}"`));
  assert.equal(rendered.html.includes(destinationOne), false);
  await settle();
});
