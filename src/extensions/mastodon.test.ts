import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { mf2 } from 'microformats-parser';

import { SiloError, siloItemId } from '../extension/interface.ts';
import type { ExtensionContext, SiloIdentity } from '../extension/interface.ts';
import { runCli } from '../cli.ts';
import { parseConfiguration } from '../config/configuration.ts';
import { AVATAR_MAX_BYTES, inspectAvatarImage } from '../core/avatar.ts';
import type { AvatarUploader, AvatarUploadInput } from '../core/avatar-storage.ts';
import {
  BLOCKLIST_REFUSAL_REASON,
  formatChannelScope,
  resolveChannelScope,
} from '../core/blocklist.ts';
import { contentHash } from '../core/content-hash.ts';
import { ENCRYPTION_KEY_ENV } from '../core/credential-cipher.ts';
import { Pipeline } from '../core/pipeline.ts';
import { RESPONSE_TRUNCATED_HEADER } from '../delivery/extension-fetch.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import {
  FakeClock,
  CollectingLogger,
  ScriptedTransport,
  fields,
  one,
} from '../fixtures/test-doubles.ts';
import {
  countingIds,
  TEST_ENCRYPTION_KEY,
  testCredentialCipher,
} from '../fixtures/harness.ts';
import { startServer } from '../fixtures/local-server.ts';
import type { LocalServer } from '../fixtures/local-server.ts';
import { InMemoryRepository } from '../repository/memory.ts';
import { PollScheduler } from '../scheduling/poll-scheduler.ts';
import { startService } from '../service/service.ts';
import { jpegBytes, pngBytes, pngOfLength } from '../fixtures/avatar-images.ts';
import { createExtensionRegistry } from './index.ts';
import {
  MASTODON_CAPABILITIES,
  MASTODON_POLL_BOUNDS,
  MASTODON_SCOPES,
  mastodonAuthorNativeId,
  mastodonAuthorProfile,
  mastodonExtension,
} from './mastodon.ts';
import type { MastodonAccount, MastodonItem, MastodonStatus } from './mastodon.ts';

/**
 * Ticket 09: the Mastodon extension's pure rules.
 *
 * Raw status-shaped records go in; the closed classification, normalized
 * interaction, target links, and per-instance URL canonicalization come out.
 * No network or Mastodon server is needed here.
 */

const INSTANCE = 'https://instance.example';
const ALICE: SiloIdentity = {
  accountId: 'mastodon:instance.example:1',
  displayName: 'Alice',
  profileUrl: 'https://instance.example/@alice',
};
const ALICE_ACCOUNT: MastodonAccount = {
  id: '1',
  username: 'alice',
  acct: 'alice',
  display_name: 'Alice',
  url: 'https://instance.example/@alice',
  avatar: 'https://instance.example/avatars/alice.png',
};
const BOB_ACCOUNT: MastodonAccount = {
  id: '2',
  username: 'bob',
  acct: 'bob@elsewhere.example',
  display_name: 'Bob',
  url: 'https://elsewhere.example/@bob',
  avatar: 'https://elsewhere.example/avatars/bob.png',
};

function status(overrides: Partial<MastodonStatus> = {}): MastodonStatus {
  return {
    id: '100',
    account: ALICE_ACCOUNT,
    content: '<p>An article about <a href="https://own.example/posts/1">webmentions</a>.</p>',
    created_at: '2026-01-02T03:04:05.000Z',
    visibility: 'public',
    favourites_count: 0,
    reblogs_count: 0,
    replies_count: 0,
    in_reply_to_id: null,
    url: 'https://instance.example/@alice/100',
    uri: 'https://instance.example/users/alice/statuses/100',
    ...overrides,
  };
}

function reply(overrides: Partial<MastodonStatus> = {}): MastodonStatus {
  return status({
    id: '200',
    account: BOB_ACCOUNT,
    content: '<p>A useful reply.</p>',
    in_reply_to_id: '100',
    url: 'https://elsewhere.example/@bob/200',
    uri: 'https://elsewhere.example/users/bob/statuses/200',
    ...overrides,
  });
}

const extension = mastodonExtension({
  instanceUrl: INSTANCE,
  clientId: 'luigi-client-id',
  clientSecret: 'luigi-client-secret',
});

function normalizeContent(
  content: string,
  overrides: Partial<MastodonStatus> = {},
): ReturnType<typeof extension.normalize> {
  return extension.normalize(
    { kind: 'status', status: status({ content, ...overrides }) },
    ALICE,
  );
}

test('the Mastodon extension declares a read-only redirect flow, its capabilities, bounds, and error mapping', () => {
  assert.equal(extension.id, 'mastodon');
  assert.equal(extension.displayName, 'Mastodon');
  assert.equal(extension.credentialFlow.kind, 'redirect');
  if (extension.credentialFlow.kind !== 'redirect') return;
  const authorizationUrl = new URL(extension.credentialFlow.startUrl);
  assert.equal(authorizationUrl.origin + authorizationUrl.pathname, `${INSTANCE}/oauth/authorize`);
  assert.equal(authorizationUrl.searchParams.get('client_id'), 'luigi-client-id');
  assert.deepEqual(extension.credentialFlow.scopes, [...MASTODON_SCOPES]);
  assert.ok(extension.credentialFlow.scopes.length > 0);
  for (const scope of extension.credentialFlow.scopes) {
    assert.match(scope, /^read(?::|$)/, `${scope} is a read-only Mastodon scope`);
  }
  assert.deepEqual(extension.capabilities, MASTODON_CAPABILITIES);
  assert.equal(extension.capabilities.canEnumerateReactions, true);
  assert.equal(extension.capabilities.supportsSingleItemFetch, true);
  assert.deepEqual(extension.pollBounds, MASTODON_POLL_BOUNDS);
  assert.ok(MASTODON_POLL_BOUNDS.minMs < MASTODON_POLL_BOUNDS.maxMs);
});

test('Mastodon HTTP errors map revoked credentials to disable, rate limits to back-off, and transient failures to retry', () => {
  assert.equal(extension.classifyError(new SiloError('unauthorized', 401)), 'disable');
  assert.equal(extension.classifyError(new SiloError('forbidden', 403)), 'disable');
  assert.equal(extension.classifyError(new SiloError('slow down', 429)), 'rateLimited');
  assert.equal(extension.classifyError(new SiloError('request timeout', 408)), 'transient');
  assert.equal(extension.classifyError(new SiloError('server error', 500)), 'transient');
  assert.equal(extension.classifyError(new SiloError('bad gateway', 502)), 'transient');
  assert.equal(extension.classifyError(new Error('connection reset')), 'transient');
  assert.equal(extension.classifyError(new SiloError('not found', 404)), 'permanent');
});

test('only a reply whose immediate parent is the tracked own post is a reply; nested replies classify as nothing', () => {
  const own = status();
  const ownPost: MastodonItem = { kind: 'status', status: own, subject: own };
  assert.equal(extension.classify(ownPost, ALICE), 'own-post');

  const directReply: MastodonItem = {
    kind: 'status',
    status: reply({ id: '201', in_reply_to_id: '100' }),
    subject: own,
  };
  const nestedReply: MastodonItem = {
    kind: 'status',
    status: reply({ id: '202', in_reply_to_id: '201' }),
    subject: own,
  };
  const deeperReply: MastodonItem = {
    kind: 'status',
    status: reply({ id: '203', in_reply_to_id: '202' }),
    subject: own,
  };
  // The user's own reply is not a tracked root when it answered another comment.
  const replyToSelfAuthoredReply: MastodonItem = {
    kind: 'status',
    status: reply({ id: '204', in_reply_to_id: '201', account: ALICE_ACCOUNT }),
    subject: own,
  };
  const missingSubject: MastodonItem = {
    kind: 'status',
    status: reply({ id: '205', in_reply_to_id: '100' }),
  };
  const ownDirectReply: MastodonItem = {
    kind: 'status',
    status: reply({ id: '206', in_reply_to_id: '100', account: ALICE_ACCOUNT }),
    subject: own,
  };
  assert.equal(extension.classify(directReply, ALICE), 'in-reply-to');
  assert.equal(extension.classify(ownDirectReply, ALICE), 'in-reply-to');
  for (const item of [
    nestedReply,
    deeperReply,
    replyToSelfAuthoredReply,
    missingSubject,
  ]) {
    assert.equal(extension.classify(item, ALICE), null);
  }
});

test('a direct comment quoting one of the user own articles remains an in-reply-to interaction and keeps the article as a target', () => {
  const quotedReply: MastodonItem = {
    kind: 'status',
    status: reply({
      id: '203',
      content:
        '<p>I quoted <a href="https://own.example/articles/42">this article</a> and replied.</p>',
      in_reply_to_id: '100',
      quote: status({
        id: '42',
        account: ALICE_ACCOUNT,
        url: 'https://instance.example/@alice/42',
        content: '<p><a href="https://own.example/articles/42">https://own.example/articles/42</a></p>',
      }),
    }),
    subject: status(),
  };
  assert.equal(extension.classify(quotedReply, ALICE), 'in-reply-to');
  const normalized = extension.normalize(quotedReply, ALICE);
  assert.ok(normalized.links.some((link) => link.url === 'https://own.example/articles/42'));
  assert.equal(normalized.authorIdentity, 'mastodon:instance.example:2');

  const standaloneQuote: MastodonItem = {
    kind: 'status',
    status: reply({ id: '210', in_reply_to_id: null, quote: status({ id: '42' }) }),
    subject: status(),
  };
  assert.equal(extension.classify(standaloneQuote, ALICE), null);
});

test('a favourite is a like and a boost is a reshare, with the subject post links attached', () => {
  const own = status();
  const favourite: MastodonItem = { kind: 'favourite', status: own, actor: BOB_ACCOUNT };
  const boost: MastodonItem = { kind: 'reblog', status: own, actor: BOB_ACCOUNT };
  assert.equal(extension.classify(favourite, ALICE), 'like-of');
  assert.equal(extension.classify(boost, ALICE), 'repost-of');
  for (const item of [favourite, boost]) {
    const normalized = extension.normalize(item, ALICE);
    assert.equal(normalized.authorIdentity, 'mastodon:instance.example:2');
    assert.ok(normalized.links.some((link) => link.url === 'https://own.example/posts/1'));
    assert.equal(normalized.isPublic, true);
  }
});

test('Mastodon normalized interactions omit the channel key, leaving scope to the account identity', () => {
  const own = status();
  const items: MastodonItem[] = [
    { kind: 'status', status: reply(), subject: own },
    { kind: 'favourite', status: own, actor: BOB_ACCOUNT },
    { kind: 'reblog', status: own, actor: BOB_ACCOUNT },
  ];
  for (const item of items) {
    const normalized = extension.normalize(item, ALICE);
    assert.equal('channelKey' in normalized, false, 'a Mastodon silo has no channel structure');
    assert.equal(normalized.channelKey, undefined);
    assert.equal(
      formatChannelScope(resolveChannelScope('mastodon', ALICE.accountId, normalized.channelKey)),
      'mastodon:mastodon:instance.example:1',
    );
    // An extension alias is a distinct scope over the same account identity.
    assert.equal(
      formatChannelScope(
        resolveChannelScope('mastodon-work', ALICE.accountId, normalized.channelKey),
      ),
      'mastodon-work:mastodon:instance.example:1',
    );
  }
});

test('Mastodon derives reply, favourite and boost identity from the instance host and numeric account id, unchanged by a rename', () => {
  const own = status();
  const before: MastodonItem[] = [
    { kind: 'status', status: reply(), subject: own },
    { kind: 'favourite', status: own, actor: BOB_ACCOUNT },
    { kind: 'reblog', status: own, actor: BOB_ACCOUNT },
  ];
  const renamedBob: MastodonAccount = {
    ...BOB_ACCOUNT,
    username: 'bob-renamed',
    acct: 'bob-renamed@elsewhere.example',
    display_name: 'Bob Renamed',
    url: 'https://elsewhere.example/@bob-renamed',
  };
  const after: MastodonItem[] = [
    { kind: 'status', status: reply({ account: renamedBob }), subject: own },
    { kind: 'favourite', status: own, actor: renamedBob },
    { kind: 'reblog', status: own, actor: renamedBob },
  ];
  const kinds = ['in-reply-to', 'like-of', 'repost-of'] as const;
  for (const [index, item] of before.entries()) {
    const normalized = extension.normalize(item, ALICE);
    assert.equal(normalized.authorIdentity, 'mastodon:instance.example:2', kinds[index]);
    assert.equal(normalized.authorNativeId, 'instance.example:2', kinds[index]);
    const renamed = extension.normalize(after[index]!, ALICE);
    assert.equal(renamed.authorIdentity, normalized.authorIdentity);
    assert.equal(renamed.authorNativeId, normalized.authorNativeId);
    assert.deepEqual(renamed.links, normalized.links, 'link attribution survives the rename');
    assert.equal(renamed.authorProfile?.handle, '@bob-renamed@elsewhere.example');
    assert.equal(
      contentHash({
        kind: kinds[index]!,
        authorIdentity: renamed.authorIdentity,
        body: renamed.body,
        ...(renamed.siloUrl === undefined ? {} : { siloUrl: renamed.siloUrl }),
        publishedAt: renamed.publishedAt,
        links: renamed.links,
      }),
      contentHash({
        kind: kinds[index]!,
        authorIdentity: normalized.authorIdentity,
        body: normalized.body,
        ...(normalized.siloUrl === undefined ? {} : { siloUrl: normalized.siloUrl }),
        publishedAt: normalized.publishedAt,
        links: normalized.links,
      }),
      'a rename leaves the re-send hash unchanged',
    );
  }
});

test('Mastodon classification and author identity keep using the connected account after a rename', () => {
  const renamedAlice: MastodonAccount = {
    ...ALICE_ACCOUNT,
    username: 'alice-renamed',
    acct: 'alice-renamed',
    display_name: 'Alice Renamed',
    url: 'https://instance.example/@alice-renamed',
  };
  const own = status({ account: renamedAlice });
  assert.equal(extension.classify({ kind: 'status', status: own, subject: own }, ALICE), 'own-post');
  const ownReply = reply({ id: '206', in_reply_to_id: '100', account: renamedAlice });
  const item: MastodonItem = { kind: 'status', status: ownReply, subject: status() };
  assert.equal(extension.classify(item, ALICE), 'in-reply-to');
  assert.equal(extension.normalize(item, ALICE).authorIdentity, ALICE.accountId);
  for (const reaction of [
    { kind: 'favourite', status: status(), actor: renamedAlice },
    { kind: 'reblog', status: status(), actor: renamedAlice },
  ] satisfies MastodonItem[]) {
    assert.equal(extension.normalize(reaction, ALICE).authorIdentity, ALICE.accountId);
  }
});

test('only Mastodon public visibility is public; unlisted, followers-only, direct, and unknown are not', () => {
  for (const visibility of ['public']) {
    const item: MastodonItem = {
      kind: 'status',
      status: reply({ visibility }),
      subject: status(),
    };
    assert.equal(extension.normalize(item, ALICE).isPublic, true);
  }
  for (const visibility of ['unlisted', 'private', 'direct', 'followers-only', '']) {
    const item: MastodonItem = {
      kind: 'status',
      status: reply({ visibility }),
      subject: status(),
    };
    assert.equal(
      extension.normalize(item, ALICE).isPublic,
      false,
      `${visibility} must not be mistaken for public`,
    );
  }
  const favouritedUnlisted: MastodonItem = {
    kind: 'favourite',
    status: status({ visibility: 'unlisted' }),
    actor: BOB_ACCOUNT,
  };
  assert.equal(extension.normalize(favouritedUnlisted, ALICE).isPublic, false);
});

test('Mastodon turns HTML content into plain text and carries status URLs and links', () => {
  const directReply: MastodonItem = {
    kind: 'status',
    status: reply({
      content:
        '<p>Hello &amp; welcome<br>to <a href="https://own.example/posts/1">the post</a>.</p>',
    }),
    subject: status(),
  };
  const normalized = extension.normalize(directReply, ALICE);
  assert.equal(normalized.body, 'Hello & welcome\nto the post.');
  assert.equal(normalized.siloUrl, 'https://elsewhere.example/@bob/200');
  assert.equal(normalized.publishedAt.toISOString(), '2026-01-02T03:04:05.000Z');
  assert.ok(normalized.links.some((link) => link.url === 'https://own.example/posts/1'));
});

test('Mastodon status HTML renders paragraphs, breaks, lists, blockquotes and headings as plain text', () => {
  const paragraphs = normalizeContent(
    '<p>First paragraph.</p><p>Second line<br>third line</p><p>Fourth &amp; last.</p>',
  );
  assert.equal(paragraphs.body, 'First paragraph.\nSecond line\nthird line\nFourth & last.');

  const structured = normalizeContent(
    '<h2>Mixed Case Heading</h2><p>Intro:</p>' +
      '<ul><li>First item</li><li>Second item with <strong>bold</strong></li></ul>' +
      '<ol><li>Step one</li><li>Step two</li></ol>' +
      '<blockquote><p>Quoted line</p><p>Another quoted line</p></blockquote>' +
      '<h3>Closing Heading</h3>',
  );
  assert.equal(
    structured.body,
    [
      'Mixed Case Heading',
      'Intro:',
      'First item',
      'Second item with bold',
      'Step one',
      'Step two',
      'Quoted line',
      'Another quoted line',
      'Closing Heading',
    ].join('\n'),
  );

  const nestedList = normalizeContent(
    '<ul><li>Outer one<ul><li>Inner one</li><li>Inner two</li></ul></li><li>Outer two</li></ul>',
  );
  assert.equal(nestedList.body, 'Outer one\nInner one\nInner two\nOuter two');

  const spaced = normalizeContent(
    '<p>Above</p><p></p><p><br></p><p>Below</p><p>Hello&nbsp; world&nbsp;again</p>',
  );
  assert.equal(spaced.body, 'Above\n\nBelow\nHello  world again');
});

test('Mastodon plain-text fallback keeps literal newlines, repeated spaces and tidy rules', () => {
  const normalized = extension.normalize(
    {
      kind: 'status',
      status: status({
        content: undefined,
        text: '  line1  with  spaces\nline2\t\n\n\nline4  \n',
      }),
    },
    ALICE,
  );

  assert.equal(normalized.body, 'line1  with  spaces\nline2\n\nline4');

  const nonBreaking = extension.normalize(
    {
      kind: 'status',
      status: status({ content: undefined, text: 'non\u00a0breaking\u00a0\u00a0spaces' }),
    },
    ALICE,
  );
  assert.equal(nonBreaking.body, 'non breaking  spaces');
});

test('Mastodon status HTML preserves text-node newlines and tidies surrounding whitespace', () => {
  const normalized = normalizeContent(
    '<p>Hello\nworld</p><p>First line  \n\t second line\n\n\nfourth line</p>',
  );

  assert.equal(normalized.body, 'Hello\nworld\nFirst line\nsecond line\n\nfourth line');
});

test('Mastodon status HTML treats standard block elements as block boundaries', () => {
  const normalized = normalizeContent(
    '<p>Before</p><article>Article text</article><section>Section text</section>' +
      '<details><p>Details text</p></details><p>After</p>',
  );

  assert.equal(normalized.body, 'Before\nArticle text\nSection text\nDetails text\nAfter');
});

test('Mastodon status HTML decodes entities and cleans non-breaking spaces', () => {
  const normalized = normalizeContent(
    '<p>Fish &amp; chips&nbsp;cost &pound;5 &mdash; &#163;5 &#x1F355; ' +
      '&lt;b&gt;not bold&lt;/b&gt; &quot;quoted&quot; &#39;single&#39;</p>' +
      '<p>Spaced&nbsp;words&nbsp;&nbsp;here.</p>',
  );
  assert.equal(
    normalized.body,
    'Fish & chips cost £5 — £5 🍕 <b>not bold</b> "quoted" \'single\'\nSpaced words  here.',
  );
});

test('Mastodon status HTML hides non-visible content and keeps only anchor text for links', () => {
  const normalized = normalizeContent(
    '<p>Visible start</p>' +
      "<script>var markup = '<p>script words</p>';</script>" +
      '<style>.secret { color: red; }</style>' +
      '<!-- hidden comment words <a href="https://hidden.example/comment">hidden</a> -->' +
      '<p>Visible <a href="https://linked.example/post"><span class="x">linked <em>words</em></span></a> end</p>' +
      '<title>Hidden title</title><template><p>Template words</p></template>' +
      '<noscript>Noscript words</noscript><head><title>Head title</title></head>' +
      '<img src="https://image.example/a.png" alt="Image words"><svg><title>Icon title</title></svg>' +
      '<p>Visible end</p>',
  );
  assert.equal(normalized.body, 'Visible start\nVisible linked words end\nVisible end');
});

test('Mastodon status HTML tolerates malformed markup without throwing', () => {
  const unclosed =
    '<p>Unclosed <strong>bold <a href="https://example.com/a?x=1&amp;y=2">link text<p>Next paragraph without closing';
  const malformed = [
    unclosed,
    '<<< <p <a href= >broken &bogus; &#xZZ; &#0; <!-- unterminated',
    '<p>Dangling <b><i><a href="https://broken.example/x">text</p></div></span>',
    '<!-- only a comment',
    '<',
    '&',
  ];
  for (const content of malformed) {
    assert.doesNotThrow(() => normalizeContent(content), content);
  }
  const normalized = normalizeContent(unclosed);
  assert.equal(normalized.body, 'Unclosed bold link text\nNext paragraph without closing');
  assert.deepEqual(normalized.links, [{ url: 'https://example.com/a?x=1&y=2', role: 'in-body' }]);
});

test('Mastodon extracts decoded anchor hrefs in document order, skipping blanks and repeats', () => {
  const normalized = normalizeContent(
    '<p>' +
      '<a href="https://first.example/a?x=1&amp;y=2">First</a> ' +
      '<a href="https://first.example/a?x=1&amp;y=2">Duplicate</a> ' +
      '<a href=" https://second.example/&copy; ">Spaced entity</a> ' +
      '<a href="   ">Blank</a> ' +
      '<a href="">Empty</a> ' +
      '<a>No href</a> ' +
      '<a href=https://third.example/plain>Unquoted</a> ' +
      "<a href='https://fourth.example/single'>Single quoted</a> " +
      '<A HREF="https://fifth.example/upper">Upper case</A>' +
      '</p>',
  );
  assert.equal(
    normalized.body,
    'First Duplicate Spaced entity Blank Empty No href Unquoted Single quoted Upper case',
  );
  assert.deepEqual(normalized.links, [
    { url: 'https://first.example/a?x=1&y=2', role: 'in-body' },
    { url: 'https://second.example/©', role: 'in-body' },
    { url: 'https://third.example/plain', role: 'in-body' },
    { url: 'https://fourth.example/single', role: 'in-body' },
    { url: 'https://fifth.example/upper', role: 'in-body' },
  ]);
});

test('Mastodon links nested tags and nested anchors in parsed document order', () => {
  const nestedTags = normalizeContent(
    '<p><a href="https://nested.example/post"><span>Nested <strong>markup</strong></span> text</a> and <em>emphasis</em>.</p>',
  );
  assert.equal(nestedTags.body, 'Nested markup text and emphasis.');
  assert.deepEqual(nestedTags.links, [{ url: 'https://nested.example/post', role: 'in-body' }]);

  const nestedAnchors = normalizeContent(
    '<p><a href="https://outer.example/one">Outer <a href="https://inner.example/two">Inner</a> text</a> after</p>',
  );
  assert.equal(nestedAnchors.body, 'Outer Inner text after');
  assert.deepEqual(nestedAnchors.links, [
    { url: 'https://outer.example/one', role: 'in-body' },
    { url: 'https://inner.example/two', role: 'in-body' },
  ]);
});

test('Mastodon ignores anchors inside comments, scripts, styles, templates and noscript', () => {
  const normalized = normalizeContent(
    '<p>Visible <a href="https://visible.example/a">visible link</a></p>' +
      "<script>var fake = '<a href=\"https://script.example/hidden\">script</a>';</script>" +
      '<style>.x::before { content: "<a href=\'https://style.example/hidden\'>style</a>"; }</style>' +
      '<!-- <a href="https://comment.example/hidden">comment</a> -->' +
      '<template><a href="https://template.example/hidden">template</a></template>' +
      '<noscript><a href="https://noscript.example/hidden">noscript</a></noscript>' +
      '<p><a href="https://visible.example/b">second</a></p>',
  );
  assert.equal(normalized.body, 'Visible visible link\nsecond');
  assert.deepEqual(normalized.links, [
    { url: 'https://visible.example/a', role: 'in-body' },
    { url: 'https://visible.example/b', role: 'in-body' },
  ]);
});

test('Mastodon keeps first-seen link roles and order across body, card and quoted post links', () => {
  const subject = status({
    id: '100',
    content: '<p><a href="https://own.example/subject">own subject</a></p>',
  });
  const quoted = status({
    id: '300',
    content:
      '<p><a href="https://quote.example/post">quote</a> ' +
      '<a href="https://reply.example/first">already linked</a></p>',
  });
  const replyStatus = reply({
    id: '301',
    content:
      '<p><a href="https://reply.example/first">first</a> ' +
      '<a href="https://own.example/subject">subject duplicate</a> ' +
      '<a href="https://reply.example/second">second</a></p>',
    card: { url: 'https://card.example/story' },
    quote: quoted,
  });
  const normalized = extension.normalize(
    { kind: 'status', status: replyStatus, subject },
    ALICE,
  );
  assert.equal(normalized.body, 'first subject duplicate second');
  assert.deepEqual(normalized.links, [
    { url: 'https://own.example/subject', role: 'in-body' },
    { url: 'https://reply.example/first', role: 'in-body' },
    { url: 'https://reply.example/second', role: 'in-body' },
    { url: 'https://card.example/story', role: 'card' },
    { url: 'https://quote.example/post', role: 'quoted-post' },
  ]);
});

test('Mastodon extracts anchors from malformed HTML in document order without duplicating adopted anchors', () => {
  const normalized = normalizeContent(
    '<p>Before <a href="https://first.example/?a=1&amp;b=2">first <b>bold</p>' +
      '<p>After <a href="https://second.example/x">second</a> and ' +
      '<a href=" https://second.example/x ">again</a>',
  );
  assert.equal(normalized.body, 'Before first bold\nAfter second and again');
  assert.deepEqual(normalized.links, [
    { url: 'https://first.example/?a=1&b=2', role: 'in-body' },
    { url: 'https://second.example/x', role: 'in-body' },
  ]);
});

test('Mastodon canonicalizes status URLs for the authenticated instance only', () => {
  assert.equal(
    extension.canonicalizeSiloUrl('https://instance.example/@alice/100?x=1#frag', ALICE),
    '100',
  );
  assert.equal(
    extension.canonicalizeSiloUrl('https://instance.example/users/alice/statuses/100', ALICE),
    '100',
  );
  assert.equal(
    extension.canonicalizeSiloUrl('https://instance.example/web/statuses/100', ALICE),
    '100',
  );
  assert.equal(
    extension.canonicalizeSiloUrl('https://other.example/@alice/100', ALICE),
    null,
  );
  assert.equal(
    extension.canonicalizeSiloUrl('https://instance.example/about', ALICE),
    null,
  );
  assert.equal(extension.canonicalizeSiloUrl('not a url', ALICE), null);
});

const LOGGER = { debug(): void {}, warn(): void {} };

function context(
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  avatarsEnabled = true,
): ExtensionContext {
  return {
    fetch: fetchImpl,
    signal: new AbortController().signal,
    logger: LOGGER,
    avatarsEnabled,
  };
}

interface FakeMastodonState {
  readonly token: string;
  owner: MastodonAccount;
  /** Additional accounts served by `GET /api/v1/accounts/:id`, including absent ones. */
  accounts?: Map<string, MastodonAccount>;
  ownStatuses: MastodonStatus[];
  contexts: Map<string, MastodonStatus[]>;
  favourites: Map<string, MastodonAccount[]>;
  reblogs: Map<string, MastodonAccount[]>;
  catalog: Map<string, MastodonStatus>;
  rejectToken: boolean;
  forcedError?: {
    readonly path: string;
    readonly status: number;
    readonly headers?: Record<string, string>;
    remaining: number;
  };
}

interface FakeMastodon {
  readonly server: LocalServer;
  readonly state: FakeMastodonState;
  readonly tokenRequests: URLSearchParams[];
}

function respondJson(
  response: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(payload));
}

async function startFakeMastodon(
  t: TestContext,
  overrides: Partial<FakeMastodonState> = {},
): Promise<FakeMastodon> {
  const owner: MastodonAccount = {
    ...ALICE_ACCOUNT,
    url: 'https://instance.example/@alice',
  };
  const ownStatus = status({ id: '100', favourites_count: 1, reblogs_count: 1, replies_count: 2 });
  const direct = reply({ id: '201', in_reply_to_id: '100' });
  const nested = reply({
    id: '202',
    in_reply_to_id: '201',
    account: {
      id: '3',
      username: 'carol',
      acct: 'carol@third.example',
      display_name: 'Carol',
      url: 'https://third.example/@carol',
    },
    content: '<p>A nested reply.</p>',
  });
  const state: FakeMastodonState = {
    token: 'mastodon-access-token',
    owner,
    ownStatuses: [ownStatus],
    contexts: new Map([['100', [direct, nested]]]),
    favourites: new Map([['100', [{ ...BOB_ACCOUNT }]]]),
    reblogs: new Map([['100', [{ ...BOB_ACCOUNT }]]]),
    catalog: new Map([
      ['100', ownStatus],
      ['201', direct],
      ['202', nested],
    ]),
    rejectToken: false,
    ...overrides,
  };
  const tokenRequests: URLSearchParams[] = [];
  let origin = '';
  const server = await startServer((request, response) => {
    const url = new URL(request.path, origin);
    const path = url.pathname;

    if (request.method === 'GET' && path.startsWith('/avatars/')) {
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end(Buffer.from(pngBytes(1)));
      return;
    }

    if (request.method === 'GET' && path === '/oauth/authorize') {
      const redirectUri = url.searchParams.get('redirect_uri');
      if (redirectUri === null) {
        respondJson(response, 400, { error: 'missing redirect_uri' });
        return;
      }
      const callback = new URL(redirectUri);
      callback.searchParams.set('code', 'one-time-code');
      const returnedState = url.searchParams.get('state');
      if (returnedState !== null) callback.searchParams.set('state', returnedState);
      response.writeHead(302, { location: callback.toString() });
      response.end();
      return;
    }

    if (request.method === 'POST' && path === '/oauth/token') {
      const form = new URLSearchParams(request.body);
      tokenRequests.push(form);
      if (
        form.get('grant_type') !== 'authorization_code' ||
        form.get('code') !== 'one-time-code' ||
        form.get('client_id') !== 'luigi-client-id' ||
        form.get('client_secret') !== 'luigi-client-secret'
      ) {
        respondJson(response, 400, { error: 'invalid_grant' });
        return;
      }
      respondJson(response, 200, {
        access_token: state.token,
        token_type: 'Bearer',
        scope: MASTODON_SCOPES.join(' '),
        created_at: 1,
      });
      return;
    }

    if (!path.startsWith('/api/v1/')) {
      respondJson(response, 404, { error: 'not found' });
      return;
    }
    if (state.rejectToken || request.headers.authorization !== `Bearer ${state.token}`) {
      respondJson(response, 401, { error: 'The access token is invalid' });
      return;
    }
    const forced = state.forcedError;
    if (forced !== undefined && forced.remaining > 0 && path === forced.path) {
      forced.remaining -= 1;
      respondJson(response, forced.status, { error: 'forced failure' }, forced.headers ?? {});
      return;
    }

    if (path === '/api/v1/accounts/verify_credentials') {
      respondJson(response, 200, {
        ...localizeAccount(state.owner, origin),
        url: originForOwner(state, server),
      });
      return;
    }

    if (path === `/api/v1/accounts/${state.owner.id}/statuses`) {
      respondJson(response, 200, state.ownStatuses.map((entry) => localizeStatus(entry, origin)));
      return;
    }

    const accountMatch = /^\/api\/v1\/accounts\/([^/]+)$/.exec(path);
    if (accountMatch !== null) {
      const id = decodeURIComponent(accountMatch[1] ?? '');
      const accounts = new Map<string, MastodonAccount>();
      accounts.set(state.owner.id, state.owner);
      for (const list of [...state.favourites.values(), ...state.reblogs.values()]) {
        for (const account of list) accounts.set(account.id, account);
      }
      for (const [key, account] of state.accounts ?? []) accounts.set(key, account);
      const found = accounts.get(id);
      if (found === undefined) {
        respondJson(response, 404, { error: 'Record not found' });
      } else {
        respondJson(response, 200, localizeAccount(found, origin));
      }
      return;
    }

    const contextMatch = /^\/api\/v1\/statuses\/([^/]+)\/context$/.exec(path);
    if (contextMatch !== null) {
      const id = decodeURIComponent(contextMatch[1] ?? '');
      respondJson(response, 200, {
        ancestors: [],
        descendants: (state.contexts.get(id) ?? []).map((entry) =>
          localizeStatus(entry, origin),
        ),
      });
      return;
    }
    const favouriteMatch = /^\/api\/v1\/statuses\/([^/]+)\/favourited_by$/.exec(path);
    if (favouriteMatch !== null) {
      const id = decodeURIComponent(favouriteMatch[1] ?? '');
      respondJson(
        response,
        200,
        pageAccounts(state.favourites.get(id) ?? [], url.searchParams).map((account) =>
          localizeAccount(account, origin),
        ),
      );
      return;
    }
    const reblogMatch = /^\/api\/v1\/statuses\/([^/]+)\/reblogged_by$/.exec(path);
    if (reblogMatch !== null) {
      const id = decodeURIComponent(reblogMatch[1] ?? '');
      respondJson(
        response,
        200,
        pageAccounts(state.reblogs.get(id) ?? [], url.searchParams).map((account) =>
          localizeAccount(account, origin),
        ),
      );
      return;
    }
    const statusMatch = /^\/api\/v1\/statuses\/([^/]+)$/.exec(path);
    if (statusMatch !== null) {
      const id = decodeURIComponent(statusMatch[1] ?? '');
      const found = state.catalog.get(id);
      if (found === undefined) {
        respondJson(response, 404, { error: 'Record not found' });
      } else {
        respondJson(response, 200, localizeStatus(found, origin));
      }
      return;
    }
    respondJson(response, 404, { error: 'not found' });
  });
  origin = server.origin;
  t.after(() => server.close());
  return { server, state, tokenRequests };
}

/**
 * Point every test account's `/avatars/...` URL at the local fake API, so the
 * extension downloads avatar candidates from the test server.
 */
function localizeAvatarUrl(value: string | undefined, origin: string): string | undefined {
  if (typeof value !== 'string') return value;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return value;
    if (!parsed.pathname.startsWith('/avatars/')) return value;
    return `${origin}${parsed.pathname}${parsed.search}`;
  } catch {
    return value;
  }
}

function localizeAccount(account: MastodonAccount, origin: string): MastodonAccount {
  return {
    ...account,
    ...(account.avatar === undefined
      ? {}
      : { avatar: localizeAvatarUrl(account.avatar, origin) }),
    ...(account.avatar_static === undefined
      ? {}
      : { avatar_static: localizeAvatarUrl(account.avatar_static, origin) }),
  };
}

function localizeStatus(status: MastodonStatus, origin: string): MastodonStatus {
  return {
    ...status,
    account: localizeAccount(status.account, origin),
    ...(status.reblog === undefined || status.reblog === null
      ? {}
      : { reblog: localizeStatus(status.reblog, origin) }),
    ...(status.quote === undefined || status.quote === null
      ? {}
      : { quote: localizeStatus(status.quote, origin) }),
  };
}

function pageAccounts(
  accounts: readonly MastodonAccount[],
  query: URLSearchParams,
): readonly MastodonAccount[] {
  const maxId = query.get('max_id');
  const requested = Number(query.get('limit') ?? '40');
  const limit = Number.isFinite(requested) && requested > 0 ? Math.trunc(requested) : 40;
  let remaining = accounts;
  if (maxId !== null) {
    const index = remaining.findIndex((account) => account.id === maxId);
    remaining = index === -1 ? [] : remaining.slice(index + 1);
  }
  return remaining.slice(0, limit);
}

/** The owner's profile URL on the local instance, where the server origin is known. */
function originForOwner(state: FakeMastodonState, server: LocalServer): string {
  return `${server.origin}/@${state.owner.username}`;
}

async function localIdentity(
  fake: FakeMastodon,
  ext: ReturnType<typeof mastodonExtension>,
): Promise<SiloIdentity> {
  return ext.deriveIdentity(context(), fake.state.token);
}

function localExtension(fake: FakeMastodon): ReturnType<typeof mastodonExtension> {
  return mastodonExtension({
    instanceUrl: fake.server.origin,
    clientId: 'luigi-client-id',
    clientSecret: 'luigi-client-secret',
  });
}

test('Mastodon exchanges the redirect code, derives the authenticated instance identity, and authenticates its API calls with the credential', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const token = await ext.exchangeAuthorizationCode(context(), {
    code: 'one-time-code',
    state: 'state-1',
    redirectUri: 'http://127.0.0.1:9999/admin/oauth/callback',
  });
  assert.equal(token, 'mastodon-access-token');
  assert.equal(fake.tokenRequests.length, 1);
  assert.equal(fake.tokenRequests[0]?.get('redirect_uri'), 'http://127.0.0.1:9999/admin/oauth/callback');

  const identity = await ext.deriveIdentity(context(), token);
  const host = new URL(fake.server.origin).host;
  assert.equal(identity.accountId, `mastodon:${host}:1`);
  assert.equal(identity.displayName, 'Alice');
  assert.equal(identity.profileUrl, `${fake.server.origin}/@alice`);
  assert.equal(identity.avatarUrl, `${fake.server.origin}/avatars/alice.png`);
  const verify = fake.server.requests.find((request) => request.path === '/api/v1/accounts/verify_credentials');
  assert.equal(verify?.headers.authorization, 'Bearer mastodon-access-token');
  assert.equal(
    ext.canonicalizeSiloUrl(`${fake.server.origin}/@alice/100`, identity),
    '100',
  );
});

test('a Mastodon poll reads own posts before reactions, expands nested replies, and the next quiet poll skips every reaction list', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const identity = await localIdentity(fake, ext);

  const first = await ext.fetchItems(context(), identity, fake.state.token);
  assert.ok(first.nextCursor !== undefined);
  const byKind = (kind: MastodonItem['kind']) =>
    first.items.filter((entry) => entry.item.kind === kind);
  const ownPosts = first.items.filter(
    (entry) => ext.classify(entry.item, identity) === 'own-post',
  );
  assert.equal(ownPosts.length, 1);
  assert.equal(ext.classify(byKind('favourite')[0]!.item, identity), 'like-of');
  assert.equal(ext.classify(byKind('reblog')[0]!.item, identity), 'repost-of');
  const replies = first.items.filter(
    (entry) => ext.classify(entry.item, identity) === 'in-reply-to',
  );
  assert.deepEqual(
    replies.map((entry) => entry.itemId),
    ['201'],
    'only the direct comment becomes an in-reply-to interaction',
  );
  assert.ok(
    ext.normalize(replies[0]!.item, identity).links.some(
      (link) => link.url === 'https://own.example/posts/1',
    ),
    'the direct comment targets the article linked by the own post',
  );
  const nested = first.items.find((entry) => entry.itemId === '202');
  assert.ok(nested !== undefined, 'the nested reply is still fetched for classification');
  assert.equal(
    ext.classify(nested.item, identity),
    null,
    'a reply whose immediate parent is another reply is classified as nothing',
  );

  const firstPaths = fake.server.requests.map((request) => new URL(request.path, fake.server.origin).pathname);
  assert.ok(firstPaths.indexOf('/api/v1/accounts/1/statuses') < firstPaths.indexOf('/api/v1/statuses/100/favourited_by'));
  for (const request of fake.server.requests.filter((entry) => entry.path.startsWith('/api/v1/'))) {
    assert.equal(request.headers.authorization, `Bearer ${fake.state.token}`);
  }
  assert.equal(ext.normalize(byKind('favourite')[0]!.item, identity).isPublic, true);

  const beforeQuiet = fake.server.requests.length;
  const second = await ext.fetchItems(
    { ...context(), cursor: first.nextCursor },
    identity,
    fake.state.token,
  );
  const quietPaths = fake.server.requests
    .slice(beforeQuiet)
    .map((request) => new URL(request.path, fake.server.origin).pathname);
  assert.equal(quietPaths.some((path) => path.endsWith('/context')), false);
  assert.equal(quietPaths.some((path) => path.endsWith('/favourited_by')), false);
  assert.equal(quietPaths.some((path) => path.endsWith('/reblogged_by')), false);
  assert.equal(
    second.items.some((entry) => ext.classify(entry.item, identity) !== 'own-post'),
    false,
    'a quiet poll returns no interaction again',
  );
  assert.equal(JSON.parse(first.nextCursor ?? '{}').highWaterMark, '202');

  const newest = reply({
    id: '203',
    in_reply_to_id: '100',
    content: '<p>Another direct reply.</p>',
  });
  const deeper = reply({
    id: '204',
    in_reply_to_id: '202',
    content: '<p>A reply below the nested reply.</p>',
  });
  fake.state.catalog.set('203', newest);
  fake.state.catalog.set('204', deeper);
  fake.state.contexts.get('100')?.push(newest, deeper);
  fake.state.ownStatuses = [{ ...fake.state.ownStatuses[0]!, replies_count: 4 }];
  const beforeChanged = fake.server.requests.length;
  const third = await ext.fetchItems(
    { ...context(), cursor: second.nextCursor ?? first.nextCursor },
    identity,
    fake.state.token,
  );
  const changedPaths = fake.server.requests
    .slice(beforeChanged)
    .map((request) => new URL(request.path, fake.server.origin).pathname);
  assert.ok(changedPaths.includes('/api/v1/statuses/100/context'));
  assert.equal(changedPaths.includes('/api/v1/statuses/100/favourited_by'), false);
  assert.equal(changedPaths.includes('/api/v1/statuses/100/reblogged_by'), false);
  const allReplies = third.items.filter((entry) => ext.classify(entry.item, identity) === 'in-reply-to');
  assert.deepEqual(allReplies.map((entry) => entry.itemId).sort(), ['201', '203']);
  const nestedAfterChange = third.items.filter(
    (entry) => ext.classify(entry.item, identity) === null,
  );
  assert.deepEqual(
    nestedAfterChange.map((entry) => entry.itemId).sort(),
    ['202', '204'],
    'a direct and a deeper reply below a nested reply both classify as nothing',
  );
  assert.equal(JSON.parse(third.nextCursor ?? '{}').highWaterMark, '204');
});

test('a malformed Mastodon status HTML fragment still polls, normalizes and delivers', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const malformed = reply({
    id: '206',
    in_reply_to_id: '100',
    content:
      '<p>Broken <b>markup <a href="https://own.example/posts/1">own link</p>' +
      "<script>var x = '<a href=\"https://hidden.example/x\">hidden</a>';</script>" +
      '<!-- <a href="https://comment.example/hidden">comment</a> -->' +
      '<p>tail &amp; <a href=" https://second.example/a?x=1&amp;y=2 ">more',
  });
  fake.state.catalog.set(malformed.id, malformed);
  fake.state.contexts.get('100')?.push(malformed);

  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const transport = new ScriptedTransport();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    fetch: globalThis.fetch,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({
    extensionId: 'mastodon',
    credential: fake.state.token,
  });

  const result = await pipeline.recordPoll(account.id);
  assert.equal(result.dropped, 1, 'the nested reply in the same thread is discarded');
  const stored = (await repo.listInteractions(account.id)).find(
    (interaction) => interaction.siloItemId === '206',
  );
  assert.ok(stored !== undefined, 'the malformed reply was recorded');
  assert.equal(await repo.findInteractionBySiloItem(account.id, '202'), undefined);
  assert.equal(stored.kind, 'in-reply-to');
  assert.equal(stored.body, 'Broken markup own link\ntail & more');
  assert.deepEqual(stored.links, [
    { url: 'https://own.example/posts/1', role: 'in-body' },
    { url: 'https://second.example/a?x=1&y=2', role: 'in-body' },
  ]);
  assert.equal(transport.requests.length, 4);
  assert.ok(transport.requests.every((request) => request.target === 'https://own.example/posts/1'));
});

test('Mastodon maps API failures into SiloError with the status and retry hint', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  fake.state.forcedError = {
    path: '/api/v1/accounts/verify_credentials',
    status: 429,
    headers: { 'retry-after': '30' },
    remaining: 1,
  };
  await assert.rejects(
    () => ext.deriveIdentity(context(), fake.state.token),
    (error: unknown) =>
      error instanceof SiloError &&
      error.status === 429 &&
      error.retryAfterMs === 30_000 &&
      ext.classifyError(error) === 'rateLimited',
  );

  fake.state.forcedError = {
    path: '/api/v1/accounts/verify_credentials',
    status: 401,
    remaining: 1,
  };
  await assert.rejects(
    () => ext.deriveIdentity(context(), fake.state.token),
    (error: unknown) => error instanceof SiloError && ext.classifyError(error) === 'disable',
  );
});

test('Mastodon fetchItem applies the direct-comment rule to direct comments and nested replies, keeps favourite and boost items, and reports removed statuses as deleted', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const identity = await localIdentity(fake, ext);
  const host = new URL(fake.server.origin).host;
  const direct = await ext.fetchItem(context(), identity, siloItemId('201'), fake.state.token);
  assert.equal(direct.kind, 'ok');
  if (direct.kind === 'ok') {
    assert.equal(ext.classify(direct.item, identity), 'in-reply-to');
    assert.ok(
      ext.normalize(direct.item, identity).links.some(
        (link) => link.url === 'https://own.example/posts/1',
      ),
    );
  }
  const ownPost = await ext.fetchItem(context(), identity, siloItemId('100'), fake.state.token);
  assert.equal(ownPost.kind, 'ok');
  if (ownPost.kind === 'ok') {
    assert.equal(ext.classify(ownPost.item, identity), 'own-post');
  }
  const nested = await ext.fetchItem(context(), identity, siloItemId('202'), fake.state.token);
  assert.equal(nested.kind, 'ok');
  if (nested.kind === 'ok') {
    assert.equal(ext.classify(nested.item, identity), null);
    assert.ok(
      ext.normalize(nested.item, identity).links.some(
        (link) => link.url === 'https://own.example/posts/1',
      ),
      'the ancestor walk still attaches the tracked own post as the discussion subject',
    );
  }
  const selfNonRootReply = reply({
    id: '207',
    in_reply_to_id: '201',
    account: { ...fake.state.owner, acct: 'alice' },
    content: '<p>My reply to another comment.</p>',
  });
  fake.state.catalog.set(selfNonRootReply.id, selfNonRootReply);
  const ownNested = await ext.fetchItem(
    context(),
    identity,
    siloItemId('207'),
    fake.state.token,
  );
  assert.equal(ownNested.kind, 'ok');
  if (ownNested.kind === 'ok') {
    assert.equal(
      ext.classify(ownNested.item, identity),
      null,
      'a reply to a non-root comment stays nested even when the user authored it',
    );
  }
  const favourite = await ext.fetchItem(
    context(),
    identity,
    siloItemId(`favourite:100:mastodon:${host}:2`),
    fake.state.token,
  );
  assert.equal(favourite.kind, 'ok');
  if (favourite.kind === 'ok') {
    assert.equal(ext.classify(favourite.item, identity), 'like-of');
  }
  fake.state.favourites.set('100', []);
  assert.deepEqual(
    await ext.fetchItem(
      context(),
      identity,
      siloItemId(`favourite:100:mastodon:${host}:2`),
      fake.state.token,
    ),
    { kind: 'deleted' },
    'a favourite removed from the instance is a deleted interaction',
  );
  fake.state.forcedError = {
    path: '/api/v1/statuses/100',
    status: 503,
    remaining: 1,
  };
  assert.deepEqual(
    await ext.fetchItem(context(), identity, siloItemId('202'), fake.state.token),
    { kind: 'unavailable' },
    'a nested reply whose own post is temporarily unavailable stays unavailable',
  );
  fake.state.catalog.delete('202');
  assert.deepEqual(
    await ext.fetchItem(context(), identity, siloItemId('202'), fake.state.token),
    { kind: 'deleted' },
  );
  fake.state.catalog.delete('100');
  assert.deepEqual(
    await ext.fetchItem(context(), identity, siloItemId('201'), fake.state.token),
    { kind: 'deleted' },
    'a reply whose own post is gone reports gone',
  );
  fake.state.rejectToken = true;
  assert.deepEqual(
    await ext.fetchItem(context(), identity, siloItemId('201'), fake.state.token),
    { kind: 'unavailable' },
  );
});

test('Mastodon reads every page of favourites and boosts on an own post', async (t) => {
  const fake = await startFakeMastodon(t);
  const actors: MastodonAccount[] = Array.from({ length: 81 }, (_, index) => ({
    id: String(1_000 + index),
    username: `fan${index}`,
    acct: `fan${index}@remote.example`,
    display_name: `Fan ${index}`,
    url: `https://remote.example/@fan${index}`,
  }));
  fake.state.favourites.set('100', actors);
  fake.state.reblogs.set('100', actors);
  fake.state.ownStatuses = [
    { ...fake.state.ownStatuses[0]!, favourites_count: 81, reblogs_count: 81 },
  ];
  const ext = localExtension(fake);
  const identity = await localIdentity(fake, ext);
  const fetched = await ext.fetchItems(context(), identity, fake.state.token);
  assert.equal(
    fetched.items.filter((entry) => entry.item.kind === 'favourite').length,
    81,
  );
  assert.equal(fetched.items.filter((entry) => entry.item.kind === 'reblog').length, 81);
  assert.ok(
    fake.server.requests.some(
      (request) =>
        new URL(request.path, fake.server.origin).pathname ===
          '/api/v1/statuses/100/favourited_by' &&
        new URL(request.path, fake.server.origin).searchParams.has('max_id'),
    ),
  );
  assert.ok(
    fake.server.requests.some(
      (request) =>
        new URL(request.path, fake.server.origin).pathname ===
          '/api/v1/statuses/100/reblogged_by' &&
        new URL(request.path, fake.server.origin).searchParams.has('max_id'),
    ),
  );
});

test('the shipped registry registers Mastodon and applies its optional configured instance', () => {
  const shipped = createExtensionRegistry();
  assert.ok(shipped.get('mastodon') !== undefined);
  assert.deepEqual(shipped.ids(), ['mastodon', 'telegram']);
  const configured = createExtensionRegistry({
    mastodon: {
      instanceUrl: 'https://configured.example',
      clientId: 'configured-client',
      clientSecret: 'configured-secret',
    },
  });
  const ext = configured.get('mastodon');
  assert.ok(ext !== undefined);
  assert.equal(ext.credentialFlow.kind, 'redirect');
  if (ext.credentialFlow.kind !== 'redirect') return;
  const url = new URL(ext.credentialFlow.startUrl);
  assert.equal(url.origin + url.pathname, 'https://configured.example/oauth/authorize');
  assert.equal(url.searchParams.get('client_id'), 'configured-client');
  assert.deepEqual(ext.credentialFlow.scopes, [...MASTODON_SCOPES]);

  const multiple = createExtensionRegistry({
    mastodon: {
      instanceUrl: 'https://personal.example',
      clientId: 'personal-client',
      clientSecret: 'personal-secret',
    },
    'mastodon-work': {
      instanceUrl: 'https://work.example',
      clientId: 'work-client',
      clientSecret: 'work-secret',
    },
  });
  assert.deepEqual(multiple.ids(), ['mastodon', 'mastodon-work', 'telegram']);
  const work = multiple.get('mastodon-work');
  assert.ok(work !== undefined);
  assert.equal(work.displayName, 'Mastodon (work)');
  assert.equal(work.credentialFlow.kind, 'redirect');
  if (work.credentialFlow.kind !== 'redirect') return;
  const workUrl = new URL(work.credentialFlow.startUrl);
  assert.equal(workUrl.origin + workUrl.pathname, 'https://work.example/oauth/authorize');
  assert.equal(workUrl.searchParams.get('client_id'), 'work-client');
});

test('Mastodon interactions reach the own site through the pipeline: a like, a boost, and only the direct comment', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger,
    fetch: globalThis.fetch,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({
    extensionId: 'mastodon',
    credential: fake.state.token,
  });
  assert.match(account.identity.accountId, /^mastodon:localhost:\d+:1$/);
  assert.equal(testCredentialCipher().decrypt(account.credential), fake.state.token);

  const first = await pipeline.recordPoll(account.id);
  assert.equal(first.fetched, 5);
  assert.equal(first.ownPosts, 1);
  assert.equal(first.created, 3);
  assert.equal(first.updated, 0);
  assert.equal(first.dropped, 1);
  assert.equal(first.suppressed, 0);
  assert.equal(first.sourcePagesMinted.length, 3);
  assert.equal(pipeline.examinedWithoutWebmention().length, 0);
  const interactions = (await repo.listInteractions(account.id)).filter(
    (interaction) => interaction.kind !== 'own-post',
  );
  assert.deepEqual(
    interactions.map((interaction) => interaction.kind).sort(),
    ['in-reply-to', 'like-of', 'repost-of'],
  );
  const ownPostRecord = (await repo.listInteractions(account.id)).find(
    (interaction) => interaction.kind === 'own-post',
  );
  assert.ok(ownPostRecord !== undefined, 'the tracked own post stays an own-post item');
  assert.equal(
    await repo.findSourcePageByInteraction(ownPostRecord.id),
    undefined,
    'an own post creates no source page',
  );
  assert.equal(interactions.some((interaction) => interaction.siloItemId === '202'), false);
  assert.equal(await repo.findInteractionBySiloItem(account.id, '202'), undefined);
  const dropLog = one(logger.entries, 'item classified as nothing');
  assert.equal(fields(dropLog).siloAccountId, account.id);
  assert.equal(fields(dropLog).extensionId, 'mastodon');
  assert.equal(fields(dropLog).siloItemId, '202');
  assert.equal(
    fields(dropLog).reason,
    'the extension classified the item as nothing to propagate',
  );
  assert.equal(logger.messages().includes('interaction produces no Webmention'), false);
  for (const interaction of interactions) {
    const page = await repo.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined, `${interaction.kind} has a permanent source page`);
    const targets = await repo.listTargets(page.id);
    assert.deepEqual(targets.map((target) => target.targetUrl), ['https://own.example/posts/1']);
  }
  assert.equal(transport.requests.length, 3);
  assert.ok(transport.requests.every((request) => request.target === 'https://own.example/posts/1'));
  const kinds = await Promise.all(
    interactions.map(async (interaction) => {
      const page = await repo.findSourcePageByInteraction(interaction.id);
      return pipeline.renderSourcePage(page?.opaqueId ?? '');
    }),
  );
  assert.ok(kinds.some((page) => page?.html.includes('u-like-of')));
  assert.ok(kinds.some((page) => page?.html.includes('u-repost-of')));
  assert.ok(kinds.some((page) => page?.html.includes('u-in-reply-to')));

  const requestsBeforeQuiet = fake.server.requests.length;
  const transportBeforeQuiet = transport.requests.length;
  const second = await pipeline.recordPoll(account.id);
  assert.equal(second.created, 0);
  assert.equal(second.updated, 0);
  assert.equal(transport.requests.length, transportBeforeQuiet);
  const quietPaths = fake.server.requests
    .slice(requestsBeforeQuiet)
    .map((request) => new URL(request.path, fake.server.origin).pathname);
  assert.equal(quietPaths.some((path) => path.endsWith('/context')), false);
  assert.equal(quietPaths.some((path) => path.endsWith('/favourited_by')), false);
  assert.equal(quietPaths.some((path) => path.endsWith('/reblogged_by')), false);
});

test('Mastodon admits public self-reply, self-favourite and self-boost as ordinary interactions', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const own = fake.state.ownStatuses[0]!;
  const ownerAccount = { ...fake.state.owner, acct: 'alice' };
  const selfReply = reply({
    id: '204',
    in_reply_to_id: '100',
    account: ownerAccount,
    content: '<p>My own reply.</p>',
  });
  const unlistedReply = reply({
    id: '205',
    in_reply_to_id: '100',
    account: ownerAccount,
    visibility: 'unlisted',
    content: '<p>An unlisted interaction.</p>',
  });
  const ownNestedReply = reply({
    id: '206',
    in_reply_to_id: '201',
    account: ownerAccount,
    content: '<p>My own nested reply.</p>',
  });
  fake.state.catalog.set(selfReply.id, selfReply);
  fake.state.catalog.set(unlistedReply.id, unlistedReply);
  fake.state.catalog.set(ownNestedReply.id, ownNestedReply);
  fake.state.contexts.get('100')?.push(selfReply, unlistedReply, ownNestedReply);
  fake.state.ownStatuses = [
    { ...own, favourites_count: 2, reblogs_count: 2, replies_count: 5 },
  ];
  fake.state.favourites.set('100', [{ ...BOB_ACCOUNT }, ownerAccount]);
  fake.state.reblogs.set('100', [{ ...BOB_ACCOUNT }, ownerAccount]);

  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger,
    fetch: globalThis.fetch,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({
    extensionId: 'mastodon',
    credential: fake.state.token,
  });
  const host = new URL(fake.server.origin).host;
  const selfIdentity = `mastodon:${host}:1`;
  const selfNativeId = `${host}:1`;
  assert.equal(account.identity.accountId, selfIdentity);
  assert.deepEqual(await pipeline.blocklist.list(), [], 'no blocklist entry is seeded');
  const result = await pipeline.recordPoll(account.id);
  assert.equal(result.fetched, 10);
  assert.equal(result.ownPosts, 1);
  assert.equal(result.suppressed, 1, 'only the unlisted self-reply is refused');
  assert.equal(result.created, 6);
  assert.equal(result.dropped, 2);
  assert.equal(result.sourcePagesMinted.length, 6);
  assert.equal(result.targetsCreated.length, 6);
  assert.equal(transport.requests.length, 6);
  assert.equal(
    fake.server.requests.some((request) =>
      new URL(request.path, fake.server.origin).pathname.startsWith('/avatars/'),
    ),
    false,
    'no avatar lookup or download happens for self-authored items without avatar storage',
  );
  assert.ok(
    transport.requests.every((request) => request.target === 'https://own.example/posts/1'),
  );

  const recorded = await repo.listInteractions(account.id);
  const ownPostRecord = recorded.find((interaction) => interaction.kind === 'own-post');
  assert.ok(ownPostRecord !== undefined, 'the tracked own post stays an own-post item');
  assert.equal(await repo.findSourcePageByInteraction(ownPostRecord.id), undefined);
  const interactions = recorded.filter((interaction) => interaction.kind !== 'own-post');
  assert.equal(interactions.length, 6);
  const byId = new Map(interactions.map((interaction) => [interaction.siloItemId, interaction]));

  const selfAuthor = await repo.findAuthorByNativeId('mastodon', selfNativeId);
  assert.ok(selfAuthor !== undefined, 'the connected author has an ordinary author record');
  assert.equal(selfAuthor.authorNativeId, selfNativeId);
  assert.equal(selfAuthor.authorIdentity, selfIdentity);
  assert.equal(selfAuthor.displayName, 'Alice');

  const expectedSelf: readonly (readonly [string, string, string, string | undefined])[] = [
    ['204', 'in-reply-to', 'u-in-reply-to', 'My own reply.'],
    [`favourite:100:${selfIdentity}`, 'like-of', 'u-like-of', undefined],
    [`reblog:100:${selfIdentity}`, 'repost-of', 'u-repost-of', undefined],
  ];
  for (const [itemId, kind, property, body] of expectedSelf) {
    const interaction = byId.get(itemId);
    assert.ok(interaction !== undefined, `the self ${kind} is recorded`);
    assert.equal(interaction.kind, kind);
    assert.equal(interaction.authorIdentity, selfIdentity);
    if (body !== undefined) assert.equal(interaction.body, body);
    assert.equal(interaction.authorId, selfAuthor.id);
    const page = await repo.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined, `the self ${kind} has a permanent source page`);
    assert.equal(page.state, 'live');
    assert.deepEqual(
      (await repo.listTargets(page.id)).map((target) => target.targetUrl),
      ['https://own.example/posts/1'],
    );
    const rendered = await pipeline.renderSourcePage(page.opaqueId);
    assert.equal(rendered?.statusCode, 200);
    assert.ok(rendered?.html.includes(property), `the page renders ${property}`);
  }

  assert.equal(byId.has('205'), false);
  assert.equal(byId.has('202'), false);
  assert.equal(byId.has('206'), false);
  const examined = pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 1);
  assert.equal(examined[0]?.siloItemId, '205');
  assert.equal(examined[0]?.reason, 'not public on the silo');
  assert.equal(
    examined.some((item) => item.siloItemId === '202' || item.siloItemId === '206'),
    false,
    'nested replies never become examined refusals',
  );
  assert.equal(JSON.stringify(examined).includes('own action'), false);
  assert.deepEqual(
    logger.entries
      .filter((entry) => entry.message === 'item classified as nothing')
      .map((entry) => fields(entry).siloItemId)
      .sort(),
    ['202', '206'],
  );
  const refusalLogs = logger.entries.filter(
    (entry) => entry.message === 'interaction produces no Webmention',
  );
  assert.equal(refusalLogs.length, 1);
  assert.equal(fields(refusalLogs[0]!)['siloItemId'], '205');
  assert.equal(fields(refusalLogs[0]!)['reason'], 'not public on the silo');

  const requestsBeforeQuiet = fake.server.requests.length;
  const transportBeforeQuiet = transport.requests.length;
  const second = await pipeline.recordPoll(account.id);
  assert.equal(second.created, 0);
  assert.equal(second.updated, 0);
  assert.equal(second.fetched, 1, 'a quiet poll reads only the own status');
  assert.equal(second.ownPosts, 1);
  assert.equal(second.suppressed, 0);
  assert.equal(second.sourcePagesMinted.length, 0);
  assert.equal(transport.requests.length, transportBeforeQuiet);
  const quietPaths = fake.server.requests
    .slice(requestsBeforeQuiet)
    .map((request) => new URL(request.path, fake.server.origin).pathname);
  assert.equal(quietPaths.some((path) => path.endsWith('/context')), false);
  assert.equal(quietPaths.some((path) => path.endsWith('/favourited_by')), false);
  assert.equal(quietPaths.some((path) => path.endsWith('/reblogged_by')), false);
});

test('after a Mastodon username change the same reply, favourite and boost keep identity, item ids, hashes and live pages without redelivery', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const transport = new ScriptedTransport();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    fetch: globalThis.fetch,
    mintOpaqueId: countingIds('opaque'),
  });
  const host = new URL(fake.server.origin).host;
  const bobIdentity = `mastodon:${host}:2`;
  const itemIds = ['201', `favourite:100:${bobIdentity}`, `reblog:100:${bobIdentity}`];
  const account = await pipeline.connectAccount({
    extensionId: 'mastodon',
    credential: fake.state.token,
  });
  assert.equal(account.identity.accountId, `mastodon:${host}:1`);

  const initial = await pipeline.recordPoll(account.id);
  assert.equal(initial.created, 3);
  assert.equal(transport.requests.length, 3);
  const before = (await repo.listInteractions(account.id)).filter(
    (interaction) => interaction.kind !== 'own-post',
  );
  assert.deepEqual(before.map((interaction) => interaction.siloItemId).sort(), [...itemIds].sort());
  const opaqueIds = new Map<string, string>();
  for (const interaction of before) {
    assert.equal(interaction.authorIdentity, bobIdentity);
    const page = await repo.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    opaqueIds.set(interaction.id, page.opaqueId);
    assert.deepEqual(
      (await repo.listTargets(page.id)).map((target) => target.targetUrl),
      ['https://own.example/posts/1'],
    );
  }

  const renamedBob: MastodonAccount = {
    ...BOB_ACCOUNT,
    username: 'bob-renamed',
    acct: 'bob-renamed@elsewhere.example',
    display_name: 'Bob Renamed',
    url: 'https://elsewhere.example/@bob-renamed',
  };
  const renameStatus = (value: MastodonStatus): MastodonStatus =>
    value.account.id === BOB_ACCOUNT.id ? { ...value, account: renamedBob } : value;
  for (const [id, value] of fake.state.catalog) {
    fake.state.catalog.set(id, renameStatus(value));
  }
  fake.state.contexts.set(
    '100',
    (fake.state.contexts.get('100') ?? []).map(renameStatus),
  );
  fake.state.favourites.set(
    '100',
    (fake.state.favourites.get('100') ?? []).map((actor) =>
      actor.id === BOB_ACCOUNT.id ? renamedBob : actor,
    ),
  );
  fake.state.reblogs.set(
    '100',
    (fake.state.reblogs.get('100') ?? []).map((actor) =>
      actor.id === BOB_ACCOUNT.id ? renamedBob : actor,
    ),
  );

  // A source-page refetch finds the renamed reply, favourite and boost by
  // their stable ids and identities, updates only presentation, and stages no
  // Webmention redelivery.
  const requestsBeforeRefetch = transport.requests.length;
  for (const [interactionId, opaqueId] of opaqueIds) {
    const rendered = await pipeline.renderSourcePage(opaqueId);
    assert.ok(rendered !== undefined);
    assert.equal(rendered.opaqueId, opaqueId);
    assert.equal(rendered.state, 'live');
    assert.equal(rendered.statusCode, 200);
    assert.ok(rendered.html.includes('@bob-renamed@elsewhere.example'));
    const stored = await repo.getInteraction(interactionId);
    assert.ok(stored !== undefined);
    const original = before.find((interaction) => interaction.id === interactionId);
    assert.ok(original !== undefined);
    assert.equal(stored.siloItemId, original.siloItemId);
    assert.equal(stored.authorIdentity, bobIdentity);
    assert.equal(stored.contentHash, original.contentHash);
    assert.equal(stored.authorHandle, '@bob-renamed@elsewhere.example');
    assert.equal(stored.authorDisplayName, 'Bob Renamed');
    const page = await repo.findSourcePageByInteraction(interactionId);
    assert.equal(page?.opaqueId, opaqueId);
    assert.deepEqual(
      (await repo.listTargets(page!.id)).map((target) => target.targetUrl),
      ['https://own.example/posts/1'],
    );
  }
  assert.equal(transport.requests.length, requestsBeforeRefetch, 'refetch stages no redelivery');

  // A later poll re-reads the renamed reply and reaction lists. The same
  // three interactions stay current, with no edit, duplicate or redelivery.
  const own = fake.state.ownStatuses[0]!;
  fake.state.ownStatuses = [
    { ...own, replies_count: 3, favourites_count: 2, reblogs_count: 2 },
  ];
  const requestsBeforePoll = transport.requests.length;
  const second = await pipeline.recordPoll(account.id);
  assert.equal(second.created, 0);
  assert.equal(second.updated, 0);
  assert.equal(second.unchanged, 3);
  assert.equal(second.sourcePagesMinted.length, 0);
  assert.equal(second.suppressed, 0);
  assert.equal(transport.requests.length, requestsBeforePoll, 'a rename stages no redelivery');

  const after = (await repo.listInteractions(account.id)).filter(
    (interaction) => interaction.kind !== 'own-post',
  );
  assert.equal(after.length, 3);
  for (const original of before) {
    const current = after.find((interaction) => interaction.id === original.id);
    assert.ok(current !== undefined);
    assert.equal(current.siloItemId, original.siloItemId);
    assert.equal(current.authorIdentity, bobIdentity);
    assert.equal(current.contentHash, original.contentHash);
    assert.equal(
      (await repo.findSourcePageByInteraction(current.id))?.opaqueId,
      opaqueIds.get(original.id),
    );
  }
});

test('Mastodon self-interactions stay admitted with the stable identity after the connected account renames', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const transport = new ScriptedTransport();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    fetch: globalThis.fetch,
    mintOpaqueId: countingIds('opaque'),
  });
  const host = new URL(fake.server.origin).host;
  const account = await pipeline.connectAccount({
    extensionId: 'mastodon',
    credential: fake.state.token,
  });
  assert.equal(account.identity.accountId, `mastodon:${host}:1`);

  const renamedOwner: MastodonAccount = {
    ...fake.state.owner,
    username: 'alice-renamed',
    acct: 'alice-renamed',
    display_name: 'Alice Renamed',
    url: `${fake.server.origin}/@alice-renamed`,
  };
  fake.state.owner = renamedOwner;
  assert.equal((await localIdentity(fake, ext)).accountId, account.identity.accountId);
  const own = fake.state.ownStatuses[0]!;
  fake.state.ownStatuses = [
    { ...own, account: renamedOwner, replies_count: 3, favourites_count: 2, reblogs_count: 2 },
  ];
  const selfReply = reply({
    id: '204',
    in_reply_to_id: '100',
    account: renamedOwner,
    content: '<p>My own renamed reply.</p>',
  });
  fake.state.catalog.set('204', selfReply);
  fake.state.contexts.set('100', [...(fake.state.contexts.get('100') ?? []), selfReply]);
  fake.state.favourites.set('100', [{ ...BOB_ACCOUNT }, renamedOwner]);
  fake.state.reblogs.set('100', [{ ...BOB_ACCOUNT }, renamedOwner]);

  const result = await pipeline.recordPoll(account.id);
  assert.equal(result.ownPosts, 1, 'the renamed account own post stays an own post');
  assert.equal(result.created, 6);
  assert.equal(result.suppressed, 0);
  const interactions = (await repo.listInteractions(account.id)).filter(
    (interaction) => interaction.kind !== 'own-post',
  );
  assert.equal(interactions.length, 6);
  const selfInteractions = interactions.filter(
    (interaction) => interaction.authorIdentity === account.identity.accountId,
  );
  assert.equal(selfInteractions.length, 3);
  assert.deepEqual(
    selfInteractions.map((interaction) => interaction.kind).sort(),
    ['in-reply-to', 'like-of', 'repost-of'],
  );
  assert.equal(selfInteractions.some((interaction) => interaction.siloItemId === '204'), true);
  assert.deepEqual(pipeline.examinedWithoutWebmention(), []);
  const selfAuthor = await repo.findAuthorByNativeId('mastodon', `${host}:1`);
  assert.ok(selfAuthor !== undefined);
  assert.equal(selfAuthor.authorIdentity, account.identity.accountId);
  assert.equal(selfAuthor.displayName, 'Alice Renamed');
  assert.ok(
    selfInteractions.every((interaction) => interaction.authorId === selfAuthor.id),
  );
  assert.equal(transport.requests.length, 6);
});

test('a Mastodon blocklist entry for the connected author suppresses new self-interactions after a rename with the blocklist reason and account scope', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const uploader = new FakeAvatarUploader();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger,
    fetch: globalThis.fetch,
    avatarStorage: uploader,
    mintOpaqueId: countingIds('opaque'),
  });
  const host = new URL(fake.server.origin).host;
  const account = await pipeline.connectAccount({
    extensionId: 'mastodon',
    credential: fake.state.token,
  });
  assert.equal(account.identity.accountId, `mastodon:${host}:1`);
  const scope = `mastodon:${account.identity.accountId}`;
  await pipeline.blocklist.add({ scope, authorIdentity: account.identity.accountId });

  const renamedOwner: MastodonAccount = {
    ...fake.state.owner,
    username: 'alice-renamed',
    acct: 'alice-renamed',
    display_name: 'Alice Renamed',
    url: `${fake.server.origin}/@alice-renamed`,
  };
  fake.state.owner = renamedOwner;
  const own = fake.state.ownStatuses[0]!;
  fake.state.ownStatuses = [
    { ...own, account: renamedOwner, replies_count: 4, favourites_count: 2, reblogs_count: 2 },
  ];
  const selfReply = reply({
    id: '204',
    in_reply_to_id: '100',
    account: renamedOwner,
    content: '<p>My own renamed reply.</p>',
  });
  const unlistedSelfReply = reply({
    id: '205',
    in_reply_to_id: '100',
    account: renamedOwner,
    visibility: 'unlisted',
    content: '<p>My unlisted own reply.</p>',
  });
  fake.state.catalog.set('204', selfReply);
  fake.state.catalog.set('205', unlistedSelfReply);
  fake.state.contexts.set('100', [
    ...(fake.state.contexts.get('100') ?? []),
    selfReply,
    unlistedSelfReply,
  ]);
  fake.state.favourites.set('100', [{ ...BOB_ACCOUNT }, renamedOwner]);
  fake.state.reblogs.set('100', [{ ...BOB_ACCOUNT }, renamedOwner]);

  const result = await pipeline.recordPoll(account.id);
  assert.equal(result.fetched, 9);
  assert.equal(result.ownPosts, 1, 'the renamed account own post stays an own post');
  assert.equal(result.created, 3, 'only the other author propagates');
  assert.equal(result.suppressed, 4, 'three self-interactions are blocklisted and the unlisted one is not public');
  assert.equal(result.dropped, 1, 'the nested self-reply stays classified as nothing');
  assert.equal(result.sourcePagesMinted.length, 3);
  assert.equal(result.targetsCreated.length, 3);
  assert.equal(transport.requests.length, 3);

  const recorded = await repo.listInteractions(account.id);
  const ownPostRecord = recorded.find((interaction) => interaction.kind === 'own-post');
  assert.ok(ownPostRecord !== undefined);
  assert.equal(await repo.findSourcePageByInteraction(ownPostRecord.id), undefined);
  const interactions = recorded.filter((interaction) => interaction.kind !== 'own-post');
  assert.equal(interactions.length, 3);
  assert.equal(
    interactions.some((interaction) => interaction.authorIdentity === account.identity.accountId),
    false,
  );
  assert.equal(
    await repo.findInteractionBySiloItem(account.id, '204'),
    undefined,
  );
  assert.equal(
    await repo.findInteractionBySiloItem(account.id, '205'),
    undefined,
  );
  assert.equal(
    await repo.findInteractionBySiloItem(
      account.id,
      `favourite:100:${account.identity.accountId}`,
    ),
    undefined,
  );
  assert.equal(
    await repo.findInteractionBySiloItem(
      account.id,
      `reblog:100:${account.identity.accountId}`,
    ),
    undefined,
  );

  const examined = pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 4);
  const blocklistedExamined = examined.filter((item) => item.reason === BLOCKLIST_REFUSAL_REASON);
  const nonPublicExamined = examined.filter((item) => item.reason === 'not public on the silo');
  assert.equal(blocklistedExamined.length, 3);
  assert.equal(nonPublicExamined.length, 1);
  assert.equal(nonPublicExamined[0]?.siloItemId, '205');
  assert.equal(nonPublicExamined[0]?.authorIdentity, account.identity.accountId);
  assert.equal('channelScope' in nonPublicExamined[0]!, false);
  assert.deepEqual(
    blocklistedExamined.map((item) => item.kind).sort(),
    ['in-reply-to', 'like-of', 'repost-of'],
  );
  for (const item of blocklistedExamined) {
    assert.equal(item.reason, BLOCKLIST_REFUSAL_REASON);
    assert.equal(item.authorIdentity, account.identity.accountId);
    assert.equal(item.channelScope, scope);
  }
  const refusalLogs = logger.entries.filter(
    (entry) => entry.message === 'interaction produces no Webmention',
  );
  assert.equal(refusalLogs.length, 4);
  const blocklistLogs = refusalLogs.filter(
    (entry) => fields(entry)['reason'] === BLOCKLIST_REFUSAL_REASON,
  );
  assert.equal(blocklistLogs.length, 3);
  for (const entry of blocklistLogs) {
    assert.equal(fields(entry)['reason'], BLOCKLIST_REFUSAL_REASON);
    assert.equal(fields(entry)['channelScope'], scope);
    assert.equal(fields(entry)['authorIdentity'], account.identity.accountId);
  }
  const nonPublicLog = refusalLogs.find((entry) => fields(entry)['siloItemId'] === '205');
  assert.ok(nonPublicLog !== undefined);
  assert.equal(fields(nonPublicLog)['reason'], 'not public on the silo');
  assert.equal('channelScope' in fields(nonPublicLog), false);
  assert.equal(JSON.stringify(examined).includes('own action'), false);
  assert.equal(JSON.stringify(logger.entries).includes('own action'), false);

  // Only the other author gained an author record and avatar work.
  const authors = await repo.listAuthors();
  assert.deepEqual(
    authors.map((author) => author.authorNativeId),
    [`${host}:2`],
  );
  assert.equal(await repo.findAuthorByNativeId('mastodon', `${host}:1`), undefined);
  const jobs = await repo.listDueAvatarJobs(clock.now());
  assert.ok(jobs.length > 0, 'the admitted other author still gets its ordinary avatar work');
  assert.ok(jobs.every((job) => job.authorId === authors[0]!.id));

  // The poll still read the connected author's thread and reaction lists so
  // the gate, not enumeration, made the refusal.
  const paths = fake.server.requests.map(
    (request) => new URL(request.path, fake.server.origin).pathname,
  );
  assert.ok(paths.includes('/api/v1/statuses/100/context'));
  assert.ok(paths.includes('/api/v1/statuses/100/favourited_by'));
  assert.ok(paths.includes('/api/v1/statuses/100/reblogged_by'));
  assert.deepEqual(
    [...new Set(paths.filter((path) => path.startsWith('/avatars/')))].sort(),
    ['/avatars/alice.png', '/avatars/bob.png'],
    'the fetch phase resolves the connected and other author avatars alike before the core blocklist gate',
  );
});

test('an admitted self-interaction author is refreshed like any other author with a live source page', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const owner = fake.state.owner;
  const own = fake.state.ownStatuses[0]!;
  const selfReply = reply({
    id: '204',
    in_reply_to_id: '100',
    account: owner,
    content: '<p>My own reply before the author refresh.</p>',
  });
  fake.state.catalog.set('204', selfReply);
  fake.state.contexts.set('100', [selfReply]);
  fake.state.ownStatuses = [{ ...own, replies_count: 1, favourites_count: 0, reblogs_count: 0 }];
  fake.state.favourites.set('100', []);
  fake.state.reblogs.set('100', []);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const transport = new ScriptedTransport();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger: new CollectingLogger(),
    fetch: globalThis.fetch,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({
    extensionId: 'mastodon',
    credential: fake.state.token,
  });
  const host = new URL(fake.server.origin).host;
  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.created, 1);
  const selfAuthor = await repo.findAuthorByNativeId('mastodon', `${host}:1`);
  assert.ok(selfAuthor !== undefined);
  assert.equal(selfAuthor.authorIdentity, account.identity.accountId);
  assert.equal(selfAuthor.displayName, 'Alice');
  const interaction = await repo.findInteractionBySiloItem(account.id, '204');
  assert.ok(interaction !== undefined);
  const page = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);

  const renamedOwner: MastodonAccount = {
    ...owner,
    username: 'alice-refreshed',
    acct: 'alice-refreshed',
    display_name: 'Alice Refreshed',
    url: `${fake.server.origin}/@alice-refreshed`,
  };
  fake.state.owner = renamedOwner;
  const renamedReply = { ...selfReply, account: renamedOwner };
  fake.state.catalog.set('204', renamedReply);
  fake.state.contexts.set('100', [renamedReply]);
  clock.advance(60_000);
  const requestsBefore = fake.server.requests.length;
  const summary = await pipeline.authorRefresh.refreshAuthor(selfAuthor.id, 'manual');
  assert.equal(summary.ok, true);
  assert.equal(summary.outcome, 'updated');
  assert.equal(summary.authorNativeId, `${host}:1`);
  assert.equal(summary.authorIdentity, account.identity.accountId);
  assert.equal(summary.profileChanged, true);
  assert.equal(summary.updatedPages, 1);
  const refreshPaths = fake.server.requests
    .slice(requestsBefore)
    .map((request) => new URL(request.path, fake.server.origin).pathname);
  assert.deepEqual(refreshPaths, ['/api/v1/accounts/1'], 'the connected author is looked up by native id');
  const refreshedAuthor = await repo.getAuthor(selfAuthor.id);
  assert.equal(refreshedAuthor?.displayName, 'Alice Refreshed');
  const refreshedInteraction = await repo.getInteraction(interaction.id);
  assert.equal(refreshedInteraction?.authorDisplayName, 'Alice Refreshed');
  assert.equal(transport.requests.length, 1, 'author refresh never redelivers the Webmention');
  const rendered = await pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes('Alice Refreshed'));
});

test('a Mastodon blocklist entry under the stable identity and account scope still blocks after a rename', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const transport = new ScriptedTransport();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    fetch: globalThis.fetch,
    mintOpaqueId: countingIds('opaque'),
  });
  const host = new URL(fake.server.origin).host;
  const account = await pipeline.connectAccount({
    extensionId: 'mastodon',
    credential: fake.state.token,
  });
  const scope = `mastodon:mastodon:${host}:1`;
  assert.equal(`mastodon:${account.identity.accountId}`, scope);
  const bobIdentity = `mastodon:${host}:2`;
  await pipeline.blocklist.add({ scope, authorIdentity: bobIdentity });

  const renamedBob: MastodonAccount = {
    ...BOB_ACCOUNT,
    username: 'bob-renamed',
    acct: 'bob-renamed@elsewhere.example',
    display_name: 'Bob Renamed',
    url: 'https://elsewhere.example/@bob-renamed',
  };
  const renameStatus = (value: MastodonStatus): MastodonStatus =>
    value.account.id === BOB_ACCOUNT.id ? { ...value, account: renamedBob } : value;
  for (const [id, value] of fake.state.catalog) {
    fake.state.catalog.set(id, renameStatus(value));
  }
  fake.state.contexts.set('100', (fake.state.contexts.get('100') ?? []).map(renameStatus));
  fake.state.favourites.set('100', [renamedBob]);
  fake.state.reblogs.set('100', [renamedBob]);
  const own = fake.state.ownStatuses[0]!;
  fake.state.ownStatuses = [
    { ...own, replies_count: 3, favourites_count: 2, reblogs_count: 2 },
  ];

  const result = await pipeline.recordPoll(account.id);
  assert.equal(result.created, 0);
  assert.equal(result.suppressed, 3);
  assert.equal(transport.requests.length, 0);
  assert.equal(
    (await repo.listInteractions(account.id)).filter(
      (interaction) => interaction.kind !== 'own-post',
    ).length,
    0,
  );
  const examined = pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 3);
  for (const item of examined) {
    assert.equal(item.reason, BLOCKLIST_REFUSAL_REASON);
    assert.equal(item.authorIdentity, bobIdentity);
    assert.equal(item.channelScope, scope);
  }
});

test('a revoked Mastodon credential disables the account, a rate limit lengthens the interval, and a transient failure retries', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger,
    fetch: globalThis.fetch,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({
    extensionId: 'mastodon',
    credential: fake.state.token,
  });
  const scheduler = new PollScheduler({
    repo,
    registry,
    clock,
    logger,
    poll: (id) => pipeline.recordPoll(id),
    random: () => 0.5,
  });

  const first = await scheduler.tick(clock.now());
  assert.equal(first.runs[0]?.outcome, 'new-interactions');
  const afterFirst = await repo.getSiloAccount(account.id);
  assert.equal(afterFirst?.pollIntervalMs, MASTODON_POLL_BOUNDS.minMs);

  fake.state.forcedError = {
    path: '/api/v1/accounts/verify_credentials',
    status: 429,
    headers: { 'retry-after': '1800' },
    remaining: 1,
  };
  clock.advance(120_000);
  const limited = await scheduler.tick(clock.now());
  assert.equal(limited.runs[0]?.outcome, 'rate-limited');
  const afterLimit = await repo.getSiloAccount(account.id);
  assert.equal(afterLimit?.pollIntervalMs, 1_800_000);
  assert.ok((afterLimit?.pollIntervalMs ?? 0) > (afterFirst?.pollIntervalMs ?? 0));
  assert.equal(afterLimit?.disabledAt, undefined);

  fake.state.forcedError = {
    path: '/api/v1/accounts/verify_credentials',
    status: 503,
    remaining: 1,
  };
  clock.advance(2_000_000);
  const transient = await scheduler.tick(clock.now());
  assert.equal(transient.runs[0]?.outcome, 'failed');
  const afterTransient = await repo.getSiloAccount(account.id);
  assert.equal(afterTransient?.disabledAt, undefined);
  assert.equal(afterTransient?.pollIntervalMs, MASTODON_POLL_BOUNDS.maxMs);

  fake.state.rejectToken = true;
  clock.advance(4_000_000);
  const revoked = await scheduler.tick(clock.now());
  assert.equal(revoked.runs[0]?.outcome, 'disabled');
  const disabled = await repo.getSiloAccount(account.id);
  assert.ok(disabled?.disabledAt !== undefined);
  assert.match(disabled?.disabledReason ?? '', /401/);
  const requestsBeforeNextTick = fake.server.requests.length;
  clock.advance(10_000_000);
  const afterDisabled = await scheduler.tick(clock.now());
  assert.equal(afterDisabled.runs.length, 0);
  assert.equal(fake.server.requests.length, requestsBeforeNextTick);
});

test('the CLI connects a Mastodon account through its read-only redirect flow and the account view shows the derived identity', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const directory = mkdtempSync(join(tmpdir(), 'luigi-mastodon-cli-'));
  const dataDirectory = join(directory, 'data');
  const adminToken = 'mastodon-cli-management-token';
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const service = await startService({
    config: parseConfiguration(
      JSON.stringify({
        ownSites: ['own.example'],
        publicUrl: 'https://luigi.example',
        dataDir: dataDirectory,
        listen: '127.0.0.1:0',
        adminToken,
      }),
    ),
    credentialCipher: testCredentialCipher(),
    registry,
    transport: new ScriptedTransport(),
    fetch: globalThis.fetch,
    deliveryIntervalMs: 1_000,
  });
  t.after(async () => {
    await service.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  const clientConfigPath = join(directory, 'client.json');
  writeFileSync(
    clientConfigPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://luigi.example',
      dataDir: dataDirectory,
      listen: `127.0.0.1:${service.address.port}`,
      adminToken,
    }),
    'utf8',
  );

  let stdout = '';
  let stderr = '';
  const codePromise = runCli(['connect', 'mastodon', '--config', clientConfigPath], {
    cwd: directory,
    env: { [ENCRYPTION_KEY_ENV]: TEST_ENCRYPTION_KEY },
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });

  let authorizationUrl: string | undefined;
  for (let attempt = 0; attempt < 200 && authorizationUrl === undefined; attempt += 1) {
    authorizationUrl = /https?:\/\/\S+/.exec(stdout)?.[0];
    if (authorizationUrl === undefined) await delay(10);
  }
  assert.ok(authorizationUrl !== undefined, `no authorization URL was printed:\n${stderr}`);
  const parsed = new URL(authorizationUrl);
  const returnedState = parsed.searchParams.get('state');
  assert.equal(parsed.origin + parsed.pathname, `${fake.server.origin}/oauth/authorize`);
  assert.equal(parsed.searchParams.get('response_type'), 'code');
  assert.equal(parsed.searchParams.get('client_id'), 'luigi-client-id');
  assert.equal(
    parsed.searchParams.get('redirect_uri'),
    `http://127.0.0.1:${service.address.port}/admin/oauth/callback`,
  );
  const requestedScopes = (parsed.searchParams.get('scope') ?? '').split(/\s+/);
  assert.deepEqual(requestedScopes, [...MASTODON_SCOPES]);
  assert.ok(requestedScopes.every((scope) => /^read(?::|$)/.test(scope)));

  const authorizeResponse = await fetch(parsed, { redirect: 'manual' });
  assert.equal(authorizeResponse.status, 302);
  const callback = await fetch(authorizeResponse.headers.get('location') ?? '');
  assert.equal(callback.status, 200);
  assert.match(await callback.text(), /Account connected/);
  assert.equal(await codePromise, 0, stderr);
  const host = new URL(fake.server.origin).host;
  assert.match(stdout, new RegExp(`connected mastodon mastodon:${host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:1`));
  assert.equal(fake.tokenRequests.length, 1);
  assert.equal(fake.tokenRequests[0]?.get('code'), 'one-time-code');
  assert.equal(fake.tokenRequests[0]?.get('redirect_uri'), parsed.searchParams.get('redirect_uri'));
  assert.ok(returnedState !== null);

  const [account] = await service.repository.listSiloAccounts();
  assert.ok(account !== undefined);
  assert.equal(account.extensionId, 'mastodon');
  assert.equal(account.identity.accountId, `mastodon:${host}:1`);
  assert.equal(testCredentialCipher().decrypt(account.credential), fake.state.token);
  const listedResponse = await fetch(
    `http://127.0.0.1:${service.address.port}/admin/api/accounts`,
    { headers: { authorization: `Bearer ${adminToken}` } },
  );
  assert.equal(listedResponse.status, 200);
  const listed = (await listedResponse.json()) as {
    accounts: { extensionId: string; identity: { accountId: string } }[];
  };
  assert.equal(listed.accounts[0]?.extensionId, 'mastodon');
  assert.equal(listed.accounts[0]?.identity.accountId, `mastodon:${host}:1`);

  for (let attempt = 0; attempt < 200; attempt += 1) {
    const stored = await service.repository.getSiloAccount(account.id);
    if (stored?.lastPolledAt !== undefined) break;
    await delay(10);
  }
  assert.ok((await service.repository.getSiloAccount(account.id))?.lastPolledAt !== undefined);
});

test('Mastodon maps reply, favourite and boost accounts to display name, handle and profile URL', () => {
  const replyItem: MastodonItem = { kind: 'status', status: reply(), subject: status() };
  const replyNormalized = extension.normalize(replyItem, ALICE);
  assert.equal(replyNormalized.authorIdentity, 'mastodon:instance.example:2');
  assert.equal(replyNormalized.authorNativeId, 'instance.example:2');
  assert.deepEqual(replyNormalized.authorProfile, {
    displayName: 'Bob',
    handle: '@bob@elsewhere.example',
    profileUrl: 'https://elsewhere.example/@bob',
  });

  const localActor: MastodonAccount = {
    id: '7',
    username: 'Carol',
    acct: 'Carol',
    display_name: '  Carol C.  ',
    url: 'https://instance.example/@Carol',
  };
  const reactionItems: MastodonItem[] = [
    { kind: 'favourite', status: status(), actor: localActor },
    { kind: 'reblog', status: status(), actor: localActor },
  ];
  for (const reaction of reactionItems) {
    const normalized = extension.normalize(reaction, ALICE);
    assert.deepEqual(normalized.authorProfile, {
      displayName: 'Carol C.',
      handle: '@Carol@instance.example',
      profileUrl: 'https://instance.example/@Carol',
    });
  }
});

test('Mastodon omits an empty display name, an empty acct and a non-http(s) profile URL', () => {
  const quiet: MastodonAccount = {
    id: '8',
    username: 'quiet',
    acct: ' Quiet@Remote.Example ',
    display_name: '   ',
    url: 'https://remote.example/@quiet',
  };
  const normalized = extension.normalize(
    { kind: 'status', status: reply({ account: quiet }), subject: status() },
    ALICE,
  );
  assert.equal(normalized.authorProfile?.displayName, undefined);
  assert.equal(normalized.authorProfile?.handle, '@Quiet@Remote.Example', 'case is preserved');
  assert.equal(normalized.authorProfile?.profileUrl, 'https://remote.example/@quiet');

  for (const url of ['', '   ', '/@quiet', 'ftp://remote.example/@quiet', 'javascript:alert(1)']) {
    const other = extension.normalize(
      { kind: 'status', status: reply({ account: { ...quiet, url } }), subject: status() },
      ALICE,
    );
    assert.equal(other.authorProfile?.profileUrl, undefined, `${url} is not absolute http(s)`);
  }

  const noAcct = extension.normalize(
    { kind: 'status', status: reply({ account: { ...quiet, acct: '   ' } }), subject: status() },
    ALICE,
  );
  assert.equal(noAcct.authorProfile?.handle, undefined);
});

test('a Mastodon poll stores and escapes reply, favourite and boost text profiles', async (t) => {
  const fake = await startFakeMastodon(t);
  const host = new URL(fake.server.origin).host;
  const htmlName = '<b>Bob</b> & "friends" <style>body{color:red}</style>';
  const direct = reply({
    id: '201',
    in_reply_to_id: '100',
    account: {
      ...BOB_ACCOUNT,
      acct: 'BoB@Elsewhere.Example',
      display_name: `  ${htmlName}  `,
      url: 'https://elsewhere.example/@bob',
    },
  });
  fake.state.catalog.set('201', direct);
  fake.state.contexts.set('100', [direct]);
  fake.state.ownStatuses = [
    { ...fake.state.ownStatuses[0]!, replies_count: 1, favourites_count: 1, reblogs_count: 1 },
  ];
  const favouriteActor: MastodonAccount = {
    id: '5',
    username: 'fan',
    acct: 'fan',
    display_name: '   ',
    url: 'javascript:alert(1)',
  };
  const boostActor: MastodonAccount = {
    id: '6',
    username: 'booster',
    acct: 'booster@remote.example',
    display_name: 'Boost Person',
    url: 'https://remote.example/@booster',
  };
  fake.state.favourites.set('100', [favouriteActor]);
  fake.state.reblogs.set('100', [boostActor]);

  const ext = localExtension(fake);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const pipeline = new Pipeline({
    repo,
    registry,
    transport: new ScriptedTransport(),
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    fetch: globalThis.fetch,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({
    extensionId: 'mastodon',
    credential: fake.state.token,
  });

  const result = await pipeline.recordPoll(account.id);
  assert.equal(result.created, 3);
  const interactions = await repo.listInteractions(account.id);
  const replyRecord = interactions.find((record) => record.siloItemId === '201');
  const likeRecord = interactions.find((record) => record.kind === 'like-of');
  const boostRecord = interactions.find((record) => record.kind === 'repost-of');
  assert.ok(replyRecord !== undefined && likeRecord !== undefined && boostRecord !== undefined);

  assert.equal(replyRecord.authorIdentity, `mastodon:${host}:2`);
  assert.equal(replyRecord.authorDisplayName, htmlName, 'the silo HTML stays plain text');
  assert.equal(replyRecord.authorHandle, '@BoB@Elsewhere.Example');
  assert.equal(replyRecord.authorProfileUrl, 'https://elsewhere.example/@bob');
  assert.equal(likeRecord.authorDisplayName, undefined);
  assert.equal(likeRecord.authorHandle, `@fan@${host}`);
  assert.equal(likeRecord.authorProfileUrl, undefined);
  assert.equal(boostRecord.authorDisplayName, 'Boost Person');
  assert.equal(boostRecord.authorHandle, '@booster@remote.example');
  assert.equal(boostRecord.authorProfileUrl, 'https://remote.example/@booster');

  const replyPage = await repo.findSourcePageByInteraction(replyRecord.id);
  assert.ok(replyPage !== undefined);
  const renderedReply = await pipeline.renderSourcePage(replyPage.opaqueId);
  assert.ok(renderedReply !== undefined);
  assert.equal(renderedReply.html.includes('<b>Bob</b>'), false);
  assert.equal(renderedReply.html.includes('<style>body'), false);
  assert.ok(
    renderedReply.html.includes(
      '&lt;b&gt;Bob&lt;/b&gt; &amp; &quot;friends&quot; &lt;style&gt;body{color:red}&lt;/style&gt;',
    ),
  );
  assert.ok(
    renderedReply.html.includes(
      '<title>Interaction from &lt;b&gt;Bob&lt;/b&gt; &amp; &quot;friends&quot; &lt;style&gt;body{color:red}&lt;/style&gt;</title>',
    ),
  );
  const parsed = mf2(renderedReply.html, { baseUrl: renderedReply.sourceUrl });
  const author = parsed.items[0]?.properties.author?.[0] as
    | { properties: Record<string, unknown[]> }
    | undefined;
  assert.ok(author !== undefined && author.properties !== undefined);
  assert.deepEqual(author.properties.name, [htmlName]);
  assert.deepEqual(author.properties.nickname, ['@BoB@Elsewhere.Example']);
  assert.deepEqual(author.properties.url, ['https://elsewhere.example/@bob']);

  const likePage = await repo.findSourcePageByInteraction(likeRecord.id);
  assert.ok(likePage !== undefined);
  const renderedLike = await pipeline.renderSourcePage(likePage.opaqueId);
  assert.ok(renderedLike !== undefined);
  assert.ok(renderedLike.html.includes(`<span class="p-name">@fan@${host}</span>`));
  assert.equal(renderedLike.html.includes('p-nickname'), false);
  assert.equal(renderedLike.html.includes('u-url p-name'), false);
  assert.equal(renderedLike.html.includes('javascript:'), false);
  assert.ok(renderedLike.html.includes(`<title>Interaction from @fan@${host}</title>`));

  const boostPage = await repo.findSourcePageByInteraction(boostRecord.id);
  assert.ok(boostPage !== undefined);
  const renderedBoost = await pipeline.renderSourcePage(boostPage.opaqueId);
  assert.ok(renderedBoost !== undefined);
  assert.ok(renderedBoost.html.includes('>Boost Person</a>'));
  assert.ok(renderedBoost.html.includes('href="https://remote.example/@booster"'));
  assert.ok(renderedBoost.html.includes('<span class="p-nickname">@booster@remote.example</span>'));
});

// -- avatars ---------------------------------------------------------------

class FakeAvatarUploader implements AvatarUploader {
  readonly uploads: AvatarUploadInput[] = [];

  publicUrl(key: string): string {
    return `https://avatars.example.com/avatars/${key}`;
  }

  async upload(input: AvatarUploadInput): Promise<{ url: string }> {
    this.uploads.push({ ...input, bytes: Uint8Array.from(input.bytes) });
    return { url: this.publicUrl(input.key) };
  }
}

type FetchInit = Parameters<typeof globalThis.fetch>[1];
type AvatarRoute = (url: URL, init: FetchInit, call: number) => Response | Promise<Response>;

interface AvatarFetchCall {
  readonly path: string;
  readonly url: URL;
  readonly init: FetchInit;
  readonly call: number;
}

/**
 * A fetch that answers avatar paths from the test's routes and sends every
 * other request (the fake API) to the real local server.
 */
function routedFetch(routes: Record<string, AvatarRoute>): {
  readonly fetch: typeof globalThis.fetch;
  readonly calls: AvatarFetchCall[];
} {
  const counts = new Map<string, number>();
  const calls: AvatarFetchCall[] = [];
  const impl = async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ): Promise<Response> => {
    const raw =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    const route = routes[url.pathname];
    if (route !== undefined) {
      const call = (counts.get(url.pathname) ?? 0) + 1;
      counts.set(url.pathname, call);
      calls.push({ path: url.pathname, url, init, call });
      return route(url, init, call);
    }
    return globalThis.fetch(raw, init);
  };
  return { fetch: impl as typeof globalThis.fetch, calls };
}

function headerOf(init: FetchInit, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

function avatarResponse(
  bytes: Uint8Array,
  options: { readonly status?: number; readonly headers?: Record<string, string> } = {},
): Response {
  return new Response(Buffer.from(bytes), {
    status: options.status ?? 200,
    headers: { 'content-type': 'image/png', ...options.headers },
  });
}

function failedResponse(status: number, headers: Record<string, string> = {}): Response {
  return new Response('failure', { status, headers });
}

const DAVE_ACCOUNT: MastodonAccount = {
  id: '4',
  username: 'dave',
  acct: 'dave',
  display_name: 'Dave D.',
  url: 'https://instance.example/@dave',
  avatar: 'https://instance.example/avatars/dave_hot.png',
  avatar_static: 'https://instance.example/avatars/dave.png',
};

function installDaveReply(fake: FakeMastodon): MastodonStatus {
  const own = fake.state.ownStatuses[0]!;
  fake.state.ownStatuses = [
    { ...own, replies_count: 1, favourites_count: 0, reblogs_count: 0 },
  ];
  fake.state.favourites.set('100', []);
  fake.state.reblogs.set('100', []);
  const daveReply = reply({
    id: '301',
    in_reply_to_id: '100',
    account: DAVE_ACCOUNT,
    content: '<p>A reply with avatar candidates.</p>',
  });
  fake.state.catalog.set('301', daveReply);
  fake.state.contexts.set('100', [daveReply]);
  return daveReply;
}

function installAvatarThread(fake: FakeMastodon): void {
  const own = fake.state.ownStatuses[0]!;
  fake.state.ownStatuses = [
    { ...own, replies_count: 2, favourites_count: 0, reblogs_count: 0 },
  ];
  fake.state.favourites.set('100', []);
  fake.state.reblogs.set('100', []);
  const direct = reply({
    id: '301',
    in_reply_to_id: '100',
    account: DAVE_ACCOUNT,
    content: '<p>A direct reply with avatar candidates.</p>',
  });
  const nestedAccount: MastodonAccount = {
    id: '9',
    username: 'carol',
    acct: 'carol',
    display_name: 'Carol N.',
    url: 'https://instance.example/@carol',
    avatar: 'https://instance.example/avatars/carol_hot.png',
    avatar_static: 'https://instance.example/avatars/carol.png',
  };
  const nested = reply({
    id: '302',
    in_reply_to_id: '301',
    account: nestedAccount,
    content: '<p>A nested reply with avatar candidates.</p>',
  });
  fake.state.catalog.set('301', direct);
  fake.state.catalog.set('302', nested);
  fake.state.contexts.set('100', [direct, nested]);
}

function recordingContext(
  fetchImpl: typeof globalThis.fetch,
): { readonly ctx: ExtensionContext; readonly warns: { message: string; data: unknown }[] } {
  const warns: { message: string; data: unknown }[] = [];
  return {
    ctx: {
      fetch: fetchImpl,
      signal: new AbortController().signal,
      logger: {
        debug() {},
        warn(message, data) {
          warns.push({ message, data });
        },
      },
      avatarsEnabled: true,
    },
    warns,
  };
}

function avatarOf(
  fetched: { items: readonly { itemId: string; item: MastodonItem }[] },
  ext: ReturnType<typeof mastodonExtension>,
  identity: SiloIdentity,
  itemId = '301',
): ReturnType<typeof ext.normalize>['authorProfile'] {
  const entry = fetched.items.find((candidate) => candidate.itemId === itemId);
  assert.ok(entry !== undefined, `item ${itemId} was fetched`);
  return ext.normalize(entry.item, identity).authorProfile;
}

test('a nested Mastodon reply performs no avatar lookup or download and carries no avatar candidate, while a direct comment keeps its avatar', async (t) => {
  const fake = await startFakeMastodon(t);
  installAvatarThread(fake);
  const ext = localExtension(fake);
  const identity = await localIdentity(fake, ext);
  const fetched = await ext.fetchItems(context(), identity, fake.state.token);
  const direct = fetched.items.find((entry) => entry.itemId === '301');
  const nested = fetched.items.find((entry) => entry.itemId === '302');
  assert.ok(direct !== undefined && nested !== undefined);
  assert.equal(ext.classify(direct.item, identity), 'in-reply-to');
  assert.equal(ext.classify(nested.item, identity), null);

  const directProfile = ext.normalize(direct.item, identity).authorProfile;
  assert.equal(directProfile?.displayName, 'Dave D.');
  assert.equal(directProfile?.avatar?.kind, 'bytes');
  const nestedProfile = ext.normalize(nested.item, identity).authorProfile;
  assert.equal(nestedProfile?.displayName, 'Carol N.', 'the text profile stays pure mapping');
  assert.equal(nestedProfile?.avatar, undefined);
  assert.equal('avatar' in nested.item, false);

  const avatarPaths = (): string[] =>
    fake.server.requests
      .map((request) => new URL(request.path, fake.server.origin).pathname)
      .filter((path) => path.startsWith('/avatars/'));
  assert.deepEqual(avatarPaths(), ['/avatars/dave_hot.png']);

  const fetchedNested = await ext.fetchItem(
    context(),
    identity,
    siloItemId('302'),
    fake.state.token,
  );
  assert.equal(fetchedNested.kind, 'ok');
  if (fetchedNested.kind === 'ok') {
    assert.equal(ext.classify(fetchedNested.item, identity), null);
    assert.equal(ext.normalize(fetchedNested.item, identity).authorProfile?.avatar, undefined);
    assert.equal('avatar' in fetchedNested.item, false);
  }
  assert.deepEqual(avatarPaths(), ['/avatars/dave_hot.png'], 'fetchItem does no nested avatar request');
});

test('Mastodon tries avatar then avatar_static, skipping missing, invalid, oversized and truncated candidates', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const identity = await localIdentity(fake, ext);
  installDaveReply(fake);
  const hotPath = '/avatars/dave_hot.png';
  const staticPath = '/avatars/dave.png';
  const hotBytes = pngBytes(21);
  const staticBytes = pngBytes(22);
  const invalid = new TextEncoder().encode('<html>not an image</html>');

  const cases: {
    readonly name: string;
    readonly hot: AvatarRoute;
    readonly static: AvatarRoute;
    readonly expected: 'hot' | 'static' | 'none';
    readonly paths: readonly string[];
  }[] = [
    {
      name: 'a valid avatar wins without requesting the static candidate',
      hot: () => avatarResponse(hotBytes),
      static: () => avatarResponse(staticBytes),
      expected: 'hot',
      paths: [hotPath],
    },
    {
      name: 'a missing avatar (404) falls back to avatar_static',
      hot: () => failedResponse(404),
      static: () => avatarResponse(staticBytes),
      expected: 'static',
      paths: [hotPath, staticPath],
    },
    {
      name: 'a gone avatar (410) falls back to avatar_static',
      hot: () => failedResponse(410),
      static: () => avatarResponse(staticBytes),
      expected: 'static',
      paths: [hotPath, staticPath],
    },
    {
      name: 'an HTML 200 response falls back to avatar_static',
      hot: () => avatarResponse(invalid, { headers: { 'content-type': 'text/html' } }),
      static: () => avatarResponse(staticBytes),
      expected: 'static',
      paths: [hotPath, staticPath],
    },
    {
      name: 'oversized bytes fall back to avatar_static',
      hot: () => avatarResponse(pngOfLength(AVATAR_MAX_BYTES + 1)),
      static: () => avatarResponse(staticBytes),
      expected: 'static',
      paths: [hotPath, staticPath],
    },
    {
      name: 'an over-limit declared content-length falls back to avatar_static',
      hot: () =>
        avatarResponse(pngBytes(23), {
          headers: { 'content-length': String(AVATAR_MAX_BYTES + 1) },
        }),
      static: () => avatarResponse(staticBytes),
      expected: 'static',
      paths: [hotPath, staticPath],
    },
    {
      name: 'a safe-fetch truncation marker falls back to avatar_static even when the prefix looks valid',
      hot: () =>
        avatarResponse(pngBytes(24), { headers: { [RESPONSE_TRUNCATED_HEADER]: '1' } }),
      static: () => avatarResponse(staticBytes),
      expected: 'static',
      paths: [hotPath, staticPath],
    },
    {
      name: 'invalid and missing candidates leave the avatar absent',
      hot: () => avatarResponse(invalid, { headers: { 'content-type': 'text/html' } }),
      static: () => failedResponse(404),
      expected: 'none',
      paths: [hotPath, staticPath],
    },
  ];

  for (const scenario of cases) {
    const routed = routedFetch({ [hotPath]: scenario.hot, [staticPath]: scenario.static });
    const { ctx, warns } = recordingContext(routed.fetch);
    const fetched = await ext.fetchItems(ctx, identity, fake.state.token);
    const profile = avatarOf(fetched, ext, identity);
    assert.equal(profile?.displayName, 'Dave D.', scenario.name);
    assert.equal(profile?.handle, `@dave@${new URL(fake.server.origin).host}`, scenario.name);
    assert.equal(profile?.profileUrl, 'https://instance.example/@dave', scenario.name);
    assert.deepEqual(
      routed.calls.map((call) => call.path),
      scenario.paths,
      `${scenario.name}: candidate order`,
    );
    for (const call of routed.calls) {
      assert.equal(
        headerOf(call.init, 'authorization'),
        null,
        `${scenario.name}: avatar downloads carry no authorization header`,
      );
      assert.equal(call.url.href.includes(fake.state.token), false, scenario.name);
    }
    if (scenario.expected === 'none') {
      assert.equal(profile?.avatar, undefined, scenario.name);
      assert.ok(
        warns.some((entry) => entry.message.includes('no usable avatar')),
        `${scenario.name}: absent avatar logs a warning`,
      );
      assert.equal(JSON.stringify(warns).includes(fake.state.token), false, scenario.name);
      continue;
    }
    const expectedBytes = scenario.expected === 'hot' ? hotBytes : staticBytes;
    assert.equal(profile?.avatar?.kind, 'bytes', scenario.name);
    if (profile?.avatar?.kind === 'bytes') {
      assert.deepEqual(Buffer.from(profile.avatar.bytes), Buffer.from(expectedBytes), scenario.name);
      assert.equal(profile.avatar.mediaType, 'image/png', scenario.name);
    }
  }
});

test('Mastodon records the first transiently failed public avatar URL as a descriptor and prefers any valid candidate', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const identity = await localIdentity(fake, ext);
  installDaveReply(fake);
  const hotPath = '/avatars/dave_hot.png';
  const staticPath = '/avatars/dave.png';
  const hotUrl = `${fake.server.origin}${hotPath}`;
  const staticUrl = `${fake.server.origin}${staticPath}`;
  const validBytes = pngBytes(31);
  const networkDown: AvatarRoute = () => {
    throw new TypeError('network is down');
  };

  const cases: {
    readonly name: string;
    readonly hot: AvatarRoute;
    readonly static: AvatarRoute;
    readonly expected: 'hot' | 'static' | 'descriptor-hot' | 'descriptor-static';
  }[] = [
    {
      name: 'a transient avatar failure still uses a valid static candidate',
      hot: () => failedResponse(503),
      static: () => avatarResponse(validBytes),
      expected: 'static',
    },
    {
      name: 'both candidates transient: the descriptor is the first (avatar) URL',
      hot: () => failedResponse(503),
      static: () => failedResponse(500),
      expected: 'descriptor-hot',
    },
    {
      name: 'a missing avatar with a rate-limited static candidate: the descriptor is the static URL',
      hot: () => failedResponse(404),
      static: () => failedResponse(429, { 'retry-after': '5' }),
      expected: 'descriptor-static',
    },
    {
      name: 'a network failure on avatar with a valid static candidate uses static',
      hot: networkDown,
      static: () => avatarResponse(validBytes),
      expected: 'static',
    },
    {
      name: 'network failures on both candidates: the descriptor is the first transient URL',
      hot: networkDown,
      static: networkDown,
      expected: 'descriptor-hot',
    },
    {
      name: 'a timeout on avatar with a gone static candidate keeps the avatar descriptor',
      hot: () => failedResponse(408),
      static: () => failedResponse(410),
      expected: 'descriptor-hot',
    },
  ];

  for (const scenario of cases) {
    const routed = routedFetch({ [hotPath]: scenario.hot, [staticPath]: scenario.static });
    const { ctx } = recordingContext(routed.fetch);
    const fetched = await ext.fetchItems(ctx, identity, fake.state.token);
    const profile = avatarOf(fetched, ext, identity);
    assert.equal(profile?.displayName, 'Dave D.', scenario.name);
    if (scenario.expected === 'static') {
      assert.equal(profile?.avatar?.kind, 'bytes', scenario.name);
      if (profile?.avatar?.kind === 'bytes') {
        assert.deepEqual(Buffer.from(profile.avatar.bytes), Buffer.from(validBytes), scenario.name);
      }
    } else {
      const expectedDescriptor = scenario.expected === 'descriptor-hot' ? hotUrl : staticUrl;
      assert.deepEqual(
        profile?.avatar,
        { kind: 'descriptor', descriptor: expectedDescriptor },
        scenario.name,
      );
      assert.equal(expectedDescriptor.includes(fake.state.token), false, scenario.name);
      assert.equal(new URL(expectedDescriptor).username, '', scenario.name);
      assert.equal(new URL(expectedDescriptor).password, '', scenario.name);
    }
    for (const call of routed.calls) {
      assert.equal(headerOf(call.init, 'authorization'), null, scenario.name);
      assert.equal(call.url.href.includes(fake.state.token), false, scenario.name);
    }
  }
});

test('Mastodon fetchItem attaches the chosen avatar to a reply and to a reaction actor', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const identity = await localIdentity(fake, ext);
  const daveReply = reply({
    id: '301',
    in_reply_to_id: '100',
    account: DAVE_ACCOUNT,
    content: '<p>A reply fetched on its own.</p>',
  });
  fake.state.catalog.set('301', daveReply);
  fake.state.contexts.set('100', [daveReply]);
  const staticBytes = jpegBytes(33);
  const routed = routedFetch({
    '/avatars/dave_hot.png': () => failedResponse(404),
    '/avatars/dave.png': () => avatarResponse(staticBytes, { headers: { 'content-type': 'image/png' } }),
  });
  const { ctx } = recordingContext(routed.fetch);

  const fetchedReply = await ext.fetchItem(ctx, identity, siloItemId('301'), fake.state.token);
  assert.equal(fetchedReply.kind, 'ok');
  if (fetchedReply.kind === 'ok') {
    const normalized = ext.normalize(fetchedReply.item, identity);
    assert.equal(normalized.authorProfile?.displayName, 'Dave D.');
    assert.equal(normalized.authorProfile?.avatar?.kind, 'bytes');
    if (normalized.authorProfile?.avatar?.kind === 'bytes') {
      assert.deepEqual(
        Buffer.from(normalized.authorProfile.avatar.bytes),
        Buffer.from(staticBytes),
      );
    }
  }

  const favourite = await ext.fetchItem(
    ctx,
    identity,
    siloItemId(`favourite:100:mastodon:${new URL(fake.server.origin).host}:2`),
    fake.state.token,
  );
  assert.equal(favourite.kind, 'ok');
  if (favourite.kind === 'ok') {
    const normalized = ext.normalize(favourite.item, identity);
    assert.equal(normalized.authorProfile?.displayName, 'Bob');
    assert.equal(normalized.authorProfile?.avatar?.kind, 'bytes');
    if (normalized.authorProfile?.avatar?.kind === 'bytes') {
      assert.deepEqual(
        Buffer.from(normalized.authorProfile.avatar.bytes),
        Buffer.from(pngBytes(1)),
        'the actor avatar came from the fake API host',
      );
    }
  }
  for (const call of routed.calls) {
    assert.equal(headerOf(call.init, 'authorization'), null);
    assert.equal(call.url.href.includes(fake.state.token), false);
  }
});

test('Mastodon fetchItem resolves the connected author avatar for a self reply and for self favourite and boost reactions', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const identity = await localIdentity(fake, ext);
  const owner = fake.state.owner;
  const selfReply = reply({
    id: '204',
    in_reply_to_id: '100',
    account: owner,
    content: '<p>My own reply fetched on its own.</p>',
  });
  fake.state.catalog.set('204', selfReply);
  fake.state.favourites.set('100', [owner]);
  fake.state.reblogs.set('100', [owner]);
  const avatarPaths = (): string[] =>
    fake.server.requests
      .map((request) => new URL(request.path, fake.server.origin).pathname)
      .filter((path) => path.startsWith('/avatars/'));

  const statusItems = [siloItemId('204')];
  const reactionItems = [
    siloItemId(`favourite:100:${identity.accountId}`),
    siloItemId(`reblog:100:${identity.accountId}`),
  ];
  for (const itemId of [...statusItems, ...reactionItems]) {
    const fetched = await ext.fetchItem(context(), identity, itemId, fake.state.token);
    assert.equal(fetched.kind, 'ok', `fetched ${itemId}`);
    if (fetched.kind !== 'ok') continue;
    const normalized = ext.normalize(fetched.item, identity);
    assert.equal(normalized.authorIdentity, identity.accountId);
    assert.equal(normalized.authorProfile?.displayName, 'Alice');
    assert.equal(normalized.authorProfile?.avatar?.kind, 'bytes', `avatar for ${itemId}`);
    if (normalized.authorProfile?.avatar?.kind === 'bytes') {
      assert.deepEqual(
        Buffer.from(normalized.authorProfile.avatar.bytes),
        Buffer.from(pngBytes(1)),
        `the connected author avatar for ${itemId} came from the fake API host`,
      );
    }
  }
  assert.deepEqual(
    [...new Set(avatarPaths())],
    ['/avatars/alice.png'],
    'status and reaction refresh both use the ordinary connected author avatar candidate',
  );

  const beforeDisabled = avatarPaths().length;
  const disabled = context(globalThis.fetch, false);
  for (const itemId of [...statusItems, ...reactionItems]) {
    const fetched = await ext.fetchItem(disabled, identity, itemId, fake.state.token);
    assert.equal(fetched.kind, 'ok', `fetched ${itemId} without avatar storage`);
    if (fetched.kind !== 'ok') continue;
    const normalized = ext.normalize(fetched.item, identity);
    assert.equal(normalized.authorProfile?.displayName, 'Alice');
    assert.equal(normalized.authorProfile?.avatar, undefined);
  }
  assert.equal(avatarPaths().length, beforeDisabled, 'no avatar request is made without avatar storage');
});

test('Mastodon fetchAvatar uses the injected client without credentials, returning bytes, unavailable, or throwing for transient failures', async () => {
  const validBytes = jpegBytes(41);
  const successPath = '/avatars/ok.png';
  const fetched = routedFetch({ [successPath]: () => avatarResponse(validBytes, { headers: { 'content-type': 'image/jpeg' } }) });
  const controller = new AbortController();
  const ctx: ExtensionContext = {
    fetch: fetched.fetch,
    signal: controller.signal,
    logger: LOGGER,
    avatarsEnabled: true,
  };
  const credential = 'current-credential-value';
  const descriptor = `https://instance.example${successPath}`;
  const result = await extension.fetchAvatar!(ctx, ALICE, '@dave@instance.example', descriptor, credential);
  assert.deepEqual(result, { kind: 'bytes', bytes: validBytes, mediaType: 'image/jpeg' });
  assert.equal(fetched.calls.length, 1);
  assert.equal(fetched.calls[0]?.url.href, descriptor);
  assert.equal(fetched.calls[0]?.init?.signal, controller.signal, 'the context signal is passed through');
  assert.equal(headerOf(fetched.calls[0]?.init, 'authorization'), null, 'no credential is sent');
  assert.equal(fetched.calls[0]?.url.href.includes(credential), false);
  assert.equal(JSON.stringify(fetched.calls[0]?.init?.headers ?? {}).includes(credential), false);

  const unavailableCases: {
    readonly name: string;
    readonly path: string;
    readonly route: AvatarRoute;
  }[] = [
    { name: '404 is unavailable', path: '/avatars/404.png', route: () => failedResponse(404) },
    { name: '410 is unavailable', path: '/avatars/410.png', route: () => failedResponse(410) },
    { name: '403 is a permanent failure', path: '/avatars/403.png', route: () => failedResponse(403) },
    {
      name: '200 HTML is unavailable',
      path: '/avatars/html.png',
      route: () => avatarResponse(new TextEncoder().encode('<html>bad</html>'), { headers: { 'content-type': 'text/html' } }),
    },
    {
      name: 'oversized bytes are unavailable',
      path: '/avatars/big.png',
      route: () => avatarResponse(pngOfLength(AVATAR_MAX_BYTES + 1)),
    },
    {
      name: 'an oversized declared content-length is unavailable',
      path: '/avatars/limited.png',
      route: () => avatarResponse(pngBytes(42), { headers: { 'content-length': String(AVATAR_MAX_BYTES + 1) } }),
    },
    {
      name: 'a truncation marker is unavailable even when the prefix looks valid',
      path: '/avatars/truncated.png',
      route: () => avatarResponse(pngBytes(43), { headers: { [RESPONSE_TRUNCATED_HEADER]: '1' } }),
    },
  ];
  for (const scenario of unavailableCases) {
    const scenarioFetch = routedFetch({ [scenario.path]: scenario.route });
    const scenarioCtx: ExtensionContext = {
      fetch: scenarioFetch.fetch,
      signal: new AbortController().signal,
      logger: LOGGER,
      avatarsEnabled: true,
    };
    const outcome = await extension.fetchAvatar!(
      scenarioCtx,
      ALICE,
      '@dave@instance.example',
      `https://instance.example${scenario.path}`,
      credential,
    );
    assert.deepEqual(outcome, { kind: 'unavailable' }, scenario.name);
    for (const call of scenarioFetch.calls) {
      assert.equal(headerOf(call.init, 'authorization'), null, scenario.name);
      assert.equal(call.url.href.includes(credential), false, scenario.name);
    }
  }

  const transientCases: {
    readonly name: string;
    readonly path: string;
    readonly route: AvatarRoute;
    readonly status?: number;
  }[] = [
    { name: '429 throws', path: '/avatars/rate.png', route: () => failedResponse(429, { 'retry-after': '7' }), status: 429 },
    { name: '503 throws', path: '/avatars/server.png', route: () => failedResponse(503), status: 503 },
    { name: '408 throws', path: '/avatars/timeout.png', route: () => failedResponse(408), status: 408 },
    {
      name: 'a network error throws',
      path: '/avatars/network.png',
      route: () => {
        throw new TypeError('network is down');
      },
    },
  ];
  for (const scenario of transientCases) {
    const scenarioFetch = routedFetch({ [scenario.path]: scenario.route });
    const scenarioCtx: ExtensionContext = {
      fetch: scenarioFetch.fetch,
      signal: new AbortController().signal,
      logger: LOGGER,
      avatarsEnabled: true,
    };
    await assert.rejects(
      () =>
        extension.fetchAvatar!(
          scenarioCtx,
          ALICE,
          '@dave@instance.example',
          `https://instance.example${scenario.path}`,
          credential,
        ),
      (error: unknown) => {
        if (scenario.status !== undefined) {
          assert.ok(error instanceof SiloError, scenario.name);
          assert.equal(error.status, scenario.status, scenario.name);
        }
        assert.equal(String(error).includes(credential), false, scenario.name);
        return true;
      },
      scenario.name,
    );
    for (const call of scenarioFetch.calls) {
      assert.equal(headerOf(call.init, 'authorization'), null, scenario.name);
      assert.equal(call.url.href.includes(credential), false, scenario.name);
    }
  }

  const neverFetched = routedFetch({});
  const neverCtx: ExtensionContext = {
    fetch: neverFetched.fetch,
    signal: new AbortController().signal,
    logger: LOGGER,
    avatarsEnabled: true,
  };
  for (const invalidDescriptor of [
    '',
    'not a url',
    'ftp://instance.example/avatars/a.png',
    'https://user:pass@instance.example/avatars/a.png',
    'javascript:alert(1)',
  ]) {
    assert.deepEqual(
      await extension.fetchAvatar!(neverCtx, ALICE, '@dave@instance.example', invalidDescriptor, credential),
      { kind: 'unavailable' },
      invalidDescriptor,
    );
  }
  assert.equal(neverFetched.calls.length, 0, 'an invalid descriptor is never fetched');
});

test('an avatar-enabled Mastodon poll creates one avatar job per author, uploads each image once and fans it out to that author pages', async (t) => {
  const fake = await startFakeMastodon(t);
  installAvatarThread(fake);
  const own = fake.state.ownStatuses[0]!;
  fake.state.ownStatuses = [{ ...own, favourites_count: 1, reblogs_count: 1 }];
  fake.state.favourites.set('100', [{ ...BOB_ACCOUNT }]);
  fake.state.reblogs.set('100', [{ ...BOB_ACCOUNT }]);
  const ext = localExtension(fake);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const uploader = new FakeAvatarUploader();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger,
    fetch: globalThis.fetch,
    avatarStorage: uploader,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({
    extensionId: 'mastodon',
    credential: fake.state.token,
  });
  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.created, 3);
  assert.equal(poll.ownPosts, 1);
  assert.equal(poll.dropped, 1);
  assert.equal(poll.suppressed, 0);
  assert.equal(poll.sourcePagesMinted.length, 3);
  assert.equal(transport.requests.length, 3);
  const direct = await repo.findInteractionBySiloItem(account.id, '301');
  assert.ok(direct !== undefined);
  assert.equal(direct.authorDisplayName, 'Dave D.');
  assert.equal(await repo.findInteractionBySiloItem(account.id, '302'), undefined);
  const interactions = await repo.listInteractions(account.id);
  const like = interactions.find((interaction) => interaction.kind === 'like-of');
  const repost = interactions.find((interaction) => interaction.kind === 'repost-of');
  assert.ok(like !== undefined && repost !== undefined);
  assert.equal(like.authorDisplayName, 'Bob');
  assert.equal(repost.authorDisplayName, 'Bob');
  assert.equal(pipeline.examinedWithoutWebmention().length, 0);
  const dropLog = one(logger.entries, 'item classified as nothing');
  assert.equal(fields(dropLog).siloItemId, '302');

  const jobs = await repo.listDueAvatarJobs(clock.now());
  assert.equal(jobs.length, 2, 'one job per author, never one per interaction');
  assert.deepEqual(
    jobs.map((job) => job.authorId).sort(),
    [direct.authorId, like.authorId].sort(),
    'the direct commenter and Bob own the jobs; the nested reply has none',
  );
  assert.equal(like.authorId, repost.authorId, 'the favourite and boost by Bob share one author');
  assert.notEqual(direct.authorId, like.authorId);
  assert.ok(jobs.every((job) => job.mode === 'upload'));
  const avatarPaths = fake.server.requests
    .map((request) => new URL(request.path, fake.server.origin).pathname)
    .filter((path) => path.startsWith('/avatars/'));
  assert.deepEqual(
    avatarPaths.sort(),
    ['/avatars/bob.png', '/avatars/dave_hot.png'],
  );

  const summary = await pipeline.runAvatarJobs();
  assert.equal(summary.succeeded, 2);
  assert.equal(uploader.uploads.length, 2, 'Bob has one image for both of his pages');
  assert.equal(transport.requests.length, 3, 'avatar work never causes another delivery');
  const likeAfter = await repo.getInteraction(like.id);
  const repostAfter = await repo.getInteraction(repost.id);
  assert.ok(likeAfter?.authorAvatarUrl !== undefined);
  assert.equal(
    repostAfter?.authorAvatarUrl,
    likeAfter.authorAvatarUrl,
    'the uploaded URL is copied into both live snapshots of the shared author',
  );
});

test('a Mastodon poll resolves the connected author avatar for admitted self-reply, self-favourite and self-boost and renders it on each source page', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const owner = fake.state.owner;
  const own = fake.state.ownStatuses[0]!;
  const selfReply = reply({
    id: '204',
    in_reply_to_id: '100',
    account: owner,
    content: '<p>My own reply with an avatar.</p>',
  });
  fake.state.catalog.set('204', selfReply);
  fake.state.contexts.set('100', [selfReply]);
  fake.state.ownStatuses = [{ ...own, replies_count: 1, favourites_count: 1, reblogs_count: 1 }];
  fake.state.favourites.set('100', [{ ...owner }]);
  fake.state.reblogs.set('100', [{ ...owner }]);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const uploader = new FakeAvatarUploader();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger,
    fetch: globalThis.fetch,
    avatarStorage: uploader,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({
    extensionId: 'mastodon',
    credential: fake.state.token,
  });
  const host = new URL(fake.server.origin).host;
  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.ownPosts, 1);
  assert.equal(poll.created, 3, 'the self reply, self favourite and self boost are all admitted');
  assert.equal(poll.dropped, 0);
  assert.equal(poll.suppressed, 0);
  const avatarPaths = fake.server.requests
    .map((request) => new URL(request.path, fake.server.origin).pathname)
    .filter((path) => path.startsWith('/avatars/'));
  assert.deepEqual(
    [...new Set(avatarPaths)],
    ['/avatars/alice.png'],
    'the connected author avatar is downloaded once during the poll through the ordinary candidate path',
  );

  const selfAuthor = await repo.findAuthorByNativeId('mastodon', `${host}:1`);
  assert.ok(selfAuthor !== undefined);
  assert.equal(selfAuthor.authorIdentity, account.identity.accountId);
  const interactions = (await repo.listInteractions(account.id)).filter(
    (entry) => entry.kind !== 'own-post',
  );
  assert.deepEqual(
    interactions.map((entry) => entry.kind).sort(),
    ['in-reply-to', 'like-of', 'repost-of'],
  );
  assert.ok(interactions.every((entry) => entry.authorId === selfAuthor.id));
  const jobs = await repo.listDueAvatarJobs(clock.now());
  assert.equal(jobs.length, 1, 'one avatar job for the connected author');
  assert.equal(jobs[0]?.authorId, selfAuthor.id);
  assert.equal(jobs[0]?.mode, 'upload');
  assert.deepEqual(Buffer.from(jobs[0]?.bytes ?? []), Buffer.from(pngBytes(1)));

  const upload = await pipeline.runAvatarJobs();
  assert.equal(upload.succeeded, 1);
  assert.equal(uploader.uploads.length, 1);
  for (const interaction of interactions) {
    const stored = await repo.getInteraction(interaction.id);
    assert.ok(stored?.authorAvatarUrl !== undefined);
    assert.equal(stored.authorAvatarUrl, uploader.publicUrl(uploader.uploads[0]!.key));
    const page = await repo.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    const rendered = await pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.ok(
      rendered.html.includes(`<img class="u-photo" src="${stored.authorAvatarUrl}" alt="">`),
      `the ${interaction.kind} source page renders the stored connected author avatar`,
    );
    assert.ok(rendered.html.includes('Alice'));
  }
  assert.equal(transport.requests.length, 3, 'avatar resolution and upload never redeliver the Webmentions');
});

test('a Mastodon static avatar falls back during the poll, uploads through the pipeline, renders as u-photo and changes the ETag without redelivery', async (t) => {
  const fake = await startFakeMastodon(t);
  installDaveReply(fake);
  const ext = localExtension(fake);
  const staticBytes = jpegBytes(51);
  const invalid = new TextEncoder().encode('<html>not an image</html>');
  const routed = routedFetch({
    '/avatars/dave_hot.png': () => avatarResponse(invalid, { headers: { 'content-type': 'text/html' } }),
    '/avatars/dave.png': () => avatarResponse(staticBytes, { headers: { 'content-type': 'image/jpeg' } }),
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const uploader = new FakeAvatarUploader();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger,
    fetch: routed.fetch,
    avatarStorage: uploader,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({
    extensionId: 'mastodon',
    credential: fake.state.token,
  });
  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.created, 1);
  assert.equal(poll.ownPosts, 1);
  assert.equal(transport.requests.length, 1, 'the Webmention is delivered before any upload');
  const interaction = await repo.findInteractionBySiloItem(account.id, '301');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.authorDisplayName, 'Dave D.');
  assert.equal(interaction.authorAvatarUrl, undefined);
  const inspection = inspectAvatarImage(staticBytes);
  assert.ok(inspection.ok);
  if (!inspection.ok) return;
  const pending = await repo.getAvatarJob(interaction.authorId!);
  assert.ok(pending !== undefined);
  assert.equal(pending.mode, 'upload', 'valid avatar_static bytes enqueue an upload directly');
  assert.equal(pending.snapshotVersion, 1);
  assert.equal(pending.attempts, 0);
  assert.equal(pending.contentHash, inspection.avatar.contentHash);
  assert.equal(pending.mediaType, 'image/jpeg');
  assert.deepEqual(Buffer.from(pending.bytes ?? []), Buffer.from(staticBytes));
  assert.equal(JSON.stringify(pending).includes(fake.state.token), false);
  assert.deepEqual(
    routed.calls.map((call) => call.path),
    ['/avatars/dave_hot.png', '/avatars/dave.png'],
    'the invalid avatar was skipped for the static candidate',
  );
  for (const call of routed.calls) {
    assert.equal(headerOf(call.init, 'authorization'), null);
    assert.equal(call.url.href.includes(fake.state.token), false);
  }

  const page = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const before = await pipeline.renderSourcePage(page.opaqueId);
  assert.ok(before !== undefined);
  assert.equal(before.html.includes('<img'), false);
  assert.ok(before.html.includes('Dave D.'));

  const summary = await pipeline.runAvatarJobs();
  assert.equal(summary.succeeded, 1);
  assert.equal(uploader.uploads.length, 1);
  assert.deepEqual(Buffer.from(uploader.uploads[0]!.bytes), Buffer.from(staticBytes));
  const publicUrl = uploader.publicUrl(inspection.avatar.key);
  assert.equal((await repo.getInteraction(interaction.id))?.authorAvatarUrl, publicUrl);
  assert.equal(await repo.getAvatarJob(interaction.authorId!), undefined);

  const after = await pipeline.renderSourcePage(page.opaqueId);
  assert.ok(after !== undefined);
  assert.notEqual(after.etag, before.etag);
  assert.ok(after.html.includes(`<img class="u-photo" src="${publicUrl}" alt="">`));
  assert.ok(after.html.includes('Dave D.'));
  assert.equal(transport.requests.length, 1, 'avatar success never redelivers the Webmention');
  const targets = await repo.listTargets(page.id);
  assert.equal(targets[0]?.state, 'sent');
  assert.equal(targets[0]?.attempts, 1);
  assert.equal(JSON.stringify(logger.entries).includes(fake.state.token), false);
});

test('a transient Mastodon avatar failure records a retry descriptor; the durable download and upload recover later and refresh the page without redelivery', async (t) => {
  const fake = await startFakeMastodon(t);
  installDaveReply(fake);
  const ext = localExtension(fake);
  let mode: 'failing' | 'recovering' = 'failing';
  const hotBytes = jpegBytes(61);
  const routed = routedFetch({
    '/avatars/dave_hot.png': () =>
      mode === 'failing'
        ? failedResponse(503)
        : avatarResponse(hotBytes, { headers: { 'content-type': 'image/jpeg' } }),
    '/avatars/dave.png': () => failedResponse(503),
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const uploader = new FakeAvatarUploader();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger,
    fetch: routed.fetch,
    avatarStorage: uploader,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({
    extensionId: 'mastodon',
    credential: fake.state.token,
  });
  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.created, 1);
  assert.equal(transport.requests.length, 1, 'the reply is delivered while its avatar is pending');
  const interaction = await repo.findInteractionBySiloItem(account.id, '301');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.authorDisplayName, 'Dave D.');
  assert.equal(interaction.authorAvatarUrl, undefined);
  const descriptorUrl = `${fake.server.origin}/avatars/dave_hot.png`;
  const pending = await repo.getAvatarJob(interaction.authorId!);
  assert.ok(pending !== undefined);
  assert.equal(pending.mode, 'download');
  assert.equal(pending.descriptor, descriptorUrl);
  assert.equal(pending.attempts, 0);
  assert.equal(pending.snapshotVersion, 1);
  assert.equal(pending.bytes, undefined);
  assert.equal(descriptorUrl.includes(fake.state.token), false);
  assert.equal(JSON.stringify(pending).includes(fake.state.token), false);
  for (const call of routed.calls) {
    assert.equal(headerOf(call.init, 'authorization'), null);
    assert.equal(call.url.href.includes(fake.state.token), false);
  }

  const page = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const before = await pipeline.renderSourcePage(page.opaqueId);
  assert.ok(before !== undefined);
  assert.equal(before.html.includes('<img'), false);
  assert.ok(before.html.includes('Dave D.'));

  const failed = await pipeline.runAvatarJobs();
  assert.equal(failed.attempted, 1);
  assert.equal(failed.failed, 1);
  assert.equal(uploader.uploads.length, 0);
  const failedJob = await repo.getAvatarJob(interaction.authorId!);
  assert.ok(failedJob !== undefined);
  assert.equal(failedJob.mode, 'download');
  assert.equal(failedJob.attempts, 1);
  assert.equal(failedJob.nextAttemptAt.getTime(), clock.now().getTime() + 5_000);
  assert.match(failedJob.lastError ?? '', /503/);
  assert.equal(failedJob.lastError?.includes(fake.state.token) ?? false, false);
  assert.equal(transport.requests.length, 1);
  assert.ok(logger.messages().includes('avatar download failed'));
  assert.equal(JSON.stringify(logger.entries).includes(fake.state.token), false);

  clock.advance(5_000);
  mode = 'recovering';
  const recovered = await pipeline.runAvatarJobs();
  assert.equal(recovered.attempted, 2, 'download then upload in the same pass');
  assert.equal(recovered.succeeded, 1);
  assert.equal(recovered.failed, 0);
  assert.equal(uploader.uploads.length, 1);
  assert.deepEqual(Buffer.from(uploader.uploads[0]!.bytes), Buffer.from(hotBytes));
  assert.equal(uploader.uploads[0]!.mediaType, 'image/jpeg');
  const inspection = inspectAvatarImage(hotBytes);
  assert.ok(inspection.ok);
  if (!inspection.ok) return;
  const publicUrl = uploader.publicUrl(inspection.avatar.key);
  const stored = await repo.getInteraction(interaction.id);
  assert.equal(stored?.authorAvatarUrl, publicUrl);
  assert.equal(stored?.avatarVersion, 1);
  assert.equal(await repo.getAvatarJob(interaction.authorId!), undefined);

  const after = await pipeline.renderSourcePage(page.opaqueId);
  assert.ok(after !== undefined);
  assert.notEqual(after.etag, before.etag, 'recovery refreshed the page ETag');
  assert.ok(after.html.includes(`<img class="u-photo" src="${publicUrl}" alt="">`));
  assert.ok(after.html.includes('Dave D.'));
  assert.equal(transport.requests.length, 1, 'download and upload recovery never resend the Webmention');
  const targets = await repo.listTargets(page.id);
  assert.equal(targets[0]?.state, 'sent');
  assert.equal(targets[0]?.attempts, 1);
  const messages = logger.messages();
  for (const message of [
    'avatar job enqueued',
    'avatar download attempted',
    'avatar download failed',
    'avatar download recovered',
    'avatar upload attempted',
    'avatar upload recovered',
  ]) {
    assert.ok(messages.includes(message), `logged ${message}`);
  }
  const allLogs = JSON.stringify(logger.entries);
  assert.equal(allLogs.includes(fake.state.token), false, 'the account credential never appears in logs');
  assert.equal(allLogs.includes('authorization'), false, 'no authorization header appears in logs');
});

test('a transient connected-author avatar failure keeps the admitted self-interaction delivered and recovers through the durable avatar job', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const owner = fake.state.owner;
  const own = fake.state.ownStatuses[0]!;
  const selfReply = reply({
    id: '204',
    in_reply_to_id: '100',
    account: owner,
    content: '<p>My own reply while the avatar is unavailable.</p>',
  });
  fake.state.catalog.set('204', selfReply);
  fake.state.contexts.set('100', [selfReply]);
  fake.state.ownStatuses = [{ ...own, replies_count: 1, favourites_count: 0, reblogs_count: 0 }];
  fake.state.favourites.set('100', []);
  fake.state.reblogs.set('100', []);
  let mode: 'failing' | 'recovering' = 'failing';
  const avatarBytes = jpegBytes(71);
  const routed = routedFetch({
    '/avatars/alice.png': () =>
      mode === 'failing'
        ? failedResponse(503)
        : avatarResponse(avatarBytes, { headers: { 'content-type': 'image/jpeg' } }),
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const uploader = new FakeAvatarUploader();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger,
    fetch: routed.fetch,
    avatarStorage: uploader,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({
    extensionId: 'mastodon',
    credential: fake.state.token,
  });
  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.ownPosts, 1);
  assert.equal(poll.created, 1);
  assert.equal(transport.requests.length, 1, 'the self-reply is delivered while its avatar is pending');
  const interaction = await repo.findInteractionBySiloItem(account.id, '204');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.authorIdentity, account.identity.accountId);
  assert.equal(interaction.authorDisplayName, 'Alice');
  assert.equal(interaction.authorAvatarUrl, undefined);
  const descriptorUrl = `${fake.server.origin}/avatars/alice.png`;
  const pending = await repo.getAvatarJob(interaction.authorId!);
  assert.ok(pending !== undefined, 'the failed avatar lookup leaves a durable job');
  assert.equal(pending.mode, 'download');
  assert.equal(pending.descriptor, descriptorUrl);
  assert.equal(pending.attempts, 0);
  assert.equal(pending.snapshotVersion, 1);
  assert.equal(descriptorUrl.includes(fake.state.token), false);

  const page = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const before = await pipeline.renderSourcePage(page.opaqueId);
  assert.ok(before !== undefined);
  assert.equal(before.html.includes('<img'), false);
  assert.ok(before.html.includes('Alice'));

  const failed = await pipeline.runAvatarJobs();
  assert.equal(failed.attempted, 1);
  assert.equal(failed.failed, 1);
  assert.equal(uploader.uploads.length, 0);
  const failedJob = await repo.getAvatarJob(interaction.authorId!);
  assert.ok(failedJob !== undefined);
  assert.equal(failedJob.mode, 'download');
  assert.equal(failedJob.attempts, 1);
  assert.equal(failedJob.nextAttemptAt.getTime(), clock.now().getTime() + 5_000);
  assert.match(failedJob.lastError ?? '', /503/);
  assert.equal(transport.requests.length, 1);

  clock.advance(5_000);
  mode = 'recovering';
  const recovered = await pipeline.runAvatarJobs();
  assert.equal(recovered.attempted, 2, 'download then upload in the same pass');
  assert.equal(recovered.succeeded, 1);
  assert.equal(recovered.failed, 0);
  assert.equal(uploader.uploads.length, 1);
  assert.deepEqual(Buffer.from(uploader.uploads[0]!.bytes), Buffer.from(avatarBytes));
  const stored = await repo.getInteraction(interaction.id);
  assert.ok(stored?.authorAvatarUrl !== undefined);
  assert.equal(stored.authorAvatarUrl, uploader.publicUrl(uploader.uploads[0]!.key));
  assert.equal(await repo.getAvatarJob(interaction.authorId!), undefined);

  const after = await pipeline.renderSourcePage(page.opaqueId);
  assert.ok(after !== undefined);
  assert.ok(after.html.includes(`<img class="u-photo" src="${stored.authorAvatarUrl}" alt="">`));
  assert.equal(transport.requests.length, 1, 'download and upload recovery never redeliver the Webmention');
  const messages = logger.messages();
  for (const message of ['avatar job enqueued', 'avatar download failed', 'avatar download recovered', 'avatar upload recovered']) {
    assert.ok(messages.includes(message), `logged ${message}`);
  }
});

test('Mastodon performs no avatar network work when the context has no avatar storage signal, while keeping the text profile', async (t) => {
  const fake = await startFakeMastodon(t);
  installDaveReply(fake);
  const ext = localExtension(fake);
  const identity = await localIdentity(fake, ext);
  const avatarRequests = (): string[] =>
    fake.server.requests
      .map((request) => new URL(request.path, fake.server.origin).pathname)
      .filter((path) => path.startsWith('/avatars/'));

  const beforeFalse = avatarRequests().length;
  const disabled = context(globalThis.fetch, false);
  const fetched = await ext.fetchItems(disabled, identity, fake.state.token);
  const profile = avatarOf(fetched, ext, identity);
  assert.equal(profile?.displayName, 'Dave D.');
  assert.equal(profile?.handle, `@dave@${new URL(fake.server.origin).host}`);
  assert.equal(profile?.profileUrl, 'https://instance.example/@dave');
  assert.equal(profile?.avatar, undefined, 'no avatar candidate is downloaded when storage is absent');
  assert.equal(avatarRequests().length, beforeFalse, 'no avatar HTTP traffic while avatars are disabled');

  const beforeAbsent = avatarRequests().length;
  const absentSignal: ExtensionContext = {
    fetch: globalThis.fetch,
    signal: new AbortController().signal,
    logger: LOGGER,
  };
  const fetchedAbsent = await ext.fetchItems(absentSignal, identity, fake.state.token);
  const absentProfile = avatarOf(fetchedAbsent, ext, identity);
  assert.equal(absentProfile?.displayName, 'Dave D.');
  assert.equal(absentProfile?.avatar, undefined, 'an absent flag also disables avatar work');
  assert.equal(avatarRequests().length, beforeAbsent);

  const fetchedItem = await ext.fetchItem(disabled, identity, siloItemId('301'), fake.state.token);
  assert.equal(fetchedItem.kind, 'ok');
  if (fetchedItem.kind === 'ok') {
    const normalized = ext.normalize(fetchedItem.item, identity);
    assert.equal(normalized.authorProfile?.displayName, 'Dave D.');
    assert.equal(normalized.authorProfile?.handle, `@dave@${new URL(fake.server.origin).host}`);
    assert.equal(normalized.authorProfile?.avatar, undefined);
  }
  assert.equal(avatarRequests().length, beforeAbsent, 'fetchItem skips avatar downloads too');

  const routed = routedFetch({});
  const deferred = await ext.fetchAvatar!(
    context(routed.fetch, false),
    identity,
    '@dave@instance.example',
    'https://instance.example/avatars/dave.png',
    fake.state.token,
  );
  assert.deepEqual(deferred, { kind: 'unavailable' });
  assert.equal(routed.calls.length, 0, 'deferred avatar fetch makes no request without storage');
});

test('the pipeline performs no Mastodon avatar download without avatarStorage and still renders the text profile', async (t) => {
  const fake = await startFakeMastodon(t);
  installDaveReply(fake);
  const ext = localExtension(fake);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(ext);
  const transport = new ScriptedTransport();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock,
    logger: new CollectingLogger(),
    fetch: globalThis.fetch,
    mintOpaqueId: countingIds('opaque'),
  });
  const account = await pipeline.connectAccount({
    extensionId: 'mastodon',
    credential: fake.state.token,
  });
  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.created, 1);
  assert.equal(transport.requests.length, 1);
  const interaction = await repo.findInteractionBySiloItem(account.id, '301');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.authorDisplayName, 'Dave D.');
  assert.equal(interaction.authorHandle, `@dave@${new URL(fake.server.origin).host}`);
  assert.equal(interaction.authorProfileUrl, 'https://instance.example/@dave');
  assert.equal(interaction.authorAvatarUrl, undefined);
  assert.equal(await repo.getAvatarJob(interaction.authorId!), undefined, 'no avatar job without storage');
  assert.equal(
    fake.server.requests.some((request) =>
      new URL(request.path, fake.server.origin).pathname.startsWith('/avatars/'),
    ),
    false,
    'no avatar HTTP request is made without storage',
  );
  const page = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const rendered = await pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes('Dave D.'));
  assert.ok(rendered.html.includes('href="https://instance.example/@dave"'));
  assert.equal(rendered.html.includes('<img'), false);
  assert.equal(rendered.html.includes('u-photo'), false);
});

test('Mastodon fetchAuthorProfile resolves an account by numeric id through the injected fetch and gates avatar downloads on avatarsEnabled', async (t) => {
  const profileAccount: MastodonAccount = {
    id: '77',
    username: 'bob',
    acct: 'bob',
    display_name: 'Bob B.',
    url: 'https://instance.example/@bob',
    avatar: 'https://instance.example/avatars/bob.png',
    avatar_static: 'https://instance.example/avatars/bob-static.png',
  };
  const fake = await startFakeMastodon(t, { accounts: new Map([['77', profileAccount]]) });
  const ext = localExtension(fake);
  const identity = await localIdentity(fake, ext);
  const host = new URL(fake.server.origin).host;
  const nativeId = mastodonAuthorNativeId(profileAccount, host);
  const requested: { url: string; authorization: string | null }[] = [];
  const recordingFetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    requested.push({ url: request.url, authorization: request.headers.get('authorization') });
    return await globalThis.fetch(request);
  };
  const enabled: ExtensionContext = {
    fetch: recordingFetch,
    signal: new AbortController().signal,
    logger: LOGGER,
    avatarsEnabled: true,
  };

  const result = await ext.fetchAuthorProfile!(enabled, identity, nativeId, fake.state.token);
  assert.equal(result.kind, 'ok');
  if (result.kind !== 'ok') return;
  const expected = mastodonAuthorProfile(profileAccount, host);
  assert.equal(result.profile.displayName, 'Bob B.');
  assert.equal(result.profile.handle, expected.handle);
  assert.equal(result.profile.handle, `@bob@${host}`);
  assert.equal(result.profile.profileUrl, 'https://instance.example/@bob');
  assert.ok(result.profile.avatar !== undefined);
  assert.equal(result.profile.avatar.kind, 'bytes');
  if (result.profile.avatar.kind === 'bytes') {
    assert.deepEqual(Buffer.from(result.profile.avatar.bytes), Buffer.from(pngBytes(1)));
    assert.equal(result.profile.avatar.mediaType, 'image/png');
  }
  assert.deepEqual(
    requested.map((entry) => new URL(entry.url).pathname),
    ['/api/v1/accounts/77', '/avatars/bob.png'],
    'one account lookup and one avatar download through the injected client',
  );
  assert.equal(requested[0]?.authorization, `Bearer ${fake.state.token}`);
  assert.equal(requested[1]?.authorization, null, 'the avatar download carries no credential');
  assert.equal(
    requested.some((entry) => entry.url.includes(fake.state.token)),
    false,
    'the credential never enters a URL',
  );
  assert.equal(
    requested.filter((entry) => entry.url.includes('bob-static')).length,
    0,
    'the first usable avatar candidate wins; no second candidate is fetched',
  );

  requested.length = 0;
  const disabled = await ext.fetchAuthorProfile!(
    context(recordingFetch, false),
    identity,
    nativeId,
    fake.state.token,
  );
  assert.equal(disabled.kind, 'ok');
  if (disabled.kind !== 'ok') return;
  assert.equal(disabled.profile.displayName, 'Bob B.');
  assert.equal(disabled.profile.handle, `@bob@${host}`);
  assert.equal(disabled.profile.avatar, undefined, 'no avatar candidate without avatar storage');
  assert.deepEqual(
    requested.map((entry) => new URL(entry.url).pathname),
    ['/api/v1/accounts/77'],
    'only the text lookup is made while avatars are disabled',
  );

  requested.length = 0;
  const absentFlag = await ext.fetchAuthorProfile!(
    {
      fetch: recordingFetch,
      signal: new AbortController().signal,
      logger: LOGGER,
    },
    identity,
    nativeId,
    fake.state.token,
  );
  assert.equal(absentFlag.kind, 'ok');
  if (absentFlag.kind !== 'ok') return;
  assert.equal(absentFlag.profile.avatar, undefined);
  assert.equal(requested.length, 1, 'an absent avatarsEnabled flag also disables avatar work');
});

test('Mastodon fetchAuthorProfile separates permanent absence from retryable failures and rejects foreign or malformed native ids without a request', async (t) => {
  const fake = await startFakeMastodon(t);
  const ext = localExtension(fake);
  const identity = await localIdentity(fake, ext);
  const host = new URL(fake.server.origin).host;
  const requests: string[] = [];
  const spyFetch: typeof globalThis.fetch = async (input, init) => {
    requests.push(new Request(input, init).url);
    return await globalThis.fetch(input, init);
  };
  const ctx = context(spyFetch, false);

  const missing = await ext.fetchAuthorProfile!(ctx, identity, `${host}:999`, fake.state.token);
  assert.deepEqual(missing, { kind: 'unavailable' });
  assert.deepEqual(
    requests.map((url) => new URL(url).pathname),
    ['/api/v1/accounts/999'],
  );

  fake.state.forcedError = {
    path: '/api/v1/accounts/77',
    status: 503,
    headers: { 'retry-after': '120' },
    remaining: 1,
  };
  await assert.rejects(
    () => ext.fetchAuthorProfile!(ctx, identity, `${host}:77`, fake.state.token),
    (error: unknown) => {
      assert.ok(error instanceof SiloError, 'a server failure throws a classified SiloError');
      assert.equal(error.status, 503);
      assert.equal(error.retryAfterMs, 120_000, 'Retry-After survives in the thrown error');
      assert.equal(error.message.includes(fake.state.token), false, 'the error never carries the credential');
      return true;
    },
  );
  fake.state.forcedError = undefined;

  fake.state.rejectToken = true;
  await assert.rejects(
    () => ext.fetchAuthorProfile!(ctx, identity, `${host}:77`, fake.state.token),
    (error: unknown) => {
      assert.ok(error instanceof SiloError);
      assert.equal(error.status, 401, 'an invalid token is a thrown failure, not unavailable');
      assert.equal(error.message.includes(fake.state.token), false);
      return true;
    },
  );
  fake.state.rejectToken = false;

  requests.length = 0;
  for (const nativeId of ['not-a-native-id', 'other.example:77', `${host}:`, ':77', '']) {
    assert.deepEqual(
      await ext.fetchAuthorProfile!(ctx, identity, nativeId, fake.state.token),
      { kind: 'unavailable' },
      nativeId,
    );
  }
  assert.equal(requests.length, 0, 'a malformed or foreign native id makes no network request');
});
